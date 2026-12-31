/**
 * The VRM gaze layer (0.15.0, phase 7-4e): the eyes' target at the user with
 * glances away, two classes of saccades (microsaccades and saccades), the
 * thinking gaze, the expression's gaze word and the state patterns.
 *
 * Pure: no host APIs, no clock, no `three` import. Time is the rig's elapsed
 * clock passed to `update()`; the random source is a seeded PRNG. The returned
 * yaw and pitch are in degrees **relative to the user** (0, 0 is looking at the
 * user; positive yaw is her right, positive pitch is up). The rig adds the
 * direction from the head to the camera (in the head's frame) and applies the
 * result to the model's look-at.
 */

import {
  clampNumber,
  createSeededRandom,
  lerpNumber,
  valueNoise1D,
  VRM_DEFAULT_MOTION_SEED,
} from "./life.js";
import type { VrmGazeMode } from "./manifest.js";

/** The kind of target the gaze is following. */
export type GazeTargetKind = "user" | "glance" | "thinking" | "expression" | "none";

/** One frame's gaze pose, relative to the user, in degrees. */
export interface GazePose {
  yaw: number;
  pitch: number;
  /**
   * The target part of the pose (the user, a glance, thinking or the
   * expression's word) without saccades, microsaccades or fixation jitter;
   * the head follows its share of this, not the eyes' twitches (0.15.0 fix).
   */
  targetYaw: number;
  targetPitch: number;
  /** 0..1: 0 for `none`, else 1. */
  weight: number;
  kind: GazeTargetKind;
}

/** Per-state gaze settings from the behaviour block's `states` section. */
export interface GazeStateSettings {
  /** Gaze word for the state: user, down, away, none (thinking also accepts `thinking`). */
  gaze?: string | null;
  /** Factor multiplying the state's glance interval. */
  glance?: number | null;
}

/** Options for `VrmGaze`. */
export interface VrmGazeOptions {
  random?: () => number;
  mode?: VrmGazeMode;
  headShare?: number;
  glanceEvery?: readonly [number, number] | null;
  glanceHold?: readonly [number, number] | null;
  saccadeEvery?: readonly [number, number] | null;
  saccadeDegrees?: { yaw?: number; pitch?: number } | null;
  states?: {
    thinking?: GazeStateSettings | null;
    listening?: GazeStateSettings | null;
    speaking?: GazeStateSettings | null;
  };
}

/** One frame's gaze state input. */
export interface GazeInput {
  /** Rig clock in seconds (monotonic). */
  now: number;
  dtMs: number;
  expressionKey: string;
  intensity: number;
  speaking: boolean;
  /** Absolute time (same clock as `now`) the speaking window ends, when known. */
  speakingUntil?: number | null;
  listening: boolean;
  thinking: boolean;
  /** True while the face channel reports the eyes closed: saccades pause. */
  eyesClosed?: boolean;
  /** The expression's gaze word (descriptor or built-in), when resolved by the rig. */
  expressionGaze?: string | null;
}

/** Defaults and constants of the gaze layer (numbers from the 7-4e document). */
export const GAZE_DEFAULTS = {
  mode: "life" as VrmGazeMode,
  headShare: 0.3,
  glanceEvery: [3, 8] as [number, number],
  glanceHold: [0.4, 1.2] as [number, number],
  listeningGlanceEvery: [6, 15] as [number, number],
  speakingGlanceEvery: [2, 6] as [number, number],
  speakingGlanceHold: [0.5, 2] as [number, number],
  glanceYawMin: 15,
  glanceYawMax: 35,
  glancePitchMin: 2,
  glancePitchMax: 6,
  saccadeEvery: [0.9, 3.2] as [number, number],
  saccadeYawDegrees: 4.6,
  saccadePitchDegrees: 2.9,
  saccadeCentreChance: 0.4,
  saccadeSpeechScale: 0.35,
  saccadeJumpBaseMs: 25,
  saccadeJumpMsPerDegree: 2.4,
  microEvery: [0.5, 1.0] as [number, number],
  microAmplitudeMin: 0.1,
  microAmplitudeMax: 0.6,
  fixationJitterDegrees: 0.25,
  thinkingYaw: -18,
  thinkingPitch: 14,
  thinkingReturnSeconds: 0.3,
  speakingAvertChance: 0.7,
  speakingReturnHoldSeconds: 1.5,
} as const;

