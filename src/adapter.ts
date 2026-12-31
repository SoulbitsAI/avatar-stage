/**
 * Adapter registry + the adapter lifecycle contract.
 *
 * One bundle, two hosts: the core never touches host APIs. A variant
 * (`sheet`, `rive`, `vrm`, …) registers a factory here; `createStage()`
 * (see `stage.ts`) instantiates it and feeds it reducer output.
 *
 * ## Composition rules an adapter MUST follow
 *
 *   - `update(state, dtMs)` applies body/stance/expression pose. It MUST NOT
 *     write a mouth/viseme channel.
 *   - `setSpeaking(viseme, amplitude)` writes the mouth. It is always invoked
 *     *after* `update()` for the same frame (viseme-compositing-last).
 *   - `transition(state, {crossfadeMs})` blends pose. `crossfadeMs === 0` means
 *     snap (reduced motion).
 *   - `loadAppearance(manifest)` swaps assets. Unknown manifest fields are
 *     preserved by the core so adapters can own their own schema version.
 */

import type { AppearanceDocument } from "./document.js";
import type {
  PoseProbeAngles,
  SetBlinkPayload,
  SetGarmentsPayload,
  SetPoseProbePayload,
  SetRenderPayload,
} from "./events.js";
import type { AvatarStageState, StageGazeState, StageLifeState } from "./reducer.js";
import type { RenderStyle } from "./render.js";
import type { StageHostEvent } from "./texture.js";
import type { Viseme } from "./viseme.js";
import type {
  ViewApplyOptions,
  ViewApplyResult,
  ViewMetrics,
  ViewPreset,
  ViewTarget,
} from "./view.js";

/** Where an adapter mounts. Desktop passes the stage element, app passes the WebView body. */
export type StageMountTarget = HTMLElement | OffscreenCanvas | HTMLCanvasElement;

/** Variant ids the plan reserves. Adapters may register further ids. */
export const STAGE_VARIANTS = ["sheet", "rive", "vrm", "stream"] as const;
export type KnownStageVariant = (typeof STAGE_VARIANTS)[number];

/**
 * One resolved asset of the engine's variant manifest.
 *
 * Mirrors `avatarManifestAssetDTO` (`management/routes_avatar.go`) — the `assets`
 * field the engine's resolved manifest (`GET /api/avatar/library/:id/manifest`)
 * actually emits. `url` is the immutable, id-addressed asset route
 * (`/api/avatar/assets/:id`); `content_sha256` is for dedupe/integrity and never
 * appears in a URL.
 */
export interface AppearanceAsset {
  /** Asset id — also the capability token inside `url`. */
  id?: string;
  /** Variant asset kind (`clip`, `still`, `poster`, `riv`, `vrm`, …). */
  kind?: string;
  /** MIME type when the engine probed one. */
  mime?: string;
  width?: number | null;
  height?: number | null;
  /** Duration in ms for timed media (`null`/absent otherwise). */
  duration_ms?: number | null;
  byte_size?: number;
  /** Content hash (dedupe/ETag/integrity), never a URL. */
  content_sha256?: string;
  /** Id-addressed asset URL. */
  url: string;
  poster_url?: string;
  thumb_url?: string;
  /** Meaning is variant-owned (`stacked: true` for the sheet stacked-alpha pass). */
  flags?: Record<string, unknown>;
  usable?: boolean;
  reject_reasons?: string[];
  warnings?: string[];
  /** Forward compatibility for fields a newer engine adds. */
  [key: string]: unknown;
}

/**
 * The appearance manifest handed to an adapter.
 *
 * The core only needs `id` (the appearance binding) and `variant`; everything
 * else is variant-owned. Unknown fields are preserved (`Record<string,
 * unknown>`), so a newer engine can ship fields an older bundle ignores.
 */
export interface AppearanceManifest {
  /** Appearance binding id (`CharacterAppearanceSync.id`). */
  id: string;
  /** Variant discriminator, e.g. `"sheet"`. */
  variant: string;
  /** Library item backing the binding. */
  library_item_id?: string;
  label?: string;
  /**
   * Expression key -> variant-native target (Rive input, VRM preset, sheet entry
   * name). Missing keys fall back to the adapter's own defaults.
   */
  expression_map?: Record<string, string>;
  /**
   * Canonical viseme -> variant-native morph/input name. Adapters with no entry
   * use their fallback (e.g. VRM's vowel approximation).
   */
  viseme_map?: Record<string, string>;
  /**
   * Resolved assets of the library item, exactly as the engine emits them (an
   * **array** — `avatarManifestDTO.assets`). Adapters index it by `id` /
   * `content_sha256` to substitute authored asset references with URLs.
   */
  assets?: AppearanceAsset[];
  /**
   * Named focus presets for the shared view contract (0.2.0): artboard point
   * to centre on (normalised 0..1 from the top-left) + magnification relative
   * to the whole-artboard fit. Absent = the defaults `body` `{[0.5,0.5], 1}` /
   * `face` `{[0.5,0.22], 2}` (see `resolveViewPresets`).
   */
  views?: Record<string, ViewPreset>;
  /**
   * Optional face/head points a rig generator may emit; used to derive the
   * default `face` view when `views` does not declare one.
   */
  anchors?: Record<string, unknown>;
  /** Forward compatibility for variant-specific fields. */
  [key: string]: unknown;
}

