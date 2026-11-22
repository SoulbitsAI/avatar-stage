/**
 * Shared RMS/band → canonical viseme classifier.
 *
 * TTS audio is whole-utterance with no phoneme or viseme timings, so the only
 * mouth-timing source is the waveform the host is already playing. This module
 * turns coarse analyzer features into one of the canonical visemes from
 * `src/viseme.ts` (`sil, aa, E, I, O, U, MB, FV, …`).
 *
 * It is deliberately PURE — no DOM, no clock, no state outside the returned
 * hysteresis helper — so the mapping is table-testable in Node. Both hosts feed
 * the SAME classifier (desktop `AnalyserNode`, app native RMS) instead of
 * forking it, which is what keeps their mouths in agreement.
 *
 * ## The heuristic
 *
 * 1. `rms <= silenceRms`, or no band energy at all ⇒ `sil`. This gate runs
 *    first so a silenced or suspended audio graph can never leave a mouth open.
 * 2. Quiet-but-not-silent frames with mid-band energy are consonant shapes:
 *    bilabials (`MB`) are a closed-lip burst, fricatives (`FV`) put their
 *    energy in the upper bands. This is *only* a shape guess — the canonical
 *    set is rich enough to carry it.
 * 3. Otherwise the dominant band picks the vowel: low → `aa`, low-mid → `O`,
 *    mid-high → `U` (little low energy, a rounded vowel) or `E`, high → `I`.
 *
 * ## Hysteresis
 *
 * A raw per-frame argmax flickers. The stateful classifier requires the same
 * candidate for `confirmFrames` consecutive frames (2 by default) before it
 * becomes the current viseme, so a one-frame blip never moves the mouth.
 *
 * ## Tunables
 *
 * Every threshold lives in `VISEME_CLASSIFIER_TUNING`; on-device calibration
 * only edits that object. The shipped values are deliberately conservative:
 * closing the mouth too eagerly reads better than a permanently open one.
 */

import { isViseme, type Viseme } from "./viseme.js";

/** The closed mouth: the safety state and the starting state. */
export const SILENCE_VISEME: Viseme = "sil";

/**
 * Coarse analyzer bands, each 0..1 (any scale works: shares are relative to
 * their sum). Missing or non-finite values read as 0.
 */
export interface VisemeBands {
  readonly low?: number;
  readonly midMid?: number;
  readonly midHigh?: number;
  readonly high?: number;
}

/**
 * Every tunable constant, in one shape. Frozen at runtime so a caller must
 * spread it to override, and so no runtime path can quietly change a default.
 *
 * - `confirmFrames`: consecutive frames a candidate must win before it applies.
 * - `silenceRms`: at or below this RMS the mouth is closed, always.
 * - `quietRmsMax`: below this RMS a frame may be read as a consonant.
 * - `quietMidShare`: share of mid-band energy that makes a quiet frame
 *   consonant-like at all (otherwise it falls through to the vowel table).
 * - `fricativeShare`: share of mid-high + high energy that splits `FV` from
 *   `MB` (sibilance ⇒ `FV`, a closed-lip burst ⇒ `MB`).
 * - `uMaxLowShare`: `U` needs a rounded mouth: mid-high dominance with at most
 *   this much low-band energy. Above it the same shape reads as `E`.
 * - `minBandEnergy`: floor for "there is a spectrum at all".
 */
export interface VisemeClassifierTuning {
  readonly confirmFrames: number;
  readonly silenceRms: number;
  readonly quietRmsMax: number;
  readonly quietMidShare: number;
  readonly fricativeShare: number;
  readonly uMaxLowShare: number;
  readonly minBandEnergy: number;
}

/** The shipped defaults. Spread to override; never mutate in place. */
export const VISEME_CLASSIFIER_TUNING: VisemeClassifierTuning = Object.freeze({
  confirmFrames: 2,
  silenceRms: 0.02,
  quietRmsMax: 0.09,
  quietMidShare: 0.45,
  fricativeShare: 0.4,
  uMaxLowShare: 0.22,
  minBandEnergy: 0.0001,
});

/** One frame's confirmed viseme plus whether this frame was a real transition. */
export interface VisemeClassification {
  readonly viseme: Viseme;
  readonly changed: boolean;
}

/**
 * The stateful classifier. `classify()` returns the CONFIRMED viseme every
 * frame; the caller dispatches only `changed` frames, so the adapter never sees
 * a flag-day of duplicate events.
 */
