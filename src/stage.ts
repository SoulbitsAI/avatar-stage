/**
 * Stage orchestration: fetch the manifest, instantiate the registered adapter,
 * feed reducer output at rAF cadence, expose `dispatch()` / `snapshot()`.
 *
 * Everything is injected (clock, scheduler, fetch), so the core runs in a
 * WebView, in Node tests, and inside a timer-driven fallback with no host APIs.
 *
 * Frame order per tick (this is the viseme-compositing-last guarantee at the
 * orchestration level):
 *
 *   1. drain queued events through the pure reducer
 *   2. `adapter.transition(state, {crossfadeMs, reason})` when pose changed
 *   3. `adapter.update(state, dtMs)`            — pose/body only
 *   4. `adapter.setSpeaking(viseme, amplitude)` — mouth wins, last
 */

import {
  getAdapterFactory,
  resolveTransitionMs,
  type AppearanceManifest,
  type StageAdapter,
  type StageMountTarget,
  type TransitionReason,
} from "./adapter.js";
import type { StageEvent } from "./events.js";
import {
  createInitialState,
  reduce,
  type AvatarStageState,
  type StageWarning,
} from "./reducer.js";
import { STAGE_LOCAL_EVENT_TYPE, type AvatarStateSnapshot } from "./events.js";
import { normalizeViseme } from "./viseme.js";

/** Error codes `createStage` / `Stage` raise. */
export type StageErrorCode =
  | "adapter_not_registered"
  | "manifest_fetch_failed"
  | "manifest_invalid"
  | "manifest_variant_mismatch"
  | "mount_failed"
  | "adapter_failed"
  | "destroyed";

/** Typed stage error (no host APIs, works in every runtime). */
export class StageError extends Error {
  readonly code: StageErrorCode;

  constructor(code: StageErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions | undefined);
    this.name = "StageError";
    this.code = code;
  }
}

/** Minimal fetch shape, injected (RN bridge injects a shim; desktop uses window.fetch). */
export interface StageFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/** Injected fetch. */
export type StageFetchLike = (url: string) => Promise<StageFetchResponse>;

/**
 * Injected frame scheduler. Receives the frame callback and returns its cancel
 * function. `createStage` supplies a rAF scheduler when `requestAnimationFrame`
 * exists and a `setTimeout(16ms)` fallback otherwise.
 */
export type FrameScheduler = (callback: () => void) => () => void;

/** Options for `createStage`. */
export interface CreateStageOptions {
  /** Registered variant id (`"sheet"`, `"rive"`, `"vrm"`, …). */
  variant: string;
  /** Manifest inline (host already fetched it). Wins over `manifestUrl`. */
  manifest?: AppearanceManifest;
  /** Manifest URL; fetched through `fetchImpl`. */
  manifestUrl?: string;
  /** Mount target; when omitted the host calls `stage.mount(target)` later. */
  canvas?: StageMountTarget;
  /** Injected fetch (defaults to `globalThis.fetch` when present). */
  fetchImpl?: StageFetchLike;
  /** Crossfade budget in ms (host class budgets: 300 desktop / 200 phone / 0 reduced-motion). */
  transitionMs?: number;
  /** Host class shorthand for `transitionMs`. */
  transitionBudget?: "desktop" | "phone" | "reducedMotion";
  /** `prefers-reduced-motion`: forces a 0 ms budget. */
  reducedMotion?: boolean;
  /** Host clock in ms. Defaults to `Date.now`. */
  now?: () => number;
  /** Frame scheduler. Defaults to rAF, then a 16 ms timer fallback. */
  scheduler?: FrameScheduler;
  /** Start the frame loop immediately (default `false`; hosts call `start()`). */
  autoStart?: boolean;
  /** Variant-owned adapter options, passed through verbatim. */
  adapterOptions?: Record<string, unknown>;
  /** Seed state (e.g. a snapshot already reduced by the host). */
  initialState?: AvatarStageState;
  /** Called after every tick whose state changed. */
  onState?: (state: AvatarStageState, previous: AvatarStageState) => void;
  /** Called once per new (deduplicated) warning. */
  onWarning?: (warning: StageWarning) => void;
  /** Called when the adapter throws during a tick (the loop then stops). */
  onError?: (error: unknown) => void;
}