/** Why a transition was requested. Adapters may pick different curves per reason. */
export type TransitionReason = "expression" | "appearance" | "speaking" | "initial";

/** Transition budget handed to the adapter for one change. */
export interface TransitionOptions {
  /**
   * Crossfade budget in ms. `0` = snap to the new pose (reduced motion).
   * Defaults per host: 300 desktop, 180-220 phone, 0 reduced-motion.
   */
  crossfadeMs: number;
  reason: TransitionReason;
}

/** Options the registry passes to a factory. */
export interface AdapterCreateOptions {
  /** Mount target, when the host already has one (the stage mounts explicitly otherwise). */
  target?: StageMountTarget | undefined;
  /** Transition budget chosen at stage creation. */
  transitionMs: number;
  /** Host-clock now (ms), injected so adapters stay testable. */
  now: () => number;
  /** Variant-owned options passed through verbatim from `createStage`. */
  options?: Record<string, unknown>;
  /**
   * Host-directed stage event sink (0.8.0): adapters may report notices such
   * as `texture_quality` here; the stage forwards them to `onEvent`.
   */
  emitEvent?: (event: StageHostEvent) => void;
  /**
   * Adapter error sink (0.8.0): asynchronous adapter failures (for example
   * `texture_memory_exhausted`) are reported here; the stage forwards them to
   * `onError`.
   */
  reportError?: (error: unknown) => void;
}

/**
 * The lifecycle contract every variant implements.
 *
 * All members may be synchronous or async; `createStage` awaits the async ones.
 */
export interface StageAdapter {
  /** Variant id this adapter renders (must match the registered id). */
  readonly variant: string;

  /** Attach to a host element and render the first frame. */
  mount(target: StageMountTarget, state: AvatarStageState): void | Promise<void>;

  /**
   * Advance the pose/body by `dtMs` and apply `state`. MUST NOT write the mouth
   * channel: `setSpeaking` is called immediately after (compositing-last).
   */
  update(state: AvatarStageState, dtMs: number): void;

  /**
   * Write the mouth for this frame. Called after `update()` on every frame.
   * `viseme === null` means silence (mouth closed / neutral).
   */
  setSpeaking(viseme: Viseme | null, amplitude: number): void;

  /**
   * Swap the rendered appearance: the legacy stage manifest, or the engine's
   * appearance document itself (forms R/S/B, §10). Unknown fields must be
   * ignored.
   */
  loadAppearance(manifest: AppearanceManifest | AppearanceDocument): void | Promise<void>;

  /** Blend toward `state` over `options.crossfadeMs` (0 = snap). */
  transition(state: AvatarStageState, options: TransitionOptions): void;

  /**
   * Switch garments of the mounted form B outfit without a remount (0.5.0):
   * a loaded garment shows or hides at once, a garment not yet loaded is
   * loaded and attached, and hidden body nodes follow the garments that are on.
   * Adapters without garment switches (an outfit without garments, forms R/S)
   * ignore it.
   */
  setGarments?(action: SetGarmentsPayload): void;

  /**
   * Turn the adapter's blink scheduler on or off (0.6.0): `{ enabled: boolean }`,
   * default enabled. Disabled stops it at once and leaves the face as it is;
   * expression, visemes, stance and idle are untouched.
   */
  setBlink?(action: SetBlinkPayload): void;

  /**
   * Apply render settings to the mounted appearance without a remount (0.7.0):
   * `{ render: RenderSettings | null }`, latest wins. `null` (like `{}` or
   * absent) means the built-in look, which since 0.12.1 follows the model:
   * Anime for a model with toon materials, else Soft. Adapters without
   * rendering settings (Rive, sheet) ignore it and never throw.
   */
  setRender?(action: SetRenderPayload): void;

  /**
   * The pose probe (0.14.0, a test aid for the emulator run): additive
   * rotations in degrees on the humanoid head and hips, smoothed by the rig.
   * Adapters without a 3D rig (Rive, sheet) ignore it and never throw.
   */
  setPoseProbe?(action: SetPoseProbePayload): void;

  /**
   * The applied pose probe in degrees, for the stage's `snapshot().poseProbe`
   * (0.14.0). Adapters that ignore the probe omit it or report zeros.
   */
  getPoseProbe?(): PoseProbeAngles | null;

