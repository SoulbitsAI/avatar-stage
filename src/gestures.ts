/**
 * WebView-stage view gestures (0.2.0): pinch-to-zoom + pan and double-tap
 * toggle between the `face` and `body` views.
 *
 * Framework-agnostic and host-owned: the WebView bootstrap (or desktop stage
 * host) calls `attachViewGestures(element, stage, options)` against any
 * element-like target and the `Stage` (only `getState()` + `dispatch()` +
 * `adapter.getViewMetrics()` are read). Gestures only ever emit the shared
 * stage-local `view_change` event — they never touch bridge decoding, envelope
 * ordering or the frame loop. `view_change` rides the STATE channel's ordered
 * FIFO queue (record 3-4), so gesture events cannot reorder or coalesce with
 * lifecycle events.
 *
 * Scrolling is never allowed: the target gets `touch-action: none` (restored
 * on destroy) and pointer/touch moves call `preventDefault()`.
 *
 * Gesture semantics:
 *   - one pointer drag: pan while zoomed (scale > 1); ignored at whole-body
 *     scale so a stray drag cannot shift the default view;
 *   - two pointers: pinch around the midpoint (also pans when the midpoint
 *     moves), scale clamped to `[1, maxScale]` (default 4), centre clamped
 *     inside the artboard;
 *   - double-tap: toggles to `body` when the target is `face`, otherwise to
 *     `face`; eased over `transitionMs` (default 500 ms);
 *   - every gesture sets `override: true`, so the user's view wins over
 *     auto-zoom until the next speaking or strong-expression event.
 */

import type { StageEvent } from "./events.js";
import type { AvatarStageState } from "./reducer.js";
import {
  VIEW_BODY_NAME,
  VIEW_FACE_NAME,
  VIEW_SCALE_LIMITS,
  VIEW_TRANSITION_MS,
  cloneViewPreset,
  panViewBy,
  pinchView,
  type ViewMetrics,
  type ViewPreset,
} from "./view.js";

/** The minimal stage surface gestures read (`Stage` satisfies it). */
export interface ViewGestureStage {
  getState(): AvatarStageState;
  adapter?: { getViewMetrics?(): ViewMetrics | null } | null;
  dispatch(event: StageEvent): void;
}

/** Structural pointer/touch event (only the fields gestures read). */
export interface GesturePointerLike {
  pointerId?: number;
  pointerType?: string;
  clientX: number;
  clientY: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

/** Structural event target (`HTMLElement` / a canvas / a test fake). */
export interface ViewGestureElement {
  addEventListener(
    type: string,
    listener: (event: GesturePointerLike) => void,
    options?: unknown,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: GesturePointerLike) => void,
    options?: unknown,
  ): void;
  getBoundingClientRect?(): { left: number; top: number; width: number; height: number };
  setPointerCapture?(pointerId: number): void;
  releasePointerCapture?(pointerId: number): void;
  style?: { touchAction?: string } & Record<string, unknown>;
  width?: number;
  height?: number;
  clientWidth?: number;
  clientHeight?: number;
}

/** Options for `attachViewGestures`. */
export interface ViewGestureOptions {
  /** Named view shown on double-tap when not already there. Default `"face"`. */
  faceView?: string;
  /** Named view double-tap returns to. Default `"body"`. */
  bodyView?: string;
  /** Pinch scale ceiling. Default 4. */
  maxScale?: number;
  /** Easing duration for double-tap transitions (ms). Default 500 (0 = snap). */
  transitionMs?: number;
  /** Clock in ms. Default `Date.now`. */
  now?: () => number;
  /** Max gap between taps (ms). Default 300. */
  doubleTapMs?: number;
  /** Max distance between the two taps (px). Default 32. */
  doubleTapDistancePx?: number;
  /** Pointer travel that turns a tap into a drag (px). Default 10. */
  tapSlopPx?: number;
  /**
   * Fitted content metrics override. Defaults to
   * `stage.adapter.getViewMetrics()`, then an element-box approximation.
   */
  getMetrics?: () => ViewMetrics | null;
  /**
   * Artboard width/height aspect ratio used only for the fallback metrics
   * (when the adapter exposes no `getViewMetrics`). Omitted = fill box.
   */
  artboardAspect?: number;
}