/** The stage handle returned by `createStage`. */
export interface Stage {
  readonly variant: string;
  readonly adapter: StageAdapter;
  /** Crossfade budget resolved at creation. */
  readonly transitionMs: number;
  /** Current state (immutable; reducer returns new objects). */
  getState(): AvatarStageState;
  /** Current state — alias used by snapshot-replay callers. */
  snapshot(): AvatarStageState;
  /** Queue an engine/host event; applied on the next tick. */
  dispatch(event: StageEvent): void;
  /** Queue several events in order. */
  dispatchAll(events: readonly StageEvent[]): void;
  /** Replay seed from `GET /api/avatar/entities/:id/state`. */
  applySnapshot(snapshot: AvatarStateSnapshot): void;
  /**
   * Advance one frame: drain events, transition, update, then speak. Call from
   * the host loop when `start()` is not used (tests / manual cadence).
   */
  tick(nowMs?: number): void;
  /** Begin the injected frame loop. */
  start(): void;
  /** Stop the frame loop (state and adapter survive). */
  stop(): void;
  /** Is the frame loop running? */
  isRunning(): boolean;
  /** Mount (or re-mount) the adapter on a target. */
  mount(target: StageMountTarget): Promise<void>;
  /**
   * Convenience for the host lip-sync path: queue a `host/viseme` event.
   * `viseme` may be any known alias; unknown names collapse to `null`.
   */
  setSpeaking(viseme: string | null, amplitude?: number): void;
  /** Swap appearance through the adapter (and remember the manifest). */
  loadAppearance(manifest: AppearanceManifest): Promise<void>;
  /** Fetch a manifest, then `loadAppearance`. */
  loadAppearanceUrl(url: string): Promise<AppearanceManifest>;
  /** The manifest currently loaded (null before the first load). */
  getManifest(): AppearanceManifest | null;
  /** Stop, release the adapter. Idempotent. */
  destroy(): void;
}

/** Default scheduler: rAF when it exists, otherwise a 16 ms timer. */
export function defaultFrameScheduler(): FrameScheduler {
  const globalObject = globalThis as {
    requestAnimationFrame?: (callback: () => void) => number;
    cancelAnimationFrame?: (handle: number) => void;
    setTimeout?: (callback: () => void, ms: number) => unknown;
    clearTimeout?: (handle: unknown) => void;
  };

  if (typeof globalObject.requestAnimationFrame === "function") {
    return (callback) => {
      const handle = globalObject.requestAnimationFrame!(callback);
      return () => globalObject.cancelAnimationFrame?.(handle);
    };
  }

  return (callback) => {
    if (typeof globalObject.setTimeout !== "function") {
      return () => {};
    }
    const handle = globalObject.setTimeout(callback, 16);
    return () => globalObject.clearTimeout?.(handle);
  };
}

function validateManifest(raw: unknown, variant: string): AppearanceManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new StageError("manifest_invalid", "manifest must be a JSON object");
  }
  const manifest = raw as Partial<AppearanceManifest>;
  if (typeof manifest.id !== "string" || manifest.id === "") {
    throw new StageError("manifest_invalid", "manifest.id is required");
  }
  const manifestVariant = typeof manifest.variant === "string" ? manifest.variant : "";
  if (manifestVariant === "") {
    throw new StageError("manifest_invalid", "manifest.variant is required");
  }
  if (manifestVariant.trim().toLowerCase() !== variant.trim().toLowerCase()) {
    throw new StageError(
      "manifest_variant_mismatch",
      `manifest variant "${manifestVariant}" does not match stage variant "${variant}"`,
    );
  }
  return manifest as AppearanceManifest;
}

