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
  type StageAdapterFactory,
  type StageMountTarget,
  type TransitionReason,
} from "./adapter.js";
import {
  documentLook,
  documentLookId,
  documentRenderRefusal,
  parseAppearanceDocument,
  type AppearanceDocument,
} from "./document.js";
import type { StageEvent } from "./events.js";
import {
  createInitialState,
  reduce,
  setViewCurrent,
  NEUTRAL_EXPRESSION_KEY,
  type AvatarStageState,
  type StageWarning,
} from "./reducer.js";
import {
  STAGE_LOCAL_EVENT_TYPE,
  parseSetBlinkPayload,
  parseSetGarmentsPayload,
  parseSetPoseProbePayload,
  parseSetRenderPayload,
  type AvatarStateSnapshot,
  type PoseProbeAngles,
  type SetBlinkPayload,
  type SetGarmentsPayload,
  type SetPoseProbePayload,
  type SetRenderPayload,
} from "./events.js";
import { normalizeViseme } from "./viseme.js";
import type { StageHostEvent } from "./texture.js";
import {
  VIEW_TRANSITION_MS,
  cloneViewPreset,
  resolveViewPresets,
  selectAutoView,
  startViewTransition,
  stepViewTransition,
  viewsEqual,
  type AutoZoomOptions,
  type ViewPreset,
  type ViewPresets,
  type ViewSource,
  type ViewTarget,
  type ViewTransition,
} from "./view.js";

/** Error codes `createStage` / `Stage` raise. */
export type StageErrorCode =
  | "adapter_not_registered"
  | "manifest_fetch_failed"
  | "manifest_invalid"
  | "manifest_variant_mismatch"
  | "document_unsupported"
  | "mount_failed"
  | "adapter_failed"
  | "texture_memory_exhausted"
  | "destroyed";

/**
 * What the stage mounts: the legacy stage manifest (`AppearanceManifest`) or
 * the engine's appearance-level document (`AppearanceDocument`, §10).
 */
export type StageAppearanceInput = AppearanceManifest | AppearanceDocument;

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
  /**
   * Registered variant id (`"sheet"`, `"rive"`, `"vrm"`, …). Required for a
   * legacy manifest; optional for an appearance document, whose variant is the
   * mounted look's (`look.variant`, or `body.variant` in form B).
   */
  variant?: string;
  /**
   * Manifest or appearance document inline (host already fetched it). Wins
   * over `manifestUrl`.
   */
  manifest?: StageAppearanceInput;
  /** Manifest or appearance document URL; fetched through `fetchImpl`. */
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
  /**
   * Called for stage-directed host events (0.8.0), e.g.
   * `{ type: "texture_quality", payload: { quality, cap, shrunk,
   * estimated_bytes, reason } }` after a load that shrank textures.
   */
  onEvent?: (event: StageHostEvent) => void;
  /**
   * Called when the adapter throws during a tick (the loop then stops), or
   * reports an asynchronous adapter error such as `texture_memory_exhausted`
   * (0.8.0). The error carries a `code` where applicable.
   */
  onError?: (error: unknown) => void;
  /**
   * Auto-zoom selector (0.2.0). Omitted/`true` = enabled with defaults (face
   * while speaking or reacting strongly, body after the hold); `false`
   * disables automatic view changes; an object tunes the selector.
   */
  autoZoom?: boolean | AutoZoomOptions;
  /** Ease duration for view transitions (ms). Default 500; reduced motion → 0. */
  viewTransitionMs?: number;
}

/** Options for `Stage.setView`. */
export interface StageViewOptions {
  /** Easing duration in ms (defaults to the stage's view transition duration). */
  durationMs?: number;
  /** Who asked (default `"host"`). */
  source?: ViewSource;
  /** Hold as a user override (defaults to `source === "gesture"`). */
  override?: boolean;
}