/** Built-in gaze words for the emotion vocabulary (point 2 of the document). */
export const VRM_EXPRESSION_GAZE_WORDS: Readonly<Record<string, string>> = {
  sadness: "down",
  anger: "user",
};

/** The built-in gaze word of an expression key, or null. */
export function builtinGazeWord(expressionKey: string): string | null {
  const word = VRM_EXPRESSION_GAZE_WORDS[expressionKey];
  return typeof word === "string" ? word : null;
}

/** Resolve an expression's gaze word: its descriptor's word, else the built-in table. */
export function resolveExpressionGaze(
  expressionKey: string,
  descriptorGaze: string | null | undefined,
): string | null {
  if (typeof descriptorGaze === "string" && descriptorGaze.trim() !== "") {
    return descriptorGaze.trim();
  }
  return builtinGazeWord(expressionKey);
}

interface GlanceAnimation {
  fromYaw: number;
  fromPitch: number;
  toYaw: number;
  toPitch: number;
  start: number;
  duration: number;
}

interface SaccadeJump {
  fromYaw: number;
  fromPitch: number;
  toYaw: number;
  toPitch: number;
  start: number;
  duration: number;
}

function smoothStep(t: number): number {
  const u = clampNumber(t, 0, 1);
  return u * u * (3 - 2 * u);
}

function range(value: readonly [number, number] | null | undefined, fallback: readonly [number, number]): [number, number] {
  if (
    value &&
    value.length >= 2 &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    value[1] >= value[0] &&
    value[0] >= 0
  ) {
    return [value[0], value[1]];
  }
  return [fallback[0], fallback[1]];
}

/** The VRM gaze simulation for one rig. */
export class VrmGaze {
  private readonly random: () => number;
  private readonly mode: VrmGazeMode;
  private readonly headShareValue: number;
  private readonly glanceEveryOverride: [number, number] | null;
  private readonly glanceHoldOverride: [number, number] | null;
  private readonly saccadeEvery: [number, number];
  private readonly saccadeYawDeg: number;
  private readonly saccadePitchDeg: number;
  private readonly stateSettings: {
    thinking: { gaze: string | null; glance: number };
    listening: { gaze: string | null; glance: number };
    speaking: { gaze: string | null; glance: number };
  };

  private initialized = false;
  private previousSpeaking = false;
  private previousThinking = false;
  private previousModeName = "idle";

  private nextGlanceAt = 0;
  private glanceActive = false;
  private glanceHoldEnd = 0;
  private glanceAnim: GlanceAnimation = {
    fromYaw: 0,
    fromPitch: 0,
    toYaw: 0,
    toPitch: 0,
    start: 0,
    duration: 0,
  };

  private speakingTurn = false;
  private turnAvert = false;
  private turnEnded = false;
  private turnEndAt: number | null = null;

  private nextSaccadeAt = 0;
  private saccadeJump: SaccadeJump = {
    fromYaw: 0,
    fromPitch: 0,
    toYaw: 0,
    toPitch: 0,
    start: 0,
    duration: 0,
  };

  private nextMicroAt = 0;
  private microYaw = 0;
  private microPitch = 0;

  private eyesClosed = false;
  private closedAt: number | null = null;

  private thinkingExitAt: number | null = null;
  private thinkingExitYaw = 0;
  private thinkingExitPitch = 0;
  private thinkingTilt = 0;

