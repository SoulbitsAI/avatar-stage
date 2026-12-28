/**
 * `@soulbitsai/avatar-stage/adapters/rive` — the Rive 2D-puppet `StageAdapter`.
 *
 * Importing the entry point registers the `rive` variant with the core
 * (`registerAdapter("rive", …)`); like the sheet entry it is a separate bundle
 * so hosts that never render Rive never download the runtime.
 *
 * ## Dependency shape
 *
 * `@rive-app/canvas-advanced` is a **peer dependency**, never bundled. The
 * adapter reaches it through `loadRiveRuntime()`'s dynamic `import()` inside
 * `mount()` — a host that only ships the sheet/VRM variants never evaluates the
 * runtime — and is written against the structural interfaces in `runtime.ts`
 * (`RiveRuntimeLike`), which tests substitute with a recording fake.
 *
 * ## Transition semantics (summary open question #2 — the Rive answer)
 *
 * **The state machine owns timing.** The adapter applies an expression/stance
 * change as a state-machine input immediately and lets Rive's own blend trees
 * and transitions decide how the pose gets there. There is no adapter-side
 * crossfade, so the stage's `crossfadeMs` is *reported* but not imposed:
 * `getDiagnostics().budget === "state-machine"` (and `RIVE_TRANSITION_BUDGET`).
 * `transition()` therefore reconciles inputs and returns; a manifest author
 * who wants a slow blend authors it in Rive, not in a host constant.
 *
 * ## Per-frame order (viseme-compositing-last)
 *
 *   `update(state, dt)`        expression + stance inputs, activity triggers,
 *                              advance + draw the artboard
 *   `setSpeaking(viseme, amp)` viseme input (or `sil`), written last — the mouth
 *                              wins over the expression pose
 *
 * The adapter never writes a mouth input from `update()`, and `setSpeaking()`
 * never touches the expression/stance inputs.
 *
 * ## Fallbacks (never fatal when the data is merely incomplete)
 *
 *   - unknown expression key  -> the `neutral` mapping, then `defaultState`
 *     (decision #4's one-step rule), then a debug-logged no-op;
 *   - unknown stance key      -> the stance is cleared (no neutral stance);
 *   - absent viseme mapping   -> debug-logged no-op;
 *   - absent activity trigger -> debug-logged no-op;
 *   - missing artboard/SM name at runtime -> the file's first artboard / first
 *     state machine + a debug log (the import gate records the same gap);
 *   - missing mapping input on the state machine -> debug-logged no-op.
 *
 * Hard failures (peer runtime missing, `.riv` fetch/decode failure, a file with
 * no artboard, a renderer error) throw `RiveAdapterError`; from `mount()` the
 * stage turns that into `StageError("mount_failed")` and the host shows its
 * poster/fallback. `destroy()` frees the renderer, state machine, artboard and
 * file reference; it never calls the runtime-wide `cleanup()` (the runtime is
 * shared with any other Rive stage in the same WebView).
 */

import {
  DuplicateAdapterError,
  registerAdapter,
  type AdapterCreateOptions,
  type AppearanceManifest,
  type RegisterAdapterOptions,
  type StageAdapter,
  type StageMountTarget,
  type TransitionOptions,
} from "../../adapter.js";
import { BlinkScheduler } from "../../blink.js";
import {
  parseSetBlinkPayload,
  type SetBlinkPayload,
  type SetRenderPayload,
} from "../../events.js";
import type { AvatarStageState } from "../../reducer.js";
import type { Viseme } from "../../viseme.js";
import {
  RIVE_VARIANT,
  parseRiveManifest,
  resolveExpressionMapping,
  resolveStanceMapping,
  type RiveInputMapping,
  type RiveManifest,
  type RiveManifestIssue,
  type RiveMappingResolution,
} from "./manifest.js";
import {
  VIEW_BODY_NAME,
  VIEW_DEFAULTS,
  VIEW_SCALE_LIMITS,
  clampViewPreset,
  cloneViewPreset,
  fitContentSize,
  resolveViewPresets,
  resolveViewTarget,
  startViewTransition,
  stepViewTransition,
  viewFitKind,
  viewFrameForAlign,
  viewsEqual,
  type ViewApplyOptions,
  type ViewApplyResult,
  type ViewMetrics,
  type ViewPreset,
  type ViewPresets,
  type ViewTarget,
  type ViewTransition,
} from "../../view.js";
import {
  RiveRuntimeLoadError,
  loadRiveRuntime,
  type RiveAabb,
  type RiveArtboardLike,
  type RiveFileLike,
  type RiveInputLike,
  type RiveRendererLike,
  type RiveRuntimeLike,
  type RiveRuntimeLoader,
  type RiveStateMachineInstanceLike,
  type RiveValueInputLike,
} from "./runtime.js";

/** The adapter-specific transition budget (the state machine owns timing). */
export const RIVE_TRANSITION_BUDGET = "state-machine" as const;
export type RiveTransitionBudget = typeof RIVE_TRANSITION_BUDGET;

/** Error codes `RiveAdapter` raises. */
export type RiveAdapterErrorCode =
  | "runtime_unavailable"
  | "bytes_unavailable"
  | "bytes_fetch_failed"
  | "file_load_failed"
  | "artboard_missing"
  | "mount_failed"
  | "render_failed"
  | "destroyed";

/** Typed adapter error (the stage surfaces `mount()` failures as `mount_failed`). */
export class RiveAdapterError extends Error {
  readonly code: RiveAdapterErrorCode;

  constructor(code: RiveAdapterErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions | undefined);
    this.name = "RiveAdapterError";
    this.code = code;
  }
}

