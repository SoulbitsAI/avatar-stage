import { describe, expect, it } from "vitest";

import {
  VrmFaceChannel,
  blendGradeWeights,
  classifyFaceMorph,
  type VrmFaceGroupWeights,
} from "../../../src/adapters/vrm/face.js";
import type { VrmGradeSpec } from "../../../src/adapters/vrm/manifest.js";
import { FakeMorphMesh, FakeNode } from "./fakes.js";

function face(root: FakeMorphMesh | FakeNode) {
  return new VrmFaceChannel(root);
}

function weights(partial: Partial<VrmFaceGroupWeights> = {}): VrmFaceGroupWeights {
  return {
    eyes: partial.eyes ?? {},
    brows: partial.brows ?? {},
    mouth: partial.mouth ?? {},
  };
}

function grade(
  at: number,
  partial: Partial<VrmGradeSpec> = {},
): VrmGradeSpec {
  return {
    at,
    preset: null,
    morphs: {},
    mouth: {},
    closesEyes: false,
    eyesOpen: null,
    closedEyesMaxSeconds: 5,
    closedEyesWhile: "speaking",
    ...partial,
  };
}

describe("VrmFaceChannel", () => {
  it("classifies Eye, Eyebrow and Mouth morph names", () => {
    expect(classifyFaceMorph("Eye Happy")).toBe("eyes");
    expect(classifyFaceMorph("Eyebrow Smug")).toBe("brows");
    expect(classifyFaceMorph("Brow Angry")).toBe("brows");
    expect(classifyFaceMorph("Mouth Big A")).toBe("mouth");
    expect(classifyFaceMorph("Unknown Shape", "brows")).toBe("brows");
  });

  it("classifies the renamed eyes, brows and mouth vocabulary by its name", () => {
    expect(classifyFaceMorph("brows_serious")).toBe("brows");
    expect(classifyFaceMorph("brows_default")).toBe("brows");
    expect(classifyFaceMorph("mouth_excited_broad_closed")).toBe("mouth");
    expect(classifyFaceMorph("mouth_small_a")).toBe("mouth");
    for (const name of ["eyes_happy", "eyes_closed", "eyes_happy_closed", "eyes_impatient"]) {
      expect(classifyFaceMorph(name), name).toBe("eyes");
      expect(classifyFaceMorph(name, "brows"), name).toBe("brows");
    }
    expect(classifyFaceMorph("tears_01")).toBe("eyes");
    expect(classifyFaceMorph("expression_arousal_01")).toBe("eyes");
  });

  it("routes a grade's eyes and brows shapes to their own groups by name", () => {
    const mesh = new FakeMorphMesh("Body", ["eyes_serious", "brows_serious"]);
    const channel = face(mesh);
    channel.setGradedExpression(
      [grade(0.5, { morphs: { eyes_serious: 1, brows_serious: 0.4 } })],
      { intensity: 0.5, crossfadeMs: 0, resetRule: true },
    );
    channel.apply();
    expect(channel.getTargetWeight("eyes", "eyes_serious")).toBeCloseTo(1, 6);
    expect(channel.getTargetWeight("brows", "brows_serious")).toBeCloseTo(0.4, 6);
    expect(channel.getTargetWeight("brows", "eyes_serious")).toBe(0);
    expect(channel.getTargetWeight("eyes", "brows_serious")).toBe(0);
    expect(mesh.value("eyes_serious")).toBeCloseTo(1, 6);
    expect(mesh.value("brows_serious")).toBeCloseTo(0.4, 6);
  });

  it("finds morph targets on nested meshes and reports missing names once", () => {
    const root = new FakeNode("Root");
    const mesh = new FakeMorphMesh("Body", ["Eye Happy", "Eyebrow Smug", "Mouth Happy (Broad)"]);
    root.add(mesh);
    const channel = face(root);
    expect(channel.hasMorph("Eye Happy")).toBe(true);
    expect(channel.missingMorphs(["Eye Happy", "No Such Eye", "No Such Eye", "No Mouth"])).toEqual([
      "No Such Eye",
      "No Mouth",
    ]);
  });

  it("cross-fades each group's targets within the budget and fades old targets out", () => {
    const mesh = new FakeMorphMesh("Body", ["Eye Happy", "Eye Sad", "Eyebrow Smug", "Mouth Happy (Broad)"]);
    const channel = face(mesh);
    channel.setExpression(
      weights({
        eyes: { "Eye Happy": 1 },
        brows: { "Eyebrow Smug": 0.5 },
        mouth: { "Mouth Happy (Broad)": 0.8 },
      }),
      { crossfadeMs: 300 },
    );
    channel.update(150);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBeGreaterThan(0);
    expect(mesh.value("Eye Happy")).toBeLessThan(1);
    expect(mesh.value("Eyebrow Smug")).toBeGreaterThan(0);
    expect(mesh.value("Eyebrow Smug")).toBeLessThan(0.5);
    expect(mesh.value("Mouth Happy (Broad)")).toBeLessThan(0.8);
    channel.update(1000);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBe(1);
    expect(mesh.value("Eyebrow Smug")).toBe(0.5);
    expect(mesh.value("Mouth Happy (Broad)")).toBe(0.8);

    // Switch eyes: the old eye fades out while the new one fades in.
    channel.setExpression(weights({ eyes: { "Eye Sad": 1 } }), { crossfadeMs: 300 });
    channel.update(150);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBeGreaterThan(0);
    expect(mesh.value("Eye Happy")).toBeLessThan(1);
    expect(mesh.value("Eye Sad")).toBeGreaterThan(0);
    expect(mesh.value("Eye Sad")).toBeLessThan(1);
    channel.update(1000);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBe(0);
    expect(mesh.value("Eye Sad")).toBe(1);
  });

  it("snaps with crossfadeMs <= 0", () => {
    const mesh = new FakeMorphMesh("Body", ["Eye Happy"]);
    const channel = face(mesh);
    channel.setExpression(weights({ eyes: { "Eye Happy": 1 } }), { crossfadeMs: 0 });
    channel.update(0);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBe(1);
  });

  it("scales all groups by intensity unless scaleWithIntensity is false", () => {
    const mesh = new FakeMorphMesh("Body", ["Eye Happy", "Mouth Happy (Broad)"]);
    const channel = face(mesh);
    channel.setExpression(
      weights({ eyes: { "Eye Happy": 1 }, mouth: { "Mouth Happy (Broad)": 0.8 } }),
      { intensity: 0.3, crossfadeMs: 0 },
    );
    channel.update(0);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.3, 6);
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.24, 6);

    channel.setExpression(
      weights({ eyes: { "Eye Happy": 1 }, mouth: { "Mouth Happy (Broad)": 0.8 } }),
      { intensity: 0.3, scaleWithIntensity: false, crossfadeMs: 0 },
    );
    channel.update(0);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBe(1);
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.8, 6);
  });

  it("yields only the mouth group by 1 - viseme weight", () => {
    const mesh = new FakeMorphMesh("Body", ["Eye Happy", "Eyebrow Smug", "Mouth Happy (Broad)"]);
    const channel = face(mesh);
    channel.setExpression(
      weights({
        eyes: { "Eye Happy": 1 },
        brows: { "Eyebrow Smug": 0.5 },
        mouth: { "Mouth Happy (Broad)": 0.8 },
      }),
      { crossfadeMs: 0 },
    );
    channel.update(0);
    channel.apply();
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.8, 6);

    channel.setMouthYield(1);
    channel.apply();
    expect(mesh.value("Eye Happy")).toBe(1);
    expect(mesh.value("Eyebrow Smug")).toBe(0.5);
    expect(mesh.value("Mouth Happy (Broad)")).toBe(0);

    channel.setMouthYield(0.5);
    channel.apply();
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.4, 6);
  });

  it("adds raw viseme and blink layers and clamps the sum", () => {
    const mesh = new FakeMorphMesh("Body", ["Mouth Big A", "Eye Closed", "Eye Happy"]);
    const channel = face(mesh);
    channel.setExpression(weights({ eyes: { "Eye Happy": 0.4 } }), { crossfadeMs: 0 });
    channel.setVisemeMorphs({ "Mouth Big A": 1 }, 0.5);
    channel.setBlinkMorphs({ "Eye Closed": 1, "Eye Happy": 1 }, 0.8);
    channel.update(0);
    channel.apply();
    expect(mesh.value("Mouth Big A")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Closed")).toBeCloseTo(0.8, 6);
    expect(mesh.value("Eye Happy")).toBeCloseTo(1, 6);

    channel.setVisemeMorphs(null, 0);
    channel.setBlinkMorphs(null, 0);
    channel.apply();
    expect(mesh.value("Mouth Big A")).toBe(0);
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.4, 6);
  });

  it("blends neighbouring grades at and between their at values (0.12.0)", () => {
    const grades = [
      grade(0.1, {
        morphs: { "Eye Smiling": 0.8, "Eyebrow Smug": 0.4 },
        mouth: { "Mouth Happy (Slight)": 1 },
      }),
      grade(0.4, {
        morphs: { "Eye Happy": 0.6 },
        mouth: { "Mouth Happy (Moderate)": 0.8 },
      }),
      grade(0.8, {
        morphs: { "Eye Closed": 1 },
        mouth: { "Mouth Happy (Broad)": 0.5 },
      }),
    ];
    expect(blendGradeWeights(grades, 0)).toEqual([1, 0, 0]);
    expect(blendGradeWeights(grades, 0.1)).toEqual([1, 0, 0]);
    expect(blendGradeWeights(grades, 0.25)[0]).toBeCloseTo(0.5, 6);
    expect(blendGradeWeights(grades, 0.25)[1]).toBeCloseTo(0.5, 6);
    expect(blendGradeWeights(grades, 0.4)).toEqual([0, 1, 0]);
    expect(blendGradeWeights(grades, 0.6)[1]).toBeCloseTo(0.5, 6);
    expect(blendGradeWeights(grades, 0.6)[2]).toBeCloseTo(0.5, 6);
    expect(blendGradeWeights(grades, 0.8)).toEqual([0, 0, 1]);
    expect(blendGradeWeights(grades, 1)).toEqual([0, 0, 1]);

    const mesh = new FakeMorphMesh("Body", [
      "Eye Smiling",
      "Eyebrow Smug",
      "Mouth Happy (Slight)",
      "Eye Happy",
      "Mouth Happy (Moderate)",
      "Eye Closed",
      "Mouth Happy (Broad)",
    ]);
    const channel = face(mesh);

    // Below the first grade's at: the nearest (first) face holds; unscaled.
    channel.setGradedExpression(grades, { intensity: 0, crossfadeMs: 0, resetRule: true });
    channel.apply();
    expect(mesh.value("Eye Smiling")).toBeCloseTo(0.8, 6);
    expect(mesh.value("Mouth Happy (Slight)")).toBe(1);
    expect(mesh.value("Eye Happy")).toBe(0);

    // Between 0.1 and 0.4 at 0.25: linear half/half.
    channel.setGradedExpression(grades, {
      intensity: 0.25,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.apply();
    expect(mesh.value("Eye Smiling")).toBeCloseTo(0.4, 6);
    expect(mesh.value("Eyebrow Smug")).toBeCloseTo(0.2, 6);
    expect(mesh.value("Mouth Happy (Slight)")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.3, 6);
    expect(mesh.value("Mouth Happy (Moderate)")).toBeCloseTo(0.4, 6);

    // Exactly at a middle grade: that face in full.
    channel.setGradedExpression(grades, {
      intensity: 0.4,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.apply();
    expect(mesh.value("Eye Smiling")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.6, 6);
    expect(mesh.value("Mouth Happy (Moderate)")).toBeCloseTo(0.8, 6);

    // Between 0.4 and 0.8 at 0.6: half/half.
    channel.setGradedExpression(grades, {
      intensity: 0.6,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.apply();
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.3, 6);
    expect(mesh.value("Eye Closed")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Mouth Happy (Moderate)")).toBeCloseTo(0.4, 6);
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.25, 6);

    // At the last grade and above it: the last face holds.
    channel.setGradedExpression(grades, {
      intensity: 1,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.apply();
    expect(mesh.value("Eye Closed")).toBe(1);
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Happy")).toBe(0);

    // scaleWithIntensity defaults to false for grades; true scales the blend.
    channel.setGradedExpression(grades, {
      intensity: 0.25,
      scaleWithIntensity: true,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.apply();
    expect(mesh.value("Eye Smiling")).toBeCloseTo(0.1, 6);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.075, 6);
  });

  it("applies the closing-eyes rule while speaking, pauses when silent, spends once, and resets on key change (0.12.0)", () => {
    const mesh = new FakeMorphMesh("Body", [
      "Eye Smiling",
      "Eye Happy",
      "Eye Closed",
      "Eye Closed 2",
      "Eyebrow Smug",
      "Mouth Happy (Broad)",
      "Eye Blink",
    ]);
    const channel = face(mesh);
    const grades = [
      grade(0, {
        morphs: { "Eye Smiling": 1 },
        mouth: { "Mouth Happy (Slight)": 1 },
      }),
      grade(0.45, {
        morphs: { "Eye Happy": 1 },
        mouth: { "Mouth Happy (Moderate)": 1 },
      }),
      grade(0.75, {
        morphs: { "Eye Closed": 1, "Eyebrow Smug": 0.5 },
        mouth: { "Mouth Happy (Broad)": 1 },
        closesEyes: true,
        eyesOpen: { "Eye Happy": 0.9 },
        closedEyesMaxSeconds: 5,
        closedEyesWhile: "speaking",
      }),
    ];
    channel.setBlinkMorphs({ "Eye Blink": 1 }, 0.25);

    // Silent: the open alternative (`eyesOpen`) replaces the eyes while the
    // grade's brows and mouth stay.
    channel.setGradedExpression(grades, {
      intensity: 0.75,
      speaking: false,
      crossfadeMs: 0,
      resetRule: true,
    });
    channel.apply();
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.9, 6);
    expect(mesh.value("Eyebrow Smug")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Mouth Happy (Broad)")).toBe(1);
    expect(mesh.value("Eye Blink")).toBeCloseTo(0.25, 6);

    // Silent time does not spend the budget.
    channel.update(10_000, { speaking: false });
    channel.apply();
    expect(channel.isGradeClosedEyesSpent(2)).toBe(false);
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.9, 6);

    // Speaking: closed eyes shown; 4s of shown time still closed.
    channel.update(4_000, { speaking: true });
    channel.apply();
    expect(channel.isGradeClosedEyesSpent(2)).toBe(false);
    expect(mesh.value("Eye Closed")).toBe(1);
    expect(mesh.value("Eye Happy")).toBe(0);
    expect(mesh.value("Eyebrow Smug")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Blink")).toBeCloseTo(0.25, 6);

    // Silence pauses the budget without losing the 4s already counted.
    channel.update(10_000, { speaking: false });
    channel.apply();
    expect(channel.isGradeClosedEyesSpent(2)).toBe(false);
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.9, 6);

    // One more second of speaking spends the 5s budget and opens the eyes.
    channel.update(1_000, { speaking: true });
    channel.apply();
    expect(channel.isGradeClosedEyesSpent(2)).toBe(true);
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.9, 6);

    // Once spent it holds the open alternative while still speaking...
    channel.update(1_000, { speaking: true });
    channel.apply();
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.9, 6);

    // ...and an intensity update for the same expression does not reset it.
    channel.setGradedExpression(grades, {
      intensity: 1,
      speaking: true,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.apply();
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.9, 6);

    // A key change (resetRule) resets the budget and the closed eyes return.
    channel.setGradedExpression(grades, {
      intensity: 1,
      speaking: true,
      crossfadeMs: 0,
      resetRule: true,
    });
    channel.apply();
    expect(channel.isGradeClosedEyesSpent(2)).toBe(false);
    expect(mesh.value("Eye Closed")).toBe(1);
    expect(mesh.value("Eye Happy")).toBe(0);
  });

  it("falls back to the nearest lower non-closing grade's eyes and to no eyes when none exists (0.12.0)", () => {
    const mesh = new FakeMorphMesh("Body", [
      "Eye First",
      "Eye Lower",
      "Eye Closed A",
      "Eye Closed B",
      "Eyebrow Closed",
      "Mouth Lower",
      "Mouth Closed",
    ]);
    const channel = face(mesh);
    const grades = [
      grade(0, {
        morphs: { "Eye First": 1 },
        mouth: { "Mouth Lower": 1 },
      }),
      grade(0.3, {
        morphs: { "Eye Lower": 1 },
        mouth: { "Mouth Lower": 1 },
      }),
      grade(0.5, {
        morphs: { "Eye Closed A": 1, "Eyebrow Closed": 0.4 },
        mouth: { "Mouth Closed": 1 },
        closesEyes: true,
      }),
      grade(0.7, {
        morphs: { "Eye Closed B": 1 },
        mouth: { "Mouth Closed": 1 },
        closesEyes: true,
      }),
    ];
    channel.setGradedExpression(grades, {
      intensity: 0.7,
      speaking: false,
      crossfadeMs: 0,
      resetRule: true,
    });
    channel.apply();
    expect(mesh.value("Eye Closed B")).toBe(0);
    expect(mesh.value("Eye Closed A")).toBe(0);
    expect(mesh.value("Eye Lower")).toBe(1);
    expect(mesh.value("Eye First")).toBe(0);
    expect(mesh.value("Mouth Closed")).toBe(1);

    // At 0.5 (the first closing grade), fallback skips the closing grade at
    // 0.7 and still uses the nearest lower non-closing grade (0.3); brows stay.
    channel.setGradedExpression(grades, {
      intensity: 0.5,
      speaking: false,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.apply();
    expect(mesh.value("Eye Closed A")).toBe(0);
    expect(mesh.value("Eye Lower")).toBe(1);
    expect(mesh.value("Eyebrow Closed")).toBeCloseTo(0.4, 6);

    // No lower non-closing grade: writes no eye shapes, brows and mouth stay.
    const firstClosing = [
      grade(0, {
        morphs: { "Eye Closed A": 1, "Eyebrow Closed": 0.4 },
        mouth: { "Mouth Closed": 1 },
        closesEyes: true,
      }),
    ];
    channel.setGradedExpression(firstClosing, {
      intensity: 0,
      speaking: false,
      crossfadeMs: 0,
      resetRule: true,
    });
    channel.apply();
    expect(mesh.value("Eye Closed A")).toBe(0);
    expect(mesh.value("Eye Lower")).toBe(0);
    expect(mesh.value("Eyebrow Closed")).toBeCloseTo(0.4, 6);
    expect(mesh.value("Mouth Closed")).toBe(1);
  });

  it("supports closedEyesWhile always with a custom max seconds (0.12.0)", () => {
    const mesh = new FakeMorphMesh("Body", ["Eye Open", "Eye Closed", "Mouth Happy"]);
    const channel = face(mesh);
    const grades = [
      grade(0, {
        morphs: { "Eye Closed": 1 },
        mouth: { "Mouth Happy": 1 },
        closesEyes: true,
        eyesOpen: { "Eye Open": 1 },
        closedEyesMaxSeconds: 2,
        closedEyesWhile: "always",
      }),
    ];
    channel.setGradedExpression(grades, {
      intensity: 0,
      speaking: false,
      crossfadeMs: 0,
      resetRule: true,
    });
    channel.apply();
    expect(mesh.value("Eye Closed")).toBe(1);

    // Always closes silently; 1.5s still closed, at 2s budget spent -> open.
    channel.update(1_500, { speaking: false });
    channel.apply();
    expect(mesh.value("Eye Closed")).toBe(1);
    expect(mesh.value("Eye Open")).toBe(0);
    channel.update(500, { speaking: false });
    channel.apply();
    expect(channel.isGradeClosedEyesSpent(0)).toBe(true);
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Eye Open")).toBe(1);

    // Reset on key change allows the closed eyes again.
    channel.setGradedExpression(grades, {
      intensity: 0,
      speaking: false,
      crossfadeMs: 0,
      resetRule: true,
    });
    channel.apply();
    expect(mesh.value("Eye Closed")).toBe(1);
  });

  it("blends a closing grade with its neighbour using the allowed eyes (0.12.0)", () => {
    const mesh = new FakeMorphMesh("Body", [
      "Eye Open",
      "Eye Alt",
      "Eye Closed",
      "Mouth A",
      "Mouth B",
    ]);
    const channel = face(mesh);
    const grades = [
      grade(0.4, {
        morphs: { "Eye Open": 1 },
        mouth: { "Mouth A": 1 },
      }),
      grade(0.8, {
        morphs: { "Eye Closed": 1 },
        mouth: { "Mouth B": 1 },
        closesEyes: true,
        eyesOpen: { "Eye Alt": 1 },
        closedEyesWhile: "speaking",
      }),
    ];
    channel.setGradedExpression(grades, {
      intensity: 0.6,
      speaking: false,
      crossfadeMs: 0,
      resetRule: true,
    });
    channel.apply();
    expect(mesh.value("Eye Open")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Alt")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Closed")).toBe(0);
    expect(mesh.value("Mouth A")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Mouth B")).toBeCloseTo(0.5, 6);

    channel.update(16, { speaking: true });
    channel.apply();
    expect(mesh.value("Eye Open")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Closed")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eye Alt")).toBe(0);
  });

  it("reports whether the expression has the eyes closed, from the moment the closing grade's weight rises (0.12.2)", () => {
    const mesh = new FakeMorphMesh("Body", ["Eye Open", "Eye Happy", "Eye Closed", "Mouth A"]);
    const channel = face(mesh);
    const grades = [
      grade(0.4, { morphs: { "Eye Open": 1 }, mouth: { "Mouth A": 1 } }),
      grade(0.8, {
        morphs: { "Eye Happy": 1 },
        mouth: { "Mouth A": 1 },
        closesEyes: true,
        eyesOpen: { "Eye Happy": 1 },
        closedEyesMaxSeconds: 1,
        closedEyesWhile: "speaking",
      }),
    ];
    expect(channel.hasClosedEyes()).toBe(false);
    channel.setGradedExpression(grades, {
      intensity: 0.4,
      speaking: true,
      crossfadeMs: 0,
      resetRule: true,
    });
    expect(channel.hasClosedEyes()).toBe(false);
    channel.update(16, { speaking: false });
    expect(channel.hasClosedEyes()).toBe(false);

    // Silent: open alternative, not closed.
    channel.setGradedExpression(grades, {
      intensity: 0.8,
      speaking: false,
      crossfadeMs: 0,
      resetRule: false,
    });
    expect(channel.hasClosedEyes()).toBe(false);

    // Speaking opens the closing grade's weight; closed eyes show immediately.
    channel.update(16, { speaking: true });
    expect(channel.hasClosedEyes()).toBe(true);

    // Even just above the neighbour's `at`, the closing grade's weight has
    // started rising and the eyes count as closed.
    channel.setGradedExpression(grades, {
      intensity: 0.41,
      speaking: true,
      crossfadeMs: 0,
      resetRule: false,
    });
    expect(channel.hasClosedEyes()).toBe(true);

    // Spending the budget opens the eyes again.
    channel.setGradedExpression(grades, {
      intensity: 0.8,
      speaking: true,
      crossfadeMs: 0,
      resetRule: false,
    });
    channel.update(1_000, { speaking: true });
    expect(channel.isGradeClosedEyesSpent(1)).toBe(true);
    expect(channel.hasClosedEyes()).toBe(false);
  });

  it("writes a morph on every mesh that carries it and never writes a missing one", () => {
    const root = new FakeNode("Root");
    const first = new FakeMorphMesh("Body1", ["Eye Happy"]);
    const second = new FakeMorphMesh("Body2", ["Eye Happy", "Mouth Big A"]);
    root.add(first);
    root.add(second);
    const channel = face(root);
    channel.setExpression(
      weights({ eyes: { "Eye Happy": 1, "Missing Eye": 1 }, mouth: { "Missing Mouth": 1 } }),
      { crossfadeMs: 0 },
    );
    channel.update(0);
    channel.apply();
    expect(first.value("Eye Happy")).toBe(1);
    expect(second.value("Eye Happy")).toBe(1);
    expect(second.morphTargetInfluences).toHaveLength(2);
    expect(channel.missingMorphs(["Missing Eye", "Missing Mouth"])).toEqual([
      "Missing Eye",
      "Missing Mouth",
    ]);
    expect(channel.getAppliedWeight("Missing Eye")).toBe(0);
  });
});
