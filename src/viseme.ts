/**
 * Canonical viseme model.
 *
 * The set is the 15-entry, VRM-ecosystem naming a lip-sync provider emits
 * (`sil, aa, E, I, O, U, MB, FV, TH, DD, kk, CH, SS, nn, RR`). It is
 * deliberately *source-agnostic*: a host maps its analyzer output (Rhubarb,
 * Oculus/OVR, Azure visemes, a simple RMS gate) into this set once, and every
 * adapter maps this set onto its native morph/input names once.
 *
 * ## Viseme-compositing-last rule
 *
 * Expression/stance changes apply immediately in state, but an adapter
 * composites visemes **after** it applies the expression pose — the mouth shape
 * wins over pose morphs. Expression providers must leave the mouth neutral
 * where the two collide. Two exports enforce this:
 *
 *   - `compositeVisemesLast()` — the helper every adapter calls. It writes the
 *     pose channel first, then the viseme channel, in that order, by
 *     construction.
 *   - `createMouthWriteGuard()` — an optional runtime guard an adapter/tests can
 *     use to prove the order held (writing a viseme before the pose throws a
 *     `VisemeOrderError`).
 *
 * At the orchestration level `createStage()` calls `adapter.update()` (pose)
 * and then `adapter.setSpeaking()` (viseme) on every frame, so the order also
 * holds for adapters that do not use the helper.
 */

/**
 * The canonical viseme set. Naming matches the VRM/VTube lip-sync convention
 * (`E/I/O/U` uppercase vowels, lowercase consonants, `aa` wide-open vowel,
 * `sil` closed mouth) so manifests and rigs can use the names directly.
 */
export const CANONICAL_VISEMES = [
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
] as const;

export type Viseme = (typeof CANONICAL_VISEMES)[number];

/** VRM 1.0 expression-preset vowel names (the only visemes VRM defines natively). */
export const VRM1_VISEME_PRESETS = ["aa", "ih", "ou", "ee", "oh"] as const;
export type Vrm1VisemePreset = (typeof VRM1_VISEME_PRESETS)[number];

/**
 * VRM 1.0 native preset per canonical viseme. Consonants and silence have no
 * VRM preset (`null`) — use `vrmVisemeFallback()` for a vowel approximation.
 */
export const VRM1_PRESET_OF_VISEME: Readonly<Record<Viseme, Vrm1VisemePreset | null>> = {
  sil: null,
  aa: "aa",
  E: "ee",
  I: "ih",
  O: "oh",
  U: "ou",
  MB: null,
  FV: null,
  TH: null,
  DD: null,
  kk: null,
  CH: null,
  SS: null,
  nn: null,
  RR: null,
};

/**
 * Nearest VRM 1.0 vowel preset for every canonical viseme. This is a heuristic
 * (bilabials read closed→`aa`, sibilants read narrow→`ih`) and adapters with a
 * richer rig should map consonants themselves through the appearance manifest.
 */
export const VRM1_FALLBACK_OF_VISEME: Readonly<Record<Viseme, Vrm1VisemePreset>> = {
  sil: "aa",
  aa: "aa",
  E: "ee",
  I: "ih",
  O: "oh",
  U: "ou",
  MB: "aa",
  FV: "ih",
  TH: "aa",
  DD: "ih",
  kk: "aa",
  CH: "ih",
  SS: "ih",
  nn: "ih",
  RR: "ou",
};

/**
 * Alias table for the naming variants seen in the wild: VRM 0.x presets
 * (`A/I/U/E/O`), VRM 1.0 presets (`aa/ih/ou/ee/oh`), Oculus visemes (`PP/FF`)
 * and single-letter phoneme keys. Keys are lowercase.
 */
export const VISEME_ALIASES: Readonly<Record<string, Viseme>> = {
  sil: "sil",
  silence: "sil",
  rest: "sil",
  neutral: "sil",
  aa: "aa",
  a: "aa",
  ah: "aa",
  e: "E",
  ee: "E",
  eh: "E",
  i: "I",
  ih: "I",
  y: "I",
  o: "O",
  oh: "O",
  ou: "U",
  u: "U",
  w: "U",
  q: "U",
  mb: "MB",
  m: "MB",
  b: "MB",
  p: "MB",
  pp: "MB",
  fv: "FV",
  f: "FV",
  v: "FV",
  ff: "FV",
  th: "TH",
  dd: "DD",
  d: "DD",
  t: "DD",
  kk: "kk",
  k: "kk",
  g: "kk",
  ch: "CH",
  ss: "SS",
  s: "SS",
  z: "SS",
  nn: "nn",
  n: "nn",
  rr: "RR",
  r: "RR",
  l: "RR",
};

/** Is this string exactly one canonical viseme name? */
export function isViseme(value: unknown): value is Viseme {
  return typeof value === "string" && (CANONICAL_VISEMES as readonly string[]).includes(value);
}

/**
 * Normalize any known alias (case-insensitive) to a canonical viseme.
 * Unknown input returns `null` rather than inventing a mouth shape.
 */
export function normalizeViseme(value: string | null | undefined): Viseme | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase();
  if (key === "") return null;
  if (key === "sil") return "sil";
  if (isViseme(value)) return value;
  return VISEME_ALIASES[key] ?? null;
}

/** VRM 1.0 preset for a canonical viseme, with the vowel fallback applied. */
export function toVrm1Preset(viseme: Viseme): Vrm1VisemePreset {
  return VRM1_PRESET_OF_VISEME[viseme] ?? VRM1_FALLBACK_OF_VISEME[viseme];
}

// ---------------------------------------------------------------------------
// Amplitude envelope
// ---------------------------------------------------------------------------