async function fetchManifest(
  url: string,
  variant: string,
  fetchImpl: StageFetchLike | undefined,
): Promise<AppearanceManifest> {
  const fetchFn =
    fetchImpl ??
    ((globalThis as { fetch?: StageFetchLike }).fetch as StageFetchLike | undefined);
  if (typeof fetchFn !== "function") {
    throw new StageError(
      "manifest_fetch_failed",
      "no fetch implementation available; inject `fetchImpl`",
    );
  }
  let response: StageFetchResponse;
  try {
    response = await fetchFn(url);
  } catch (cause) {
    throw new StageError("manifest_fetch_failed", `failed to fetch manifest: ${url}`, { cause });
  }
  if (!response || response.ok !== true) {
    throw new StageError(
      "manifest_fetch_failed",
      `manifest request failed with status ${response?.status ?? "unknown"}`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    throw new StageError("manifest_invalid", "manifest body is not valid JSON", { cause });
  }
  return validateManifest(body, variant);
}

/**
 * Create a stage. Async because the manifest may need fetching and the adapter's
 * `mount`/`loadAppearance` may be async.
 */
export async function createStage(options: CreateStageOptions): Promise<Stage> {
  const variant = options.variant?.trim() ?? "";
  if (variant === "") {
    throw new StageError("adapter_not_registered", "stage variant is required");
  }

  const factory = getAdapterFactory(variant);
  if (!factory) {
    throw new StageError("adapter_not_registered", `no adapter registered for variant "${variant}"`);
  }

  // Host clock in ms (documented default: Date.now). Event `t` stamps are in
  // host-clock ms, so the stage must tick in the same domain or speaking-window
  // expiry (`state.speaking.until`) can never be reached.
  const clock = options.now ?? (() => Date.now());

  const transitionMs =
    options.transitionMs ?? resolveTransitionMs(options.transitionBudget ?? "desktop", {
      reducedMotion: options.reducedMotion,
    });

  let state = options.initialState ?? createInitialState();
  let rendered = state;
  let queue: StageEvent[] = [];
  let warningCount = 0;
  let manifest: AppearanceManifest | null = null;
  let destroyed = false;
  let running = false;
  let cancelFrame: (() => void) | null = null;
  let lastTickAt: number | null = null;

  const adapter = factory({
    target: options.canvas,
    transitionMs,
    now: clock,
    options: options.adapterOptions,
  });

  const scheduler = options.scheduler ?? defaultFrameScheduler();

  const emit = (event: StageEvent): void => {
    if (destroyed) {
      throw new StageError("destroyed", "stage was destroyed");
    }
    queue.push(event);
  };

  const surfaceWarnings = (): void => {
    if (!options.onWarning) return;
    for (; warningCount < state.warnings.length; warningCount += 1) {
      const warning = state.warnings[warningCount];
      if (warning) options.onWarning(warning);
    }
  };

  const confirmManifest = (next: AppearanceManifest): AppearanceManifest =>
    validateManifest(next, variant);

  const loadAppearance = async (next: AppearanceManifest): Promise<void> => {
    if (destroyed) throw new StageError("destroyed", "stage was destroyed");
    const validated = confirmManifest(next);
    await adapter.loadAppearance(validated);
    manifest = validated;
  };

  // Initial manifest (inline wins over URL).
  if (options.manifest) {
    await loadAppearance(options.manifest);
  } else if (options.manifestUrl) {
    const fetched = await fetchManifest(options.manifestUrl, variant, options.fetchImpl);
    await loadAppearance(fetched);
  }

  if (options.canvas) {
    try {
      await adapter.mount(options.canvas, state);
    } catch (cause) {
      throw new StageError("mount_failed", "adapter failed to mount", { cause });
    }
  }

  const tick = (nowMs?: number): void => {
    if (destroyed) throw new StageError("destroyed", "stage was destroyed");
    const now = nowMs ?? clock();
    const dt = lastTickAt === null ? 0 : Math.max(0, now - lastTickAt);
    lastTickAt = now;

    // A speaking window with a known end closes itself if the playback-end
    // message was lost or the host never sent one.
    if (
      state.speaking.active &&
      state.speaking.until !== null &&
      now >= state.speaking.until
    ) {
      queue.push({
        type: STAGE_LOCAL_EVENT_TYPE.HOST_PLAYBACK,
        payload: { active: false },
        t: now,
      });
    }

    if (queue.length > 0) {
      const events = queue;
      queue = [];
      let next = state;
      for (const event of events) next = reduce(next, event);
      state = next;
      surfaceWarnings();
    }

    const previous = rendered;
    if (state !== previous) {
      const appearanceChanged =
        (state.appearance?.bindingId ?? null) !== (previous.appearance?.bindingId ?? null);
      const poseChanged =
        appearanceChanged ||
        state.expression.key !== previous.expression.key ||
        state.stance !== previous.stance;
      if (poseChanged) {
        const reason: TransitionReason = appearanceChanged ? "appearance" : "expression";
        adapter.transition(state, { crossfadeMs: transitionMs, reason });
      }
      options.onState?.(state, previous);
      rendered = state;
    }

    try {
      adapter.update(state, dt);
      // Viseme-compositing-last: the mouth is written after the pose, every frame.
      const speaking = state.speaking;
      adapter.setSpeaking(
        speaking.active ? speaking.viseme : null,
        speaking.active ? speaking.amplitude : 0,
      );
    } catch (cause) {
      if (options.onError) options.onError(cause);
      stop();
    }
  };

  const scheduleNext = (): void => {
    if (!running) return;
    cancelFrame = scheduler(() => {
      if (!running) return;
      try {
        tick();
      } catch (cause) {
        if (options.onError) options.onError(cause);
        stop();
        return;
      }
      scheduleNext();
    });
  };

  const start = (): void => {
    if (destroyed) throw new StageError("destroyed", "stage was destroyed");
    if (running) return;
    running = true;
    lastTickAt = null;
    scheduleNext();
  };

  const stop = (): void => {
    running = false;
    if (cancelFrame) {
      cancelFrame();
      cancelFrame = null;
    }
  };

  const stage: Stage = {
    variant,
    adapter,
    transitionMs,
    getState: () => state,
    snapshot: () => state,
    dispatch: emit,
    dispatchAll: (events) => {
      for (const event of events) emit(event);
    },
    applySnapshot: (snapshot) => {
      emit({ type: STAGE_LOCAL_EVENT_TYPE.SNAPSHOT, payload: snapshot });
    },
    tick,
    start,
    stop,
    isRunning: () => running,
    mount: async (target) => {
      if (destroyed) throw new StageError("destroyed", "stage was destroyed");
      try {
        await adapter.mount(target, state);
      } catch (cause) {
        throw new StageError("mount_failed", "adapter failed to mount", { cause });
      }
    },
    setSpeaking: (viseme, amplitude) => {
      emit({
        type: STAGE_LOCAL_EVENT_TYPE.HOST_VISEME,
        payload: {
          viseme: viseme === null ? null : (normalizeViseme(viseme) ?? viseme),
          amplitude,
        },
        t: clock(),
      });
    },
    loadAppearance,
    loadAppearanceUrl: async (url) => {
      const fetched = await fetchManifest(url, variant, options.fetchImpl);
      await loadAppearance(fetched);
      return fetched;
    },
    getManifest: () => manifest,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      stop();
      adapter.destroy();
      queue = [];
    },
  };

  if (options.autoStart === true) start();

  return stage;
}