  private readonly jitterYawSeed: number;
  private readonly jitterPitchSeed: number;
  private readonly thinkYawSeed: number;
  private readonly thinkPitchSeed: number;

  constructor(options: VrmGazeOptions = {}) {
    this.random =
      typeof options.random === "function"
        ? options.random
        : createSeededRandom(VRM_DEFAULT_MOTION_SEED ^ 0x6a2e);
    this.mode = options.mode === "user" || options.mode === "none" ? options.mode : "life";
    this.headShareValue =
      typeof options.headShare === "number" && Number.isFinite(options.headShare)
        ? clampNumber(options.headShare, 0, 1)
        : GAZE_DEFAULTS.headShare;
    const gazeEvery = options.glanceEvery ?? null;
    this.glanceEveryOverride =
      gazeEvery && gazeEvery.length >= 2 && gazeEvery[1] >= gazeEvery[0] && gazeEvery[0] > 0
        ? [gazeEvery[0], gazeEvery[1]]
        : null;
    const gazeHold = options.glanceHold ?? null;
    this.glanceHoldOverride =
      gazeHold && gazeHold.length >= 2 && gazeHold[1] >= gazeHold[0] && gazeHold[0] >= 0
        ? [gazeHold[0], gazeHold[1]]
        : null;
    this.saccadeEvery = range(options.saccadeEvery, GAZE_DEFAULTS.saccadeEvery);
    this.saccadeYawDeg =
      typeof options.saccadeDegrees?.yaw === "number" && Number.isFinite(options.saccadeDegrees.yaw)
        ? clampNumber(options.saccadeDegrees.yaw, 0, 90)
        : GAZE_DEFAULTS.saccadeYawDegrees;
    this.saccadePitchDeg =
      typeof options.saccadeDegrees?.pitch === "number" && Number.isFinite(options.saccadeDegrees.pitch)
        ? clampNumber(options.saccadeDegrees.pitch, 0, 90)
        : GAZE_DEFAULTS.saccadePitchDegrees;
    const state = (value: GazeStateSettings | null | undefined): { gaze: string | null; glance: number } => ({
      gaze: typeof value?.gaze === "string" && value.gaze.trim() !== "" ? value.gaze.trim() : null,
      glance:
        typeof value?.glance === "number" && Number.isFinite(value.glance) && value.glance > 0
          ? value.glance
          : 1,
    });
    this.stateSettings = {
      thinking: state(options.states?.thinking),
      listening: state(options.states?.listening),
      speaking: state(options.states?.speaking),
    };
    this.jitterYawSeed = Math.floor(this.random() * 0x7fffffff) + 1;
    this.jitterPitchSeed = Math.floor(this.random() * 0x7fffffff) + 1;
    this.thinkYawSeed = Math.floor(this.random() * 0x7fffffff) + 1;
    this.thinkPitchSeed = Math.floor(this.random() * 0x7fffffff) + 1;
  }

  getHeadShare(): number {
    return this.headShareValue;
  }

  getMode(): VrmGazeMode {
    return this.mode;
  }

  /** 0..1: how much the head tilts for the thinking pose. */
  getThinkingTilt(): number {
    return this.thinkingTilt;
  }

  private randomIn(bounds: readonly [number, number]): number {
    return lerpNumber(bounds[0], bounds[1], this.random());
  }

  private stateName(speaking: boolean, listening: boolean, thinking: boolean): "idle" | "listening" | "thinking" | "speaking" {
    if (speaking) return "speaking";
    if (listening) return "listening";
    if (thinking) return "thinking";
    return "idle";
  }

  private glanceEveryFor(
    stateName: "idle" | "listening" | "thinking" | "speaking",
    factor: number,
  ): [number, number] {
    const base: [number, number] =
      this.glanceEveryOverride !== null
        ? this.glanceEveryOverride
        : stateName === "speaking"
          ? GAZE_DEFAULTS.speakingGlanceEvery
          : stateName === "listening"
            ? GAZE_DEFAULTS.listeningGlanceEvery
            : GAZE_DEFAULTS.glanceEvery;
    return [Math.max(0.05, base[0] * factor), Math.max(0.05, base[1] * factor)];
  }

