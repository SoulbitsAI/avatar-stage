import { describe, expect, it } from "vitest";

import {
  VIEW_DEFAULTS,
  VIEW_HOLD_MS,
  VIEW_TRANSITION_MS,
  clampViewPreset,
  easeInOutCubic,
  fitContentSize,
  lerpViewPreset,
  panViewBy,
  parseViewPreset,
  parseViewPresets,
  pinchView,
  resolveViewPresets,
  resolveViewTarget,
  sampleViewTransition,
  screenToViewPoint,
  selectAutoView,
  startViewTransition,
  stepViewTransition,
  viewFrameForAlign,
  viewPointToScreen,
  viewsEqual,
  type AutoZoomInput,
  type ViewPreset,
} from "../src/view.js";

/** The Rive `align(contain, center, frame, content)` mapping for one point. */
function alignMap(
  frame: { minX: number; minY: number; maxX: number; maxY: number },
  content: { minX: number; minY: number; maxX: number; maxY: number },
  point: [number, number],
  fit: "contain" | "cover" | "fill",
): [number, number] {
  const fw = frame.maxX - frame.minX;
  const fh = frame.maxY - frame.minY;
  const cw = content.maxX - content.minX;
  const ch = content.maxY - content.minY;
  let sx: number;
  let sy: number;
  if (fit === "fill") {
    sx = fw / cw;
    sy = fh / ch;
  } else {
    const s = fit === "cover" ? Math.max(fw / cw, fh / ch) : Math.min(fw / cw, fh / ch);
    sx = s;
    sy = s;
  }
  const ox = frame.minX + (fw - sx * cw) / 2;
  const oy = frame.minY + (fh - sy * ch) / 2;
  return [
    ox + sx * (point[0] - content.minX),
    oy + sy * (point[1] - content.minY),
  ];
}

