/**
 * The shared **view contract**: zoom/pan focus presets, the view transform
 * math every adapter implements, the pure auto-zoom selector and the
 * gesture helpers used by hosts (WebView stage).
 *
 * Framework-agnostic and side-effect-free: no DOM, no host APIs, no clock.
 * Every adapter (Rive today; sheet explicitly `unsupported`; a 3D/VRM adapter
 * later) implements `StageAdapter.setView(target, {durationMs})` against the
 * same types, and every host can compute the same view geometry from the same
 * helpers.
 *
 * ## Coordinates
 *
 * `center` is a point in **normalised artboard coordinates**: `[0, 0]` is the
 * artboard's top-left corner, `[1, 1]` its bottom-right corner, `[0.5, 0.5]`
 * its centre. `scale` is magnification relative to the whole-artboard fit
 * (`1` = the entire artboard visible, i.e. the pre-0.2.0 rendering; `2` =
 * 2x). The stage viewport is always what the view is centred in.
 *
 * ## Manifest grammar (`views`)
 *
 * ```json
 * {
 *   "views": {
 *     "body": { "center": [0.5, 0.5], "scale": 1.0 },
 *     "face": { "center": [0.5, 0.17], "scale": 2.4 }
 *   }
 * }
 * ```
 *
 * A manifest without `views` gets the defaults below (`body` = the identity
 * view, `face` = upper-centre at 2x) so a 0.1.3-era manifest renders exactly as
 * before at rest. When a manifest carries `anchors` with a face/head point and
 * no explicit `face` view, the face preset is derived from that anchor.
 */

// ---------------------------------------------------------------------------
// types
// ---------------------------------------------------------------------------

/** A focus preset: artboard point to centre on + magnification. */
export interface ViewPreset {
  /** Artboard point to centre, normalised 0..1 from the top-left. */
  center: [number, number];
  /** Magnification relative to the whole-artboard fit (1 = full artboard). */
  scale: number;
}

/** A named preset (`"face"`) or an explicit geometry. */
export type ViewTarget = string | ViewPreset;

/** Who last selected the view. */
export type ViewSource = "default" | "auto" | "gesture" | "host";

/** The view half of `AvatarStageState`. */
export interface StageViewState {
  /** Eased view currently presented (equals `target` at rest). */
  current: ViewPreset;
  /** View the selector/host/gesture last asked for. */
  target: ViewPreset;
  /** Named preset the target came from (`null` for explicit geometry). */
  name: string | null;
  /** What selected the target. */
  source: ViewSource;
  /** True while a user gesture override holds (cleared by the next speaking or strong-expression event). */
  override: boolean;
}

/** Named view presets resolved from a manifest (always includes body + face). */
export type ViewPresets = Record<string, ViewPreset>;

/** View transition result an adapter returns from `setView`. */
export type ViewApplyResult =
  | { ok: true; view: ViewPreset; applied: boolean }
  | { ok: false; code: ViewApplyErrorCode; reason: string };

export type ViewApplyErrorCode =
  | "unsupported"
  | "unknown_view"
  | "invalid_view"
  | "destroyed";

/** Options for `StageAdapter.setView`. `durationMs` 0 (or omitted) = snap. */
export interface ViewApplyOptions {
  /** Easing duration in ms. `0` = snap (gestures, reduced motion). */
  durationMs?: number;
}

/** Fitted geometry for gesture math (CSS px in the gesture target's space). */
export interface ViewMetrics {
  /** Stage viewport size. */
  viewport: { width: number; height: number };
  /** Whole-artboard contain-fit box size inside the viewport (scale 1). */
  content: { width: number; height: number };
}

/** Axis-aligned box (mirrors Rive's `AABB`). */
export interface ViewBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type ViewFitKind = "contain" | "cover" | "fill";

// ---------------------------------------------------------------------------
// defaults + limits
// ---------------------------------------------------------------------------

/** Default presets when a rig declares none (owner decision 2026-12-15). */
export const VIEW_DEFAULTS: Readonly<Record<"body" | "face", ViewPreset>> = {
  body: { center: [0.5, 0.5], scale: 1 },
  face: { center: [0.5, 0.22], scale: 2 },
};