  private glanceHoldFor(stateName: "idle" | "listening" | "thinking" | "speaking"): [number, number] {
    if (this.glanceHoldOverride !== null) return this.glanceHoldOverride;
    return stateName === "speaking" ? GAZE_DEFAULTS.speakingGlanceHold : GAZE_DEFAULTS.glanceHold;
  }

  private glanceFactorFor(stateName: "idle" | "listening" | "thinking" | "speaking"): number {
    if (stateName === "speaking") return this.stateSettings.speaking.glance;
    if (stateName === "listening") return this.stateSettings.listening.glance;
    if (stateName === "thinking") return this.stateSettings.thinking.glance;
    return 1;
  }

  /** Current animated glance offset at `now`. */
  private glanceOffset(now: number): { yaw: number; pitch: number } {
    const anim = this.glanceAnim;
    if (anim.duration <= 0) return { yaw: anim.toYaw, pitch: anim.toPitch };
    const progress = clampNumber((now - anim.start) / anim.duration, 0, 1);
    return {
      yaw: lerpNumber(anim.fromYaw, anim.toYaw, progress),
      pitch: lerpNumber(anim.fromPitch, anim.toPitch, progress),
    };
  }

  private animateGlanceTo(now: number, yaw: number, pitch: number): void {
    const current = this.glanceOffset(now);
    const delta = Math.hypot(yaw - current.yaw, pitch - current.pitch);
    const duration =
      delta < 1e-4
        ? 0
        : (GAZE_DEFAULTS.saccadeJumpBaseMs + GAZE_DEFAULTS.saccadeJumpMsPerDegree * delta) / 1000;
    this.glanceAnim = {
      fromYaw: current.yaw,
      fromPitch: current.pitch,
      toYaw: yaw,
      toPitch: pitch,
      start: now,
      duration,
    };
  }

  private saccadeOffset(now: number): { yaw: number; pitch: number } {
    const jump = this.saccadeJump;
    if (jump.duration <= 0) return { yaw: jump.toYaw, pitch: jump.toPitch };
    const progress = clampNumber((now - jump.start) / jump.duration, 0, 1);
    return {
      yaw: lerpNumber(jump.fromYaw, jump.toYaw, progress),
      pitch: lerpNumber(jump.fromPitch, jump.toPitch, progress),
    };
  }

  private triggerSaccade(at: number, speaking: boolean): void {
    const current = this.saccadeOffset(at);
    let targetYaw = 0;
    let targetPitch = 0;
    if (this.random() >= GAZE_DEFAULTS.saccadeCentreChance) {
      const scale = speaking ? GAZE_DEFAULTS.saccadeSpeechScale : 1;
      targetYaw = (this.random() * 2 - 1) * this.saccadeYawDeg * scale;
      targetPitch = (this.random() * 2 - 1) * this.saccadePitchDeg * scale;
    }
    const delta = Math.hypot(targetYaw - current.yaw, targetPitch - current.pitch);
    const duration =
      delta < 1e-4
        ? 0
        : (GAZE_DEFAULTS.saccadeJumpBaseMs + GAZE_DEFAULTS.saccadeJumpMsPerDegree * delta) / 1000;
    this.saccadeJump = {
      fromYaw: current.yaw,
      fromPitch: current.pitch,
      toYaw: targetYaw,
      toPitch: targetPitch,
      start: at,
      duration,
    };
  }