/** The stage handle returned by `createStage`. */
export interface Stage {
  /** The current adapter's variant; follows a cross-variant `loadAppearance`. */
  readonly variant: string;
  /**
   * The current adapter, or `null` after a failed cross-variant swap (a later
   * `loadAppearance` creates an adapter again).
   */
  readonly adapter: StageAdapter | null;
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
  /**
   * Swap appearance through the adapter (and remember the input). Accepts the
   * legacy stage manifest or an appearance-level document; a document whose
   * look id differs from the mounted one re-seeds the look. When the input's
   * variant differs from the current adapter's variant (a document's own
   * `look.variant`/`body.variant`, or a legacy manifest's `variant`), the
   * current adapter is destroyed and a new one is created through the registry,
   * loaded and mounted on the current mount target.
   */
  loadAppearance(manifest: StageAppearanceInput): Promise<void>;
  /** Fetch a manifest or appearance document, then `loadAppearance`. */
  loadAppearanceUrl(url: string): Promise<StageAppearanceInput>;
  /** The input currently loaded (null before the first load). */
  getManifest(): StageAppearanceInput | null;
  /**
   * The library item id of the mounted look: `documentLookId` for an
   * appearance document, `library_item_id` for a legacy manifest (null when
   * neither names one). The host compares it with `documentLookId(document)`
   * to decide whether a stance change re-seeds the stage.
   */
  getMountedLookId(): string | null;
  /**
   * Select the view (named manifest preset or explicit geometry); queues a
   * `view_change` event. `durationMs` defaults to the stage's view transition
   * duration; `source` defaults to `"host"`.
   */
  setView(view: ViewTarget, options?: StageViewOptions): void;
  /** Resolved view presets of the loaded manifest (defaults before any load). */
  getViews(): Readonly<ViewPresets>;
  /**
   * Switch garments of the mounted form B outfit without a remount (0.5.0):
   * queues a `setGarments` action for the mounted adapter. Unknown ids are
   * ignored with an adapter warning; forms R and S ignore the action.
   */
  setGarments(action: SetGarmentsPayload): void;
  /**
   * Turn the stage blink scheduler on or off (0.6.0): queues a `setBlink`
   * action (`{ enabled: boolean }`) for the mounted adapter without a remount.
   */
  setBlink(action: SetBlinkPayload): void;
  /**
   * Apply render settings to the mounted adapter without a remount (0.7.0):
   * queues a `setRender` action `{ render: RenderSettings | null }`; latest
   * wins, `null` returns to the built-in Soft look.
   */
  setRender(action: SetRenderPayload): void;
  /**
   * The pose probe (0.14.0, a test aid): set additive head/hips rotations in
   * degrees; `{}` clears to zero at once. Not persisted and not a manifest or
   * render setting; adapters without a 3D rig ignore it.
   */
  setPoseProbe(action: SetPoseProbePayload): void;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode a JSON-object string, or pass an object through (null otherwise). */
function maybeJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "" || text[0] !== "{") return null;
    try {
      const parsed = JSON.parse(text) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(value) ? value : null;
}

/** Require the legacy manifest shape (`id` and `variant` non-empty); no variant comparison. */
function validateManifestShape(raw: unknown): AppearanceManifest {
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
  return manifest as AppearanceManifest;
}

function validateManifest(raw: unknown, variant: string): AppearanceManifest {
  const manifest = validateManifestShape(raw);
  const manifestVariant = manifest.variant;
  if (manifestVariant.trim().toLowerCase() !== variant.trim().toLowerCase()) {
    throw new StageError(
      "manifest_variant_mismatch",
      `manifest variant "${manifestVariant}" does not match stage variant "${variant}"`,
    );
  }
  return manifest;
}