/** Interactive scale limits: never zoom out past the whole artboard, max 4x. */
export const VIEW_SCALE_LIMITS = { min: 1, max: 4 } as const;

/** Default ease duration for automatic/host transitions (owner: ≈0.5 s). */
export const VIEW_TRANSITION_MS = 500;

/** Default hold after activity before returning to the body view (owner: ≈1.2 s). */
export const VIEW_HOLD_MS = 1200;

export const VIEW_BODY_NAME = "body";
export const VIEW_FACE_NAME = "face";

// ---------------------------------------------------------------------------
// presets / parsing
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Copy a preset so callers can never mutate shared defaults. */
export function cloneViewPreset(view: ViewPreset): ViewPreset {
  return { center: [view.center[0], view.center[1]], scale: view.scale };
}

/**
 * Clamp a preset: scale into `[1, maxScale]` (default 4), each centre
 * coordinate into `[0, 1]` (the centre stays inside the artboard).
 */
export function clampViewPreset(
  view: ViewPreset,
  options: { maxScale?: number } = {},
): ViewPreset {
  const maxScale =
    typeof options.maxScale === "number" && Number.isFinite(options.maxScale) && options.maxScale >= 1
      ? options.maxScale
      : VIEW_SCALE_LIMITS.max;
  return {
    center: [clamp(view.center[0], 0, 1), clamp(view.center[1], 0, 1)],
    scale: clamp(view.scale, VIEW_SCALE_LIMITS.min, maxScale),
  };
}

/**
 * Tolerant parse of one authored preset. Returns `null` for junk; valid values
 * are normalised (centre clamped into the artboard, scale at least 1).
 */
export function parseViewPreset(raw: unknown): ViewPreset | null {
  if (!isRecord(raw)) return null;
  const center = raw.center;
  if (!Array.isArray(center) || center.length < 2) return null;
  const x = center[0];
  const y = center[1];
  const scale = raw.scale;
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof scale !== "number" ||
    !Number.isFinite(scale) ||
    scale <= 0
  ) {
    return null;
  }
  return {
    center: [clamp(x, 0, 1), clamp(y, 0, 1)],
    scale: Math.max(VIEW_SCALE_LIMITS.min, scale),
  };
}

/** One structured note from parsing the manifest `views` object. */
export interface ViewPresetIssue {
  /** Offending view name (empty when the whole `views` value is malformed). */
  name: string;
  message: string;
}

/** Result of parsing an authored `views` object. */
export interface ViewPresetParseResult {
  /** Declared presets that parsed cleanly (no defaults filled in). */
  declared: ViewPresets;
  issues: ViewPresetIssue[];
}

/** Parse the authored `views` object, tolerating junk (`views` not an object, bad entries). */
export function parseViewPresets(raw: unknown): ViewPresetParseResult {
  const declared: ViewPresets = {};
  const issues: ViewPresetIssue[] = [];
  if (raw === undefined || raw === null) return { declared, issues };
  if (!isRecord(raw)) {
    issues.push({ name: "", message: "views is not an object; ignored" });
    return { declared, issues };
  }
  for (const [key, value] of Object.entries(raw)) {
    const name = key.trim();
    if (name === "") continue;
    const preset = parseViewPreset(value);
    if (!preset) {
      issues.push({
        name,
        message: `views.${name} needs center:[x,y] and scale > 0; ignored`,
      });
      continue;
    }
    declared[name] = preset;
  }
  return { declared, issues };
}

/**
 * Derive a face preset from a manifest anchor when no explicit `face` view is
 * declared. Accepts `anchors.face` / `anchors.head` as `[x, y]` or
 * `{center:[x,y], scale?}` / `{x, y, scale?}` — the anchor shapes a rig
 * generator may emit; anything else is ignored.
 */
function facePresetFromAnchors(anchors: unknown): ViewPreset | null {
  if (!isRecord(anchors)) return null;
  for (const key of [VIEW_FACE_NAME, "head"]) {
    const raw = anchors[key];
    if (raw === undefined || raw === null) continue;
    let preset: ViewPreset | null = null;
    if (Array.isArray(raw) && raw.length >= 2) {
      preset = parseViewPreset({
        center: raw,
        scale: VIEW_DEFAULTS.face.scale,
      });
    } else if (isRecord(raw)) {
      const center = Array.isArray(raw.center) ? raw.center : [raw.x, raw.y];
      preset = parseViewPreset({
        center,
        scale: raw.scale ?? VIEW_DEFAULTS.face.scale,
      });
    }
    if (preset) return preset;
  }
  return null;
}

