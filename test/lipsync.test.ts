/**
 * The pure viseme table and its hysteresis, ported from the desktop host.
 *
 * Synthetic band vectors only: the mapping is a heuristic, so the contract is
 * "this shape reads as this viseme" plus "a blip never moves the mouth".
 * On-device calibration edits `VISEME_CLASSIFIER_TUNING`, not the test shapes.
 */
import { describe, expect, it } from "vitest";

import {
  SILENCE_VISEME,
  VISEME_CLASSIFIER_TUNING,
  classifyViseme,
  createVisemeClassifier,
  type VisemeBands,
} from "../src/lipsync.js";
import { CANONICAL_VISEMES, type Viseme } from "../src/viseme.js";

/** Bands whose shares are easy to reason about (they are normalised by sum). */
const bands = (low: number, midMid: number, midHigh: number, high: number): VisemeBands => ({
  low,
  midMid,
  midHigh,
  high,
});

/** A speech-level RMS well above the silence and quiet gates. */
const LOUD = 0.2;

const VOWEL_TABLE: ReadonlyArray<readonly [name: string, vector: VisemeBands, expected: Viseme]> = [
  ["aa — low band dominant (open jaw)", bands(0.5, 0.2, 0.15, 0.1), "aa"],
  ["O — low-mid band dominant (rounded)", bands(0.2, 0.5, 0.2, 0.1), "O"],
  ["U — mid-high dominant with almost no low energy", bands(0.05, 0.1, 0.6, 0.25), "U"],
  ["E — mid-high dominant but low energy is present", bands(0.3, 0.2, 0.35, 0.15), "E"],
  ["I — high band dominant (front vowel)", bands(0.1, 0.15, 0.3, 0.45), "I"],
];

describe("vowel table", () => {
  for (const [name, vector, expected] of VOWEL_TABLE) {
    it(name, () => {
      expect(classifyViseme(LOUD, vector)).toBe(expected);
    });
  }
});

describe("classifyViseme", () => {
  it("splits quiet consonants on where the energy sits", () => {
    // A bilabial is a closed-lip burst: mid energy, nothing high.
    expect(classifyViseme(0.05, bands(0.1, 0.6, 0.2, 0.1))).toBe("MB");
    // A fricative is hiss: most of it in mid-high/high.
    expect(classifyViseme(0.05, bands(0.05, 0.2, 0.5, 0.25))).toBe("FV");
  });

  it("reads the same mid-heavy shape at speech level as a vowel, not a consonant", () => {
    // The consonant branch is gated on LOW rms only.
    expect(classifyViseme(LOUD, bands(0.1, 0.6, 0.2, 0.1))).not.toBe("MB");
  });

  it("silence gate: rms at or below the threshold is always sil", () => {
    expect(classifyViseme(0, bands(1, 1, 1, 1))).toBe("sil");
    expect(classifyViseme(VISEME_CLASSIFIER_TUNING.silenceRms, bands(1, 1, 1, 1))).toBe("sil");
    expect(classifyViseme(0.001, { low: 0, midMid: 0, midHigh: 0, high: 0 })).toBe("sil");
  });

  it("degrades degenerate input to sil instead of throwing", () => {
    expect(classifyViseme(NaN, bands(1, 1, 1, 1))).toBe("sil");
    expect(classifyViseme(Infinity, bands(1, 1, 1, 1))).toBe("sil");
    expect(classifyViseme(LOUD, null)).toBe("sil");
    expect(classifyViseme(LOUD, undefined)).toBe("sil");
    expect(classifyViseme(LOUD, { low: -5, midMid: NaN, midHigh: 0, high: 0 })).toBe("sil");
  });

  it("returns a canonical viseme for every sampled shape", () => {
    const samples = [0, 0.01, 0.05, 0.15, 0.5, 1];
    const vectors = [
      bands(0, 0, 0, 0),
      bands(1, 0, 0, 0),
      bands(0, 1, 0, 0),
      bands(0, 0, 1, 0),
      bands(0, 0, 0, 1),
      bands(0.25, 0.25, 0.25, 0.25),
      bands(0.9, 0.05, 0.03, 0.02),
    ];
    for (const rms of samples) {
      for (const vector of vectors) {
        expect(CANONICAL_VISEMES).toContain(classifyViseme(rms, vector));
      }
    }
  });

  it("accepts an explicit null/undefined tuning and falls back to the defaults", () => {
    const low = bands(0.5, 0.2, 0.15, 0.1);
    expect(classifyViseme(LOUD, low, null)).toBe("aa");
    expect(classifyViseme(LOUD, low, undefined)).toBe("aa");
  });
});