  private startGlance(
    now: number,
    stateName: "idle" | "listening" | "thinking" | "speaking",
  ): void {
    const side = this.random() < 0.5 ? -1 : 1;
    const yaw = side * lerpNumber(GAZE_DEFAULTS.glanceYawMin, GAZE_DEFAULTS.glanceYawMax, this.random());
    const pitchSign = this.random() < 0.5 ? -1 : 1;
    const pitch =
      pitchSign * lerpNumber(GAZE_DEFAULTS.glancePitchMin, GAZE_DEFAULTS.glancePitchMax, this.random());
    const hold = this.randomIn(this.glanceHoldFor(stateName));
    this.animateGlanceTo(now, yaw, pitch);
    this.glanceActive = true;
    this.glanceHoldEnd = now + hold;
    const every = this.glanceEveryFor(stateName, this.glanceFactorFor(stateName));
    this.nextGlanceAt = now + Math.max(this.randomIn(every), hold + 0.05);
  }

  private cancelGlance(now: number): void {
    if (!this.glanceActive && this.glanceAnim.toYaw === 0 && this.glanceAnim.toPitch === 0) return;
    this.glanceActive = false;
    this.animateGlanceTo(now, 0, 0);
  }

  private resolveBaseWord(input: GazeInput): { word: string; kind: GazeTargetKind } {
    if (this.mode === "none") return { word: "none", kind: "none" };
    const expressionWord = resolveExpressionGaze(input.expressionKey, input.expressionGaze);
    if (this.mode === "user") {
      if (expressionWord === "down" || expressionWord === "away" || expressionWord === "none") {
        return { word: expressionWord, kind: expressionWord === "none" ? "none" : "expression" };
      }
      return { word: "user", kind: "user" };
    }
    if (input.thinking) {
      const thinkingWord = this.stateSettings.thinking.gaze ?? "thinking";
      if (thinkingWord === "none") return { word: "none", kind: "none" };
      if (thinkingWord === "down" || thinkingWord === "away") {
        return { word: thinkingWord, kind: "thinking" };
      }
      if (thinkingWord === "user") return { word: "user", kind: "thinking" };
      return { word: "thinking", kind: "thinking" };
    }
    if (expressionWord === "down" || expressionWord === "away" || expressionWord === "none") {
      return { word: expressionWord, kind: expressionWord === "none" ? "none" : "expression" };
    }
    const stateWord = input.speaking
      ? this.stateSettings.speaking.gaze
      : input.listening
        ? this.stateSettings.listening.gaze
        : null;
    if (stateWord === "down" || stateWord === "away" || stateWord === "none") {
      return { word: stateWord, kind: stateWord === "none" ? "none" : "expression" };
    }
    return { word: "user", kind: "user" };
  }

  private thinkingPose(now: number): { yaw: number; pitch: number } {
    const driftYaw = valueNoise1D(this.thinkYawSeed, now, 3.5) * 1.5;
    const driftPitch = valueNoise1D(this.thinkPitchSeed, now, 4.5) * 1.0;
    return {
      yaw: GAZE_DEFAULTS.thinkingYaw + driftYaw,
      pitch: GAZE_DEFAULTS.thinkingPitch + driftPitch,
    };
  }

  private basePose(
    word: string,
    now: number,
  ): { yaw: number; pitch: number } {
    switch (word) {
      case "down":
        return { yaw: 0, pitch: -12 };
      case "away":
        return { yaw: 22, pitch: 0 };
      case "thinking":
        return this.thinkingPose(now);
      case "none":
      case "user":
      default:
        return { yaw: 0, pitch: 0 };
    }
  }