  /**
   * Effective built-in render style when render settings do not author
   * `style` (0.12.1, D309): `"anime"` when the loaded model has at least one
   * toon material, else `"pbr"`. Adapters that render no styles omit it. The
   * stage mirrors the reported value into `snapshot().builtInStyle`.
   */
  getBuiltInStyle?(): RenderStyle | null;

  /**
   * The applied gaze (0.15.0), for the stage's `snapshot().gaze`: the target
   * kind, the applied yaw/pitch relative to the user in degrees and the head
   * share. Adapters without gaze omit it.
   */
  getGaze?(): StageGazeState | null;

  /**
   * The life-layer report (0.15.0), for the stage's `snapshot().life`: the
   * idle mode. Adapters without a life layer omit it or report `"none"`.
   */
  getLife?(): StageLifeState | null;

  /**
   * Apply the view transform (0.2.0): a named manifest view (`"face"`,
   * `"body"`, any declared `views` key) or explicit geometry, eased over
   * `options.durationMs` (0/omitted = snap). Every adapter implements this so
   * hosts share one contract; an adapter that cannot transform reports
   * `{ok: false, code: "unsupported", reason}` instead of throwing.
   */
  setView(view: ViewTarget, options: ViewApplyOptions): ViewApplyResult;

  /**
   * Optional: fitted geometry for gesture math (`clip`-space viewport and
   * scale-1 whole-artboard box). Hosts use it to map touch deltas to artboard
   * coordinates; adapters that omit it get the stage-box approximation.
   */
  getViewMetrics?(): ViewMetrics | null;

  /** Release GPU/media/decoder resources. Must be safe to call twice. */
  destroy(): void;
}

/** Factory signature registered per variant. */
export type StageAdapterFactory = (options: AdapterCreateOptions) => StageAdapter;

/** Thrown when a variant is registered twice without `override`. */
export class DuplicateAdapterError extends Error {
  constructor(variant: string) {
    super(`an adapter is already registered for variant "${variant}"`);
    this.name = "DuplicateAdapterError";
  }
}

const registry = new Map<string, StageAdapterFactory>();

/** Options for `registerAdapter`. */
export interface RegisterAdapterOptions {
  /** Replace an existing registration (hot reload / test isolation). */
  override?: boolean;
}

/**
 * Register a variant factory. Throws `DuplicateAdapterError` unless `override`
 * is set, so a typo cannot silently replace the shipped adapter.
 */
export function registerAdapter(
  variant: string,
  factory: StageAdapterFactory,
  options: RegisterAdapterOptions = {},
): void {
  const key = normalizeVariant(variant);
  if (registry.has(key) && options.override !== true) {
    throw new DuplicateAdapterError(key);
  }
  registry.set(key, factory);
}

/** Remove a registration (returns whether one existed). */
export function unregisterAdapter(variant: string): boolean {
  return registry.delete(normalizeVariant(variant));
}

/** Look up a factory. */
export function getAdapterFactory(variant: string): StageAdapterFactory | undefined {
  return registry.get(normalizeVariant(variant));
}

/** Is a variant registered? */
export function hasAdapter(variant: string): boolean {
  return registry.has(normalizeVariant(variant));
}

/** All registered variant ids (insertion order). */
export function listAdapterVariants(): string[] {
  return [...registry.keys()];
}

/** Test-only: drop every registration. */
export function resetAdapterRegistry(): void {
  registry.clear();
}

function normalizeVariant(variant: string): string {
  return variant.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Transition (crossfade) budgets — shared with phase 2-3
// ---------------------------------------------------------------------------

/**
 * The R4-adopted crossfade budgets. The host picks one at stage creation and
 * passes it as `transitionMs`; the core never guesses the device class.
 */
export const TRANSITION_BUDGETS = {
  /** Desktop (Wails webview). */
  desktop: 300,
  /** Phone (RN WebView). R4 allows 180-220 ms; 200 is the midpoint. */
  phone: 200,
  /** `prefers-reduced-motion` — snap. */
  reducedMotion: 0,
} as const;

/** The ranges the plan pins, for hosts that tune inside them. */
export const TRANSITION_BUDGET_RANGE = {
  desktop: { min: 300, max: 300 },
  phone: { min: 180, max: 220 },
  reducedMotion: { min: 0, max: 0 },
} as const;

/** Host class shorthand accepted by `resolveTransitionMs`. */
export type TransitionBudgetName = keyof typeof TRANSITION_BUDGETS;

/**
 * Resolve a host class (or an explicit number) to a crossfade budget.
 * An explicit number wins; it is clamped to >= 0 and rounded.
 */
export function resolveTransitionMs(
  budget: TransitionBudgetName | number,
  options: { reducedMotion?: boolean } = {},
): number {
  if (options.reducedMotion) return TRANSITION_BUDGETS.reducedMotion;
  if (typeof budget === "number") {
    if (!Number.isFinite(budget) || budget <= 0) return 0;
    return Math.round(budget);
  }
  return TRANSITION_BUDGETS[budget];
}
