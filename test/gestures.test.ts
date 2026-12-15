import { describe, expect, it, vi } from "vitest";

import {
  attachViewGestures,
  type GesturePointerLike,
  type ViewGestureElement,
} from "../src/gestures.js";
import { createInitialState, reduce, type AvatarStageState } from "../src/reducer.js";
import type { StageEvent, ViewChangePayload } from "../src/events.js";
import { resolveViewPresets, type ViewMetrics, type ViewPreset, type ViewPresets } from "../src/view.js";

type Listener = (event: GesturePointerLike) => void;

class FakeElement implements ViewGestureElement {
  readonly listeners = new Map<string, Set<Listener>>();
  style: { touchAction?: string } = { touchAction: "auto" };
  rect = { left: 0, top: 0, width: 1000, height: 1000 };
  captured: number[] = [];

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  getBoundingClientRect() {
    return this.rect;
  }

  setPointerCapture(id: number): void {
    this.captured.push(id);
  }

  fire(type: string, event: GesturePointerLike): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeStage {
  state: AvatarStageState = createInitialState();
  events: StageEvent[] = [];
  views: ViewPresets = resolveViewPresets({
    face: { center: [0.5, 0.17], scale: 2.4 },
  });
  metrics: ViewMetrics | null = {
    viewport: { width: 1000, height: 1000 },
    content: { width: 1000, height: 1000 },
  };
  adapter = {
    getViewMetrics: (): ViewMetrics | null => this.metrics,
  };

  getState(): AvatarStageState {
    return this.state;
  }

  dispatch(event: StageEvent): void {
    this.events.push(event);
    if (event.type !== "view_change" || !event.payload) return;
    let payload = event.payload;
    if (typeof payload.view === "string") {
      const preset = this.views[payload.view];
      if (!preset) return;
      payload = { ...payload, view: preset, name: payload.name ?? payload.view };
    }
    const reduced = reduce(this.state, { ...event, payload });
    // The real stage tick snaps `current` to the target for durationMs 0; the
    // fake mirrors that (and otherwise keeps current = target for readouts).
    this.state = {
      ...reduced,
      view: { ...reduced.view, current: reduced.view.target },
    };
  }

  setPlainView(view: ViewPreset, override = true): void {
    this.dispatch({
      type: "view_change",
      payload: { view, name: null, source: "gesture", override, durationMs: 0 },
      t: 0,
    });
  }
}

function pointer(
  id: number,
  x: number,
  y: number,
  extra: Partial<GesturePointerLike> = {},
): GesturePointerLike & { preventDefault: ReturnType<typeof vi.fn> } {
  return {
    pointerId: id,
    clientX: x,
    clientY: y,
    preventDefault: vi.fn(),
    ...extra,
  } as GesturePointerLike & { preventDefault: ReturnType<typeof vi.fn> };
}

function setup(options: {
  metrics?: ViewMetrics | null;
  rect?: { left: number; top: number; width: number; height: number };
  now?: () => number;
  faceView?: string;
  bodyView?: string;
  maxScale?: number;
  transitionMs?: number;
} = {}) {
  const element = new FakeElement();
  if (options.rect) element.rect = options.rect;
  const stage = new FakeStage();
  if (options.metrics !== undefined) stage.metrics = options.metrics;
  const controller = attachViewGestures(element, stage, {
    now: options.now,
    faceView: options.faceView,
    bodyView: options.bodyView,
    maxScale: options.maxScale,
    transitionMs: options.transitionMs,
  });
  return { element, stage, controller };
}

function viewEvents(stage: FakeStage): ViewChangePayload[] {
  return stage.events
    .filter((event) => event.type === "view_change")
    .map((event) => (event.type === "view_change" ? (event.payload ?? {}) : {}));
}

describe("attachViewGestures lifecycle + scroll suppression", () => {
  it("sets touch-action: none, registers pointer listeners, and restores on destroy", () => {
    const { element, controller } = setup();
    expect(element.style.touchAction).toBe("none");
    expect(element.listenerCount("pointerdown")).toBe(1);
    expect(element.listenerCount("pointermove")).toBe(1);
    expect(element.listenerCount("pointerup")).toBe(1);
    expect(element.listenerCount("pointercancel")).toBe(1);
    expect(element.listenerCount("touchmove")).toBe(1);

    controller.destroy();
    expect(element.style.touchAction).toBe("auto");
    expect(element.listenerCount("pointerdown")).toBe(0);
    expect(element.listenerCount("pointermove")).toBe(0);
    expect(element.listenerCount("touchmove")).toBe(0);
    controller.destroy(); // idempotent
  });

  it("prevents default on pointer down/move and touch move", () => {
    const { element } = setup();
    const down = pointer(1, 100, 100);
    element.fire("pointerdown", down);
    expect(down.preventDefault).toHaveBeenCalled();
    const move = pointer(1, 120, 120);
    element.fire("pointermove", move);
    expect(move.preventDefault).toHaveBeenCalled();
    const touch = pointer(1, 120, 120);
    element.fire("touchmove", touch);
    expect(touch.preventDefault).toHaveBeenCalled();
  });

  it("dispatches nothing after destroy", () => {
    const { element, stage, controller } = setup();
    controller.destroy();
    element.fire("pointerdown", pointer(1, 100, 100));
    element.fire("pointermove", pointer(1, 300, 300));
    element.fire("pointerup", pointer(1, 300, 300));
    expect(viewEvents(stage)).toEqual([]);
  });
});

describe("pinch-to-zoom", () => {
  it("zooms with two pointers and emits one continuous gesture view_change per move", () => {
    const { element, stage } = setup();
    element.fire("pointerdown", pointer(1, 400, 500));
    element.fire("pointerdown", pointer(2, 600, 500));
    element.fire("pointermove", pointer(2, 700, 500)); // distance 200 -> 300

    const events = viewEvents(stage);
    const last = events[events.length - 1]!;
    expect(last.source).toBe("gesture");
    expect(last.override).toBe(true);
    expect(last.durationMs).toBe(0);
    const view = last.view as ViewPreset;
    expect(view.scale).toBeCloseTo(1.5, 9);
    // centroid moved from 500 to 550: the artboard point under the start
    // centroid (0.5, 0.5) stays under the current centroid.
    expect(view.center[0]).toBeCloseTo(0.5 - 50 / (1.5 * 1000), 9);
    expect(view.center[1]).toBeCloseTo(0.5, 9);
    expect(stage.state.view.override).toBe(true);
  });

  it("clamps scale to [1, maxScale] (default 4) and keeps the centre inside the artboard", () => {
    const { element, stage } = setup();
    element.fire("pointerdown", pointer(1, 400, 500));
    element.fire("pointerdown", pointer(2, 600, 500));
    element.fire("pointermove", pointer(1, -500_000, 500));
    element.fire("pointermove", pointer(2, 500_000, 500));
    const maxed = viewEvents(stage).at(-1)!.view as ViewPreset;
    expect(maxed.scale).toBe(4);
    expect(maxed.center[0]).toBeGreaterThanOrEqual(0);
    expect(maxed.center[0]).toBeLessThanOrEqual(1);
    expect(maxed.center[1]).toBeGreaterThanOrEqual(0);
    expect(maxed.center[1]).toBeLessThanOrEqual(1);
  });

  it("never zooms out past the whole-artboard fit (scale 1)", () => {
    const { element, stage } = setup();
    stage.dispatch({
      type: "view_change",
      payload: { view: "face", source: "gesture", override: true, durationMs: 0 },
      t: 0,
    });
    element.fire("pointerdown", pointer(1, 300, 500));
    element.fire("pointerdown", pointer(2, 700, 500));
    element.fire("pointermove", pointer(1, 495, 500));
    element.fire("pointermove", pointer(2, 505, 500));
    const view = viewEvents(stage).at(-1)!.view as ViewPreset;
    expect(view.scale).toBe(1);
  });

  it("maps CSS pixels to adapter metrics (DPR-scaled viewport)", () => {
    const { element, stage } = setup({
      rect: { left: 10, top: 20, width: 640, height: 480 },
      metrics: {
        viewport: { width: 1280, height: 960 },
        content: { width: 960, height: 960 },
      },
    });
    // double-tap to zoom in first? Use pinch directly from scale 1 -> 2.
    element.fire("pointerdown", pointer(1, 10 + 200, 20 + 240));
    element.fire("pointerdown", pointer(2, 10 + 440, 20 + 240)); // 240 css px = 480 metrics px
    element.fire("pointermove", pointer(2, 10 + 440 + 120, 20 + 240)); // 360 css = 720 metrics
    const zoomed = viewEvents(stage).at(-1)!;
    const zoomView = zoomed.view as ViewPreset;
    expect(zoomView.scale).toBeCloseTo(1.5, 9);
    // centroid moved 60 css px = 120 metrics px
    expect(zoomView.center[0]).toBeCloseTo(0.5 - 120 / (1.5 * 960), 9);
  });
});

describe("pan", () => {
  it("pans only when zoomed and maps drag pixels to artboard centre", () => {
    const { element, stage } = setup();
    // At scale 1 a single-finger drag is ignored.
    element.fire("pointerdown", pointer(1, 500, 500));
    element.fire("pointermove", pointer(1, 600, 500));
    element.fire("pointerup", pointer(1, 600, 500));
    expect(viewEvents(stage)).toEqual([]);

    stage.setPlainView({ center: [0.5, 0.5], scale: 2.5 });
    stage.events.length = 0;
    element.fire("pointerdown", pointer(2, 500, 500));
    element.fire("pointermove", pointer(2, 600, 450));
    const last = viewEvents(stage).at(-1)!;
    const view = last.view as ViewPreset;
    expect(view.scale).toBe(2.5);
    expect(view.center[0]).toBeCloseTo(0.5 - 100 / (2.5 * 1000), 9);
    expect(view.center[1]).toBeCloseTo(0.5 - -50 / (2.5 * 1000), 9);
    expect(last.durationMs).toBe(0);
    element.fire("pointerup", pointer(2, 600, 450));
  });

  it("clamps the centre to the artboard when dragged far", () => {
    const { element, stage } = setup();
    stage.setPlainView({ center: [0.5, 0.5], scale: 2 });
    element.fire("pointerdown", pointer(1, 500, 500));
    element.fire("pointermove", pointer(1, 50_000, 50_000));
    const view = viewEvents(stage).at(-1)!.view as ViewPreset;
    expect(view.center).toEqual([0, 0]);
  });

  it("continues as a pan from the remaining pointer when one finger lifts from a pinch", () => {
    const { element, stage } = setup();
    element.fire("pointerdown", pointer(1, 400, 500));
    element.fire("pointerdown", pointer(2, 600, 500));
    element.fire("pointermove", pointer(1, 300, 500)); // pinch zoom in
    const afterPinch = viewEvents(stage).at(-1)!.view as ViewPreset;
    expect(afterPinch.scale).toBeGreaterThan(1);
    element.fire("pointerup", pointer(1, 300, 500));
    element.fire("pointermove", pointer(2, 650, 500)); // remaining pointer drags 50
    const afterPan = viewEvents(stage).at(-1)!.view as ViewPreset;
    expect(afterPan.scale).toBeCloseTo(afterPinch.scale, 9);
    expect(afterPan.center[0]).toBeLessThan(afterPinch.center[0]);
  });
});

describe("double-tap toggle", () => {
  it("toggles body -> face -> body with the gesture override and transition", () => {
    let now = 1000;
    const { element, stage } = setup({ now: () => now });
    const tap = (id: number) => {
      element.fire("pointerdown", pointer(id, 500, 500));
      element.fire("pointerup", pointer(id, 500, 500));
    };
    tap(1);
    expect(viewEvents(stage)).toEqual([]);
    now += 120;
    tap(2);
    const first = viewEvents(stage).at(-1)!;
    expect(first.view).toBe("face");
    expect(first.source).toBe("gesture");
    expect(first.override).toBe(true);
    expect(first.durationMs).toBe(500);
    expect(stage.state.view.name).toBe("face");
    expect(stage.state.view.target).toEqual({ center: [0.5, 0.17], scale: 2.4 });

    now += 400;
    tap(3);
    now += 120;
    tap(4);
    const second = viewEvents(stage).at(-1)!;
    expect(second.view).toBe("body");
    expect(stage.state.view.name).toBe("body");
  });

  it("ignores slow taps and taps too far apart", () => {
    let now = 1000;
    const { element, stage } = setup({ now: () => now });
    element.fire("pointerdown", pointer(1, 500, 500));
    element.fire("pointerup", pointer(1, 500, 500));
    now += 500; // too slow
    element.fire("pointerdown", pointer(2, 500, 500));
    element.fire("pointerup", pointer(2, 500, 500));
    now += 100;
    // Previous tap was recorded at now-100; this tap is 200 px away.
    element.fire("pointerdown", pointer(3, 700, 500));
    element.fire("pointerup", pointer(3, 700, 500));
    expect(viewEvents(stage)).toEqual([]);
  });

  it("ignores a tap that moved beyond the slop and multi-touch sequences", () => {
    let now = 1000;
    const { element, stage } = setup({ now: () => now });
    // moved tap then quick tap: not a double tap
    element.fire("pointerdown", pointer(1, 500, 500));
    element.fire("pointermove", pointer(1, 540, 500));
    element.fire("pointerup", pointer(1, 540, 500));
    now += 80;
    element.fire("pointerdown", pointer(2, 540, 500));
    element.fire("pointerup", pointer(2, 540, 500));
    expect(viewEvents(stage)).toEqual([]);

    // pinch sequence then a tap: not a double tap
    element.fire("pointerdown", pointer(3, 400, 500));
    element.fire("pointerdown", pointer(4, 600, 500));
    element.fire("pointerup", pointer(3, 400, 500));
    element.fire("pointerup", pointer(4, 600, 500));
    now += 80;
    element.fire("pointerdown", pointer(5, 500, 500));
    element.fire("pointerup", pointer(5, 500, 500));
    expect(viewEvents(stage)).toEqual([]);
  });

  it("honours custom face/body view names and transition duration", () => {
    const clock = { value: 1000 };
    const { element, stage } = setup({
      faceView: "closeup",
      bodyView: "wide",
      transitionMs: 0,
      now: () => clock.value,
    });
    stage.views = resolveViewPresets({
      closeup: { center: [0.5, 0.1], scale: 3 },
      wide: { center: [0.5, 0.5], scale: 1 },
    });
    const tap = (id: number) => {
      element.fire("pointerdown", pointer(id, 100, 100));
      element.fire("pointerup", pointer(id, 100, 100));
      clock.value += 50;
    };
    tap(1);
    tap(2);
    const last = viewEvents(stage).at(-1)!;
    expect(last.view).toBe("closeup");
    expect(last.durationMs).toBe(0);
    expect(stage.state.view.name).toBe("closeup");

    tap(3);
    tap(4);
    expect(viewEvents(stage).at(-1)!.view).toBe("wide");
    expect(stage.state.view.name).toBe("wide");
  });
});
