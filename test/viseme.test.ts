import { describe, expect, it } from "vitest";

import {
  CANONICAL_VISEMES,
  VisemeOrderError,
  compositeVisemesLast,
  createMouthWriteGuard,
  envelopeFromLevels,
  envelopeStep,
  isViseme,
  normalizeViseme,
  rmsAmplitude,
  toVrm1Preset,
} from "../src/viseme.js";

describe("canonical viseme set", () => {
  it("is the 15-entry VRM-compatible set", () => {
    expect(CANONICAL_VISEMES).toEqual([
      "sil",
      "aa",
      "E",
      "I",
      "O",
      "U",
      "MB",
      "FV",
      "TH",
      "DD",
      "kk",
      "CH",
      "SS",
      "nn",
      "RR",
    ]);
  });

  it("recognizes canonical names and nothing else", () => {
    expect(isViseme("aa")).toBe(true);
    expect(isViseme("E")).toBe(true);
    expect(isViseme("e")).toBe(false);
    expect(isViseme("PP")).toBe(false);
    expect(isViseme(42)).toBe(false);
  });
});

describe("normalizeViseme", () => {
  it.each([
    ["aa", "aa"],
    ["A", "aa"],
    ["ah", "aa"],
    ["E", "E"],
    ["ee", "E"],
    ["ih", "I"],
    ["oh", "O"],
    ["ou", "U"],
    ["PP", "MB"],
    ["m", "MB"],
    ["FF", "FV"],
    ["v", "FV"],
    ["sil", "sil"],
    ["Silence", "sil"],
    ["  aa  ", "aa"],
  ] as const)("%s -> %s", (input, expected) => {
    expect(normalizeViseme(input)).toBe(expected);
  });

  it("returns null for unknown/empty input", () => {
    expect(normalizeViseme("zzz")).toBeNull();
    expect(normalizeViseme("")).toBeNull();
    expect(normalizeViseme(null)).toBeNull();
    expect(normalizeViseme(undefined)).toBeNull();
  });
});

describe("VRM mapping", () => {
  it("maps vowels to VRM 1.0 presets and falls back for consonants", () => {
    expect(toVrm1Preset("aa")).toBe("aa");
    expect(toVrm1Preset("E")).toBe("ee");
    expect(toVrm1Preset("I")).toBe("ih");
    expect(toVrm1Preset("O")).toBe("oh");
    expect(toVrm1Preset("U")).toBe("ou");
    expect(toVrm1Preset("MB")).toBe("aa");
    expect(toVrm1Preset("SS")).toBe("ih");
    expect(toVrm1Preset("sil")).toBe("aa");
  });
});

describe("amplitude envelope", () => {
  it("rises toward the target within the attack time", () => {
    const next = envelopeStep(0, 1, 40, { attackMs: 40 });
    expect(next).toBeGreaterThan(0.9);
    expect(next).toBeLessThanOrEqual(1);
  });

  it("falls toward silence within the release time", () => {
    const next = envelopeStep(1, 0, 120, { releaseMs: 120 });
    expect(next).toBeGreaterThan(0);
    expect(next).toBeLessThan(0.1);
  });

  it("clamps input and output into 0..1", () => {
    expect(envelopeStep(0, 5, 100)).toBeLessThanOrEqual(1);
    expect(envelopeStep(1, -3, 100)).toBeGreaterThanOrEqual(0);
    expect(envelopeStep(Number.NaN, Number.NaN, 16)).toBe(0);
  });

  it("respects the floor while speaking but never overshoots the target", () => {
    // Rising slowly with a floor: the mouth opens to the floor immediately.
    const floored = envelopeStep(0, 1, 1, { attackMs: 1000, floor: 0.3 });
    expect(floored).toBe(0.3);
    // ...and a target below the floor is raised only to the target, never past it.
    const lowTarget = envelopeStep(0, 0.1, 1, { attackMs: 1000, floor: 0.3 });
    expect(lowTarget).toBeCloseTo(0.1, 5);
    // Silence is allowed to reach zero.
    const silence = envelopeStep(1, 0, 1000, { releaseMs: 10, floor: 0.3 });
    expect(silence).toBe(0);
  });

  it("builds a whole envelope series", () => {
    const series = envelopeFromLevels([0, 1, 1, 0, 0], 16, { attackMs: 16, releaseMs: 16 });
    expect(series).toHaveLength(5);
    expect(series[0]).toBe(0);
    expect(series[2]).toBeGreaterThan(series[1] ?? 0);
    expect(series[4]).toBeLessThan(series[2] ?? 0);
  });
});

describe("rmsAmplitude", () => {
  it("maps RMS to 0..1 with a noise floor", () => {
    expect(rmsAmplitude([])).toBe(0);
    expect(rmsAmplitude([0, 0, 0])).toBe(0);
    expect(rmsAmplitude([0.5, -0.5], { noiseFloor: 0.01 })).toBeCloseTo(0.49, 5);
    expect(rmsAmplitude([0.5, -0.5], { noiseFloor: 0.01, gain: 1.5 })).toBeCloseTo(0.735, 5);
  });

  it("clamps a loud signal to 1", () => {
    expect(rmsAmplitude([1, -1], { gain: 10 })).toBe(1);
  });

  it("treats sub-floor noise as silence", () => {
    expect(rmsAmplitude([0.005, -0.005], { noiseFloor: 0.01 })).toBe(0);
  });
});

describe("compositing-last rule", () => {
  it("writes the pose before the viseme", () => {
    const order: string[] = [];
    compositeVisemesLast(
      {
        writeExpressionPose: () => order.push("pose"),
        writeViseme: (viseme, amplitude) => order.push(`viseme:${viseme}:${amplitude}`),
      },
      { expressionKey: "joy" },
      { viseme: "aa", amplitude: 2 },
    );
    expect(order).toEqual(["pose", "viseme:aa:1"]);
  });

  it("the write guard throws when a viseme is written first", () => {
    const guard = createMouthWriteGuard();
    guard.beginFrame();
    expect(() => guard.visemeWritten()).toThrowError(VisemeOrderError);
  });

  it("the write guard accepts pose-then-viseme and reports ordering", () => {
    const guard = createMouthWriteGuard();
    guard.beginFrame();
    guard.poseWritten();
    guard.visemeWritten();
    expect(guard.isOrdered()).toBe(true);

    guard.beginFrame();
    guard.poseWritten();
    expect(guard.isOrdered()).toBe(true);
  });
});