/** Minimal fetch shape for `.riv` bytes (injected; mirrors the stage's). */
export interface RiveBytesResponse {
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Injected bytes fetch. */
export type RiveBytesFetch = (url: string) => Promise<RiveBytesResponse>;

/** Debug sink. */
export type RiveLog = (message: string, detail?: unknown) => void;

/** Variant-owned options hosts pass through `createStage({adapterOptions})`. */
export interface RiveAdapterOptions {
  /** Override the lazy peer-runtime loader (tests, or a host that preloads it). */
  runtimeLoader?: RiveRuntimeLoader;
  /** `locateFile` forwarded to the default loader (`rive.wasm` URL resolution). */
  locateFile?: (file: string) => string;
  /** Hand the WASM bytes to the default loader directly (RN WebView path). */
  wasmBinary?: ArrayBuffer;
  /** Fetch for the `.riv` bytes. Defaults to `globalThis.fetch`. */
  fetchBytes?: RiveBytesFetch;
  /** Document used to create a canvas when the target is a container element. */
  document?: Document | null;
  /** Device pixel ratio for a canvas created under a container (default 1). */
  devicePixelRatio?: number;
  /** `Fit` enum member name (default `contain`). */
  fit?: string;
  /** `Alignment` enum member name (default `center`). */
  alignment?: string;
  /** Debug sink. Defaults to `console.debug` when available, else silence. */
  log?: RiveLog;
  /** Uniform random source in `[0, 1]` for the blink scheduler (default `Math.random`). */
  blinkRandom?: () => number;
}

/** Adapter lifecycle status reported by `getDiagnostics()`. */
export type RiveAdapterStatus =
  | "idle"
  | "loading"
  | "ready"
  | "degraded"
  | "no-source"
  | "failed"
  | "destroyed";

/** Diagnostics for tests and host debug panels. */
export interface RiveAdapterDiagnostics {
  status: RiveAdapterStatus;
  mounted: boolean;
  destroyed: boolean;
  /** Adapter-specific transition budget (`state-machine`). */
  budget: RiveTransitionBudget;
  /** The stage's crossfade budget, reported but not imposed. */
  transitionMs: number;
  manifestId: string | null;
  artboardName: string | null;
  stateMachineName: string | null;
  inputCount: number;
  /** Last resolved expression key (`null` when nothing matched). */
  expressionKey: string | null;
  stanceKey: string | null;
  /** Last viseme written (`sil` for silence). */
  viseme: Viseme | null;
  /** Expression mappings that stepped to neutral/default. */
  fallbacks: number;
  expressionWrites: number;
  stanceWrites: number;
  visemeWrites: number;
  triggerFires: number;
  renderFrames: number;
  /** Current eased view geometry, target and active preset name (0.2.0). */
  view: { current: ViewPreset; target: ViewPreset; name: string | null };
  /** How many `setView` calls were accepted since construction. */
  viewSets: number;
  issues: RiveManifestIssue[];
}

/** An installed artboard/state-machine/renderer triple. */
interface RiveSession {
  file: RiveFileLike;
  artboard: RiveArtboardLike;
  stateMachine: RiveStateMachineInstanceLike | null;
  renderer: RiveRendererLike;
  inputs: Map<string, RiveInputLike>;
  artboardName: string;
  stateMachineName: string | null;
  degraded: boolean;
}

type RiveInputKind = "bool" | "number" | "trigger";

function defaultLog(): RiveLog {
  const consoleLike = (globalThis as { console?: Console }).console;
  if (consoleLike && typeof consoleLike.debug === "function") {
    return (message: string, detail?: unknown) => consoleLike.debug(message, detail);
  }
  return () => {};
}

function clamp01(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}


function isCanvasLike(target: unknown): boolean {
  return (
    typeof target === "object" &&
    target !== null &&
    typeof (target as { getContext?: unknown }).getContext === "function"
  );
}

function asRiveAdapterError(error: unknown, fallback: RiveAdapterErrorCode): RiveAdapterError {
  if (error instanceof RiveAdapterError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new RiveAdapterError(fallback, message, { cause: error });
}

/** Read the option bag the stage passes through (`Record<string, unknown>`). */
function readRiveOptions(raw: Record<string, unknown> | undefined): RiveAdapterOptions {
  if (!raw) return {};
  const options: RiveAdapterOptions = {};
  const runtimeLoader = raw.runtimeLoader;
  if (typeof runtimeLoader === "function") {
    options.runtimeLoader = runtimeLoader as RiveRuntimeLoader;
  }
  const locateFile = raw.locateFile;
  if (typeof locateFile === "function") {
    options.locateFile = locateFile as (file: string) => string;
  }
  if (raw.wasmBinary instanceof ArrayBuffer) options.wasmBinary = raw.wasmBinary;
  const fetchBytes = raw.fetchBytes;
  if (typeof fetchBytes === "function") options.fetchBytes = fetchBytes as RiveBytesFetch;
  const doc = raw.document;
  if (doc === null || (doc && typeof doc === "object")) options.document = doc as Document | null;
  const dpr = raw.devicePixelRatio;
  if (typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0) options.devicePixelRatio = dpr;
  if (typeof raw.fit === "string" && raw.fit.trim() !== "") options.fit = raw.fit.trim();
  if (typeof raw.alignment === "string" && raw.alignment.trim() !== "") {
    options.alignment = raw.alignment.trim();
  }
  const log = raw.log;
  if (typeof log === "function") options.log = log as RiveLog;
  const blinkRandom = raw.blinkRandom;
  if (typeof blinkRandom === "function") options.blinkRandom = blinkRandom as () => number;
  return options;
}

/** The `rive` adapter. Exported so tests can construct it without the registry. */
export class RiveAdapter implements StageAdapter {
  readonly variant = RIVE_VARIANT;

  private readonly log: RiveLog;
  private readonly runtimeLoader: RiveRuntimeLoader;
  private readonly fetchBytes: RiveBytesFetch | null;
  private readonly documentRef: Document | null;
  private readonly devicePixelRatio: number;
  private readonly fitName: string;
  private readonly alignmentName: string;
  private readonly transitionMs: number;
  private readonly blinkScheduler: BlinkScheduler;

  private manifest: RiveManifest | null = null;
  private runtime: RiveRuntimeLike | null = null;
  private runtimePromise: Promise<RiveRuntimeLike> | null = null;
  private session: RiveSession | null = null;
  private canvas: unknown = null;
  /** The canvas this adapter created under a container (removed on destroy). */
  private ownedCanvas: { remove?: () => void } | null = null;
  private state: AvatarStageState | null = null;
  private bytes: Uint8Array | null = null;
  private bytesPromise: Promise<Uint8Array> | null = null;

  private status: RiveAdapterStatus = "idle";
  private mounted = false;
  private destroyed = false;
  private loadToken = 0;

  private appliedExpression: RiveInputMapping | null = null;
  private appliedStance: RiveInputMapping | null = null;
  private appliedViseme: RiveInputMapping | null = null;
  private expressionSignature: string | null = null;
  private stanceSignature: string | null = null;
  private visemeSignature: string | null = null;
  private expressionKey: string | null = null;
  private stanceKey: string | null = null;
  private lastViseme: Viseme | null = null;
  private viewPresets: ViewPresets = resolveViewPresets();
  private viewCurrent: ViewPreset = cloneViewPreset(VIEW_DEFAULTS.body);
  private viewTarget: ViewPreset = cloneViewPreset(VIEW_DEFAULTS.body);
  private viewName: string | null = VIEW_BODY_NAME;
  private viewTransition: ViewTransition | null = null;
  private viewSets = 0;
  private lastAmplitude = 0;
  private lastSpeaking = false;
  private lastListening = false;
  private lastThinking = false;
  private readonly logged = new Set<string>();

  private fallbacks = 0;
  private expressionWrites = 0;
  private stanceWrites = 0;
  private visemeWrites = 0;
  private triggerFires = 0;
  private renderFrames = 0;

  constructor(createOptions: AdapterCreateOptions, options: RiveAdapterOptions = {}) {
    this.log = options.log ?? defaultLog();
    this.transitionMs = createOptions.transitionMs;
    this.runtimeLoader =
      options.runtimeLoader ??
      (() =>
        loadRiveRuntime({
          ...(options.locateFile ? { locateFile: options.locateFile } : {}),
          ...(options.wasmBinary ? { wasmBinary: options.wasmBinary } : {}),
        }));
    this.fetchBytes = options.fetchBytes ?? defaultBytesFetch();
    this.documentRef =
      options.document ?? (typeof document === "undefined" ? null : (document as Document));
    this.devicePixelRatio = options.devicePixelRatio ?? 1;
    this.fitName = options.fit ?? "contain";
    this.alignmentName = options.alignment ?? "center";
    this.blinkScheduler = new BlinkScheduler({ random: options.blinkRandom });
  }

  // -------------------------------------------------------------------------
  // StageAdapter
  // -------------------------------------------------------------------------

  async mount(target: StageMountTarget, state: AvatarStageState): Promise<void> {
    this.assertAlive();
    this.state = state;
    try {
      this.canvas = this.resolveCanvas(target);
      this.mounted = true;
      await this.prepareSession();
    } catch (error) {
      throw asRiveAdapterError(error, "mount_failed");
    }
    this.trackActivity(state);
  }

  update(state: AvatarStageState, dtMs: number): void {
    if (this.destroyed) return;
    this.state = state;
    this.applyStateInputs(state);
    this.fireActivityTriggers(state);
    this.advanceBlink(dtMs);
    this.advanceView(dtMs);
    if (!this.session) return;
    this.renderFrame(Math.max(0, dtMs) / 1000);
  }

  /**
   * Blink switch (0.6.0): turns the shared blink scheduler on or off. Off stops
   * the scheduler at once and leaves the face as it is; expression, visemes,
   * stance and idle are untouched.
   */
  setBlink(action: SetBlinkPayload): void {
    if (this.destroyed) return;
    const parsed = parseSetBlinkPayload(action);
    if (!parsed) return;
    this.blinkScheduler.setEnabled(parsed.enabled);
  }

  /**
   * Render settings (0.7.0) belong to the VRM renderer; a Rive look ignores
   * `render` and answers `setRender` without an error.
   */
  setRender(_action: SetRenderPayload): void {
    // no-op for the 2D rig
  }

  /**
   * The mouth channel. Writes the mapped viseme input (or `sil`) — always after
   * `update()` in the stage's frame order, which is what makes the mouth win.
   * `null` viseme maps to the canonical `sil` entry when the manifest declares
   * one, else it releases the previous viseme input.
   */
  setSpeaking(viseme: Viseme | null, amplitude: number): void {
    if (this.destroyed) return;
    const next = viseme;
    const level = clamp01(amplitude);
    const silence: Viseme = "sil";
    const key: Viseme = next ?? silence;
    const changedViseme = key !== this.lastViseme;
    const changedLevel = Math.abs(level - this.lastAmplitude) >= 0.001;
    if (!changedViseme && !changedLevel) return;

    const manifest = this.manifest;
    const mapping = manifest?.visemes.get(key) ?? null;
    if (!this.session) {
      this.lastViseme = key;
      this.lastAmplitude = level;
      return;
    }
    if (!mapping) {
      if (changedViseme && next !== null) {
        this.logOnce(`rive: viseme "${key}" has no mapping; no-op`);
      }
      if (changedViseme && this.appliedViseme) {
        this.releaseMapping(this.appliedViseme, null);
        this.appliedViseme = null;
      }
    } else {
      const signature = `${mapping.input}\u0000${String(mapping.value)}\u0000${level.toFixed(3)}`;
      if (signature !== this.visemeSignature) {
        if (this.appliedViseme && this.appliedViseme.input !== mapping.input) {
          this.releaseMapping(this.appliedViseme, mapping);
        }
        this.writeVisemeMapping(mapping, level, changedViseme);
        this.appliedViseme = mapping;
        this.visemeSignature = signature;
      }
    }
    this.lastViseme = key;
    this.lastAmplitude = level;
  }

  async loadAppearance(manifest: AppearanceManifest): Promise<void> {
    if (this.destroyed) return;
    const parsed = parseRiveManifest(manifest);
    this.manifest = parsed;
    this.viewPresets = parsed.views;
    for (const issue of parsed.issues) {
      this.log(`rive: ${issue.severity} (${issue.code}): ${issue.message}`);
    }
    this.resetApplied();
    this.bytes = null;
    this.bytesPromise = null;
    this.expressionKey = null;
    this.stanceKey = null;

    // A named view follows the new manifest's preset table; explicit
    // geometry stays as requested. Snaps on appearance swap (the stage sends
    // the authoritative target right after loading anyway).
    if (this.viewName) {
      const resolved = resolveViewTarget(this.viewPresets, this.viewName);
      if (resolved) {
        this.viewTarget = resolved;
        this.viewCurrent = cloneViewPreset(resolved);
        this.viewTransition = null;
      }
    }

    const source = parsed.source;
    if (!source) {
      this.status = "no-source";
      this.freeSession();
      return;
    }

    const token = ++this.loadToken;
    this.bytesPromise = this.startBytesLoad(source.url);
    if (!this.mounted || !this.runtime) return;
    await this.rebuild(token);
  }

  transition(state: AvatarStageState, _options: TransitionOptions): void {
    if (this.destroyed) return;
    // The state machine owns timing: apply inputs now and let Rive blend.
    // `_options.crossfadeMs` is intentionally unused (budget: state-machine).
    this.state = state;
    this.applyStateInputs(state);
    this.fireActivityTriggers(state);
  }

  /**
   * The view transform (0.2.0). A named view resolves against the manifest
   * `views` (defaults `body`/`face` when undeclared); explicit geometry is
   * clamped to scale `[1, 4]` and centre `[0, 1]`. The transform is applied
   * inside the alignment step (`viewFrameForAlign` + the runtime's own
   * `renderer.align`), so the fit math stays the runtime's. Transitions ease
   * out over `durationMs`, advanced by `update()`'s `dtMs`. An identical
   * in-flight target is not restarted.
   */
  setView(view: ViewTarget, options: ViewApplyOptions = {}): ViewApplyResult {
    if (this.destroyed) {
      return { ok: false, code: "destroyed", reason: "rive adapter was destroyed" };
    }
    let target: ViewPreset | null;
    let name: string | null;
    if (typeof view === "string") {
      const trimmed = view.trim();
      target = resolveViewTarget(this.viewPresets, trimmed);
      if (!target) {
        return { ok: false, code: "unknown_view", reason: `unknown view "${trimmed}"` };
      }
      name = trimmed;
    } else {
      const parsed = resolveViewTarget({}, view);
      if (!parsed) {
        return {
          ok: false,
          code: "invalid_view",
          reason: "view needs center:[x,y] and scale > 0",
        };
      }
      target = clampViewPreset(parsed, { maxScale: VIEW_SCALE_LIMITS.max });
      name = null;
    }
    const durationMs =
      typeof options.durationMs === "number" && Number.isFinite(options.durationMs)
        ? Math.max(0, options.durationMs)
        : 0;
    const sameTarget =
      this.viewTransition !== null && viewsEqual(this.viewTarget, target);
    this.viewName = name;
    this.viewTarget = cloneViewPreset(target);
    this.viewSets += 1;
    if (sameTarget) {
      // Same target already in flight: keep easing (never restart/jump).
      return { ok: true, view: cloneViewPreset(target), applied: true };
    }
    if (durationMs <= 0 || viewsEqual(this.viewCurrent, target)) {
      this.viewCurrent = cloneViewPreset(target);
      this.viewTransition = null;
    } else {
      this.viewTransition = startViewTransition(this.viewCurrent, target, durationMs);
    }
    return { ok: true, view: cloneViewPreset(target), applied: true };
  }

  /** Fitted geometry for gesture math (CSS px; uses the configured DPR). */
  getViewMetrics(): ViewMetrics | null {
    if (this.destroyed || !this.session) return null;
    const artboard = this.session.artboard;
    const bounds = artboard.bounds ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    const frame = this.canvasFrame(artboard);
    const dpr = this.devicePixelRatio > 0 ? this.devicePixelRatio : 1;
    const viewportWidth = (frame.maxX - frame.minX) / dpr;
    const viewportHeight = (frame.maxY - frame.minY) / dpr;
    const contentWidth = Math.max(0, bounds.maxX - bounds.minX);
    const contentHeight = Math.max(0, bounds.maxY - bounds.minY);
    if (!(viewportWidth > 0) || !(viewportHeight > 0) || !(contentWidth > 0) || !(contentHeight > 0)) {
      return null;
    }
    const fit = viewFitKind(this.fitName);
    const content = fitContentSize(
      { width: viewportWidth, height: viewportHeight },
      { width: contentWidth, height: contentHeight },
      fit,
    );
    return {
      viewport: { width: viewportWidth, height: viewportHeight },
      content,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.status = "destroyed";
    this.freeSession();
    if (this.ownedCanvas) {
      safe(() => this.ownedCanvas?.remove?.());
      this.ownedCanvas = null;
    }
    this.runtime = null;
    this.runtimePromise = null;
    this.canvas = null;
    this.bytes = null;
    this.bytesPromise = null;
    this.manifest = null;
    this.state = null;
    this.mounted = false;
    this.resetApplied();
  }

  // -------------------------------------------------------------------------
  // diagnostics
  // -------------------------------------------------------------------------

  getDiagnostics(): RiveAdapterDiagnostics {
    return {
      status: this.status,
      mounted: this.mounted,
      destroyed: this.destroyed,
      budget: RIVE_TRANSITION_BUDGET,
      transitionMs: this.transitionMs,
      manifestId: this.manifest?.id ?? null,
      artboardName: this.session?.artboardName ?? null,
      stateMachineName: this.session?.stateMachineName ?? null,
      inputCount: this.session?.inputs.size ?? 0,
      expressionKey: this.expressionKey,
      stanceKey: this.stanceKey,
      viseme: this.lastViseme,
      fallbacks: this.fallbacks,
      expressionWrites: this.expressionWrites,
      stanceWrites: this.stanceWrites,
      visemeWrites: this.visemeWrites,
      triggerFires: this.triggerFires,
      renderFrames: this.renderFrames,
      view: {
        current: cloneViewPreset(this.viewCurrent),
        target: cloneViewPreset(this.viewTarget),
        name: this.viewName,
      },
      viewSets: this.viewSets,
      issues: this.manifest ? [...this.manifest.issues] : [],
    };
  }

  // -------------------------------------------------------------------------
  // session lifecycle
  // -------------------------------------------------------------------------

  private async prepareSession(): Promise<void> {
    if (!this.manifest) return;
    if (!this.manifest.source) {
      this.status = "no-source";
      return;
    }
    await this.rebuild(this.loadToken);
  }

  private async ensureRuntime(): Promise<RiveRuntimeLike> {
    if (this.runtime) return this.runtime;
    if (!this.runtimePromise) {
      this.runtimePromise = this.runtimeLoader().then((runtime) => {
        this.runtime = runtime;
        return runtime;
      });
    }
    try {
      return await this.runtimePromise;
    } catch (error) {
      this.status = "failed";
      if (error instanceof RiveRuntimeLoadError) {
        throw new RiveAdapterError("runtime_unavailable", error.message, { cause: error });
      }
      throw asRiveAdapterError(error, "runtime_unavailable");
    }
  }

  private async ensureBytes(): Promise<Uint8Array | null> {
    if (this.bytes) return this.bytes;
    if (this.bytesPromise) {
      const bytes = await this.bytesPromise;
      this.bytes = bytes;
      return bytes;
    }
    const source = this.manifest?.source;
    if (!source) return null;
    const bytes = await this.readBytes(source.url);
    this.bytes = bytes;
    return bytes;
  }

  private startBytesLoad(url: string): Promise<Uint8Array> {
    const promise = this.readBytes(url);
    // A stored promise's rejection is surfaced when awaited (`mount`/`rebuild`);
    // this handler only keeps a never-mounted stage from raising it unhandled.
    promise.catch(() => {});
    return promise;
  }

  private async readBytes(url: string): Promise<Uint8Array> {
    const fetchFn = this.fetchBytes;
    if (!fetchFn) {
      throw new RiveAdapterError(
        "bytes_unavailable",
        "no fetch implementation for the .riv bytes; inject `fetchBytes`",
      );
    }
    let response: RiveBytesResponse;
    try {
      response = await fetchFn(url);
    } catch (cause) {
      throw new RiveAdapterError("bytes_fetch_failed", `failed to fetch the .riv: ${url}`, {
        cause,
      });
    }
    if (!response || response.ok !== true) {
      throw new RiveAdapterError(
        "bytes_fetch_failed",
        `the .riv request failed with status ${response?.status ?? "unknown"}`,
      );
    }
    try {
      const buffer = await response.arrayBuffer();
      return new Uint8Array(buffer);
    } catch (cause) {
      throw new RiveAdapterError("bytes_fetch_failed", "the .riv body is not readable", { cause });
    }
  }

  private async rebuild(token: number): Promise<void> {
    const runtime = await this.ensureRuntime();
    if (this.destroyed || token !== this.loadToken) return;
    const bytes = await this.ensureBytes();
    if (this.destroyed || token !== this.loadToken) return;
    if (!bytes) {
      this.status = "no-source";
      this.freeSession();
      return;
    }
    if (!this.canvas) {
      throw new RiveAdapterError("mount_failed", "the adapter has no canvas to render on");
    }

    this.status = "loading";
    let file: RiveFileLike;
    try {
      file = await runtime.load(bytes);
    } catch (cause) {
      // A failed swap keeps the previous appearance on screen: report it as
      // degraded, while a first-time load has nothing to fall back to.
      this.status = this.session ? "degraded" : "failed";
      throw new RiveAdapterError("file_load_failed", "the .riv file failed to load", { cause });
    }
    if (this.destroyed || token !== this.loadToken) {
      safe(() => file.unref());
      return;
    }

    const manifest = this.manifest;
    let degraded = false;

    let artboard: RiveArtboardLike | null = null;
    if (manifest?.artboard) {
      const expected = manifest.artboard;
      const candidate = safeCall<RiveArtboardLike | null>(
        () => file.artboardByName(expected),
        null,
      );
      // A lookup by name can hand back an unusable pointer; confirm the name
      // before trusting it, else fall through to the file's first artboard.
      if (candidate && safeCall(() => candidate.name, "") === expected) artboard = candidate;
      if (!artboard) {
        degraded = true;
        this.log(`rive: artboard "${expected}" not found; using the first artboard`);
      }
    }
    if (!artboard && safeCall(() => file.artboardCount(), 0) > 0) {
      artboard = safeCall<RiveArtboardLike | null>(() => file.artboardByIndex(0), null);
      if (manifest?.artboard) degraded = true;
    }
    if (!artboard) {
      safe(() => file.unref());
      this.status = "failed";
      throw new RiveAdapterError("artboard_missing", "the .riv file has no artboard");
    }

    let stateMachineRef: unknown = null;
    if (manifest?.stateMachine) {
      const expected = manifest.stateMachine;
      const candidate = safeCall(() => artboard!.stateMachineByName(expected), null);
      if (candidate && safeCall(() => (candidate as { name?: string }).name ?? "", "") === expected) {
        stateMachineRef = candidate;
      }
      if (!stateMachineRef) {
        degraded = true;
        this.log(`rive: state machine "${expected}" not found; using the first state machine`);
      }
    }
    if (!stateMachineRef && safeCall(() => artboard.stateMachineCount(), 0) > 0) {
      stateMachineRef = safeCall(() => artboard.stateMachineByIndex(0), null);
    }

    let stateMachine: RiveStateMachineInstanceLike | null = null;
    if (stateMachineRef) {
      stateMachine = safeCall<RiveStateMachineInstanceLike | null>(
        () => new runtime.StateMachineInstance(stateMachineRef, artboard as RiveArtboardLike),
        null,
      );
    }
    if (!stateMachine) {
      degraded = true;
      this.log("rive: no state machine to drive; expression/viseme inputs are no-ops");
    }

    const inputs = new Map<string, RiveInputLike>();
    if (stateMachine) {
      const count = safeCall(() => stateMachine!.inputCount(), 0);
      for (let index = 0; index < count; index += 1) {
        const input = safeCall(() => stateMachine!.input(index), null);
        if (input && typeof input.name === "string" && input.name !== "") {
          inputs.set(input.name, input);
        }
      }
    }

    let renderer: RiveRendererLike;
    try {
      renderer = runtime.makeRenderer(this.canvas);
    } catch (cause) {
      safe(() => stateMachine?.delete());
      safe(() => artboard?.delete());
      safe(() => file.unref());
      this.status = this.session ? "degraded" : "failed";
      throw new RiveAdapterError("render_failed", "the Rive renderer failed to initialize", {
        cause,
      });
    }

    this.freeSession();
    this.session = {
      file,
      artboard,
      stateMachine,
      renderer,
      inputs,
      artboardName: safeCall(() => artboard!.name, manifest?.artboard ?? ""),
      stateMachineName: stateMachine ? (stateMachine.name ?? null) : null,
      degraded,
    };
    this.status = degraded ? "degraded" : "ready";
    this.resetApplied();

    if (this.state) {
      this.applyStateInputs(this.state);
      this.trackActivity(this.state);
    }
    this.renderFrame(0);
  }

  private freeSession(): void {
    const session = this.session;
    if (!session) return;
    this.session = null;
    safe(() => session.renderer.delete());
    safe(() => session.stateMachine?.delete());
    safe(() => session.artboard.delete());
    safe(() => session.file.unref());
  }

  // -------------------------------------------------------------------------
  // inputs
  // -------------------------------------------------------------------------

  private applyStateInputs(state: AvatarStageState): void {
    const manifest = this.manifest;
    if (!manifest) return;

    const requested =
      state.expression.key.trim() === "" ? manifest.defaultState : state.expression.key.trim();
    const resolved = resolveExpressionMapping(manifest, requested);
    // The requested key is part of the signature: an unknown key that resolves
    // to neutral is still a *change* worth applying (and reporting), while a
    // repeated identical request stays a no-op.
    const signature = signatureOf(resolved, requested);
    if (signature !== this.expressionSignature) {
      this.applyExpressionMapping(resolved);
      this.expressionSignature = signature;
      this.expressionKey = resolved.key;
    }

    const stance = resolveStanceMapping(manifest, state.stance);
    const stanceSignature = signatureOf(stance, stance.requested);
    if (stanceSignature !== this.stanceSignature) {
      this.applyStanceMapping(stance);
      this.stanceSignature = stanceSignature;
      this.stanceKey = stance.key;
    }
  }

  private applyExpressionMapping(resolved: RiveMappingResolution): void {
    if (!resolved.mapping) {
      if (this.appliedExpression) {
        this.releaseMapping(this.appliedExpression, null);
        this.appliedExpression = null;
      }
      this.fallbacks += 1;
      this.logOnce(
        `rive: expression key "${resolved.requested}" has no mapping; no-op (no neutral/default)`,
      );
      return;
    }
    if (resolved.fallback) {
      this.fallbacks += 1;
      this.logOnce(
        `rive: expression key "${resolved.requested}" -> "${resolved.key}" (${resolved.reason})`,
      );
    } else if (resolved.reason === "namespace") {
      this.logOnce(`rive: resolved plugin-namespaced key "${resolved.requested}" -> "${resolved.key}"`);
    }
    if (this.appliedExpression) this.releaseMapping(this.appliedExpression, resolved.mapping);
    this.writeMapping(resolved.mapping);
    this.appliedExpression = resolved.mapping;
  }

  private applyStanceMapping(resolved: RiveMappingResolution): void {
    if (!resolved.mapping) {
      if (this.appliedStance) {
        this.releaseMapping(this.appliedStance, null);
        this.appliedStance = null;
      }
      if (resolved.requested !== "") {
        this.logOnce(`rive: stance key "${resolved.requested}" has no mapping; cleared`);
      }
      return;
    }
    if (this.appliedStance) this.releaseMapping(this.appliedStance, resolved.mapping);
    this.writeMapping(resolved.mapping, "stance");
    this.appliedStance = resolved.mapping;
  }

  /**
   * Write one expression/stance mapping. Booleans are written on every applied
   * change (a *re-set*, so a state machine that keys on an input edge sees the
   * write even when the value repeats), numbers get their value, triggers fire.
   */
  private writeMapping(mapping: RiveInputMapping, channel: "expression" | "stance" = "expression"): void {
    const input = this.session?.inputs.get(mapping.input);
    if (!input) {
      this.logOnce(`rive: input "${mapping.input}" is not on the state machine; no-op`);
      return;
    }
    const kind = this.inputKind(input);
    if (kind === "trigger") {
      if (fireTriggerInput(input)) this.triggerFires += 1;
      return;
    }
    if (kind === "bool") {
      const value = typeof mapping.value === "boolean" ? mapping.value : mapping.value !== 0;
      writeInputValue(input, "bool", value);
    } else {
      writeInputValue(input, "number", typeof mapping.value === "number" ? mapping.value : 1);
    }
    if (channel === "expression") this.expressionWrites += 1;
    else this.stanceWrites += 1;
  }

  private writeVisemeMapping(
    mapping: RiveInputMapping,
    amplitude: number,
    changedViseme: boolean,
  ): void {
    const input = this.session?.inputs.get(mapping.input);
    if (!input) {
      this.logOnce(`rive: input "${mapping.input}" is not on the state machine; no-op`);
      return;
    }
    const kind = this.inputKind(input);
    if (kind === "trigger") {
      if (changedViseme && fireTriggerInput(input)) {
        this.triggerFires += 1;
      }
      return;
    }
    if (kind === "bool") {
      const declared = typeof mapping.value === "boolean" ? mapping.value : true;
      writeInputValue(input, "bool", declared && amplitude > 0);
    } else {
      const scale = typeof mapping.value === "number" ? mapping.value : 1;
      writeInputValue(input, "number", clamp01(amplitude * scale));
    }
    this.visemeWrites += 1;
  }

  /** Reset a mapping's inputs (boolean -> false, number -> 0, trigger untouched). */
  private releaseMapping(mapping: RiveInputMapping, next: RiveInputMapping | null): void {
    if (next && next.input === mapping.input) return;
    const input = this.session?.inputs.get(mapping.input);
    if (!input) return;
    const kind = this.inputKind(input);
    if (kind === "bool") writeInputValue(input, "bool", false);
    else if (kind === "number") writeInputValue(input, "number", 0);
  }

  private inputKind(input: RiveInputLike): RiveInputKind {
    const types = this.runtime?.SMIInput;
    // Only a complete `SMIInput` enum identifies the kind by number. On the
    // pinned 2.54.0 the export exists but carries no constants
    // (`SMIInput.bool === undefined`), so a type comparison against it matches
    // nothing and would fall through to the (absent) flat `value`.
    if (
      types &&
      typeof types.bool === "number" &&
      typeof types.number === "number" &&
      typeof types.trigger === "number"
    ) {
      if (input.type === types.trigger) return "trigger";
      if (input.type === types.number) return "number";
      if (input.type === types.bool) return "bool";
    }
    // The specialization pointers are the runtime's own answer: `asBool()`
    // returns a value holder for boolean inputs and `null` otherwise (same for
    // `asNumber()`).
    const boolPointer =
      typeof input.asBool === "function" ? safeCall<RiveValueInputLike | null>(() => input.asBool!(), null) : null;
    if (boolPointer) return "bool";
    const numberPointer =
      typeof input.asNumber === "function"
        ? safeCall<RiveValueInputLike | null>(() => input.asNumber!(), null)
        : null;
    if (numberPointer) return "number";
    // Flat-value hosts / older shapes.
    if (typeof input.value === "boolean") return "bool";
    if (typeof input.value === "number") return "number";
    return "trigger";
  }

  private fireActivityTriggers(state: AvatarStageState): void {
    const triggers = this.manifest?.triggers;
    if (!triggers || !this.session) {
      // Nothing to drive yet: adopt the current flags as the baseline so a
      // rebuild never fires a "speech started" trigger for speech already live.
      this.trackActivity(state);
      return;
    }
    const edges: Array<{ name: string | null; label: string; now: boolean; before: boolean }> = [
      { name: triggers.speaking, label: "speaking", now: state.speaking.active, before: this.lastSpeaking },
      { name: triggers.listening, label: "listening", now: state.listening, before: this.lastListening },
      { name: triggers.thinking, label: "thinking", now: state.thinking, before: this.lastThinking },
    ];
    for (const edge of edges) {
      if (edge.now !== edge.before) this.applyActivityTrigger(edge.name, edge.label, edge.now);
    }
    this.trackActivity(state);
  }

  private applyActivityTrigger(name: string | null, label: string, active: boolean): void {
    if (!name) {
      // Absent mapping = documented no-op with one debug line per trigger.
      this.logOnce(`rive: no \`${label}\` trigger declared; no-op`);
      return;
    }
    const input = this.session?.inputs.get(name);
    if (!input) {
      this.logOnce(`rive: trigger input "${name}" is not on the state machine; no-op`);
      return;
    }
    const kind = this.inputKind(input);
    if (kind === "trigger") {
      if (active && fireTriggerInput(input)) {
        this.triggerFires += 1;
      }
      return;
    }
    if (kind === "bool") input.value = active;
    else input.value = active ? 1 : 0;
  }

  private trackActivity(state: AvatarStageState): void {
    this.lastSpeaking = state.speaking.active;
    this.lastListening = state.listening;
    this.lastThinking = state.thinking;
  }

  /**
   * The rig's blink trigger input (0.6.0): `triggers.blink` when the manifest
   * declares one, else a trigger input literally named `blink` on the mounted
   * state machine. A rig without that trigger returns null and gets nothing
   * from the stage scheduler.
   */
  private blinkTriggerInput(): RiveInputLike | null {
    const session = this.session;
    if (!session) return null;
    const declared = this.manifest?.blinkTrigger ?? null;
    const name = declared !== null && declared.trim() !== "" ? declared : "blink";
    const input = session.inputs.get(name);
    if (!input) return null;
    return this.inputKind(input) === "trigger" ? input : null;
  }

  /** Advance the shared blink scheduler and fire the rig trigger on each blink. */
  private advanceBlink(dtMs: number): void {
    if (this.destroyed) return;
    const input = this.blinkTriggerInput();
    if (!input) return;
    const doc = this.documentRef as
      | (Document & { visibilityState?: string })
      | null;
    const hidden = doc?.hidden === true || doc?.visibilityState === "hidden";
    const tick = this.blinkScheduler.update(dtMs, { hidden });
    if (tick.trigger && fireTriggerInput(input)) this.triggerFires += 1;
  }

  // -------------------------------------------------------------------------
  // rendering
  // -------------------------------------------------------------------------

  private advanceView(dtMs: number): void {
    if (!this.viewTransition) return;
    const stepped = stepViewTransition(this.viewTransition, dtMs);
    this.viewTransition = stepped.transition;
    if (stepped.view) {
      this.viewCurrent = stepped.view;
    }
  }

  private renderFrame(dtSeconds: number): void {
    const session = this.session;
    if (!session) return;
    const runtime = this.runtime;
    const { renderer, artboard, stateMachine } = session;
    const fit = runtime?.Fit?.[this.fitName] ?? runtime?.Fit?.contain ?? 0;
    const alignment =
      runtime?.Alignment?.[this.alignmentName] ?? runtime?.Alignment?.center ?? {};
    const frame = this.canvasFrame(artboard);
    const bounds = artboard.bounds ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    // The view transform is a transform of the align *frame*: the runtime's
    // own contain/cover/fill math still runs untouched inside `align()`.
    const viewFrame = viewFrameForAlign(
      frame,
      bounds,
      this.viewCurrent,
      viewFitKind(this.fitName),
    );
    try {
      if (typeof renderer.beginFrame === "function") renderer.beginFrame(true);
      else renderer.clear?.();
      renderer.save();
      renderer.align(fit, alignment, viewFrame, artboard.bounds);
      stateMachine?.advance(dtSeconds);
      artboard.advance(dtSeconds);
      artboard.draw(renderer);
      renderer.restore();
      renderer.flush?.();
      runtime?.resolveAnimationFrame?.();
      this.renderFrames += 1;
    } catch (cause) {
      this.status = "failed";
      throw new RiveAdapterError("render_failed", "a Rive frame failed to render", { cause });
    }
  }

  private canvasFrame(artboard: RiveArtboardLike): RiveAabb {
    const canvas = this.canvas as { width?: number; height?: number } | null;
    const bounds = artboard.bounds ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    const fallbackWidth = Math.max(1, bounds.maxX - bounds.minX);
    const fallbackHeight = Math.max(1, bounds.maxY - bounds.minY);
    const width =
      typeof canvas?.width === "number" && canvas.width > 0 ? canvas.width : fallbackWidth;
    const height =
      typeof canvas?.height === "number" && canvas.height > 0 ? canvas.height : fallbackHeight;
    return { minX: 0, minY: 0, maxX: width, maxY: height };
  }

  // -------------------------------------------------------------------------
  // mount helpers
  // -------------------------------------------------------------------------

  private resolveCanvas(target: StageMountTarget): unknown {
    if (isCanvasLike(target)) return target;
    const doc = this.documentRef;
    if (!doc || typeof doc.createElement !== "function") {
      throw new RiveAdapterError(
        "mount_failed",
        "Rive needs a canvas; pass an HTMLCanvasElement or mount into an element",
      );
    }
    const canvas = doc.createElement("canvas");
    const element = target as HTMLElement;
    const width = typeof element.clientWidth === "number" ? element.clientWidth : 0;
    const height = typeof element.clientHeight === "number" ? element.clientHeight : 0;
    if (width > 0) canvas.width = Math.max(1, Math.floor(width * this.devicePixelRatio));
    if (height > 0) canvas.height = Math.max(1, Math.floor(height * this.devicePixelRatio));
    if (typeof element.appendChild === "function") element.appendChild(canvas);
    this.ownedCanvas = canvas;
    return canvas;
  }

  private resetApplied(): void {
    this.appliedExpression = null;
    this.appliedStance = null;
    this.appliedViseme = null;
    this.expressionSignature = null;
    this.stanceSignature = null;
    this.visemeSignature = null;
    // Force the next `setSpeaking` to write the mouth even with identical input:
    // a rebuilt artboard starts from its authored defaults, not our last frame.
    this.lastViseme = null;
    this.lastAmplitude = 0;
  }

  private logOnce(message: string): void {
    if (this.logged.has(message)) return;
    this.logged.add(message);
    this.log(message);
  }

  private assertAlive(): void {
    if (this.destroyed) throw new RiveAdapterError("destroyed", "rive adapter was destroyed");
  }
}

// ---------------------------------------------------------------------------
// module helpers
// ---------------------------------------------------------------------------

function signatureOf(resolved: RiveMappingResolution, requested: string): string {
  const mapping = resolved.mapping
    ? `${resolved.key}\u0000${resolved.mapping.input}\u0000${String(resolved.mapping.value)}`
    : "<none>";
  return `${requested}\u0000${mapping}`;
}

function safe(action: () => unknown): void {
  try {
    action();
  } catch {
    // Teardown must never throw: the wasm object may already be gone.
  }
}

function safeCall<T>(action: () => T, fallback: T): T {
  try {
    return action();
  } catch {
    return fallback;
  }
}

/**
 * Fire a trigger input through whichever surface the runtime actually exposes.
 *
 * `@rive-app/canvas-advanced@2.54.0` documents `SMIInput#fire()` but does not
 * implement it — its prototype is `{type, name, asBool, asNumber, asTrigger}`
 * — so `input.fire()` is a silent no-op (and a `TypeError` outside `safe()`).
 * The trigger pointer returned by `asTrigger()` is the object carrying `fire()`.
 *
 * Resolution order: the `asTrigger()` pointer when it has `fire()`, else a
 * direct `fire()` (structural fakes, future runtimes). Returns whether a fire
 * actually happened, so diagnostics never count a no-op as a trigger fire.
 *
 * Exported for the real-runtime regression test; not part of the package API.
 */
export function fireTriggerInput(input: RiveInputLike): boolean {
  const pointer =
    typeof input.asTrigger === "function" ? safeCall<RiveInputLike | null>(() => input.asTrigger!(), null) : null;
  const target = pointer && typeof pointer.fire === "function" ? pointer : input;
  if (typeof target.fire !== "function") return false;
  return safeCall(() => {
    target.fire!();
    return true;
  }, false);
}

/**
 * Write a boolean or number state-machine input and report whether a write ran.
 *
 * `@rive-app/canvas-advanced@2.54.0` keeps the value on the specialization
 * pointer returned by `asBool()` / `asNumber()`; the base `SMIInput` has no
 * `value` property, so a direct `input.value = x` creates a phantom own
 * property that never reaches the state machine (the input-type enum is also
 * empty on that build — see `RiveAdapter.inputKind`). Write through the
 * pointer when the runtime exposes one and fall back to a flat `value` for
 * hosts/fakes that carry it directly.
 */
export function writeInputValue(
  input: RiveInputLike,
  kind: "bool" | "number",
  value: boolean | number,
): boolean {
  const toPointer = kind === "bool" ? input.asBool : input.asNumber;
  const pointer =
    typeof toPointer === "function"
      ? safeCall<RiveValueInputLike | null>(() => toPointer.call(input), null)
      : null;
  if (pointer) {
    return safeCall(() => {
      pointer.value = value;
      return true;
    }, false);
  }
  // A runtime that implements the specialization but returned null says this
  // input is not of that kind: do not fall back to a phantom flat property.
  if (typeof toPointer === "function" && pointer === null) return false;
  return safeCall(() => {
    input.value = value;
    return true;
  }, false);
}

function defaultBytesFetch(): RiveBytesFetch | null {
  const fetchFn = (globalThis as { fetch?: RiveBytesFetch }).fetch;
  if (typeof fetchFn !== "function") return null;
  return (url) => fetchFn(url);
}

/** Factory registered with the core (`StageAdapterFactory`). */
export function createRiveAdapter(createOptions: AdapterCreateOptions): RiveAdapter {
  return new RiveAdapter(createOptions, readRiveOptions(createOptions.options));
}

/**
 * Register (or re-register) the `rive` variant. The import side effect below
 * registers once; hosts/tests that reset the registry can call this explicitly.
 */
export function registerRiveAdapter(options: RegisterAdapterOptions = {}): void {
  try {
    registerAdapter(RIVE_VARIANT, createRiveAdapter, options);
  } catch (error) {
    if (error instanceof DuplicateAdapterError && options.override !== true) {
      // Already registered by the module side effect: that is the intended state.
      return;
    }
    throw error;
  }
}