describe("view presets: defaults, parsing, anchors", () => {
  it("pins the owner defaults", () => {
    expect(VIEW_DEFAULTS.body).toEqual({ center: [0.5, 0.5], scale: 1 });
    expect(VIEW_DEFAULTS.face).toEqual({ center: [0.5, 0.22], scale: 2 });
    expect(VIEW_TRANSITION_MS).toBe(500);
    expect(VIEW_HOLD_MS).toBe(1200);
  });

  it("resolves the defaults when a manifest declares no views (0.1.3 compatible)", () => {
    expect(resolveViewPresets(undefined)).toEqual({
      body: { center: [0.5, 0.5], scale: 1 },
      face: { center: [0.5, 0.22], scale: 2 },
    });
    expect(resolveViewPresets(null)).toEqual({
      body: { center: [0.5, 0.5], scale: 1 },
      face: { center: [0.5, 0.22], scale: 2 },
    });
    expect(resolveViewPresets({})).toEqual({
      body: { center: [0.5, 0.5], scale: 1 },
      face: { center: [0.5, 0.22], scale: 2 },
    });
  });

  it("parses and overlays declared views, keeping extra named presets", () => {
    const views = resolveViewPresets({
      body: { center: [0.5, 0.5], scale: 1.0 },
      face: { center: [0.5, 0.17], scale: 2.4 },
      bust: { center: [0.5, 0.3], scale: 1.8 },
    });
    expect(views.face).toEqual({ center: [0.5, 0.17], scale: 2.4 });
    expect(views.bust).toEqual({ center: [0.5, 0.3], scale: 1.8 });
    expect(views.body).toEqual({ center: [0.5, 0.5], scale: 1 });
  });

  it("accepts a partial views object and keeps the built-in defaults for the rest", () => {
    const views = resolveViewPresets({ face: { center: [0.5, 0.17], scale: 2.4 } });
    expect(views.body).toEqual({ center: [0.5, 0.5], scale: 1 });
    expect(views.face).toEqual({ center: [0.5, 0.17], scale: 2.4 });
  });

  it("derives the face preset from manifest anchors when no face view is declared", () => {
    expect(resolveViewPresets(undefined, { face: [0.4, 0.2] }).face).toEqual({
      center: [0.4, 0.2],
      scale: 2,
    });
    expect(resolveViewPresets(undefined, { head: { x: 0.45, y: 0.18, scale: 2.6 } }).face).toEqual(
      { center: [0.45, 0.18], scale: 2.6 },
    );
    expect(
      resolveViewPresets(undefined, { face: { center: [0.3, 0.1], scale: 3 } }).face,
    ).toEqual({ center: [0.3, 0.1], scale: 3 });
    // An explicit `views.face` wins over anchors.
    expect(
      resolveViewPresets({ face: { center: [0.5, 0.17], scale: 2.4 } }, { face: [0.4, 0.2] })
        .face,
    ).toEqual({ center: [0.5, 0.17], scale: 2.4 });
  });

  it("normalises out-of-range presets (centre clamped, scale >= 1)", () => {
    expect(parseViewPreset({ center: [-1, 2], scale: 0.2 })).toEqual({
      center: [0, 1],
      scale: 1,
    });
    expect(parseViewPreset({ center: [0.5, 0.5], scale: 0 })).toBeNull();
    expect(parseViewPreset({ center: [0.5], scale: 1 })).toBeNull();
    expect(parseViewPreset({ center: [Number.NaN, 0.5], scale: 1 })).toBeNull();
    expect(parseViewPreset("nope")).toBeNull();
  });

  it("reports malformed views entries without throwing", () => {
    const notObject = parseViewPresets("nope");
    expect(notObject.declared).toEqual({});
    expect(notObject.issues).toHaveLength(1);

    const parsed = parseViewPresets({
      body: { center: [0.5, 0.5], scale: 1 },
      face: { center: [0.5, 0.5], scale: "big" },
    });
    expect(parsed.declared.body).toEqual({ center: [0.5, 0.5], scale: 1 });
    expect(parsed.declared.face).toBeUndefined();
    expect(parsed.issues.map((issue) => issue.name)).toEqual(["face"]);
  });

  it("clamps interactive presets: scale [1, 4] and centre inside the artboard", () => {
    expect(clampViewPreset({ center: [-0.2, 1.4], scale: 9 })).toEqual({
      center: [0, 1],
      scale: 4,
    });
    expect(clampViewPreset({ center: [0.2, 0.3], scale: 0.4 })).toEqual({
      center: [0.2, 0.3],
      scale: 1,
    });
    expect(clampViewPreset({ center: [0.2, 0.3], scale: 6 }, { maxScale: 8 }).scale).toBe(6);
  });

  it("resolves named and explicit targets", () => {
    const views = resolveViewPresets();
    expect(resolveViewTarget(views, "face")).toEqual(VIEW_DEFAULTS.face);
    expect(resolveViewTarget(views, "nope")).toBeNull();
    expect(resolveViewTarget({}, { center: [0.2, 0.4], scale: 2 })).toEqual({
      center: [0.2, 0.4],
      scale: 2,
    });
  });
});

describe("easing + transitions", () => {
  it("eases cubic-in-out with halfway at 0.5", () => {
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(0.5)).toBeCloseTo(0.5, 9);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(-1)).toBe(0);
    expect(easeInOutCubic(2)).toBe(1);
    expect(easeInOutCubic(0.25)).toBeCloseTo(0.0625, 9);
    expect(easeInOutCubic(0.75)).toBeCloseTo(0.9375, 9);
  });

  it("lerps centre and scale linearly", () => {
    expect(
      lerpViewPreset(
        { center: [0.5, 0.5], scale: 1 },
        { center: [0.5, 0.25], scale: 2 },
        0.5,
      ),
    ).toEqual({ center: [0.5, 0.375], scale: 1.5 });
  });

  it("samples a transition at its eased progress and completes exactly", () => {
    const transition = startViewTransition(
      { center: [0.5, 0.5], scale: 1 },
      { center: [0.5, 0.22], scale: 2 },
      500,
    );
    expect(sampleViewTransition(transition)).toEqual({ center: [0.5, 0.5], scale: 1 });

    const half = stepViewTransition(transition, 250);
    expect(half.done).toBe(false);
    expect(half.view?.center[1]).toBeCloseTo(0.36, 9);
    expect(half.view?.scale).toBeCloseTo(1.5, 9);

    const rest = stepViewTransition(half.transition, 250);
    expect(rest.done).toBe(true);
    expect(rest.transition).toBeNull();
    expect(rest.view).toEqual({ center: [0.5, 0.22], scale: 2 });
  });

  it("snaps when durationMs <= 0 and clamps dt", () => {
    const snap = startViewTransition(
      { center: [0.5, 0.5], scale: 1 },
      { center: [0.5, 0.2], scale: 2.5 },
      0,
    );
    const stepped = stepViewTransition(snap, 999);
    expect(stepped.done).toBe(true);
    expect(stepped.view).toEqual({ center: [0.5, 0.2], scale: 2.5 });

    const negative = stepViewTransition(
      startViewTransition({ center: [0, 0], scale: 1 }, { center: [1, 1], scale: 2 }, 100),
      -50,
    );
    expect(negative.view).toEqual({ center: [0, 0], scale: 1 });
    expect(stepViewTransition(null, 16)).toEqual({ transition: null, view: null, done: true });
  });
});

