/**
 * The VRM life layer (0.15.0, phase 7-4e): breathing, seeded noise
 * micro-movements, idle head drift, speech accents, the listening lean and
 * tilt, occasional listening nods and the occasional breath before speaking.
 *
 * Pure: no host APIs, no clock, no `three` import. Time advances only through
 * `update(dtMs, state)`. The random source is a seeded PRNG so the same seed
 * gives the same motion; the rig derives the seed from `motion.random` at
 * creation. All angles are in degrees, with internal axes: yaw positive is her
 * right (rotation about -Y), pitch positive is up (rotation about -X), roll
 * positive is a tilt to her right (rotation about +Z).
 */

import type { VrmBehaviourLifeSpec } from "./manifest.js";

/** A small seeded PRNG (mulberry32). Same seed -> same sequence. */
export function createSeededRandom(seed: number): () => number {
  let state = (Number.isFinite(seed) ? Math.floor(seed) : 0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Default seed when the host supplies no `motion.random`: reproducible runs. */
export const VRM_DEFAULT_MOTION_SEED = 0x5eed15a7;

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function lerpNumber(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothStep(t: number): number {
  const u = clampNumber(t, 0, 1);
  return u * u * (3 - 2 * u);
}

function hashLattice(seed: number, index: number): number {
  let x = (Math.imul(index, 374761393) + Math.imul(seed, 668265263)) | 0;
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  x = Math.imul(x ^ (x >>> 16), 1103515245);
  return (((x ^ (x >>> 15)) >>> 0) / 4294967295) * 2 - 1;
}

/** Smooth one-dimensional value noise in [-1, 1] at time `t` (seconds) / `scale`. */
export function valueNoise1D(seed: number, t: number, scaleSeconds: number): number {
  const scale = scaleSeconds > 1e-4 ? scaleSeconds : 1;
  const x = t / scale;
  const i = Math.floor(x);
  const f = x - i;
  const a = hashLattice(seed, i);
  const b = hashLattice(seed, i + 1);
  return lerpNumber(a, b, smoothStep(f));
}

/**
 * Exact critically damped spring step (`dampingRatio = 1`, `ω = sqrt(stiffness)`)
 * over `dtSeconds` toward a constant target.
 */
export function criticallyDampedStep(
  x: number,
  v: number,
  target: number,
  dtSeconds: number,
  stiffness: number,
): { x: number; v: number } {
  const dt = Math.max(0, dtSeconds);
  if (dt === 0) return { x, v };
  const omega = Math.sqrt(Math.max(0, stiffness));
  if (omega === 0) return { x, v };
  const delta = x - target;
  const c2 = v + omega * delta;
  const decay = Math.exp(-omega * dt);
  const nx = target + (delta + c2 * dt) * decay;
  const nv = (v - omega * c2 * dt) * decay;
  return { x: nx, v: nv };
}

/** Plain three-axis rotation in degrees, internal convention (yaw right, pitch up, roll right). */
export interface LifeAxisAngles {
  yaw: number;
  pitch: number;
  roll: number;
}

export function zeroAxisAngles(): LifeAxisAngles {
  return { yaw: 0, pitch: 0, roll: 0 };
}

/** The blended life pose returned by `VrmLife.update()`. */
export interface LifePose {
  /**
   * Continuous contributions by bone channel, degrees. Channels: head, neck,
   * upperChest, spine, hips, leftShoulder, rightShoulder, leftUpperArm,
   * rightUpperArm, leftLowerArm, rightLowerArm.
   */
  continuous: Record<string, LifeAxisAngles>;
  /** Event contributions applied after the gaze share: head (nod), upperChest (breath). */
  events: Record<string, LifeAxisAngles>;
  /** The blended state profile scale (idle 1, listening 0.5, thinking 0.6, speaking 1.3). */
  profile: number;
  /** The state the profiles are following. */
  state: LifeStateName;
}

export type LifeStateName = "idle" | "listening" | "thinking" | "speaking";

/** Per-state profile factors (the amplitudes are scaled by these). */
export const LIFE_PROFILES: Readonly<Record<LifeStateName, number>> = {
  idle: 1,
  listening: 0.5,
  thinking: 0.6,
  speaking: 1.3,
};

/** Blend durations for the state profile, in seconds (AIRI's measured note). */
export const LIFE_PROFILE_IN_SECONDS = 1.6;
export const LIFE_PROFILE_OUT_SECONDS = 3;

/** Breathing defaults. */
export const LIFE_BREATH_MIN_RATE = 12;
export const LIFE_BREATH_MAX_RATE = 20;
export const LIFE_BREATH_BASE_DEPTH_DEG = 0.9;
export const LIFE_BREATH_SHOULDER_RATIO = 0.6 / 0.9;
export const LIFE_BREATH_INHALE_FRACTION = 0.4;
export const LIFE_BREATH_EXHALE_FRACTION = 0.6;
export const LIFE_BREATH_DEPTH_WANDER = 1 / 3;
export const LIFE_DEEP_BREATH_EVERY_MIN = 20;
export const LIFE_DEEP_BREATH_EVERY_MAX = 60;
export const LIFE_DEEP_BREATH_SECONDS = 2;
export const LIFE_DEEP_BREATH_FACTOR = 1.5;

/** Micro-movement amplitudes in degrees and the noise scale ranges in seconds. */
export const LIFE_MICRO = {
  headSlow: { yaw: 1.5, pitch: 1.0, roll: 0.8, scale: [4, 9] as const },
  headFast: { amplitude: 0.6, scale: [1, 2] as const },
  neck: { amplitude: 0.6, scale: [4, 9] as const },
  upperChest: { amplitude: 0.5, scale: [4, 9] as const },
  hips: { roll: 0.8, yaw: 1.2, scale: [6, 12] as const },
  arms: { upper: 0.9, lower: 1.0, scale: [5, 10] as const },
} as const;

/** Idle head drift (Uvi): retarget ±1..2.6° every 6..15 s, stiffness 6. */
export const LIFE_DRIFT = {
  minDegrees: 1,
  maxDegrees: 2.6,
  everyMinSeconds: 6,
  everyMaxSeconds: 15,
  stiffness: 6,
} as const;

/** Speech accents (Uvi): ±0.5..1.5° every 0.9..2.5 s, stiffness 15. */
export const LIFE_ACCENT = {
  minDegrees: 0.5,
  maxDegrees: 1.5,
  everyMinSeconds: 0.9,
  everyMaxSeconds: 2.5,
  stiffness: 15,
} as const;

/** Listening lean and tilt (Uvi): spine 2°, head tilt 3°. */
export const LIFE_LISTENING = {
  spineLeanDegrees: 2,
  headTiltDegrees: 3,
} as const;

/** Hold the listening profile this long after the flag falls (short VAD pauses). */
export const LIFE_LISTENING_HOLD_SECONDS = 2;

/** A nod while listening: 4° down and back over 0.6 s. */
export const LIFE_NOD = {
  chance: 1 / 3,
  minGapSeconds: 8,
  doubleChance: 0.2,
  degrees: 4,
  durationSeconds: 0.6,
  doubleGapSeconds: 0.15,
  minListenSeconds: 1.5,
  longEveryMinSeconds: 45,
  longEveryMaxSeconds: 75,
} as const;

/** A quick inhale before speaking: 1.5° over 0.35 s attack and 1.2 s release. */
export const LIFE_BREATH_BEFORE_SPEAKING = {
  chance: 1 / 3,
  minGapSeconds: 20,
  degrees: 1.5,
  attackSeconds: 0.35,
  releaseSeconds: 1.2,
} as const;

/** Options for `VrmLife` (from the behaviour block's `life` section). */
export interface VrmLifeOptions {
  /** Injected random source (default: seeded with a fixed seed). */
  random?: () => number;
  /** Parsed `behaviour.life` block, when present. */
  spec?: VrmBehaviourLifeSpec | null;
}

export interface LifeStateInput {
  speaking: boolean;
  listening: boolean;
  thinking: boolean;
}

interface NoiseChannel {
  seed: number;
  scale: number;
  amplitude: number;
}

function makeChannel(random: () => number, amplitude: number, minScale: number, maxScale: number): NoiseChannel {
  return {
    seed: Math.floor(random() * 0x7fffffff) + 1,
    scale: lerpNumber(minScale, maxScale, random()),
    amplitude,
  };
}

function sampleChannel(channel: NoiseChannel, t: number): number {
  return channel.amplitude * valueNoise1D(channel.seed, t, channel.scale);
}

interface DriftState {
  targetYaw: number;
  targetPitch: number;
  yaw: number;
  pitch: number;
  vYaw: number;
  vPitch: number;
}

interface AccentState {
  targetYaw: number;
  targetPitch: number;
  yaw: number;
  pitch: number;
  vYaw: number;
  vPitch: number;
}

interface ProfileTransition {
  from: number;
  to: number;
  start: number;
  duration: number;
}

/**
 * The life simulation for one rig. Deterministic given its seed and the same
 * input sequence.
 */
export class VrmLife {
  private readonly random: () => number;
  private readonly spec: VrmBehaviourLifeSpec | null;
  private readonly breathEnabled: boolean;
  private readonly microScale: number;
  private readonly nodEnabled: boolean;
  private readonly nodChance: number;
  private readonly nodGap: number;
  private readonly nodDoubleChance: number;
  private readonly inhaleEnabled: boolean;
  private readonly inhaleChance: number;
  private readonly inhaleGap: number;

  private time = 0;
  private previousSpeaking = false;
  private previousListening = false;
  private listeningSince = 0;
  private longListenStartedAt: number | null = null;
  private nextLongNodAt: number | null = null;

  // Breathing configuration and deep-breath schedule.
  private readonly breathNominalPerMin: number;
  private readonly breathRateWanderPerMin: number;
  private readonly breathWanderPeriod: number;
  private readonly breathDepthScale: number;
  private readonly breathDepthNoise: NoiseChannel;
  private nextDeepBreathAt: number;
  private deepBreathStartedAt: number | null = null;

  // Micro-movement channels.
  private readonly headSlowYaw: NoiseChannel;
  private readonly headSlowPitch: NoiseChannel;
  private readonly headSlowRoll: NoiseChannel;
  private readonly headFastYaw: NoiseChannel;
  private readonly headFastPitch: NoiseChannel;
  private readonly headFastRoll: NoiseChannel;
  private readonly neckYaw: NoiseChannel;
  private readonly neckPitch: NoiseChannel;
  private readonly neckRoll: NoiseChannel;
  private readonly chestYaw: NoiseChannel;
  private readonly chestPitch: NoiseChannel;
  private readonly chestRoll: NoiseChannel;
  private readonly hipsRoll: NoiseChannel;
  private readonly hipsYaw: NoiseChannel;
  private readonly leftUpperArmRoll: NoiseChannel;
  private readonly rightUpperArmRoll: NoiseChannel;
  private readonly leftLowerArmYaw: NoiseChannel;
  private readonly rightLowerArmYaw: NoiseChannel;

  // Idle drift and speech accents (critically damped springs).
  private readonly drift: DriftState = {
    targetYaw: 0,
    targetPitch: 0,
    yaw: 0,
    pitch: 0,
    vYaw: 0,
    vPitch: 0,
  };
  private nextDriftAt: number;

  private readonly accent: AccentState = {
    targetYaw: 0,
    targetPitch: 0,
    yaw: 0,
    pitch: 0,
    vYaw: 0,
    vPitch: 0,
  };
  private nextAccentAt = 0;

  // Profile blending.
  private state: LifeStateName = "idle";
  private profile = LIFE_PROFILES.idle;
  private profileTransition: ProfileTransition | null = null;

  // Listening lean/tilt blend (same 1.6 s in / 3 s out timing).
  private listeningWeight = 0;
  private listeningTransition: ProfileTransition | null = null;
  /** Absolute time until which the listening profile is held after a pause. */
  private listeningHoldUntil: number | null = null;

  // Nods and the breath before speaking.
  private lastNodAt = -Infinity;
  private nodStart: number | null = null;
  private nodDouble = false;
  private lastInhaleAt = -Infinity;
  private inhaleStart: number | null = null;

  constructor(options: VrmLifeOptions = {}) {
    this.random =
      typeof options.random === "function"
        ? options.random
        : createSeededRandom(VRM_DEFAULT_MOTION_SEED ^ 0x1f3e);
    this.spec = options.spec ?? null;
    const spec = this.spec;

    this.breathEnabled = spec?.breath?.enabled !== false;
    const rateRange = spec?.breath?.rate ?? [LIFE_BREATH_MIN_RATE, LIFE_BREATH_MAX_RATE];
    const rateMin = clampNumber(Math.min(rateRange[0], rateRange[1]), LIFE_BREATH_MIN_RATE, LIFE_BREATH_MAX_RATE);
    const rateMax = clampNumber(Math.max(rateRange[0], rateRange[1]), LIFE_BREATH_MIN_RATE, LIFE_BREATH_MAX_RATE);
    this.breathNominalPerMin = lerpNumber(rateMin + 2, Math.max(rateMin + 2, rateMax - 2), this.random());
    this.breathRateWanderPerMin = Math.min(2, this.breathNominalPerMin - rateMin, rateMax - this.breathNominalPerMin, 2);
    this.breathWanderPeriod = 20 + this.random() * 20;
    this.breathDepthScale =
      LIFE_BREATH_BASE_DEPTH_DEG * (typeof spec?.breath?.depth === "number" ? spec.breath.depth : 1);
    this.breathDepthNoise = makeChannel(this.random, 1, 18, 35);
    this.nextDeepBreathAt =
      LIFE_DEEP_BREATH_EVERY_MIN +
      this.random() * (LIFE_DEEP_BREATH_EVERY_MAX - LIFE_DEEP_BREATH_EVERY_MIN);

    this.microScale = typeof spec?.micro === "number" ? Math.max(0, spec.micro) : 1;

    this.headSlowYaw = makeChannel(this.random, LIFE_MICRO.headSlow.yaw, 4, 9);
    this.headSlowPitch = makeChannel(this.random, LIFE_MICRO.headSlow.pitch, 4, 9);
    this.headSlowRoll = makeChannel(this.random, LIFE_MICRO.headSlow.roll, 4, 9);
    this.headFastYaw = makeChannel(this.random, LIFE_MICRO.headFast.amplitude, 1, 2);
    this.headFastPitch = makeChannel(this.random, LIFE_MICRO.headFast.amplitude, 1, 2);
    this.headFastRoll = makeChannel(this.random, LIFE_MICRO.headFast.amplitude, 1, 2);
    this.neckYaw = makeChannel(this.random, LIFE_MICRO.neck.amplitude, 4, 9);
    this.neckPitch = makeChannel(this.random, LIFE_MICRO.neck.amplitude, 4, 9);
    this.neckRoll = makeChannel(this.random, LIFE_MICRO.neck.amplitude, 4, 9);
    this.chestYaw = makeChannel(this.random, LIFE_MICRO.upperChest.amplitude, 4, 9);
    this.chestPitch = makeChannel(this.random, LIFE_MICRO.upperChest.amplitude, 4, 9);
    this.chestRoll = makeChannel(this.random, LIFE_MICRO.upperChest.amplitude, 4, 9);
    this.hipsRoll = makeChannel(this.random, LIFE_MICRO.hips.roll, 6, 12);
    this.hipsYaw = makeChannel(this.random, LIFE_MICRO.hips.yaw, 6, 12);
    this.leftUpperArmRoll = makeChannel(this.random, LIFE_MICRO.arms.upper, 5, 10);
    this.rightUpperArmRoll = makeChannel(this.random, LIFE_MICRO.arms.upper, 5, 10);
    this.leftLowerArmYaw = makeChannel(this.random, LIFE_MICRO.arms.lower, 5, 10);
    this.rightLowerArmYaw = makeChannel(this.random, LIFE_MICRO.arms.lower, 5, 10);

    this.nextDriftAt = LIFE_DRIFT.everyMinSeconds + this.random() * (LIFE_DRIFT.everyMaxSeconds - LIFE_DRIFT.everyMinSeconds);
    this.nextAccentAt = LIFE_ACCENT.everyMinSeconds + this.random() * (LIFE_ACCENT.everyMaxSeconds - LIFE_ACCENT.everyMinSeconds);

    this.nodEnabled = spec?.listeningNod?.enabled !== false;
    this.nodChance = typeof spec?.listeningNod?.chance === "number" ? spec.listeningNod.chance : LIFE_NOD.chance;
    this.nodGap = typeof spec?.listeningNod?.minGap === "number" ? spec.listeningNod.minGap : LIFE_NOD.minGapSeconds;
    this.nodDoubleChance =
      typeof spec?.listeningNod?.double === "number" ? spec.listeningNod.double : LIFE_NOD.doubleChance;
    this.inhaleEnabled = spec?.breathBeforeSpeaking?.enabled !== false;
    this.inhaleChance =
      typeof spec?.breathBeforeSpeaking?.chance === "number"
        ? spec.breathBeforeSpeaking.chance
        : LIFE_BREATH_BEFORE_SPEAKING.chance;
    this.inhaleGap =
      typeof spec?.breathBeforeSpeaking?.minGap === "number"
        ? spec.breathBeforeSpeaking.minGap
        : LIFE_BREATH_BEFORE_SPEAKING.minGapSeconds;
  }

  /** Current internal time in seconds (advanced only by `update`). */
  getTime(): number {
    return this.time;
  }

  /** The current blended profile scale. */
  getProfile(): number {
    return this.profile;
  }

  update(dtMs: number, input: LifeStateInput): LifePose {
    const dt = typeof dtMs === "number" && Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
    const dtSeconds = dt / 1000;
    const startTime = this.time;
    const endTime = startTime + dtSeconds;

    const speaking = input.speaking === true;
    const listening = input.listening === true;
    const thinking = input.thinking === true;

    // --- state edges -------------------------------------------------------
    const speakingRose = speaking && !this.previousSpeaking;
    const speakingFell = !speaking && this.previousSpeaking;
    const listeningRose = listening && !this.previousListening;
    const listeningFell = !listening && this.previousListening;
    if (listeningRose) this.listeningSince = startTime;
    if (listeningFell) {
      const duration = this.previousListening ? startTime - this.listeningSince : 0;
      if (duration >= LIFE_NOD.minListenSeconds && !speaking) {
        this.maybePauseNod(startTime);
      }
      this.longListenStartedAt = null;
      this.nextLongNodAt = null;
    }
    if (speaking) {
      this.longListenStartedAt = null;
      this.nextLongNodAt = null;
    }
    if (speakingRose && this.nodStart !== null) {
      // No nod while she speaks.
      this.nodStart = null;
    }

    // Long unbroken listening: a nod near once a minute.
    if (listening && !speaking) {
      if (this.longListenStartedAt === null) {
        this.longListenStartedAt = startTime;
        this.nextLongNodAt =
          startTime +
          lerpNumber(LIFE_NOD.longEveryMinSeconds, LIFE_NOD.longEveryMaxSeconds, this.random());
      } else if (
        this.nodEnabled &&
        this.nextLongNodAt !== null &&
        startTime >= this.nextLongNodAt
      ) {
        if (startTime - this.lastNodAt >= this.nodGap) {
          this.triggerNod(startTime);
        }
        this.nextLongNodAt =
          startTime +
          lerpNumber(LIFE_NOD.longEveryMinSeconds, LIFE_NOD.longEveryMaxSeconds, this.random());
      }
    }

    // Breath before speaking: before advancing the clock for the envelope.
    if (speakingRose && this.inhaleEnabled && endTime - this.lastInhaleAt >= this.inhaleGap) {
      if (this.random() < this.inhaleChance) {
        this.inhaleStart = startTime;
        this.lastInhaleAt = startTime;
      }
    }

    // --- listening hold and lean/tilt blend --------------------------------
    // The listening profile and pose hold for 2 s after the flag falls so the
    // voice detector's short pauses do not fade them; a rise restarts the hold.
    if (listening) {
      if (listeningRose) {
        this.listeningHoldUntil = null;
        if (this.listeningWeight !== 1 || this.listeningTransition !== null) {
          this.listeningTransition = {
            from: this.listeningWeight,
            to: 1,
            start: startTime,
            duration: LIFE_PROFILE_IN_SECONDS,
          };
        }
      }
    } else if (listeningFell) {
      this.listeningHoldUntil = startTime + LIFE_LISTENING_HOLD_SECONDS;
    }
    let effectiveListening = listening;
    let listeningStateChangeAt: number | null = null;
    if (listening) {
      if (this.listeningTransition) {
        this.listeningWeight = this.evaluateTransition(
          this.listeningTransition,
          this.listeningWeight,
          endTime,
        );
        if (endTime - this.listeningTransition.start >= this.listeningTransition.duration) {
          this.listeningWeight = this.listeningTransition.to;
          this.listeningTransition = null;
        }
      }
    } else {
      const holdUntil = this.listeningHoldUntil;
      if (holdUntil !== null && endTime <= holdUntil) {
        effectiveListening = true;
        if (this.listeningTransition) {
          this.listeningWeight = this.evaluateTransition(
            this.listeningTransition,
            this.listeningWeight,
            endTime,
          );
          if (endTime - this.listeningTransition.start >= this.listeningTransition.duration) {
            this.listeningWeight = this.listeningTransition.to;
            this.listeningTransition = null;
          }
        }
      } else if (holdUntil !== null) {
        effectiveListening = false;
        const changeAt = holdUntil;
        const valueAtExpiry = this.listeningTransition
          ? this.evaluateTransition(this.listeningTransition, this.listeningWeight, changeAt)
          : this.listeningWeight;
        const progress = clampNumber(
          (endTime - changeAt) / LIFE_PROFILE_OUT_SECONDS,
          0,
          1,
        );
        this.listeningWeight = lerpNumber(valueAtExpiry, 0, progress);
        if (progress >= 1 - 1e-9) {
          this.listeningWeight = 0;
          this.listeningTransition = null;
        } else {
          this.listeningTransition = {
            from: valueAtExpiry,
            to: 0,
            start: changeAt,
            duration: LIFE_PROFILE_OUT_SECONDS,
          };
        }
        this.listeningHoldUntil = null;
        listeningStateChangeAt = changeAt;
      } else {
        effectiveListening = false;
        if (
          (this.listeningTransition === null || this.listeningTransition.to !== 0) &&
          this.listeningWeight !== 0
        ) {
          this.listeningTransition = {
            from: this.listeningWeight,
            to: 0,
            start: startTime,
            duration: LIFE_PROFILE_OUT_SECONDS,
          };
        }
        if (this.listeningTransition) {
          this.listeningWeight = this.evaluateTransition(
            this.listeningTransition,
            this.listeningWeight,
            endTime,
          );
          if (endTime - this.listeningTransition.start >= this.listeningTransition.duration) {
            this.listeningWeight = 0;
            this.listeningTransition = null;
          }
        }
      }
    }

    // --- profile blend -----------------------------------------------------
    const desiredState: LifeStateName = speaking
      ? "speaking"
      : effectiveListening
        ? "listening"
        : thinking
          ? "thinking"
          : "idle";
    if (desiredState !== this.state) {
      this.state = desiredState;
      const target = LIFE_PROFILES[desiredState];
      // Entering a state blends in over 1.6 s; returning to idle blends out
      // over 3 s (AIRI's Live2D motion fades).
      this.profileTransition = {
        from: this.profile,
        to: target,
        start: listeningStateChangeAt ?? startTime,
        duration:
          desiredState === "idle" ? LIFE_PROFILE_OUT_SECONDS : LIFE_PROFILE_IN_SECONDS,
      };
    }
    this.profile = this.evaluateTransition(
      this.profileTransition,
      this.profile,
      endTime,
    );
    if (this.profileTransition && endTime - this.profileTransition.start >= this.profileTransition.duration) {
      this.profile = this.profileTransition.to;
      this.profileTransition = null;
    }

    // --- idle drift (retarget every 6..15 s, stiffness 6) ------------------
    this.time = startTime;
    while (this.nextDriftAt <= endTime) {
      const at = Math.max(this.time, this.nextDriftAt);
      this.advanceDrift(at - this.time);
      this.time = at;
      this.drift.targetYaw = this.randomPoseDegrees(1, 1);
      this.drift.targetPitch = this.randomPoseDegrees(1, 1);
      this.nextDriftAt +=
        LIFE_DRIFT.everyMinSeconds +
        this.random() * (LIFE_DRIFT.everyMaxSeconds - LIFE_DRIFT.everyMinSeconds);
    }
    this.advanceDrift(endTime - this.time);
    this.time = endTime;

    // --- speech accents (retarget every 0.9..2.5 s while speaking, stiffness 15)
    if (!speaking) {
      this.accent.targetYaw = 0;
      this.accent.targetPitch = 0;
      if (speakingFell) {
        this.nextAccentAt =
          endTime +
          LIFE_ACCENT.everyMinSeconds +
          this.random() * (LIFE_ACCENT.everyMaxSeconds - LIFE_ACCENT.everyMinSeconds);
      }
    } else {
      // `this.time` is at endTime; walk the accents over the interval.
      let cursor = endTime;
      if (speakingRose) {
        this.nextAccentAt =
          startTime +
          LIFE_ACCENT.everyMinSeconds +
          this.random() * (LIFE_ACCENT.everyMaxSeconds - LIFE_ACCENT.everyMinSeconds);
      }
      while (this.nextAccentAt <= cursor) {
        const amp = lerpNumber(LIFE_ACCENT.minDegrees, LIFE_ACCENT.maxDegrees, this.random());
        const yawSign = this.random() < 0.5 ? -1 : 1;
        const pitchSign = this.random() < 0.5 ? -1 : 1;
        this.accent.targetPitch = pitchSign * amp;
        this.accent.targetYaw = yawSign * amp * 0.5;
        this.nextAccentAt +=
          LIFE_ACCENT.everyMinSeconds +
          this.random() * (LIFE_ACCENT.everyMaxSeconds - LIFE_ACCENT.everyMinSeconds);
      }
    }
    this.advanceAccent(dtSeconds);

    // --- deep breath schedule ---------------------------------------------
    while (this.nextDeepBreathAt <= endTime) {
      this.deepBreathStartedAt = this.nextDeepBreathAt;
      this.nextDeepBreathAt +=
        LIFE_DEEP_BREATH_EVERY_MIN +
        this.random() * (LIFE_DEEP_BREATH_EVERY_MAX - LIFE_DEEP_BREATH_EVERY_MIN);
    }
    if (
      this.deepBreathStartedAt !== null &&
      endTime - this.deepBreathStartedAt >= LIFE_DEEP_BREATH_SECONDS
    ) {
      this.deepBreathStartedAt = null;
    }

    // --- breathing ---------------------------------------------------------
    let breathAngle = 0;
    if (this.breathEnabled) {
      // Integrated phase: integral of the sinusoidal rate wander.
      const nominal = this.breathNominalPerMin / 60;
      const amp = this.breathRateWanderPerMin / 60;
      const period = this.breathWanderPeriod;
      const phase =
        nominal * endTime + ((amp * period) / (2 * Math.PI)) * Math.sin((2 * Math.PI * endTime) / period);
      const p = phase - Math.floor(phase);
      const shape =
        p < LIFE_BREATH_INHALE_FRACTION
          ? smoothStep(p / LIFE_BREATH_INHALE_FRACTION)
          : 1 - smoothStep((p - LIFE_BREATH_INHALE_FRACTION) / LIFE_BREATH_EXHALE_FRACTION);
      const depthWander =
        1 + LIFE_BREATH_DEPTH_WANDER * sampleChannel(this.breathDepthNoise, endTime);
      const depth = this.breathDepthScale * clampNumber(depthWander, 2 / 3, 4 / 3);
      breathAngle = depth * shape;
      if (this.deepBreathStartedAt !== null) {
        const u = (endTime - this.deepBreathStartedAt) / LIFE_DEEP_BREATH_SECONDS;
        if (u >= 0 && u < 1) {
          breathAngle += (LIFE_DEEP_BREATH_FACTOR - 1) * depth * Math.sin(Math.PI * u);
        }
      }
    }

    // --- micro-movement ----------------------------------------------------
    const profile = this.profile;
    const micro = profile * this.microScale;
    const tNow = endTime;
    const headYawMicro =
      micro *
      (sampleChannel(this.headSlowYaw, tNow) + sampleChannel(this.headFastYaw, tNow));
    const headPitchMicro =
      micro *
      (sampleChannel(this.headSlowPitch, tNow) + sampleChannel(this.headFastPitch, tNow));
    const headRollMicro =
      micro *
      (sampleChannel(this.headSlowRoll, tNow) + sampleChannel(this.headFastRoll, tNow));

    const continuous: Record<string, LifeAxisAngles> = {
      head: {
        yaw: headYawMicro + this.drift.yaw,
        pitch: headPitchMicro + this.drift.pitch + this.accent.pitch,
        roll: headRollMicro + LIFE_LISTENING.headTiltDegrees * this.listeningWeight,
      },
      neck: {
        yaw: micro * sampleChannel(this.neckYaw, tNow),
        pitch: micro * sampleChannel(this.neckPitch, tNow),
        roll: micro * sampleChannel(this.neckRoll, tNow),
      },
      upperChest: {
        yaw: micro * sampleChannel(this.chestYaw, tNow),
        pitch: micro * sampleChannel(this.chestPitch, tNow) + breathAngle,
        roll: micro * sampleChannel(this.chestRoll, tNow),
      },
      spine: {
        yaw: 0,
        pitch: LIFE_LISTENING.spineLeanDegrees * this.listeningWeight,
        roll: 0,
      },
      hips: {
        yaw: micro * sampleChannel(this.hipsYaw, tNow),
        pitch: 0,
        roll: micro * sampleChannel(this.hipsRoll, tNow),
      },
      leftShoulder: {
        yaw: 0,
        pitch: 0,
        roll: breathAngle * LIFE_BREATH_SHOULDER_RATIO,
      },
      rightShoulder: {
        yaw: 0,
        pitch: 0,
        roll: breathAngle * LIFE_BREATH_SHOULDER_RATIO,
      },
      leftUpperArm: {
        yaw: 0,
        pitch: 0,
        roll: micro * sampleChannel(this.leftUpperArmRoll, tNow),
      },
      rightUpperArm: {
        yaw: 0,
        pitch: 0,
        roll: micro * sampleChannel(this.rightUpperArmRoll, tNow),
      },
      leftLowerArm: {
        yaw: micro * sampleChannel(this.leftLowerArmYaw, tNow),
        pitch: 0,
        roll: 0,
      },
      rightLowerArm: {
        yaw: micro * sampleChannel(this.rightLowerArmYaw, tNow),
        pitch: 0,
        roll: 0,
      },
    };
    // Keep `head.yaw` explicit: the drift is a yaw, the accent yaw on top.
    continuous.head!.yaw = headYawMicro + this.drift.yaw + this.accent.yaw;

    // --- nod from the event layer -----------------------------------------
    let nodPitch = 0;
    if (this.nodStart !== null) {
      if (speaking) {
        this.nodStart = null;
      } else {
        const elapsed = endTime - this.nodStart;
        const single = this.nodEnvelope(elapsed);
        const second = this.nodDouble
          ? this.nodEnvelope(elapsed - (LIFE_NOD.durationSeconds + LIFE_NOD.doubleGapSeconds))
          : 0;
        nodPitch = -LIFE_NOD.degrees * (single + second);
        const total = this.nodDouble
          ? LIFE_NOD.durationSeconds * 2 + LIFE_NOD.doubleGapSeconds
          : LIFE_NOD.durationSeconds;
        if (elapsed >= total) this.nodStart = null;
      }
    }

    // --- breath before speaking -------------------------------------------
    let inhaleAngle = 0;
    if (this.inhaleStart !== null) {
      const elapsed = endTime - this.inhaleStart;
      const total = LIFE_BREATH_BEFORE_SPEAKING.attackSeconds + LIFE_BREATH_BEFORE_SPEAKING.releaseSeconds;
      if (elapsed < 0) {
        inhaleAngle = 0;
      } else if (elapsed <= LIFE_BREATH_BEFORE_SPEAKING.attackSeconds) {
        inhaleAngle =
          LIFE_BREATH_BEFORE_SPEAKING.degrees *
          smoothStep(elapsed / LIFE_BREATH_BEFORE_SPEAKING.attackSeconds);
      } else if (elapsed < total) {
        inhaleAngle =
          LIFE_BREATH_BEFORE_SPEAKING.degrees *
          (1 -
            smoothStep(
              (elapsed - LIFE_BREATH_BEFORE_SPEAKING.attackSeconds) /
                LIFE_BREATH_BEFORE_SPEAKING.releaseSeconds,
            ));
      } else {
        this.inhaleStart = null;
      }
    }

    const events: Record<string, LifeAxisAngles> = {
      head: { yaw: 0, pitch: nodPitch, roll: 0 },
      upperChest: { yaw: 0, pitch: inhaleAngle, roll: 0 },
    };

    this.previousSpeaking = speaking;
    this.previousListening = listening;

    return { continuous, events, profile, state: this.state };
  }

  private evaluateTransition(
    transition: ProfileTransition | null,
    current: number,
    endTime: number,
  ): number {
    if (!transition) return current;
    if (endTime <= transition.start) return transition.from;
    const progress = Math.min(
      1,
      Math.max(0, (endTime - transition.start) / Math.max(1e-6, transition.duration)),
    );
    return lerpNumber(transition.from, transition.to, progress);
  }

  private randomPoseDegrees(min: number, max: number): number {
    const magnitude = lerpNumber(min, max, this.random());
    return this.random() < 0.5 ? -magnitude : magnitude;
  }

  private advanceDrift(dtSeconds: number): void {
    const yaw = criticallyDampedStep(
      this.drift.yaw,
      this.drift.vYaw,
      this.drift.targetYaw,
      dtSeconds,
      LIFE_DRIFT.stiffness,
    );
    const pitch = criticallyDampedStep(
      this.drift.pitch,
      this.drift.vPitch,
      this.drift.targetPitch,
      dtSeconds,
      LIFE_DRIFT.stiffness,
    );
    this.drift.yaw = yaw.x;
    this.drift.vYaw = yaw.v;
    this.drift.pitch = pitch.x;
    this.drift.vPitch = pitch.v;
  }

  private advanceAccent(dtSeconds: number): void {
    const yaw = criticallyDampedStep(
      this.accent.yaw,
      this.accent.vYaw,
      this.accent.targetYaw,
      dtSeconds,
      LIFE_ACCENT.stiffness,
    );
    const pitch = criticallyDampedStep(
      this.accent.pitch,
      this.accent.vPitch,
      this.accent.targetPitch,
      dtSeconds,
      LIFE_ACCENT.stiffness,
    );
    this.accent.yaw = yaw.x;
    this.accent.vYaw = yaw.v;
    this.accent.pitch = pitch.x;
    this.accent.vPitch = pitch.v;
  }

  private nodEnvelope(elapsed: number): number {
    if (elapsed < 0 || elapsed >= LIFE_NOD.durationSeconds) return 0;
    return Math.sin((Math.PI * elapsed) / LIFE_NOD.durationSeconds);
  }

  private maybePauseNod(at: number): void {
    if (!this.nodEnabled) return;
    if (at - this.lastNodAt < this.nodGap) return;
    if (this.random() >= this.nodChance) return;
    this.triggerNod(at);
  }

  private triggerNod(at: number): void {
    if (!this.nodEnabled) return;
    if (at - this.lastNodAt < this.nodGap) return;
    this.nodStart = at;
    this.nodDouble = this.random() < this.nodDoubleChance;
    this.lastNodAt = at;
  }
}