/**
 * Resolve the complete preset table for a manifest: the defaults (`body`,
 * `face`, the latter derived from `anchors` when available), overlaid with
 * every declared `views` entry. Never throws; malformed entries are skipped.
 *
 * Backwards compatibility: a manifest with no `views` returns exactly the
 * documented defaults (`body` = identity, `face` = `{[0.5,0.22], 2}` unless an
 * anchor derives it), so 0.1.3-era manifests parse and render unchanged.
 */
export function resolveViewPresets(rawViews?: unknown, anchors?: unknown): ViewPresets {
  const { declared } = parseViewPresets(rawViews);
  const presets: ViewPresets = {
    [VIEW_BODY_NAME]: cloneViewPreset(VIEW_DEFAULTS.body),
    [VIEW_FACE_NAME]: facePresetFromAnchors(anchors) ?? cloneViewPreset(VIEW_DEFAULTS.face),
  };
  for (const [name, preset] of Object.entries(declared)) {
    presets[name] = cloneViewPreset(preset);
  }
  return presets;
}

/** Resolve a named or explicit target against a preset table (null when unknown/invalid). */
export function resolveViewTarget(
  presets: Readonly<Record<string, ViewPreset>>,
  target: ViewTarget,
): ViewPreset | null {
  if (typeof target === "string") {
    const named = presets[target];
    return named ? cloneViewPreset(named) : null;
  }
  const parsed = parseViewPreset(target);
  return parsed ? clampViewPreset(parsed) : null;
}

/** Geometry equality (small epsilon for eased floats). */
export function viewsEqual(a: ViewPreset, b: ViewPreset, epsilon = 1e-6): boolean {
  return (
    Math.abs(a.center[0] - b.center[0]) <= epsilon &&
    Math.abs(a.center[1] - b.center[1]) <= epsilon &&
    Math.abs(a.scale - b.scale) <= epsilon
  );
}

export function viewPresetsEqual(a: ViewPreset, b: ViewPreset, epsilon = 1e-6): boolean {
  return viewsEqual(a, b, epsilon);
}

// ---------------------------------------------------------------------------
// easing + transitions
// ---------------------------------------------------------------------------

/** Cubic ease-in-out on `[0,1]` (smooth start/end, halfway at 0.5). */
export function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/** Linear interpolation of two presets at raw progress `t` (no easing applied). */
export function lerpViewPreset(from: ViewPreset, to: ViewPreset, t: number): ViewPreset {
  const k = clamp(t, 0, 1);
  return {
    center: [
      from.center[0] + (to.center[0] - from.center[0]) * k,
      from.center[1] + (to.center[1] - from.center[1]) * k,
    ],
    scale: from.scale + (to.scale - from.scale) * k,
  };
}

/** One in-flight view transition (pure data; advanced by dt, never by wall clock). */
export interface ViewTransition {
  from: ViewPreset;
  to: ViewPreset;
  durationMs: number;
  elapsedMs: number;
}

/** Start a transition. `durationMs <= 0` still returns a done transition (sample snaps). */
export function startViewTransition(
  from: ViewPreset,
  to: ViewPreset,
  durationMs: number,
): ViewTransition {
  return {
    from: cloneViewPreset(from),
    to: cloneViewPreset(to),
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
    elapsedMs: 0,
  };
}

/** Raw progress `0..1`. */
export function viewTransitionProgress(transition: ViewTransition): number {
  if (transition.durationMs <= 0) return 1;
  return clamp(transition.elapsedMs / transition.durationMs, 0, 1);
}

/** Eased view at the transition's current elapsed time. */
export function sampleViewTransition(transition: ViewTransition): ViewPreset {
  const progress = viewTransitionProgress(transition);
  if (progress >= 1) return cloneViewPreset(transition.to);
  return lerpViewPreset(transition.from, transition.to, easeInOutCubic(progress));
}