function sameVariant(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Does the raw input look like an appearance document (valid or malformed)? */
function looksLikeDocument(raw: unknown): boolean {
  const record = maybeJsonObject(raw);
  if (!record) return false;
  return (
    "appearance_id" in record ||
    "look" in record ||
    "body" in record ||
    "garments" in record ||
    "outfit_id" in record
  );
}

/** A validated manifest or appearance document, ready for the adapter. */
interface ValidatedAppearance {
  /** What the adapter receives and `getManifest()` remembers (the document itself). */
  input: StageAppearanceInput;
  /** The adapter variant the stage mounts. */
  variant: string;
  /** Library item id of the mounted look (`documentLookId` / `library_item_id`). */
  lookId: string | null;
  /** Authored `views` of the mounted look, when any. */
  views: unknown;
  /** Authored `anchors` of the mounted look, when any. */
  anchors: unknown;
}

function documentVariantOf(document: AppearanceDocument): string {
  const look = documentLook(document);
  return typeof look?.variant === "string" ? look.variant.trim() : "";
}

function legacyLookId(manifest: AppearanceManifest): string | null {
  const raw = (manifest as { library_item_id?: unknown }).library_item_id;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

function documentViewSource(document: AppearanceDocument): { views: unknown; anchors: unknown } {
  const look = documentLook(document);
  const authored = look ? maybeJsonObject(look.manifest) : null;
  return { views: authored?.views, anchors: authored?.anchors };
}

/** Build the validated form of an appearance document. */
function validatedDocument(
  document: AppearanceDocument,
  raw: unknown,
  variant: string,
): ValidatedAppearance {
  const viewSource = documentViewSource(document);
  return {
    // "The adapter receives the document itself": an object input is passed
    // through untouched; a JSON-string document is decoded first.
    input: isRecord(raw) ? (raw as AppearanceDocument) : document,
    variant,
    lookId: documentLookId(document),
    views: viewSource.views,
    anchors: viewSource.anchors,
  };
}

/**
 * Validate an inline input for a stage of `requestedVariant` (empty = derive
 * the variant from the document). Refuses an invalid document, a document the
 * chosen adapter cannot render (`documentRenderRefusal`), and a legacy manifest
 * that does not match (unchanged behaviour).
 */
function validateAppearanceInput(raw: unknown, requestedVariant: string): ValidatedAppearance {
  const document = parseAppearanceDocument(raw);
  if (document) {
    const documentVariant = documentVariantOf(document);
    const wanted = requestedVariant.trim();
    const chosen = wanted !== "" ? wanted : documentVariant;
    if (chosen === "") {
      throw new StageError("manifest_invalid", "appearance document look has no variant");
    }
    const refusal = documentRenderRefusal(document, chosen);
    if (refusal !== null) {
      throw new StageError("document_unsupported", refusal);
    }
    return validatedDocument(document, raw, chosen);
  }
  if (looksLikeDocument(raw)) {
    throw new StageError("manifest_invalid", "appearance document is invalid");
  }
  const manifest = validateManifest(raw, requestedVariant);
  return {
    input: manifest,
    variant: manifest.variant,
    lookId: legacyLookId(manifest),
    views: manifest.views,
    anchors: manifest.anchors,
  };
}

/**
 * Validate an input for `loadAppearance` after creation: the input names its
 * own variant — an appearance document's `look.variant` (or `body.variant` in
 * form B), or a legacy manifest's `variant` — and `options.variant` plays no
 * part. Refuses an invalid document, a document the variant cannot render
 * (`documentRenderRefusal`), and a malformed legacy manifest.
 */
function validateInputForStage(raw: unknown): ValidatedAppearance {
  const document = parseAppearanceDocument(raw);
  if (document) {
    const variant = documentVariantOf(document);
    if (variant === "") {
      throw new StageError("manifest_invalid", "appearance document look has no variant");
    }
    const refusal = documentRenderRefusal(document, variant);
    if (refusal !== null) {
      throw new StageError("document_unsupported", refusal);
    }
    return validatedDocument(document, raw, variant);
  }
  if (looksLikeDocument(raw)) {
    throw new StageError("manifest_invalid", "appearance document is invalid");
  }
  const manifest = validateManifestShape(raw);
  return {
    input: manifest,
    variant: manifest.variant.trim(),
    lookId: legacyLookId(manifest),
    views: manifest.views,
    anchors: manifest.anchors,
  };
}

async function fetchJson(url: string, fetchImpl: StageFetchLike | undefined): Promise<unknown> {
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
  try {
    return await response.json();
  } catch (cause) {
    throw new StageError("manifest_invalid", "manifest body is not valid JSON", { cause });
  }
}

async function fetchManifest(
  url: string,
  variant: string,
  fetchImpl: StageFetchLike | undefined,
): Promise<ValidatedAppearance> {
  return validateAppearanceInput(await fetchJson(url, fetchImpl), variant);
}

/** Fetch an appearance input after creation: the input names its own variant. */
async function fetchAppearance(
  url: string,
  fetchImpl: StageFetchLike | undefined,
): Promise<ValidatedAppearance> {
  return validateInputForStage(await fetchJson(url, fetchImpl));
}

/**
 * Create a stage. Async because the manifest may need fetching and the adapter's
 * `mount`/`loadAppearance` may be async.
 *
 * Accepts the legacy stage manifest or an appearance-level document. For a
 * document the adapter variant is the mounted look's (`look.variant`, or
 * `body.variant` in form B) unless `options.variant` names one; the adapter
 * receives the document itself.
 */
export async function createStage(options: CreateStageOptions): Promise<Stage> {
  const requestedVariant = options.variant?.trim() ?? "";

  // Validate the input first: an appearance document names its own variant, and
  // a refusal must happen before an adapter is created or anything is mounted.
  let initial: ValidatedAppearance | null = null;
  if (options.manifest !== undefined) {
    initial = validateAppearanceInput(options.manifest, requestedVariant);
  } else if (options.manifestUrl) {
    initial = await fetchManifest(options.manifestUrl, requestedVariant, options.fetchImpl);
  }

  const variant = initial ? initial.variant : requestedVariant;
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

  const autoZoomEnabled = options.autoZoom !== false;
  const autoZoomOptions: AutoZoomOptions =
    typeof options.autoZoom === "object" && options.autoZoom !== null
      ? options.autoZoom
      : {};
  const viewTransitionMs =
    options.reducedMotion === true
      ? 0
      : typeof options.viewTransitionMs === "number" && Number.isFinite(options.viewTransitionMs)
        ? Math.max(0, options.viewTransitionMs)
        : VIEW_TRANSITION_MS;
  const autoTransitionMs =
    typeof autoZoomOptions.transitionMs === "number" && Number.isFinite(autoZoomOptions.transitionMs)
      ? Math.max(0, autoZoomOptions.transitionMs)
      : viewTransitionMs;

  let state = options.initialState ?? createInitialState();
  let rendered = state;
  let queue: StageEvent[] = [];
  let warningCount = 0;
  let manifest: StageAppearanceInput | null = null;
  let mountedLookId: string | null = null;
  let destroyed = false;
  let running = false;
  let cancelFrame: (() => void) | null = null;
  let lastTickAt: number | null = null;

  // --- view driver (0.2.0) -------------------------------------------------
  let viewPresets: ViewPresets = resolveViewPresets();
  let viewTransition: ViewTransition | null = null;
  let adapterViewTarget: ViewPreset = cloneViewPreset(state.view.target);
  let viewActivityAt: number | null = null;
  let trackedSpeaking = state.speaking.active;
  let trackedExpressionKey = state.expression.key;

  // The current adapter and its variant. A cross-variant `loadAppearance`
  // replaces both (and after a failed swap there is no adapter until a later
  // load creates one again).
  let currentVariant = variant;
  let blinkEnabled = true;
  const emitHostEvent = (event: StageHostEvent): void => {
    if (destroyed) return;
    options.onEvent?.(event);
  };
  const reportAdapterError = (error: unknown): void => {
    if (destroyed) return;
    options.onError?.(error);
  };
  let adapter: StageAdapter | null = factory({
    target: options.canvas,
    transitionMs,
    now: clock,
    options: options.adapterOptions,
    emitEvent: emitHostEvent,
    reportError: reportAdapterError,
  });
  // The current mount target: `createStage({ canvas })` or `stage.mount(target)`.
  let mountTarget: StageMountTarget | undefined = options.canvas;

  /** Create an adapter for `nextFactory` with the stage's create options. */
  const createAdapter = (nextFactory: StageAdapterFactory): StageAdapter => {
    const created = nextFactory({
      target: mountTarget,
      transitionMs,
      now: clock,
      options: options.adapterOptions,
      emitEvent: emitHostEvent,
      reportError: reportAdapterError,
    });
    // Adapters default to blinking enabled; only a disabled switch needs to be
    // carried over to a replacement adapter.
    if (!blinkEnabled) created.setBlink?.({ enabled: false });
    return created;
  };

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

  /**
   * Mirror the adapter's effective built-in style into `snapshot().builtInStyle`
   * (0.12.1, D309). Adapters without styles report none; the host reads this
   * as the avatar's own default style.
   */
  const syncBuiltInStyle = (): void => {
    let reported: ReturnType<NonNullable<StageAdapter["getBuiltInStyle"]>> | null = null;
    try {
      reported = adapter?.getBuiltInStyle?.() ?? null;
    } catch {
      reported = null;
    }
    if (reported === state.builtInStyle) return;
    state = { ...state, builtInStyle: reported };
  };

  const zeroPoseProbe = (): PoseProbeAngles => ({
    headYaw: 0,
    headPitch: 0,
    headRoll: 0,
    hipsYaw: 0,
  });
  const poseProbeEqual = (a: PoseProbeAngles, b: PoseProbeAngles): boolean =>
    a.headYaw === b.headYaw &&
    a.headPitch === b.headPitch &&
    a.headRoll === b.headRoll &&
    a.hipsYaw === b.hipsYaw;

  /**
   * Mirror the adapter's applied pose probe into `snapshot().poseProbe`
   * (0.14.0). Adapters that ignore the probe report zeros (or nothing).
   */
  const syncPoseProbe = (): void => {
    let reported: PoseProbeAngles | null = null;
    try {
      reported = adapter?.getPoseProbe?.() ?? null;
    } catch {
      reported = null;
    }
    const next = reported ?? zeroPoseProbe();
    if (poseProbeEqual(state.poseProbe, next)) return;
    state = { ...state, poseProbe: next };
  };

  /**
   * Mirror the adapter's applied gaze into `snapshot().gaze` (0.15.0).
   * Adapters without gaze (or before a model loads) report none.
   */
  const syncGaze = (): void => {
    let reported: ReturnType<NonNullable<StageAdapter["getGaze"]>> | null = null;
    try {
      reported = adapter?.getGaze?.() ?? null;
    } catch {
      reported = null;
    }
    const next = reported ?? { kind: "none" as const, yaw: 0, pitch: 0, headShare: 0 };
    const current = state.gaze;
    if (
      current.kind === next.kind &&
      current.yaw === next.yaw &&
      current.pitch === next.pitch &&
      current.headShare === next.headShare
    ) {
      return;
    }
    state = {
      ...state,
      gaze: {
        kind: next.kind,
        yaw: next.yaw,
        pitch: next.pitch,
        headShare: next.headShare,
      },
    };
  };

  /** Mirror the adapter's life layer report into `snapshot().life` (0.15.0). */
  const syncLife = (): void => {
    let reported: ReturnType<NonNullable<StageAdapter["getLife"]>> | null = null;
    try {
      reported = adapter?.getLife?.() ?? null;
    } catch {
      reported = null;
    }
    const next = reported ?? { idle: "none" as const };
    if (state.life.idle === next.idle) return;
    state = { ...state, life: { idle: next.idle } };
  };

  /**
   * Remember a loaded appearance and re-resolve the view target against its
   * presets: a named target follows the new preset table; explicit geometry is
   * kept.
   */
  const applyLoaded = (validated: ValidatedAppearance): void => {
    // Re-seed comparison: a look whose `documentLookId` differs from the mounted
    // one is a new look (the adapter just loaded it); the mounted look id
    // follows the new input.
    manifest = validated.input;
    mountedLookId = validated.lookId;
    viewPresets = resolveViewPresets(validated.views, validated.anchors);
    const resolvedName = state.view.name;
    const nextName = resolvedName
      ? viewPresets[resolvedName]
        ? resolvedName
        : "body"
      : null;
    const nextTarget = resolvedName
      ? cloneViewPreset(
          (nextName ? viewPresets[nextName] : undefined) ?? viewPresets.body!,
        )
      : state.view.target;
    if (nextName !== state.view.name || !viewsEqual(nextTarget, state.view.target)) {
      state = reduce(state, {
        type: STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE,
        payload: {
          view: nextTarget,
          name: nextName,
          source: state.view.source,
          override: state.view.override,
          durationMs: 0,
        },
        t: clock(),
      });
      viewTransition = null;
      adapterViewTarget = cloneViewPreset(state.view.target);
      adapter?.setView(cloneViewPreset(state.view.target), { durationMs: 0 });
    }
    syncBuiltInStyle();
    syncPoseProbe();
    syncGaze();
    syncLife();
  };

  /**
   * Cross-variant (or no-adapter) load: destroy the current adapter, create the
   * input's adapter through the registry with the stage's create options, load
   * the input into it and mount it on the current mount target. A failed swap
   * leaves no adapter and nothing drawn; a later `loadAppearance` can create an
   * adapter again.
   */
  const swapAdapter = async (
    nextFactory: StageAdapterFactory,
    validated: ValidatedAppearance,
  ): Promise<void> => {
    const previous = adapter;
    adapter = null;
    if (previous) {
      try {
        previous.destroy();
      } catch {
        // teardown must never throw
      }
    }
    currentVariant = validated.variant;
    let nextAdapter: StageAdapter | null = null;
    try {
      nextAdapter = createAdapter(nextFactory);
      // Same order as a fresh stage: load, then mount on the current target.
      await nextAdapter.loadAppearance(validated.input);
      if (mountTarget !== undefined) {
        try {
          await nextAdapter.mount(mountTarget, state);
        } catch (cause) {
          throw new StageError("mount_failed", "adapter failed to mount", { cause });
        }
      }
    } catch (error) {
      if (nextAdapter) {
        try {
          nextAdapter.destroy();
        } catch {
          // teardown must never throw
        }
      }
      adapter = null;
      manifest = null;
      mountedLookId = null;
      viewPresets = resolveViewPresets();
      throw error;
    }
    adapter = nextAdapter;
  };

  const loadAppearance = async (next: StageAppearanceInput): Promise<void> => {
    if (destroyed) throw new StageError("destroyed", "stage was destroyed");
    const validated = validateInputForStage(next);
    const nextVariant = validated.variant;

    if (adapter && sameVariant(nextVariant, currentVariant)) {
      // Same variant: swap the appearance through the current adapter
      // (unchanged; the adapter receives the document itself or the legacy
      // manifest).
      await adapter.loadAppearance(validated.input);
      applyLoaded(validated);
      return;
    }

    // A different variant (or no adapter after a failed swap): look the
    // factory up before destroying anything, so an unregistered variant leaves
    // the stage as it was.
    const nextFactory = getAdapterFactory(nextVariant);
    if (!nextFactory) {
      throw new StageError(
        "adapter_not_registered",
        `no adapter registered for variant "${nextVariant}"`,
      );
    }
    await swapAdapter(nextFactory, validated);
    applyLoaded(validated);
  };

  // Initial appearance (inline wins over URL): load, then mount (fresh stage).
  if (initial) {
    await loadAppearance(initial.input);
  }

  if (options.canvas && adapter) {
    try {
      await adapter.mount(options.canvas, state);
    } catch (cause) {
      throw new StageError("mount_failed", "adapter failed to mount", { cause });
    }
    syncBuiltInStyle();
    syncGaze();
    syncLife();
  }

  /**
   * Resolve a queued `view_change` named view against the loaded manifest's
   * presets before reducing (the reducer itself only knows the built-ins).
   */
  const resolveQueuedViewEvent = (event: StageEvent): StageEvent => {
    if (event.type !== STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE) return event;
    const payload = event.payload;
    if (!payload || typeof payload.view !== "string") return event;
    const name = payload.view.trim();
    const preset = viewPresets[name];
    if (!preset) return event; // reducer warns unknown_view and holds
    return {
      ...event,
      payload: {
        ...payload,
        view: cloneViewPreset(preset),
        name: payload.name === undefined ? name : payload.name,
      },
    };
  };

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

    let lastViewDuration: number | undefined;
    if (queue.length > 0) {
      const events = queue;
      queue = [];
      let next = state;
      for (const event of events) {
        if (event.type === STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE) {
          const hint = event.payload?.durationMs;
          lastViewDuration =
            typeof hint === "number" && Number.isFinite(hint) ? Math.max(0, hint) : undefined;
          next = reduce(next, resolveQueuedViewEvent(event));
        } else if (event.type === STAGE_LOCAL_EVENT_TYPE.SET_GARMENTS) {
          const action = parseSetGarmentsPayload(event.payload);
          next = reduce(next, event);
          if (action) adapter?.setGarments?.(action);
        } else if (event.type === STAGE_LOCAL_EVENT_TYPE.SET_BLINK) {
          const action = parseSetBlinkPayload(event.payload);
          next = reduce(next, event);
          if (action) {
            blinkEnabled = action.enabled;
            adapter?.setBlink?.(action);
          }
        } else if (event.type === STAGE_LOCAL_EVENT_TYPE.SET_RENDER) {
          const action = parseSetRenderPayload(event.payload);
          next = reduce(next, event);
          if (action) adapter?.setRender?.(action);
        } else if (event.type === STAGE_LOCAL_EVENT_TYPE.SET_POSE_PROBE) {
          const action = parseSetPoseProbePayload(event.payload);
          next = reduce(next, event);
          if (action) adapter?.setPoseProbe?.(action);
        } else {
          next = reduce(next, event);
        }
      }
      state = next;
      surfaceWarnings();
    }

    // --- view target selection ---------------------------------------------
    let viewDuration = lastViewDuration ?? viewTransitionMs;
    if (autoZoomEnabled) {
      const speakingOpen = state.speaking.active && !trackedSpeaking;
      const speakingClosed = !state.speaking.active && trackedSpeaking;
      const keyChanged = state.expression.key !== trackedExpressionKey;
      const neutralKey = autoZoomOptions.neutralKey ?? NEUTRAL_EXPRESSION_KEY;
      const keyNow = state.expression.key.trim();
      const strongReaction = keyChanged && keyNow !== "" && keyNow !== neutralKey;
      if (speakingOpen || speakingClosed || strongReaction) {
        viewActivityAt = now;
      }
      const decision = selectAutoView(
        {
          speaking: state.speaking.active,
          expressionKey: state.expression.key,
          expressionChanged: keyChanged,
          lastActivityAt: viewActivityAt,
          now,
          override: state.view.override,
        },
        autoZoomOptions,
      );
      if (decision.view) {
        const preset = viewPresets[decision.view];
        if (
          preset &&
          (state.view.name !== decision.view || !viewsEqual(state.view.target, preset))
        ) {
          state = reduce(state, {
            type: STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE,
            payload: {
              view: cloneViewPreset(preset),
              name: decision.view,
              source: "auto",
              durationMs: autoTransitionMs,
            },
            t: now,
          });
          viewDuration = autoTransitionMs;
        }
      }
    }
    trackedSpeaking = state.speaking.active;
    trackedExpressionKey = state.expression.key;

    // --- view transform: tell the adapter and mirror the easing ------------
    if (!viewsEqual(state.view.target, adapterViewTarget)) {
      const durationMs = Math.max(0, viewDuration);
      try {
        adapter?.setView(cloneViewPreset(state.view.target), { durationMs });
      } catch {
        // an adapter error surfaces through update() below
      }
      adapterViewTarget = cloneViewPreset(state.view.target);
      if (durationMs <= 0 || viewsEqual(state.view.current, state.view.target)) {
        viewTransition = null;
        state = setViewCurrent(state, state.view.target);
      } else {
        viewTransition = startViewTransition(state.view.current, state.view.target, durationMs);
        const stepped = stepViewTransition(viewTransition, dt);
        viewTransition = stepped.transition;
        if (stepped.view) state = setViewCurrent(state, stepped.view);
      }
    } else if (viewTransition) {
      const stepped = stepViewTransition(viewTransition, dt);
      viewTransition = stepped.transition;
      if (stepped.view) state = setViewCurrent(state, stepped.view);
    }

    const previous = rendered;
    if (state !== previous) {
      const appearanceChanged =
        (state.appearance?.bindingId ?? null) !== (previous.appearance?.bindingId ?? null);
      const poseChanged =
        appearanceChanged ||
        state.expression.key !== previous.expression.key ||
        state.expression.intensity !== previous.expression.intensity ||
        state.stance !== previous.stance;
      if (poseChanged) {
        const reason: TransitionReason = appearanceChanged ? "appearance" : "expression";
        adapter?.transition(state, { crossfadeMs: transitionMs, reason });
      }
      options.onState?.(state, previous);
      rendered = state;
    }

    if (adapter) {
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
    }
    syncPoseProbe();
    syncGaze();
    syncLife();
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
    get variant(): string {
      return currentVariant;
    },
    get adapter(): StageAdapter | null {
      return adapter;
    },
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
      // Remember the current mount target (a cross-variant load mounts there).
      mountTarget = target;
      if (!adapter) {
        throw new StageError(
          "adapter_not_registered",
          "no adapter is loaded; load an appearance first",
        );
      }
      try {
        await adapter.mount(target, state);
      } catch (cause) {
        throw new StageError("mount_failed", "adapter failed to mount", { cause });
      }
      syncBuiltInStyle();
      syncPoseProbe();
      syncGaze();
      syncLife();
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
      const fetched = await fetchAppearance(url, options.fetchImpl);
      await loadAppearance(fetched.input);
      return fetched.input;
    },
    getManifest: () => manifest,
    getMountedLookId: () => mountedLookId,
    setView: (view, viewOptions = {}) => {
      const payload: {
        view: ViewTarget;
        source: ViewSource;
        durationMs?: number;
        override?: boolean;
      } = {
        view,
        source: viewOptions.source ?? "host",
      };
      if (viewOptions.durationMs !== undefined) payload.durationMs = viewOptions.durationMs;
      if (viewOptions.override !== undefined) payload.override = viewOptions.override;
      emit({
        type: STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE,
        payload,
        t: clock(),
      });
    },
    getViews: () => {
      const copy: ViewPresets = {};
      for (const [name, preset] of Object.entries(viewPresets)) {
        copy[name] = cloneViewPreset(preset);
      }
      return copy;
    },
    setGarments: (action) => {
      emit({
        type: STAGE_LOCAL_EVENT_TYPE.SET_GARMENTS,
        payload: action,
        t: clock(),
      });
    },
    setBlink: (action) => {
      emit({
        type: STAGE_LOCAL_EVENT_TYPE.SET_BLINK,
        payload: action,
        t: clock(),
      });
    },
    setRender: (action) => {
      emit({
        type: STAGE_LOCAL_EVENT_TYPE.SET_RENDER,
        payload: action,
        t: clock(),
      });
    },
    setPoseProbe: (action) => {
      emit({
        type: STAGE_LOCAL_EVENT_TYPE.SET_POSE_PROBE,
        payload: action,
        t: clock(),
      });
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      stop();
      const current = adapter;
      adapter = null;
      try {
        current?.destroy();
      } catch {
        // teardown must never throw
      }
      queue = [];
      viewTransition = null;
    },
  };

  if (options.autoStart === true) start();

  return stage;
}