export interface ViewGestureController {
  /** Detach listeners; restore `touch-action`. Idempotent. */
  destroy(): void;
  /** Is a pointer gesture (pan/pinch) currently active? */
  isActive(): boolean;
}

interface PointerRecord {
  id: number;
  x: number;
  y: number;
  startX: number;
  startY: number;
  moved: boolean;
}

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PinchStart {
  ids: [number, number];
  view: ViewPreset;
  centroid: [number, number];
  distance: number;
}

interface PanStart {
  view: ViewPreset;
  x: number;
  y: number;
}

interface TapRecord {
  at: number;
  x: number;
  y: number;
}

/**
 * Attach pinch/pan/double-tap view gestures to an element for a stage.
 * Returns a controller whose `destroy()` removes every listener.
 */
export function attachViewGestures(
  element: ViewGestureElement,
  stage: ViewGestureStage,
  options: ViewGestureOptions = {},
): ViewGestureController {
  const faceView = options.faceView ?? VIEW_FACE_NAME;
  const bodyView = options.bodyView ?? VIEW_BODY_NAME;
  const maxScale =
    typeof options.maxScale === "number" && Number.isFinite(options.maxScale) && options.maxScale >= 1
      ? options.maxScale
      : VIEW_SCALE_LIMITS.max;
  const transitionMs =
    typeof options.transitionMs === "number" && Number.isFinite(options.transitionMs)
      ? Math.max(0, options.transitionMs)
      : VIEW_TRANSITION_MS;
  const clock = options.now ?? (() => Date.now());
  const doubleTapMs = options.doubleTapMs ?? 300;
  const doubleTapDistancePx = options.doubleTapDistancePx ?? 32;
  const tapSlopPx = options.tapSlopPx ?? 10;

  const pointers = new Map<number, PointerRecord>();
  let mode: "none" | "pan" | "pinch" = "none";
  let activeView: ViewPreset | null = null;
  let panStart: PanStart | null = null;
  let pinchStart: PinchStart | null = null;
  let lastTap: TapRecord | null = null;
  let sequenceMultiTouch = false;
  let destroyed = false;
  const previousTouchAction = element.style?.touchAction;

  const currentView = (): ViewPreset => {
    const state = stage.getState();
    return cloneViewPreset(state.view.current);
  };

  const rectOf = (): Rect => {
    const fromElement = element.getBoundingClientRect?.();
    if (fromElement && fromElement.width > 0 && fromElement.height > 0) {
      return {
        left: fromElement.left,
        top: fromElement.top,
        width: fromElement.width,
        height: fromElement.height,
      };
    }
    const width =
      (typeof element.clientWidth === "number" && element.clientWidth > 0
        ? element.clientWidth
        : typeof element.width === "number" && element.width > 0
          ? element.width
          : 0);
    const height =
      (typeof element.clientHeight === "number" && element.clientHeight > 0
        ? element.clientHeight
        : typeof element.height === "number" && element.height > 0
          ? element.height
          : 0);
    return { left: 0, top: 0, width, height };
  };

  const metricsFor = (rect: Rect): ViewMetrics => {
    const supplied = options.getMetrics?.() ?? stage.adapter?.getViewMetrics?.() ?? null;
    if (
      supplied &&
      supplied.viewport.width > 0 &&
      supplied.viewport.height > 0 &&
      supplied.content.width > 0 &&
      supplied.content.height > 0
    ) {
      return supplied;
    }
    const width = rect.width > 0 ? rect.width : 1;
    const height = rect.height > 0 ? rect.height : 1;
    const aspect = options.artboardAspect;
    if (typeof aspect === "number" && Number.isFinite(aspect) && aspect > 0) {
      const fitsWidth = width / height <= aspect;
      const content = fitsWidth
        ? { width, height: width / aspect }
        : { width: height * aspect, height };
      return { viewport: { width, height }, content };
    }
    return { viewport: { width, height }, content: { width, height } };
  };

  /** Map a client point into the metrics viewport coordinate space. */
  const toMetricsPoint = (
    clientX: number,
    clientY: number,
    rect: Rect,
    metrics: ViewMetrics,
  ): [number, number] => {
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const scaleX = rect.width > 0 ? metrics.viewport.width / rect.width : 1;
    const scaleY = rect.height > 0 ? metrics.viewport.height / rect.height : 1;
    return [localX * scaleX, localY * scaleY];
  };

  const dispatchView = (
    view: ViewPreset | string,
    durationMs: number,
    name?: string | null,
  ): void => {
    if (destroyed) return;
    const payload =
      typeof view === "string"
        ? { view, name: name ?? null, source: "gesture" as const, override: true, durationMs }
        : {
            view: cloneViewPreset(view),
            name: name ?? null,
            source: "gesture" as const,
            override: true,
            durationMs,
          };
    try {
      stage.dispatch({ type: "view_change", payload, t: clock() });
    } catch {
      // A destroyed stage throws from dispatch: gestures are a no-op then.
    }
  };

  const pointerId = (event: GesturePointerLike): number =>
    typeof event.pointerId === "number" ? event.pointerId : 0;

  const beginGesture = (): void => {
    activeView = currentView();
  };

  const centroidAndDistance = (
    ids: [number, number],
    rect: Rect,
    metrics: ViewMetrics,
  ): { centroid: [number, number]; distance: number } => {
    const a = pointers.get(ids[0]);
    const b = pointers.get(ids[1]);
    if (!a || !b) return { centroid: [0, 0], distance: 0 };
    const pa = toMetricsPoint(a.x, a.y, rect, metrics);
    const pb = toMetricsPoint(b.x, b.y, rect, metrics);
    return {
      centroid: [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2],
      distance: Math.hypot(pb[0] - pa[0], pb[1] - pa[1]),
    };
  };

  const startPinch = (): void => {
    const entries = [...pointers.values()];
    const ids: [number, number] = [entries[0]!.id, entries[1]!.id];
    const rect = rectOf();
    const metrics = metricsFor(rect);
    const start = centroidAndDistance(ids, rect, metrics);
    if (!activeView) beginGesture();
    pinchStart = {
      ids,
      view: cloneViewPreset(activeView!),
      centroid: start.centroid,
      distance: start.distance,
    };
    mode = "pinch";
    sequenceMultiTouch = true;
  };

  const onPointerDown = (event: GesturePointerLike): void => {
    if (destroyed) return;
    event.preventDefault?.();
    const id = pointerId(event);
    if (!pointers.has(id)) {
      pointers.set(id, {
        id,
        x: event.clientX,
        y: event.clientY,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
      });
      try {
        element.setPointerCapture?.(id);
      } catch {
        // capture is an optimisation only
      }
    }
    if (pointers.size === 1) {
      sequenceMultiTouch = false;
      beginGesture();
      panStart = { view: cloneViewPreset(activeView!), x: event.clientX, y: event.clientY };
      mode = "pan";
      pinchStart = null;
    } else if (pointers.size === 2) {
      startPinch();
    }
  };

  const onPointerMove = (event: GesturePointerLike): void => {
    if (destroyed) return;
    event.preventDefault?.();
    const id = pointerId(event);
    const record = pointers.get(id);
    if (!record) return;
    record.x = event.clientX;
    record.y = event.clientY;
    if (
      Math.hypot(record.x - record.startX, record.y - record.startY) > tapSlopPx
    ) {
      record.moved = true;
    }
    if (mode === "pinch" && pinchStart && pointers.size >= 2) {
      const rect = rectOf();
      const metrics = metricsFor(rect);
      if (!pointers.has(pinchStart.ids[0]) || !pointers.has(pinchStart.ids[1])) {
        startPinch();
        return;
      }
      const current = centroidAndDistance(pinchStart.ids, rect, metrics);
      const next = pinchView(
        pinchStart.view,
        pinchStart.centroid,
        pinchStart.distance,
        current.centroid,
        current.distance,
        metrics.content,
        metrics.viewport,
        { maxScale },
      );
      activeView = next;
      dispatchView(next, 0, null);
      return;
    }
    if (mode === "pan" && panStart && activeView) {
      // Pan only when zoomed in: at whole-body scale the default view is the
      // complete artboard and a stray drag must not shift it.
      if (panStart.view.scale <= 1 + 1e-3) return;
      const rect = rectOf();
      const metrics = metricsFor(rect);
      const dx = event.clientX - panStart.x;
      const dy = event.clientY - panStart.y;
      const scaleX = rect.width > 0 ? metrics.viewport.width / rect.width : 1;
      const scaleY = rect.height > 0 ? metrics.viewport.height / rect.height : 1;
      const next = panViewBy(panStart.view, dx * scaleX, dy * scaleY, metrics.content, {
        maxScale,
      });
      activeView = next;
      dispatchView(next, 0, null);
    }
  };

  const toggleView = (): void => {
    const state = stage.getState();
    const next = state.view.name === faceView ? bodyView : faceView;
    activeView = null;
    dispatchView(next, transitionMs, next);
  };

  const onPointerEnd = (event: GesturePointerLike, cancelled: boolean): void => {
    if (destroyed) return;
    const id = pointerId(event);
    const record = pointers.get(id);
    if (!record) return;
    const isTap = !cancelled && !record.moved && !sequenceMultiTouch && pointers.size === 1;
    pointers.delete(id);
    try {
      element.releasePointerCapture?.(id);
    } catch {
      // ignore
    }

    if (isTap) {
      const at = clock();
      const x = typeof event.clientX === "number" ? event.clientX : record.x;
      const y = typeof event.clientY === "number" ? event.clientY : record.y;
      if (
        lastTap &&
        at - lastTap.at >= 0 &&
        at - lastTap.at <= doubleTapMs &&
        Math.hypot(x - lastTap.x, y - lastTap.y) <= doubleTapDistancePx
      ) {
        lastTap = null;
        toggleView();
        // A double tap ends the pointer sequence.
        pointers.clear();
        mode = "none";
        panStart = null;
        pinchStart = null;
        return;
      }
      lastTap = { at, x, y };
    } else {
      lastTap = null;
    }

    if (pointers.size === 0) {
      mode = "none";
      panStart = null;
      pinchStart = null;
    } else if (pointers.size === 1) {
      // Lifting one finger of a pinch continues as a pan from the remaining
      // pointer's current position (never a jump).
      const remaining = [...pointers.values()][0]!;
      pinchStart = null;
      beginGesture();
      panStart = { view: cloneViewPreset(activeView!), x: remaining.x, y: remaining.y };
      mode = "pan";
    }
  };

  const onPointerUp = (event: GesturePointerLike): void => {
    onPointerEnd(event, false);
  };

  const onPointerCancel = (event: GesturePointerLike): void => {
    onPointerEnd(event, true);
  };

  const onTouchMove = (event: GesturePointerLike): void => {
    event.preventDefault?.();
  };

  if (element.style) {
    element.style.touchAction = "none";
  }
  const listenerOptions = { passive: false };
  element.addEventListener("pointerdown", onPointerDown, listenerOptions);
  element.addEventListener("pointermove", onPointerMove, listenerOptions);
  element.addEventListener("pointerup", onPointerUp, listenerOptions);
  element.addEventListener("pointercancel", onPointerCancel, listenerOptions);
  element.addEventListener("touchmove", onTouchMove, listenerOptions);

  return {
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      element.removeEventListener("pointerdown", onPointerDown, listenerOptions);
      element.removeEventListener("pointermove", onPointerMove, listenerOptions);
      element.removeEventListener("pointerup", onPointerUp, listenerOptions);
      element.removeEventListener("pointercancel", onPointerCancel, listenerOptions);
      element.removeEventListener("touchmove", onTouchMove, listenerOptions);
      if (element.style) {
        element.style.touchAction = previousTouchAction ?? "";
      }
      pointers.clear();
      mode = "none";
      panStart = null;
      pinchStart = null;
      activeView = null;
      lastTap = null;
    },
    isActive(): boolean {
      return mode !== "none";
    },
  };
}