/** Advance a transition by `dtMs`. `transition === null` means "at rest". */
export function stepViewTransition(
  transition: ViewTransition | null,
  dtMs: number,
): { transition: ViewTransition | null; view: ViewPreset | null; done: boolean } {
  if (!transition) return { transition: null, view: null, done: true };
  const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
  const elapsedMs = Math.min(transition.durationMs, transition.elapsedMs + dt);
  const next: ViewTransition = { ...transition, elapsedMs };
  const done = transition.durationMs <= 0 || elapsedMs >= transition.durationMs;
  return {
    transition: done ? null : next,
    view: done ? cloneViewPreset(next.to) : sampleViewTransition(next),
    done,
  };
}

// ---------------------------------------------------------------------------
// auto-zoom selector (pure)
// ---------------------------------------------------------------------------

/** Tuning knobs for the auto-zoom selector. */
export interface AutoZoomOptions {
  /** Hold the face view this long after the last activity (ms). Default 1200. */
  holdMs?: number;
  /** Transition duration hint (ms) for auto changes. Default 500. */
  transitionMs?: number;
  /** View shown while speaking/reacting. Default `"face"`. */
  faceView?: string;
  /** View shown when idle. Default `"body"`. */
  bodyView?: string;
  /** Expression key that is never a strong reaction. Default `"neutral"`. */
  neutralKey?: string;
}

/** Inputs to `selectAutoView` — all derived from stage state + host clock. */
export interface AutoZoomInput {
  /** `state.speaking.active`. */
  speaking: boolean;
  /** `state.expression.key`. */
  expressionKey: string;
  /** True when the expression key changed since the previous evaluation. */
  expressionChanged: boolean;
  /**
   * Host-clock ms of the last activity: speaking start/stop or a strong
   * (non-neutral) expression change. `null` = nothing has happened yet.
   */
  lastActivityAt: number | null;
  /** Host-clock ms now. */
  now: number;
  /** True while a user gesture override is active (`state.view.override`). */
  override: boolean;
}

export type AutoZoomReason = "override" | "speaking" | "reaction" | "hold" | "idle";

export interface AutoZoomDecision {
  /** Target view name; `null` = keep the current (user) view — override holds. */
  view: string | null;
  reason: AutoZoomReason;
  /** True while the face view should be held (speaking, reaction or hold window). */
  active: boolean;
  /** Remaining hold ms (`0` when not holding or while speaking). */
  remainingHoldMs: number;
}

/**
 * Pure auto-zoom selector. Truth table (evaluated top to bottom):
 *
 *   | speaking | override | strong reaction | within hold | view   | reason    |
 *   |----------|----------|-----------------|-------------|--------|-----------|
 *   | any      | true     | any             | any         | null   | override  |
 *   | true     | false    | any             | any         | face   | speaking  |
 *   | false    | false    | yes             | any         | face   | reaction  |
 *   | false    | false    | no              | yes         | face   | hold      |
 *   | false    | false    | no              | no          | body   | idle      |
 *
 * A "strong reaction" is `expressionChanged && expressionKey !== neutralKey`
 * (a non-neutral key arriving). A user gesture override (`override: true`)
 * wins until the reducer clears it on the next speaking or strong-expression
 * event. The selector never triggers by itself: callers compare `view` with
 * the current target and only transition when it actually changes (so an
 * in-flight transition is never restarted by repeated evaluations).
 */
export function selectAutoView(
  input: AutoZoomInput,
  options: AutoZoomOptions = {},
): AutoZoomDecision {
  const holdMs = options.holdMs ?? VIEW_HOLD_MS;
  const faceView = options.faceView ?? VIEW_FACE_NAME;
  const bodyView = options.bodyView ?? VIEW_BODY_NAME;
  const neutralKey = options.neutralKey ?? "neutral";

  if (input.override) {
    return { view: null, reason: "override", active: false, remainingHoldMs: 0 };
  }
  if (input.speaking) {
    return { view: faceView, reason: "speaking", active: true, remainingHoldMs: holdMs };
  }
  const key = input.expressionKey.trim();
  const strong =
    input.expressionChanged && key !== "" && key !== neutralKey;
  if (strong) {
    return { view: faceView, reason: "reaction", active: true, remainingHoldMs: holdMs };
  }
  if (input.lastActivityAt !== null && Number.isFinite(input.lastActivityAt)) {
    const elapsed = input.now - input.lastActivityAt;
    if (elapsed >= 0 && elapsed < holdMs) {
      return {
        view: faceView,
        reason: "hold",
        active: true,
        remainingHoldMs: holdMs - elapsed,
      };
    }
  }
  return { view: bodyView, reason: "idle", active: false, remainingHoldMs: 0 };
}

