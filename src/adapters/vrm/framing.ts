/**
 * Pure VRM camera framing for the Face / Body view (D295, 0.9.0 follow-up).
 *
 * The runtime owns `Box3`/`Vector3` and the camera; this module only turns a
 * model box (and an optional head-bone world position) plus a view request into
 * the camera position and target. Keeping the math pure makes the Face view
 * deterministic and testable without a GL context.
 */

import {
  VIEW_DEFAULTS,
  clampViewPreset,
  resolveViewTarget,
  viewsEqual,
  type ViewPreset,
} from "../../view.js";

/** Canonical request passed from the VRM adapter to its viewport. */
export type VrmViewRequest =
  | { kind: "body" }
  | { kind: "face" }
  | { kind: "preset"; preset: ViewPreset };

export interface VrmViewBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface VrmCameraFrame {
  position: [number, number, number];
  target: [number, number, number];
}

export type VrmViewResolution =
  | { ok: true; name: string | null; request: VrmViewRequest; view: ViewPreset }
  | {
      ok: false;
      code: "unknown_view" | "invalid_view";
      detail: string;
      reason: string;
      message: string;
    };

/** Body framing keeps 10 % margin above and below the model box. */
export const BODY_FRAME_MARGIN = 1.1;

/** Fallback head size when the model carries no usable head bone. */
export const FACE_HEAD_HEIGHT_RATIO = 0.15;
/** Head height from the head-bone base to the model's top, before limits. */
export const FACE_HEAD_FROM_BONE_SCALE = 1.15;
export const FACE_HEAD_MIN_HEIGHT_RATIO = 0.12;
export const FACE_HEAD_MAX_HEIGHT_RATIO = 0.22;
/** Head centre above the head-bone origin, as a fraction of head height. */
export const FACE_HEAD_BONE_CENTER_OFFSET = 0.35;
/** The head occupies 60 % of the view's height. */
export const FACE_HEAD_VIEW_FRACTION = 0.6;
/** Vertical position of the head centre: 0.4 = 40 % from the top (upper part). */
export const FACE_HEAD_SCREEN_CENTER_Y = 0.4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Resolve a core `ViewTarget` / cleared view into a canonical VRM request.
 * `face` and `body` (and their default preset geometries) are special; other
 * manifest views use their geometry when it validates; unknown names or
 * malformed geometry return an error without changing anything.
 */
export function resolveVrmViewInput(
  view: unknown,
  presets: Readonly<Record<string, ViewPreset>> = {},
): VrmViewResolution {
  if (view === null || view === undefined || view === "") {
    return {
      ok: true,
      name: "body",
      request: { kind: "body" },
      view: clampViewPreset(presets.body ?? VIEW_DEFAULTS.body),
    };
  }
  if (typeof view === "string") {
    const name = view.trim();
    if (name === "" || name === "body") {
      return {
        ok: true,
        name: "body",
        request: { kind: "body" },
        view: clampViewPreset(presets.body ?? VIEW_DEFAULTS.body),
      };
    }
    if (name === "face") {
      return {
        ok: true,
        name: "face",
        request: { kind: "face" },
        view: clampViewPreset(presets.face ?? VIEW_DEFAULTS.face),
      };
    }
    const named = presets[name];
    if (named) {
      const preset = clampViewPreset(named);
      return {
        ok: true,
        name,
        request: { kind: "preset", preset },
        view: preset,
      };
    }
    return {
      ok: false,
      code: "unknown_view",
      detail: name,
      reason: `unknown view "${name}"`,
      message: `vrm: unknown view "${name}"; keeping the current view`,
    };
  }
  if (!isRecord(view)) {
    return {
      ok: false,
      code: "invalid_view",
      detail: "",
      reason: "view needs center:[x,y] and scale > 0",
      message: "vrm: invalid view; keeping the current view",
    };
  }
  const parsed = resolveViewTarget({}, view as unknown as ViewPreset);
  if (!parsed) {
    return {
      ok: false,
      code: "invalid_view",
      detail: "",
      reason: "view needs center:[x,y] and scale > 0",
      message: "vrm: invalid view; keeping the current view",
    };
  }
  const preset = clampViewPreset(parsed);
  const body = presets.body ?? VIEW_DEFAULTS.body;
  const face = presets.face ?? VIEW_DEFAULTS.face;
  if (viewsEqual(preset, body) || viewsEqual(preset, VIEW_DEFAULTS.body)) {
    return { ok: true, name: "body", request: { kind: "body" }, view: preset };
  }
  if (viewsEqual(preset, face) || viewsEqual(preset, VIEW_DEFAULTS.face)) {
    return { ok: true, name: "face", request: { kind: "face" }, view: preset };
  }
  return { ok: true, name: null, request: { kind: "preset", preset }, view: preset };
}

/**
 * Tolerant request normalizer for the runtime viewport (it also accepts a
 * direct string / preset from a host-provided caller).
 */