describe("auto-zoom selector truth table", () => {
  const base: AutoZoomInput = {
    speaking: false,
    expressionKey: "neutral",
    expressionChanged: false,
    lastActivityAt: null,
    now: 10_000,
    override: false,
  };

  const cases: Array<{
    name: string;
    input: Partial<AutoZoomInput>;
    view: string | null;
    reason: string;
    active: boolean;
  }> = [
    // override wins over everything, including speaking and reactions
    {
      name: "override while speaking",
      input: { override: true, speaking: true },
      view: null,
      reason: "override",
      active: false,
    },
    {
      name: "override while reacting",
      input: { override: true, expressionKey: "joy", expressionChanged: true },
      view: null,
      reason: "override",
      active: false,
    },
    {
      name: "override while idle",
      input: { override: true },
      view: null,
      reason: "override",
      active: false,
    },
    // speaking holds face regardless of the hold window
    {
      name: "speaking",
      input: { speaking: true },
      view: "face",
      reason: "speaking",
      active: true,
    },
    {
      name: "speaking long after the last activity",
      input: { speaking: true, lastActivityAt: 0 },
      view: "face",
      reason: "speaking",
      active: true,
    },
    // strong reaction: non-neutral key change
    {
      name: "strong reaction joy",
      input: { expressionKey: "joy", expressionChanged: true },
      view: "face",
      reason: "reaction",
      active: true,
    },
    {
      name: "strong reaction custom key",
      input: { expressionKey: "smug", expressionChanged: true },
      view: "face",
      reason: "reaction",
      active: true,
    },
    {
      name: "unchanged non-neutral key is not a new reaction",
      input: { expressionKey: "joy", expressionChanged: false, lastActivityAt: 9_000 },
      view: "face", // still inside the hold window (1000 < 1200)
      reason: "hold",
      active: true,
    },
    {
      name: "neutral change is not a reaction",
      input: { expressionKey: "neutral", expressionChanged: true },
      view: "body",
      reason: "idle",
      active: false,
    },
    {
      name: "empty key change is not a reaction",
      input: { expressionKey: "", expressionChanged: true },
      view: "body",
      reason: "idle",
      active: false,
    },
    // hold window after the last activity
    {
      name: "within hold",
      input: { lastActivityAt: 9_000, now: 10_000 },
      view: "face",
      reason: "hold",
      active: true,
    },
    {
      name: "hold just expired",
      input: { lastActivityAt: 8_800, now: 10_000 },
      view: "body",
      reason: "idle",
      active: false,
    },
    {
      name: "exact hold boundary returns to body",
      input: { lastActivityAt: 8_800, now: 10_000 },
      view: "body",
      reason: "idle",
      active: false,
    },
    {
      name: "after hold with non-neutral key (no new change)",
      input: { expressionKey: "joy", expressionChanged: false, lastActivityAt: 0, now: 10_000 },
      view: "body",
      reason: "idle",
      active: false,
    },
    {
      name: "never active",
      input: {},
      view: "body",
      reason: "idle",
      active: false,
    },
  ];

  it.each(cases)("$name", ({ input, view, reason, active }) => {
    const decision = selectAutoView({ ...base, ...input });
    expect(decision.view).toBe(view);
    expect(decision.reason).toBe(reason);
    expect(decision.active).toBe(active);
  });

  it("computes remaining hold and honours custom options", () => {
    const decision = selectAutoView(
      { ...base, lastActivityAt: 9_700, now: 10_000 },
      { holdMs: 500 },
    );
    expect(decision.view).toBe("face");
    expect(decision.reason).toBe("hold");
    expect(decision.remainingHoldMs).toBe(200);

    const custom = selectAutoView(
      { ...base, speaking: true },
      { faceView: "closeup", bodyView: "wide" },
    );
    expect(custom.view).toBe("closeup");

    expect(
      selectAutoView(
        { ...base, expressionChanged: true, expressionKey: "neutral" },
        { neutralKey: "neutral" },
      ).view,
    ).toBe("body");
    expect(
      selectAutoView(
        { ...base, expressionChanged: true, expressionKey: "calm" },
        { neutralKey: "calm" },
      ).view,
    ).toBe("body");
  });
});