describe("VISEME_CLASSIFIER_TUNING", () => {
  it("is one frozen object, every value finite and in a sane range", () => {
    expect(Object.isFrozen(VISEME_CLASSIFIER_TUNING)).toBe(true);
    const numericKeys = [
      "confirmFrames",
      "silenceRms",
      "quietRmsMax",
      "quietMidShare",
      "fricativeShare",
      "uMaxLowShare",
      "minBandEnergy",
    ] as const;
    for (const key of numericKeys) {
      const value = VISEME_CLASSIFIER_TUNING[key];
      expect(typeof value).toBe("number");
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(VISEME_CLASSIFIER_TUNING.confirmFrames).toBeGreaterThanOrEqual(2);
    expect(VISEME_CLASSIFIER_TUNING.silenceRms).toBeLessThan(VISEME_CLASSIFIER_TUNING.quietRmsMax);
    expect(VISEME_CLASSIFIER_TUNING.quietMidShare).toBeGreaterThan(0);
    expect(VISEME_CLASSIFIER_TUNING.quietMidShare).toBeLessThanOrEqual(1);
    expect(VISEME_CLASSIFIER_TUNING.fricativeShare).toBeGreaterThan(0);
    expect(VISEME_CLASSIFIER_TUNING.fricativeShare).toBeLessThanOrEqual(1);
  });

  it("actually drives the table (no hard-coded thresholds)", () => {
    const low = bands(0.5, 0.2, 0.15, 0.1);
    expect(classifyViseme(LOUD, low)).toBe("aa");
    // Raising the silence gate above this frame silences it.
    expect(classifyViseme(LOUD, low, { silenceRms: 0.5 })).toBe("sil");
    // A band shape that is a vowel at speech level can be a consonant when the
    // quiet ceiling is raised over it.
    const midHeavy = bands(0.1, 0.6, 0.2, 0.1);
    expect(classifyViseme(0.2, midHeavy, { quietRmsMax: 0.5 })).toBe("MB");
  });
});

describe("hysteresis", () => {
  it("confirms on the second identical frame", () => {
    const classifier = createVisemeClassifier();
    expect(classifier.current()).toBe(SILENCE_VISEME);

    const first = classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1));
    expect(first).toEqual({ viseme: "sil", changed: false });
    expect(classifier.pending()).toBe("aa");

    const second = classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1));
    expect(second).toEqual({ viseme: "aa", changed: true });
    expect(classifier.pending()).toBeNull();

    const steady = classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1));
    expect(steady).toEqual({ viseme: "aa", changed: false });
  });

  it("rejects a one-frame blip", () => {
    const classifier = createVisemeClassifier();
    const aa = bands(0.5, 0.2, 0.15, 0.1);
    const o = bands(0.2, 0.5, 0.2, 0.1);
    classifier.classify(LOUD, aa);
    classifier.classify(LOUD, aa);

    // One frame of O, then back to aa: the mouth never moved.
    expect(classifier.classify(LOUD, o)).toEqual({ viseme: "aa", changed: false });
    expect(classifier.classify(LOUD, aa)).toEqual({ viseme: "aa", changed: false });
    expect(classifier.pending()).toBeNull();
    expect(classifier.current()).toBe("aa");
  });

  it("restarts the count when the candidate changes mid-confirmation", () => {
    const classifier = createVisemeClassifier();
    const aa = bands(0.5, 0.2, 0.15, 0.1);
    const o = bands(0.2, 0.5, 0.2, 0.1);
    const e = bands(0.3, 0.2, 0.35, 0.15);
    classifier.classify(LOUD, aa);
    classifier.classify(LOUD, aa);

    // O is pending at one frame; E replaces it, so neither confirms yet.
    expect(classifier.classify(LOUD, o)).toEqual({ viseme: "aa", changed: false });
    expect(classifier.classify(LOUD, e)).toEqual({ viseme: "aa", changed: false });
    expect(classifier.pending()).toBe("E");
    expect(classifier.classify(LOUD, e)).toEqual({ viseme: "E", changed: true });
  });

  it("accepts two consecutive frames of the new shape", () => {
    const classifier = createVisemeClassifier();
    const aa = bands(0.5, 0.2, 0.15, 0.1);
    const o = bands(0.2, 0.5, 0.2, 0.1);
    classifier.classify(LOUD, aa);
    classifier.classify(LOUD, aa);

    expect(classifier.classify(LOUD, o)).toEqual({ viseme: "aa", changed: false });
    expect(classifier.classify(LOUD, o)).toEqual({ viseme: "O", changed: true });
  });

  it("returns to sil through the same confirmation path", () => {
    const classifier = createVisemeClassifier();
    classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1));
    classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1));
    expect(classifier.current()).toBe("aa");

    expect(classifier.classify(0, bands(0, 0, 0, 0))).toEqual({ viseme: "aa", changed: false });
    expect(classifier.classify(0, bands(0, 0, 0, 0))).toEqual({ viseme: "sil", changed: true });
  });

  it("reset forgets the pending candidate and snaps to sil", () => {
    const classifier = createVisemeClassifier();
    classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1));
    expect(classifier.pending()).toBe("aa");

    classifier.reset();
    expect(classifier.current()).toBe("sil");
    expect(classifier.pending()).toBeNull();

    // The next single frame starts counting from one again.
    expect(classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1))).toEqual({
      viseme: "sil",
      changed: false,
    });
  });

  it("reset accepts a canonical viseme and ignores junk", () => {
    const classifier = createVisemeClassifier();
    classifier.reset("O");
    expect(classifier.current()).toBe("O");
    classifier.reset("not-a-viseme");
    expect(classifier.current()).toBe(SILENCE_VISEME);
  });

  it("confirmFrames is tunable (1 restores instant switching)", () => {
    const classifier = createVisemeClassifier({ confirmFrames: 1 });
    expect(classifier.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1))).toEqual({
      viseme: "aa",
      changed: true,
    });
    expect(classifier.classify(LOUD, bands(0.2, 0.5, 0.2, 0.1))).toEqual({
      viseme: "O",
      changed: true,
    });
  });

  it("needs exactly confirmFrames frames when raised", () => {
    const classifier = createVisemeClassifier({ confirmFrames: 3 });
    const aa = bands(0.5, 0.2, 0.15, 0.1);
    expect(classifier.classify(LOUD, aa).viseme).toBe("sil");
    expect(classifier.classify(LOUD, aa).viseme).toBe("sil");
    expect(classifier.classify(LOUD, aa)).toEqual({ viseme: "aa", changed: true });
  });

  it("floors a fractional confirmFrames and clamps it to at least one", () => {
    const fractional = createVisemeClassifier({ confirmFrames: 2.9 });
    expect(fractional.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1)).viseme).toBe("sil");
    expect(fractional.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1)).viseme).toBe("aa");

    const zero = createVisemeClassifier({ confirmFrames: 0 });
    expect(zero.classify(LOUD, bands(0.5, 0.2, 0.15, 0.1))).toEqual({
      viseme: "aa",
      changed: true,
    });
  });
});