export interface VisemeClassifier {
  /** Feed one frame. */
  classify(rms: number, bands?: VisemeBands | null): VisemeClassification;
  /** The confirmed viseme (never a pending candidate). */
  current(): Viseme;
  /** The viseme waiting for confirmation, or `null`. */
  pending(): Viseme | null;
  /**
   * Forget all history and snap to `viseme` (`sil` by default). Used on
   * playback end/abort/error so a stale candidate cannot resurrect. A
   * non-canonical value falls back to `sil`.
   */
  reset(viseme?: string): void;
}

/** Clamp any number into 0..1 (NaN/Infinity read as 0). */
function clamp01(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Merge caller tunables over the shipped defaults. No overrides returns the
 * frozen default object itself (no allocation).
 */
function resolveTuning(
  overrides?: Partial<VisemeClassifierTuning> | null,
): VisemeClassifierTuning {
  if (!overrides || typeof overrides !== "object") return VISEME_CLASSIFIER_TUNING;
  return Object.freeze({ ...VISEME_CLASSIFIER_TUNING, ...overrides });
}

/**
 * Classify one frame against an ALREADY-resolved tuning object (hot path: no
 * per-frame object allocation).
 */
function classifyWith(
  config: VisemeClassifierTuning,
  rms: number,
  bands?: VisemeBands | null,
): Viseme {
  if (!Number.isFinite(rms) || rms <= config.silenceRms) return SILENCE_VISEME;

  const low = clamp01(bands?.low);
  const midMid = clamp01(bands?.midMid);
  const midHigh = clamp01(bands?.midHigh);
  const high = clamp01(bands?.high);
  const total = low + midMid + midHigh + high;
  if (total <= config.minBandEnergy) return SILENCE_VISEME;

  const lowShare = low / total;
  const midMidShare = midMid / total;
  const midHighShare = midHigh / total;
  const highShare = high / total;
  const midShare = midMidShare + midHighShare + highShare;

  // Quiet but not silent, energy in the mids: a consonant shape.
  if (rms < config.quietRmsMax && midShare >= config.quietMidShare) {
    const fricativeShare = midHighShare + highShare;
    return fricativeShare >= config.fricativeShare ? "FV" : "MB";
  }

  // Vowels by dominant band (ties resolve low → mid → high deterministically).
  if (lowShare >= midMidShare && lowShare >= midHighShare && lowShare >= highShare) {
    return "aa";
  }
  if (midMidShare >= midHighShare && midMidShare >= highShare) {
    return "O";
  }
  if (midHighShare >= highShare) {
    return lowShare <= config.uMaxLowShare ? "U" : "E";
  }
  return "I";
}

/**
 * Classify one frame, with no memory: the testable core table.
 *
 * @param rms 0..1 from the analyzer (non-finite ⇒ silence).
 * @param bands Coarse band magnitudes; shares are relative, so any scale works.
 * @param tuning Partial overrides merged over {@link VISEME_CLASSIFIER_TUNING}.
 */
export function classifyViseme(
  rms: number,
  bands?: VisemeBands | null,
  tuning?: Partial<VisemeClassifierTuning> | null,
): Viseme {
  return classifyWith(resolveTuning(tuning), rms, bands);
}

/**
 * Create a stateful classifier with 2-frame hysteresis.
 *
 * `confirmFrames` is floored and clamped to at least 1 (1 restores instant
 * switching); see {@link VISEME_CLASSIFIER_TUNING}.
 */
export function createVisemeClassifier(
  tuning?: Partial<VisemeClassifierTuning> | null,
): VisemeClassifier {
  const config = resolveTuning(tuning);
  const confirmFrames = Math.max(1, Math.floor(config.confirmFrames));

  let current: Viseme = SILENCE_VISEME;
  let candidate: Viseme | null = null;
  let candidateFrames = 0;

  return {
    classify(rms, bands) {
      const instant = classifyWith(config, rms, bands);
      if (instant === current) {
        candidate = null;
        candidateFrames = 0;
        return { viseme: current, changed: false };
      }
      if (instant === candidate) {
        candidateFrames += 1;
      } else {
        candidate = instant;
        candidateFrames = 1;
      }
      if (candidateFrames >= confirmFrames) {
        current = instant;
        candidate = null;
        candidateFrames = 0;
        return { viseme: current, changed: true };
      }
      return { viseme: current, changed: false };
    },

    current: () => current,

    pending: () => candidate,

    reset(viseme = SILENCE_VISEME) {
      current = isViseme(viseme) ? viseme : SILENCE_VISEME;
      candidate = null;
      candidateFrames = 0;
    },
  };
}