  /** Advance the gaze by one frame and return the pose relative to the user. */
  update(input: GazeInput): GazePose {
    const now = Number.isFinite(input.now) ? input.now : 0;
    const speaking = input.speaking === true;
    const listening = input.listening === true;
    const thinking = input.thinking === true;
    const closed = input.eyesClosed === true;
    const stateName = this.stateName(speaking, listening, thinking);

    if (!this.initialized) {
      this.initialized = true;
      const every = this.glanceEveryFor(stateName, this.glanceFactorFor(stateName));
      this.nextGlanceAt = now + this.randomIn(every);
      this.nextSaccadeAt = now + this.randomIn(this.saccadeEvery);
      this.nextMicroAt = now + this.randomIn(GAZE_DEFAULTS.microEvery);
      this.previousModeName = stateName;
    }

    // --- eyes closed: pause the saccades --------------------------------
    if (closed && !this.eyesClosed) {
      this.eyesClosed = true;
      this.closedAt = now;
    } else if (!closed && this.eyesClosed) {
      this.eyesClosed = false;
      if (this.closedAt !== null) {
        const paused = Math.max(0, now - this.closedAt);
        this.nextSaccadeAt += paused;
        this.nextMicroAt += paused;
      }
      this.closedAt = null;
    }

    // --- speaking turn pattern -----------------------------------------
    const speakingRose = speaking && !this.previousSpeaking;
    const speakingFell = !speaking && this.previousSpeaking;
    const until = typeof input.speakingUntil === "number" && Number.isFinite(input.speakingUntil)
      ? input.speakingUntil
      : null;
    if (speakingRose) {
      this.speakingTurn = true;
      this.turnEnded = false;
      this.turnAvert = this.random() < GAZE_DEFAULTS.speakingAvertChance;
      this.turnEndAt = until;
      if (this.mode === "life" && this.turnAvert) {
        this.startGlance(now, "speaking");
      } else {
        const every = this.glanceEveryFor("speaking", this.glanceFactorFor("speaking"));
        this.nextGlanceAt = now + this.randomIn(every);
      }
    } else if (speaking) {
      if (until !== null && this.turnEndAt === null) {
        this.turnEndAt = until;
      }
      if (this.turnEndAt !== null && now >= this.turnEndAt) {
        this.turnEnded = true;
        this.turnEndAt = null;
      }
    }
    if (speakingFell) {
      if (this.speakingTurn) {
        if (this.turnEndAt !== null && this.turnEndAt <= now) {
          this.turnEnded = true;
        } else if (this.turnEndAt === null) {
          // No duration: hold the turn's gaze for 1.5 s past the falling edge.
          this.turnEndAt = now + GAZE_DEFAULTS.speakingReturnHoldSeconds;
        }
      }
    }
    if (this.speakingTurn) {
      if (this.turnEndAt !== null && now >= this.turnEndAt) {
        this.turnEnded = true;
        this.turnEndAt = null;
      }
      if (this.turnEnded) {
        const returning = this.turnAvert;
        this.speakingTurn = false;
        this.turnAvert = false;
        if (returning) this.cancelGlance(now);
        if (!speaking) {
          const idleEvery = this.glanceEveryFor("idle", 1);
          this.nextGlanceAt = now + this.randomIn(idleEvery);
        }
      }
    }
    if (!speaking) this.speakingTurn = false;

    // --- non-speaking state transitions reschedule glances --------------
    if (!speaking && stateName !== this.previousModeName) {
      this.cancelGlance(now);
      const every = this.glanceEveryFor(stateName, this.glanceFactorFor(stateName));
      this.nextGlanceAt = now + this.randomIn(every);
    }

    // --- base word and thinking exit easing ------------------------------
    const base = this.resolveBaseWord(input);
    const thinkingRise = thinking && !this.previousThinking;
    const thinkingFall = !thinking && this.previousThinking;
    if (thinkingRise) {
      this.thinkingExitAt = null;
    }
    if (thinkingFall) {
      const pose = this.thinkingPose(now);
      this.thinkingExitYaw = pose.yaw;
      this.thinkingExitPitch = pose.pitch;
      this.thinkingExitAt = now;
    }
    let baseYaw = 0;
    let basePitch = 0;
    let exitProgress = 1;
    if (this.thinkingExitAt !== null) {
      const elapsed = now - this.thinkingExitAt;
      exitProgress = clampNumber(elapsed / GAZE_DEFAULTS.thinkingReturnSeconds, 0, 1);
      if (exitProgress >= 1) {
        this.thinkingExitAt = null;
      }
    }
    if (this.thinkingExitAt !== null && exitProgress < 1) {
      const target = this.basePose(base.word, now);
      const eased = smoothStep(exitProgress);
      baseYaw = lerpNumber(this.thinkingExitYaw, target.yaw, eased);
      basePitch = lerpNumber(this.thinkingExitPitch, target.pitch, eased);
      this.thinkingTilt = 1 - eased;
    } else {
      const pose = this.basePose(base.word, now);
      baseYaw = pose.yaw;
      basePitch = pose.pitch;
      this.thinkingTilt = thinking ? 1 : 0;
    }

    // --- glances ---------------------------------------------------------
    const glancesAllowed =
      this.mode === "life" &&
      (base.word === "user" || base.word === "thinking") &&
      !thinking &&
      !(this.speakingTurn && this.turnEnded);
    if (!glancesAllowed) {
      this.cancelGlance(now);
    } else {
      if (this.glanceActive && now >= this.glanceHoldEnd) {
        this.glanceActive = false;
        this.animateGlanceTo(now, 0, 0);
      }
      if (!this.glanceActive && now >= this.nextGlanceAt) {
        this.startGlance(now, stateName);
      }
    }

    // --- saccades and microsaccades (paused while eyes are closed) ------
    if (!this.eyesClosed) {
      if (this.nextSaccadeAt === 0) {
        this.nextSaccadeAt = now + this.randomIn(this.saccadeEvery);
      }
      while (this.nextSaccadeAt <= now) {
        const at = this.nextSaccadeAt;
        this.triggerSaccade(at, speaking);
        const interval = this.saccadeEvery;
        this.nextSaccadeAt =
          at + lerpNumber(interval[0], interval[1], this.random());
      }
      while (this.nextMicroAt <= now) {
        const angle = this.random() * Math.PI * 2;
        const amplitude = lerpNumber(
          GAZE_DEFAULTS.microAmplitudeMin,
          GAZE_DEFAULTS.microAmplitudeMax,
          this.random(),
        );
        this.microYaw = Math.cos(angle) * amplitude;
        this.microPitch = Math.sin(angle) * amplitude;
        this.nextMicroAt =
          this.nextMicroAt +
          lerpNumber(GAZE_DEFAULTS.microEvery[0], GAZE_DEFAULTS.microEvery[1], this.random());
      }
    }

    const glance = this.glanceOffset(now);
    const saccade = this.saccadeOffset(now);
    const jitterYaw =
      valueNoise1D(this.jitterYawSeed, now, 0.9) * GAZE_DEFAULTS.fixationJitterDegrees;
    const jitterPitch =
      valueNoise1D(this.jitterPitchSeed, now, 1.1) * GAZE_DEFAULTS.fixationJitterDegrees;

    const weight = base.word === "none" ? 0 : 1;
    let kind: GazeTargetKind = base.kind;
    if (weight > 0) {
      if (thinking || this.thinkingExitAt !== null || base.kind === "thinking") {
        kind = "thinking";
      } else if (base.kind === "expression") {
        kind = "expression";
      } else if (this.glanceActive && this.mode === "life") {
        kind = "glance";
      } else {
        kind = base.kind === "none" ? "user" : base.kind;
      }
    }

    this.previousSpeaking = speaking;
    this.previousThinking = thinking;
    this.previousModeName = stateName;

    if (weight <= 0) {
      return { yaw: 0, pitch: 0, targetYaw: 0, targetPitch: 0, weight: 0, kind: "none" };
    }
    return {
      yaw: baseYaw + glance.yaw + saccade.yaw + this.microYaw + jitterYaw,
      pitch: basePitch + glance.pitch + saccade.pitch + this.microPitch + jitterPitch,
      targetYaw: baseYaw + glance.yaw,
      targetPitch: basePitch + glance.pitch,
      weight,
      kind,
    };
  }
}