export function normalizeVrmViewRequest(view: unknown): VrmViewRequest | null {
  if (view === null || view === undefined || view === "") return { kind: "body" };
  if (isRecord(view)) {
    const kind = view.kind;
    if (kind === "body") return { kind: "body" };
    if (kind === "face") return { kind: "face" };
    if (kind === "preset" && isRecord(view.preset)) {
      const parsed = resolveViewTarget({}, view.preset as unknown as ViewPreset);
      return parsed ? { kind: "preset", preset: clampViewPreset(parsed) } : null;
    }
    if (view.kind === undefined) {
      const parsed = resolveViewTarget({}, view as unknown as ViewPreset);
      if (!parsed) return null;
      const preset = clampViewPreset(parsed);
      if (viewsEqual(preset, VIEW_DEFAULTS.body)) return { kind: "body" };
      if (viewsEqual(preset, VIEW_DEFAULTS.face)) return { kind: "face" };
      return { kind: "preset", preset };
    }
    return null;
  }
  if (typeof view === "string") {
    const name = view.trim();
    if (name === "" || name === "body") return { kind: "body" };
    if (name === "face") return { kind: "face" };
  }
  return null;
}

function validHeadPosition(head: [number, number, number] | null | undefined): head is [number, number, number] {
  return (
    Array.isArray(head) &&
    head.length >= 3 &&
    finiteNumber(head[0]) &&
    finiteNumber(head[1]) &&
    finiteNumber(head[2])
  );
}

/**
 * Compute the camera position and target for one view.
 *
 * - `body`: the model box's full height with 10 % margins, camera on +Z
 *   through the box centre (the 0.7.0 framing).
 * - `face`: the head is about 60 % of the view height, its centre at 40 % from
 *   the top (upper part, horizontally centred), with shoulders visible below.
 *   When a head bone is available it locates the head centre and vertical
 *   extent (`height = clamp((top - boneY) * 1.15, 0.12H..0.22H)`); without one
 *   the head is assumed to be the top 15 % of the model.
 * - a custom preset: its normalised centre scales the model box's width and
 *   height from the top-left, and its scale zooms the body framing distance.
 */
export function computeVrmViewFrame(
  bounds: VrmViewBounds,
  head: [number, number, number] | null | undefined,
  request: VrmViewRequest,
  fovDeg = 30,
): VrmCameraFrame | null {
  const [minX, minY, minZ] = bounds.min;
  const [maxX, maxY, maxZ] = bounds.max;
  if (
    !finiteNumber(minX) ||
    !finiteNumber(minY) ||
    !finiteNumber(minZ) ||
    !finiteNumber(maxX) ||
    !finiteNumber(maxY) ||
    !finiteNumber(maxZ)
  ) {
    return null;
  }
  const width = maxX - minX;
  const height = maxY - minY;
  const depth = maxZ - minZ;
  if (!(height > 0) || !Number.isFinite(width) || !Number.isFinite(depth)) return null;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  const fov = finiteNumber(fovDeg) && fovDeg > 0 && fovDeg < 180 ? fovDeg : 30;
  const tan = Math.tan((fov * Math.PI) / 360);
  if (!(tan > 0)) return null;

  if (request.kind === "body") {
    const distance = ((height / 2) * BODY_FRAME_MARGIN) / tan;
    if (!Number.isFinite(distance) || distance <= 0) return null;
    return {
      position: [cx, cy, cz + distance],
      target: [cx, cy, cz],
    };
  }

  if (request.kind === "face") {
    const hasHead =
      validHeadPosition(head) &&
      head[1] >= minY - height * 0.25 &&
      head[1] <= maxY + height * 0.25;
    let headHeight: number;
    let headCenterY: number;
    let targetX = cx;
    let targetZ = cz;
    if (hasHead) {
      const span = maxY - head[1];
      const rawHeight =
        span > 0 ? span * FACE_HEAD_FROM_BONE_SCALE : FACE_HEAD_HEIGHT_RATIO * height;
      headHeight = Math.min(
        FACE_HEAD_MAX_HEIGHT_RATIO * height,
        Math.max(FACE_HEAD_MIN_HEIGHT_RATIO * height, rawHeight),
      );
      headCenterY = Math.min(
        maxY - headHeight / 2,
        head[1] + headHeight * FACE_HEAD_BONE_CENTER_OFFSET,
      );
      targetX = head[0];
      targetZ = head[2];
    } else {
      headHeight = FACE_HEAD_HEIGHT_RATIO * height;
      headCenterY = maxY - headHeight / 2;
    }
    const visibleHeight = headHeight / FACE_HEAD_VIEW_FRACTION;
    const distance = visibleHeight / 2 / tan;
    if (!Number.isFinite(distance) || distance <= 0) return null;
    const targetY =
      headCenterY - (0.5 - FACE_HEAD_SCREEN_CENTER_Y) * visibleHeight;
    return {
      position: [targetX, targetY, targetZ + distance],
      target: [targetX, targetY, targetZ],
    };
  }

  const preset = clampViewPreset(request.preset);
  const bodyDistance = ((height / 2) * BODY_FRAME_MARGIN) / tan;
  const distance = bodyDistance / Math.max(1, preset.scale);
  if (!Number.isFinite(distance) || distance <= 0) return null;
  const targetX = minX + Math.min(1, Math.max(0, preset.center[0])) * width;
  const targetY = maxY - Math.min(1, Math.max(0, preset.center[1])) * height;
  return {
    position: [targetX, targetY, cz + distance],
    target: [targetX, targetY, cz],
  };
}