// ---------------------------------------------------------------------------
// view transform math (shared by every adapter)
// ---------------------------------------------------------------------------

/** Classify a fit enum/option name into the three cases the view math handles. */
export function viewFitKind(fitName: string | null | undefined): ViewFitKind {
  const name = (fitName ?? "").trim().toLowerCase();
  if (name === "cover") return "cover";
  if (name === "fill" || name === "layout") return "fill";
  return "contain";
}

function fitScales(
  frameWidth: number,
  frameHeight: number,
  contentWidth: number,
  contentHeight: number,
  fit: ViewFitKind,
): { sx: number; sy: number } {
  const cw = Math.max(contentWidth, 1e-9);
  const ch = Math.max(contentHeight, 1e-9);
  const fw = Math.max(frameWidth, 1e-9);
  const fh = Math.max(frameHeight, 1e-9);
  if (fit === "fill") return { sx: fw / cw, sy: fh / ch };
  const s = fit === "cover" ? Math.max(fw / cw, fh / ch) : Math.min(fw / cw, fh / ch);
  return { sx: s, sy: s };
}

/**
 * Compute the **frame** to hand to Rive's `renderer.align(fit, alignment,
 * frame, content)` so the view is applied inside the existing alignment step
 * with the runtime's own fit math left intact.
 *
 * Derivation (alignment assumed centred — the adapter default):
 * `align` maps a normalised artboard point `p` to
 * `frame.min + fitOffset + s0 * p * contentSize`, and a renderer viewing the
 * whole transform wants `D(p) = viewportCenter + scale * fittedContent * (p - view.center)`.
 * Scaling the frame box by `scale` and shifting its centre so the focus point
 * lands on the frame centre produces exactly that mapping.
 *
 * At the identity view (`center [0.5, 0.5]`, `scale 1`) the returned frame is
 * the input frame exactly, so a pre-0.2.0 manifest renders unchanged.
 */
export function viewFrameForAlign(
  frame: ViewBox,
  content: ViewBox,
  view: ViewPreset,
  fit: ViewFitKind = "contain",
): ViewBox {
  const frameWidth = frame.maxX - frame.minX;
  const frameHeight = frame.maxY - frame.minY;
  const contentWidth = content.maxX - content.minX;
  const contentHeight = content.maxY - content.minY;
  if (
    !(frameWidth > 0) ||
    !(frameHeight > 0) ||
    !(contentWidth > 0) ||
    !(contentHeight > 0)
  ) {
    return { minX: frame.minX, minY: frame.minY, maxX: frame.maxX, maxY: frame.maxY };
  }
  const scale = Number.isFinite(view.scale) && view.scale > 0 ? view.scale : 1;
  const cx = Number.isFinite(view.center[0]) ? clamp(view.center[0], 0, 1) : 0.5;
  const cy = Number.isFinite(view.center[1]) ? clamp(view.center[1], 0, 1) : 0.5;
  const { sx, sy } = fitScales(
    frameWidth,
    frameHeight,
    contentWidth,
    contentHeight,
    fit,
  );
  // Aligned whole-artboard box at scale 1, centred in the frame.
  const fittedWidth = sx * contentWidth;
  const fittedHeight = sy * contentHeight;
  // Offset of the focus point from the frame centre at scale 1.
  const focusOffsetX = fittedWidth * (cx - 0.5);
  const focusOffsetY = fittedHeight * (cy - 0.5);
  const centerX = frame.minX + frameWidth / 2;
  const centerY = frame.minY + frameHeight / 2;
  const width = scale * frameWidth;
  const height = scale * frameHeight;
  const minX = centerX - width / 2 - scale * focusOffsetX;
  const minY = centerY - height / 2 - scale * focusOffsetY;
  return { minX, minY, maxX: minX + width, maxY: minY + height };
}