describe("view transform math (viewFrameForAlign)", () => {
  const canvas = { minX: 0, minY: 0, maxX: 640, maxY: 480 };

  it("is the identity frame at the default body view", () => {
    const content = { minX: 0, minY: 0, maxX: 500, maxY: 500 };
    expect(viewFrameForAlign(canvas, content, VIEW_DEFAULTS.body, "contain")).toEqual(canvas);
    expect(viewFrameForAlign(canvas, content, VIEW_DEFAULTS.body, "cover")).toEqual(canvas);
    expect(viewFrameForAlign(canvas, content, VIEW_DEFAULTS.body, "fill")).toEqual(canvas);
  });

  it("maps the focus point to the viewport centre for contain/cover/fill", () => {
    const content = { minX: 0, minY: 0, maxX: 500, maxY: 500 };
    const view: ViewPreset = { center: [0.5, 0.22], scale: 2 };
    for (const fit of ["contain", "cover", "fill"] as const) {
      const frame = viewFrameForAlign(canvas, content, view, fit);
      const focus: [number, number] = [view.center[0] * 500, view.center[1] * 500];
      const mapped = alignMap(frame, content, focus, fit);
      expect(mapped[0], fit).toBeCloseTo(320, 6);
      expect(mapped[1], fit).toBeCloseTo(240, 6);
      // magnification: the distance between two artboard points scales by `view.scale`
      const a: [number, number] = [0, 0];
      const b: [number, number] = [500, 500];
      const base = alignMap(canvas, content, b, fit);
      const baseA = alignMap(canvas, content, a, fit);
      const zoomed = alignMap(frame, content, b, fit);
      const zoomedA = alignMap(frame, content, a, fit);
      expect(zoomed[0] - zoomedA[0], fit).toBeCloseTo((base[0] - baseA[0]) * view.scale, 6);
      expect(zoomed[1] - zoomedA[1], fit).toBeCloseTo((base[1] - baseA[1]) * view.scale, 6);
    }
  });

  it("handles a portrait artboard in a landscape stage (letterboxed contain)", () => {
    // 1024x1536 artboard, 1080x2400 phone viewport, face preset from the brief.
    const phone = { minX: 0, minY: 0, maxX: 1080, maxY: 2400 };
    const portrait = { minX: 0, minY: 0, maxX: 1024, maxY: 1536 };
    const view: ViewPreset = { center: [0.5, 0.17], scale: 2.4 };
    const frame = viewFrameForAlign(phone, portrait, view, "contain");
    const mapped = alignMap(frame, portrait, [0.5 * 1024, 0.17 * 1536], "contain");
    expect(mapped[0]).toBeCloseTo(540, 6);
    expect(mapped[1]).toBeCloseTo(1200, 6);
    // 1024x1536 in 1080x2400 contain -> fitted 1080x1620, scaled 2.4
    expect(frame.maxX - frame.minX).toBeCloseTo(1080 * 2.4, 6);
    expect(frame.maxY - frame.minY).toBeCloseTo(2400 * 2.4, 6);
  });

  it("handles a non-zero content origin and returns the frame for junk sizes", () => {
    const shifted = { minX: 100, minY: 50, maxX: 600, maxY: 550 };
    const view: ViewPreset = { center: [0.25, 0.75], scale: 1.5 };
    const frame = viewFrameForAlign(canvas, shifted, view, "contain");
    const mapped = alignMap(
      frame,
      shifted,
      [100 + 0.25 * 500, 50 + 0.75 * 500],
      "contain",
    );
    expect(mapped[0]).toBeCloseTo(320, 6);
    expect(mapped[1]).toBeCloseTo(240, 6);

    const empty = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    expect(viewFrameForAlign(canvas, empty, view, "contain")).toEqual(canvas);
  });

  it("fits content boxes and round-trips screen <-> artboard points", () => {
    const fitted = fitContentSize(
      { width: 1080, height: 2400 },
      { width: 1024, height: 1536 },
      "contain",
    );
    expect(fitted.width).toBeCloseTo(1080, 6);
    expect(fitted.height).toBeCloseTo(1620, 6);

    const view: ViewPreset = { center: [0.5, 0.17], scale: 2.4 };
    const screen = viewPointToScreen([0.3, 0.4], view, fitted, { width: 1080, height: 2400 });
    const back = screenToViewPoint(screen, view, fitted, { width: 1080, height: 2400 });
    expect(back[0]).toBeCloseTo(0.3, 9);
    expect(back[1]).toBeCloseTo(0.4, 9);
  });

  it("centres the focus point at the viewport centre (gesture mapping consistency)", () => {
    const viewport = { width: 1080, height: 2400 };
    const fitted = { width: 1080, height: 1620 };
    const view: ViewPreset = { center: [0.4, 0.3], scale: 2 };
    const screen = viewPointToScreen([0.4, 0.3], view, fitted, viewport);
    expect(screen).toEqual([540, 1200]);
  });
});