/** Attack/release smoothing options for `envelopeStep`. */
export interface EnvelopeOptions {
  /** Time to reach ~95% of a rising target. Default 40 ms. */
  attackMs?: number;
  /** Time to fall to ~5% of a falling target. Default 120 ms. */
  releaseMs?: number;
  /** Amplitude never drops below this while speaking. Default 0. */
  floor?: number;
}

const DEFAULT_ENVELOPE: Required<EnvelopeOptions> = {
  attackMs: 40,
  releaseMs: 120,
  floor: 0,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/** One-pole smoothing coefficient for a given settle time (95% convention). */
function coefficient(ms: number, dtMs: number): number {
  if (ms <= 0) return 1;
  if (dtMs <= 0) return 0;
  // tau = ms / 3 so that ~95% of the step happens within `ms`.
  const tau = ms / 3;
  return clamp01(1 - Math.exp(-dtMs / tau));
}

/**
 * Advance an amplitude envelope one frame toward `target`.
 *
 * Deterministic and pure: the caller owns time. Used by hosts to smooth raw
 * RMS into a jitter-free mouth opening before it becomes a `host/viseme` event.
 */
export function envelopeStep(
  current: number,
  target: number,
  dtMs: number,
  options: EnvelopeOptions = {},
): number {
  const attackMs = options.attackMs ?? DEFAULT_ENVELOPE.attackMs;
  const releaseMs = options.releaseMs ?? DEFAULT_ENVELOPE.releaseMs;
  const floor = clamp01(options.floor ?? DEFAULT_ENVELOPE.floor);
  const from = clamp01(current);
  const to = clamp01(target);
  const coeff = coefficient(to > from ? attackMs : releaseMs, dtMs);
  const next = from + (to - from) * coeff;
  // The floor keeps a speaking mouth slightly open, but never above the target.
  const floored = to > 0 ? Math.max(next, Math.min(floor, to)) : next;
  return clamp01(floored);
}

/**
 * Build an amplitude envelope for a whole sample series at a fixed frame rate.
 * Convenience for hosts that analyze a whole audio buffer up front.
 */
export function envelopeFromLevels(
  levels: readonly number[],
  frameMs: number,
  options: EnvelopeOptions = {},
): number[] {
  const out: number[] = [];
  let current = 0;
  for (const level of levels) {
    current = envelopeStep(current, level, frameMs, options);
    out.push(current);
  }
  return out;
}

/** Options for `rmsAmplitude`. */
export interface RmsOptions {
  /** Linear gain applied before clamping. Default 1. */
  gain?: number;
  /** Values at or below this RMS read as silence. Default 0.01. */
  noiseFloor?: number;
}

/**
 * Root-mean-square level of a PCM window, mapped to 0..1 with an optional gain
 * and noise floor. This is the shared front end of the host lip-sync paths
 * (desktop `AnalyserNode` / app native RMS) so both hosts agree on "how open".
 */
export function rmsAmplitude(samples: ArrayLike<number>, options: RmsOptions = {}): number {
  const gain = options.gain ?? 1;
  const noiseFloor = options.noiseFloor ?? 0.01;
  const length = samples.length;
  if (length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < length; i += 1) {
    const sample = samples[i] ?? 0;
    sum += sample * sample;
  }
  const rms = Math.sqrt(sum / length);
  if (!Number.isFinite(rms) || rms <= noiseFloor) return 0;
  return clamp01((rms - noiseFloor) * gain);
}

// ---------------------------------------------------------------------------
// Compositing-last enforcement
// ---------------------------------------------------------------------------

/** Thrown when an adapter writes a viseme before the expression pose. */
export class VisemeOrderError extends Error {
  constructor(message = "viseme written before the expression pose (compositing-last rule)") {
    super(message);
    this.name = "VisemeOrderError";
  }
}

/** Per-frame write-order guard. Optional; adapters may use it in tests/dev. */
export interface MouthWriteGuard {
  /** Start a new frame; clears the recorded order. */
  beginFrame(): void;
  /** Record that the expression pose was written. */
  poseWritten(): void;
  /** Record that the viseme channel was written; throws if the pose is missing. */
  visemeWritten(): void;
  /** True when the last frame wrote the pose and then (only then) a viseme. */
  isOrdered(): boolean;
}

/** Create a write-order guard for the compositing-last rule. */
export function createMouthWriteGuard(): MouthWriteGuard {
  let pose = false;
  let viseme = false;
  return {
    beginFrame() {
      pose = false;
      viseme = false;
    },
    poseWritten() {
      pose = true;
    },
    visemeWritten() {
      if (!pose) throw new VisemeOrderError();
      viseme = true;
    },
    isOrdered() {
      return !viseme || pose;
    },
  };
}

/** Adapter-side hooks for one composited frame. */
export interface MouthCompositeHooks<TState> {
  /** Apply the expression/stance pose. MUST NOT leave a non-neutral mouth. */
  writeExpressionPose(state: TState): void;
  /** Apply the viseme morph/input. Runs after the pose, so it wins. */
  writeViseme(viseme: Viseme | null, amplitude: number): void;
}

/** One frame's mouth input. */
export interface MouthFrame {
  viseme: Viseme | null;
  /** 0..1; clamped here so adapters never see a bad value. */
  amplitude?: number;
}

/**
 * Apply one frame in the only legal order: expression pose first, viseme last.
 * This is the shared helper adapters call instead of hand-ordering the two
 * writes.
 */
export function compositeVisemesLast<TState>(
  hooks: MouthCompositeHooks<TState>,
  state: TState,
  frame: MouthFrame,
): void {
  hooks.writeExpressionPose(state);
  hooks.writeViseme(frame.viseme, clamp01(frame.amplitude ?? 0));
}