/**
 * The whole-artboard fit box size (px) inside a viewport: the aligned content
 * box at scale 1, used as the mapping base by gestures.
 */
export function fitContentSize(
  viewport: { width: number; height: number },
  artboard: { width: number; height: number },
  fit: ViewFitKind = "contain",
): { width: number; height: number } {
  const { sx, sy } = fitScales(
    viewport.width,
    viewport.height,
    artboard.width,
    artboard.height,
    fit,
  );
  return {
    width: sx * Math.max(artboard.width, 0),
    height: sy * Math.max(artboard.height, 0),
  };
}

/**
 * Where a normalised artboard point currently lands in viewport px.
 * `fitted` is the scale-1 whole-artboard box size (`fitContentSize`).
 */
export function viewPointToScreen(
  point: [number, number],
  view: ViewPreset,
  fitted: { width: number; height: number },
  viewport: { width: number; height: number },
): [number, number] {
  const scale = Math.max(view.scale, 1e-9);
  return [
    viewport.width / 2 + scale * fitted.width * (point[0] - view.center[0]),
    viewport.height / 2 + scale * fitted.height * (point[1] - view.center[1]),
  ];
}

/** Inverse of `viewPointToScreen`: which artboard point sits under a viewport px. */
export function screenToViewPoint(
  point: [number, number],
  view: ViewPreset,
  fitted: { width: number; height: number },
  viewport: { width: number; height: number },
): [number, number] {
  const scale = Math.max(view.scale, 1e-9);
  const fw = Math.max(fitted.width, 1e-9);
  const fh = Math.max(fitted.height, 1e-9);
  return [
    view.center[0] + (point[0] - viewport.width / 2) / (scale * fw),
    view.center[1] + (point[1] - viewport.height / 2) / (scale * fh),
  ];
}

/**
 * Pan: the finger dragged `(dxPx, dyPx)` viewport px; the image follows the
 * finger, so the centre moves opposite. Result clamped (centre in artboard,
 * scale in `[1, maxScale]`).
 */
export function panViewBy(
  view: ViewPreset,
  dxPx: number,
  dyPx: number,
  fitted: { width: number; height: number },
  options: { maxScale?: number } = {},
): ViewPreset {
  const scale = Math.max(view.scale, 1e-9);
  const fw = Math.max(fitted.width, 1e-9);
  const fh = Math.max(fitted.height, 1e-9);
  return clampViewPreset(
    {
      center: [
        view.center[0] - (Number.isFinite(dxPx) ? dxPx : 0) / (scale * fw),
        view.center[1] - (Number.isFinite(dyPx) ? dyPx : 0) / (scale * fh),
      ],
      scale: view.scale,
    },
    options,
  );
}

/**
 * Pinch: two pointers moved from `(startCentroid, startDistance)` to
 * `(currentCentroid, currentDistance)`. The artboard point under the start
 * centroid stays under the current centroid (so pinch also pans); scale is
 * clamped to `[1, maxScale]`, centre into the artboard.
 */
export function pinchView(
  start: ViewPreset,
  startCentroid: [number, number],
  startDistance: number,
  currentCentroid: [number, number],
  currentDistance: number,
  fitted: { width: number; height: number },
  viewport: { width: number; height: number },
  options: { maxScale?: number } = {},
): ViewPreset {
  const maxScale =
    typeof options.maxScale === "number" && Number.isFinite(options.maxScale) && options.maxScale >= 1
      ? options.maxScale
      : VIEW_SCALE_LIMITS.max;
  const ratio =
    startDistance > 1e-6 && currentDistance > 1e-6 ? currentDistance / startDistance : 1;
  const scale = clamp(start.scale * ratio, VIEW_SCALE_LIMITS.min, maxScale);
  const anchor = screenToViewPoint(startCentroid, start, fitted, viewport);
  const fw = Math.max(fitted.width, 1e-9);
  const fh = Math.max(fitted.height, 1e-9);
  const cx = anchor[0] - (currentCentroid[0] - viewport.width / 2) / (scale * fw);
  const cy = anchor[1] - (currentCentroid[1] - viewport.height / 2) / (scale * fh);
  return clampViewPreset({ center: [cx, cy], scale }, { maxScale });
}