describe("gesture math", () => {
  const viewport = { width: 1000, height: 1000 };
  const fitted = { width: 1000, height: 1000 };

  it("pans opposite the drag and clamps the centre inside the artboard", () => {
    const view: ViewPreset = { center: [0.5, 0.5], scale: 2 };
    const moved = panViewBy(view, 100, -50, fitted);
    expect(moved.center[0]).toBeCloseTo(0.45, 9);
    expect(moved.center[1]).toBeCloseTo(0.525, 9);
    expect(moved.scale).toBe(2);

    const clamped = panViewBy(view, 10_000, 10_000, fitted);
    expect(clamped.center).toEqual([0, 0]);
  });

  it("pinches around the midpoint and clamps scale to [1, maxScale]", () => {
    const view: ViewPreset = { center: [0.5, 0.5], scale: 2 };
    const zoomed = pinchView(view, [500, 500], 100, [500, 500], 200, fitted, viewport);
    expect(zoomed.scale).toBe(4);
    expect(zoomed.center[0]).toBeCloseTo(0.5, 9);
    expect(zoomed.center[1]).toBeCloseTo(0.5, 9);

    const capped = pinchView(view, [500, 500], 100, [500, 500], 10_000, fitted, viewport);
    expect(capped.scale).toBe(4);

    const zoomedOut = pinchView(
      { center: [0.5, 0.5], scale: 3 },
      [500, 500],
      200,
      [500, 500],
      10,
      fitted,
      viewport,
    );
    expect(zoomedOut.scale).toBe(1);
  });

  it("keeps the artboard point under the midpoint when pinching off-centre", () => {
    const view: ViewPreset = { center: [0.5, 0.5], scale: 2 };
    const startCentroid: [number, number] = [600, 400];
    const anchorBefore = screenToViewPoint(startCentroid, view, fitted, viewport);
    const zoomed = pinchView(view, startCentroid, 100, startCentroid, 150, fitted, viewport);
    expect(zoomed.scale).toBe(3);
    const anchorAfter = screenToViewPoint(startCentroid, zoomed, fitted, viewport);
    expect(anchorAfter[0]).toBeCloseTo(anchorBefore[0], 9);
    expect(anchorAfter[1]).toBeCloseTo(anchorBefore[1], 9);

    // Two-finger drag (centroid moves without scale change) pans.
    const panned = pinchView(zoomed, startCentroid, 100, [650, 400], 100, fitted, viewport);
    expect(panned.scale).toBeCloseTo(zoomed.scale, 9);
    expect(panned.center[0]).toBeLessThan(zoomed.center[0]);
  });

  it("viewsEqual compares geometry with tolerance", () => {
    expect(viewsEqual({ center: [0.5, 0.5], scale: 1 }, { center: [0.5, 0.5], scale: 1 })).toBe(
      true,
    );
    expect(
      viewsEqual({ center: [0.5, 0.5], scale: 1 }, { center: [0.5, 0.500001], scale: 1 }),
    ).toBe(false);
  });
});
