/**
 * The VRM motion rig (phase 7-1, first slice): relaxed standing rest pose,
 * additive idle motion, blinking, expression presets and lip-sync visemes.
 *
 * The rig is written against the small structural surfaces in `runtime.ts`
 * (`VrmHumanoidLike`, `VrmExpressionManagerLike`, `VrmBoneNodeLike`) and never
 * imports `three` or `@pixiv/three-vrm`: the adapter passes the loaded VRM's
 * `humanoid` / `expressionManager` and tests pass recording fakes.
 *
 * ## Channels
 *
 *   - **Rest pose + idle** — written to the normalized bones every `update()`.
 *     Rotations are relative to the normalized bind pose (identity); the model
 *     faces +Z and its left is +X. Per bone the final rotation is
 *     `rest × idle1 × idle2 × …` (idle applied after rest). `idle: false`
 *     disables the idle layer (rest pose only).
 *   - **Expression (pose channel)** — only the five emotion presets
 *     (`happy`, `angry`, `sad`, `relaxed`, `surprised`) and a manifest
 *     `expression_map` target are ever written. The engine's core names
 *     (`joy`, `sadness`, …) resolve through `VRM_EMOTION_ALIASES` after
 *     `expression_map` and before the plain preset name. Written in `update()`,
 *     scaled by the mouth-wins factor.
 *   - **Blink** — `setValue('blink', w)`, written in `update()`; skipped when
 *     the model has no `blink` expression.
 *   - **Mouth (viseme channel)** — only the five VRM 1.0 viseme presets
 *     (`aa`, `ih`, `ou`, `ee`, `oh`) and a manifest `viseme_map` target are
 *     ever written. `sil` with no manifest mapping is silence (all viseme
 *     weights → 0), whatever the amplitude. Written in `setSpeaking()`, which
 *     never writes an emotion or blink preset; `update()` never writes a
 *     viseme preset.
 *
 * ## Mouth wins
 *
 * Where the rig sums morph weights, an open mouth would add to the emotion
 * weight. The emotion weight actually applied is therefore scaled by
 * `1 - 0.5 × mouthWeight`, where `mouthWeight` is the largest viseme weight
 * currently applied (from the previous `setSpeaking()`).
 */

import {
  VRM1_VISEME_PRESETS,
  envelopeStep,
  toVrm1Preset,
  type EnvelopeOptions,
  type Viseme,
} from "../../viseme.js";
import type {
  VrmBoneNodeLike,
  VrmExpressionManagerLike,
  VrmHumanoidLike,
  VrmLike,
} from "./runtime.js";

/** Rotation axes used by the pose tables. */
export type VrmRotationAxis = "x" | "y" | "z";

/** One rest-pose rotation: a bone, an axis and degrees relative to the bind pose. */
export interface VrmRestPoseEntry {
  /** Normalized humanoid bone name (camelCase, e.g. `leftUpperArm`). */
  bone: string;
  axis: VrmRotationAxis;
  degrees: number;
}

/** One idle-motion oscillation: peak amplitude in degrees around an axis. */
export interface VrmIdleMotionEntry {
  /**
   * Candidate bone names; the first one the model has is used. Lets breathing
   * target `upperChest` with `chest` / `spine` fallbacks.
   */
  bones: readonly string[];
  axis: VrmRotationAxis;
  /** Peak amplitude in degrees. */
  amplitudeDeg: number;
  frequencyHz: number;
  /** `-1` puts the oscillation in opposite phase (default `+1`). */
  sign?: 1 | -1;
}

/** Options for `VrmMotionRig` (the adapter forwards `VrmAdapterOptions.motion`). */
export interface VrmMotionOptions {
  /** Idle layer enabled (default `true`); `false` writes the rest pose only. */
  idle?: boolean;
  /** Random source for blink scheduling (default `Math.random`). */
  random?: () => number;
  /** Expression key -> variant-native expression name from the loaded manifest. */
  expressionMap?: Record<string, string>;
  /** Canonical viseme -> variant-native expression name from the loaded manifest. */
  visemeMap?: Record<string, string>;
}

/** Motion diagnostics reported by `VrmAdapter.getDiagnostics().motion`. */
export interface VrmMotionDiagnostics {
  /** At least one rest-pose bone was bound and is being posed. */
  restPose: boolean;
  /** Active expression preset, or `"neutral"` when none is active. */
  expression: string;
  /** The model has a `blink` expression and is being blinked. */
  blink: boolean;
}

/** The five VRM 1.0 emotion presets this channel may write. */
export const VRM_EMOTION_PRESETS = [
  "happy",
  "angry",
  "sad",
  "relaxed",
  "surprised",
] as const;

/**
 * Default aliases from the engine's core expression vocabulary (Ekman8 plus
 * neutral) to the VRM 1.0 emotion presets. `disgust` -> `angry` and
 * `fear` -> `surprised` are approximations; `anticipation` and `neutral` have
 * no preset (`null`). A manifest `expression_map` entry always wins, and an
 * alias resolves only when its target expression exists on the model.
 */
export const VRM_EMOTION_ALIASES: Readonly<
  Record<string, (typeof VRM_EMOTION_PRESETS)[number] | null>
> = {
  joy: "happy",
  sadness: "sad",
  trust: "relaxed",
  disgust: "angry",
  fear: "surprised",
  anger: "angry",
  surprise: "surprised",
  anticipation: null,
  neutral: null,
};

/**
 * The relaxed standing rest pose (degrees around the given axis, relative to
 * the normalized bind pose). The model faces +Z and its left is +X:
 *   - upper arms about Z by -66 (left) / +66 (right) bring them down beside
 *     the hips;
 *   - lower arms about Y by -14 (left) / +14 (right) bend the elbows forward;
 *   - shoulders about Z by -3 / +3;
 *   - finger proximal bones about Z by -14 / +14 and intermediate bones by
 *     -18 / +18; thumbs are left untouched.
 * A bone the model does not have is skipped silently.
 */
export const VRM_REST_POSE: readonly VrmRestPoseEntry[] = [
  { bone: "leftUpperArm", axis: "z", degrees: -66 },
  { bone: "rightUpperArm", axis: "z", degrees: 66 },
  { bone: "leftLowerArm", axis: "y", degrees: -14 },
  { bone: "rightLowerArm", axis: "y", degrees: 14 },
  { bone: "leftShoulder", axis: "z", degrees: -3 },
  { bone: "rightShoulder", axis: "z", degrees: 3 },
  { bone: "leftIndexProximal", axis: "z", degrees: -14 },
  { bone: "leftIndexIntermediate", axis: "z", degrees: -18 },
  { bone: "leftMiddleProximal", axis: "z", degrees: -14 },
  { bone: "leftMiddleIntermediate", axis: "z", degrees: -18 },
  { bone: "leftRingProximal", axis: "z", degrees: -14 },
  { bone: "leftRingIntermediate", axis: "z", degrees: -18 },
  { bone: "leftLittleProximal", axis: "z", degrees: -14 },
  { bone: "leftLittleIntermediate", axis: "z", degrees: -18 },
  { bone: "rightIndexProximal", axis: "z", degrees: 14 },
  { bone: "rightIndexIntermediate", axis: "z", degrees: 18 },
  { bone: "rightMiddleProximal", axis: "z", degrees: 14 },
  { bone: "rightMiddleIntermediate", axis: "z", degrees: 18 },
  { bone: "rightRingProximal", axis: "z", degrees: 14 },
  { bone: "rightRingIntermediate", axis: "z", degrees: 18 },
  { bone: "rightLittleProximal", axis: "z", degrees: 14 },
  { bone: "rightLittleIntermediate", axis: "z", degrees: 18 },
];

/**
 * Additive idle motion (degrees / Hz). Applied after the rest pose; the same
 * elapsed time always gives the same quaternions.
 */
export const VRM_IDLE_MOTION: readonly VrmIdleMotionEntry[] = [
  // Breathing: upperChest (fallback chest, fallback spine) about X, shoulders
  // about Z in the same phase.
  { bones: ["upperChest", "chest", "spine"], axis: "x", amplitudeDeg: 0.9, frequencyHz: 0.26 },
  { bones: ["leftShoulder"], axis: "z", amplitudeDeg: 0.6, frequencyHz: 0.26 },
  { bones: ["rightShoulder"], axis: "z", amplitudeDeg: 0.6, frequencyHz: 0.26 },
  // Sway.
  { bones: ["hips"], axis: "z", amplitudeDeg: 0.7, frequencyHz: 0.07 },
  { bones: ["hips"], axis: "y", amplitudeDeg: 1.0, frequencyHz: 0.11 },
  { bones: ["spine"], axis: "z", amplitudeDeg: 0.4, frequencyHz: 0.07, sign: -1 },
  { bones: ["head"], axis: "y", amplitudeDeg: 1.6, frequencyHz: 0.05 },
  { bones: ["head"], axis: "x", amplitudeDeg: 0.9, frequencyHz: 0.09 },
  // Arms.
  { bones: ["leftUpperArm"], axis: "z", amplitudeDeg: 0.9, frequencyHz: 0.09 },
  { bones: ["rightUpperArm"], axis: "z", amplitudeDeg: 0.9, frequencyHz: 0.09 },
  { bones: ["leftLowerArm"], axis: "y", amplitudeDeg: 1.0, frequencyHz: 0.13 },
  { bones: ["rightLowerArm"], axis: "y", amplitudeDeg: 1.0, frequencyHz: 0.13 },
];

const DEG_TO_RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

const BLINK_CLOSE_MS = 70;
const BLINK_HOLD_MS = 40;
const BLINK_OPEN_MS = 110;
const BLINK_MIN_DELAY_S = 2;
const BLINK_MAX_DELAY_S = 6;

/** Mouth envelope: ~40 ms attack, ~120 ms release (the core's default). */
const MOUTH_ENVELOPE: EnvelopeOptions = { attackMs: 40, releaseMs: 120 };

interface QuaternionLike {
  x: number;
  y: number;
  z: number;
  w: number;
}

function multiplyQuaternion(a: QuaternionLike, b: QuaternionLike): QuaternionLike {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

function axisAngleQuaternion(axis: VrmRotationAxis, radians: number): QuaternionLike {
  const half = radians / 2;
  const s = Math.sin(half);
  return {
    x: axis === "x" ? s : 0,
    y: axis === "y" ? s : 0,
    z: axis === "z" ? s : 0,
    w: Math.cos(half),
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

interface IdleTrackEntry {
  axis: VrmRotationAxis;
  amplitudeRad: number;
  frequencyHz: number;
  sign: number;
}

interface MotionTrack {
  node: VrmBoneNodeLike;
  rest: QuaternionLike;
  idles: IdleTrackEntry[];
}

/**
 * A model's motion rig: owns the rest pose, idle layer, blink timer, emotion
 * channel and viseme channel for one loaded VRM.
 */
export class VrmMotionRig {
  private readonly expressionManager: VrmExpressionManagerLike | null;
  private readonly expressionMap: Record<string, string>;
  private readonly visemeMap: Record<string, string>;
  private readonly random: () => number;

  private readonly tracks: MotionTrack[];
  private readonly hasRestPose: boolean;

  private readonly emotionNames: string[];
  private readonly emotionAvailable: boolean[];
  private readonly emotionCurrent: number[];
  private readonly emotionTarget: number[];
  private readonly emotionIndex = new Map<string, number>();

  private readonly visemeNames: string[];
  private readonly visemeAvailable: boolean[];
  private readonly visemeCurrent: number[];
  private readonly visemeIndex = new Map<string, number>();

  private readonly hasBlink: boolean;
  private readonly envelopeOptions: EnvelopeOptions = { attackMs: 0, releaseMs: 0 };

  private elapsedSeconds = 0;
  private lastDtMs = 0;
  private mouthWeight = 0;

  private expressionKey = "neutral";
  private activeExpressionPreset: string | null = null;
  private expressionCrossfadeMs = 0;

  private blinkStartAt: number | null = null;
  private nextBlinkAt = Number.POSITIVE_INFINITY;
  private blinkWeight = 0;

  constructor(vrm: VrmLike | null | undefined, options: VrmMotionOptions = {}) {
    const humanoid: VrmHumanoidLike | null = vrm?.humanoid ?? null;
    this.expressionManager = vrm?.expressionManager ?? null;
    this.expressionMap = options.expressionMap ?? {};
    this.visemeMap = options.visemeMap ?? {};
    this.random = typeof options.random === "function" ? options.random : Math.random;

    // --- bones: bind the rest and idle tables once -------------------------
    const nodeCache = new Map<string, VrmBoneNodeLike | null>();
    const getNode = (bone: string): VrmBoneNodeLike | null => {
      if (!humanoid || typeof humanoid.getNormalizedBoneNode !== "function") return null;
      if (nodeCache.has(bone)) return nodeCache.get(bone) ?? null;
      let node: VrmBoneNodeLike | null | undefined = null;
      try {
        node = humanoid.getNormalizedBoneNode(bone);
      } catch {
        node = null;
      }
      const usable =
        node && node.quaternion && typeof node.quaternion.set === "function" ? node : null;
      nodeCache.set(bone, usable);
      return usable;
    };
    const tracks = new Map<string, MotionTrack>();
    const trackFor = (bone: string): MotionTrack | null => {
      const existing = tracks.get(bone);
      if (existing) return existing;
      const node = getNode(bone);
      if (!node) return null;
      const created: MotionTrack = {
        node,
        rest: { x: 0, y: 0, z: 0, w: 1 },
        idles: [],
      };
      tracks.set(bone, created);
      return created;
    };

    let restBound = false;
    for (const entry of VRM_REST_POSE) {
      const track = trackFor(entry.bone);
      if (!track) continue;
      const q = axisAngleQuaternion(entry.axis, entry.degrees * DEG_TO_RAD);
      track.rest = multiplyQuaternion(track.rest, q);
      restBound = true;
    }
    if (options.idle !== false) {
      for (const entry of VRM_IDLE_MOTION) {
        let track: MotionTrack | null = null;
        for (const bone of entry.bones) {
          track = trackFor(bone);
          if (track) break;
        }
        if (!track) continue;
        track.idles.push({
          axis: entry.axis,
          amplitudeRad: entry.amplitudeDeg * DEG_TO_RAD,
          frequencyHz: entry.frequencyHz,
          sign: entry.sign ?? 1,
        });
      }
    }
    this.tracks = Array.from(tracks.values());
    this.hasRestPose = restBound;

    // --- emotion channel: the five emotion presets + manifest-mapped names --
    const emotionNames: string[] = [];
    const addUnique = (list: string[], name: unknown): void => {
      if (typeof name !== "string") return;
      const trimmed = name.trim();
      if (trimmed === "" || list.includes(trimmed)) return;
      list.push(trimmed);
    };
    for (const preset of VRM_EMOTION_PRESETS) addUnique(emotionNames, preset);
    for (const key of Object.keys(this.expressionMap)) {
      addUnique(emotionNames, this.expressionMap[key]);
    }
    this.emotionNames = emotionNames;
    this.emotionAvailable = emotionNames.map((name) => this.hasExpression(name));
    this.emotionCurrent = emotionNames.map(() => 0);
    this.emotionTarget = emotionNames.map(() => 0);
    emotionNames.forEach((name, index) => this.emotionIndex.set(name, index));

    // --- viseme channel: the five VRM 1.0 vowel presets + manifest-mapped ----
    const visemeNames: string[] = [];
    for (const preset of VRM1_VISEME_PRESETS) addUnique(visemeNames, preset);
    for (const key of Object.keys(this.visemeMap)) {
      addUnique(visemeNames, this.visemeMap[key]);
    }
    this.visemeNames = visemeNames;
    this.visemeAvailable = visemeNames.map((name) => this.hasExpression(name));
    this.visemeCurrent = visemeNames.map(() => 0);
    visemeNames.forEach((name, index) => this.visemeIndex.set(name, index));

    // --- blink ----------------------------------------------------------------
    this.hasBlink =
      this.expressionManager !== null &&
      typeof this.expressionManager.setValue === "function" &&
      this.hasExpression("blink");
    if (this.hasBlink) this.nextBlinkAt = this.sampleBlinkDelay();
  }

  /**
   * Advance the rig by `dtMs`: write the rest + idle pose to the normalized
   * bones, smooth and apply the expression weights (scaled by mouth weight),
   * and advance/write the blink weight. Never writes a viseme preset.
   */
  update(dtMs: number): void {
    const dt = typeof dtMs === "number" && Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
    this.lastDtMs = dt;
    this.elapsedSeconds += dt / 1000;

    // Pose: rest × idle (idle applied after rest), per bone.
    const t = this.elapsedSeconds;
    for (const track of this.tracks) {
      const rest = track.rest;
      let qx = rest.x;
      let qy = rest.y;
      let qz = rest.z;
      let qw = rest.w;
      for (const idle of track.idles) {
        const angle =
          idle.amplitudeRad * idle.sign * Math.sin(TWO_PI * idle.frequencyHz * t);
        const half = angle / 2;
        const s = Math.sin(half);
        const bx = idle.axis === "x" ? s : 0;
        const by = idle.axis === "y" ? s : 0;
        const bz = idle.axis === "z" ? s : 0;
        const bw = Math.cos(half);
        const nx = qw * bx + qx * bw + qy * bz - qz * by;
        const ny = qw * by - qx * bz + qy * bw + qz * bx;
        const nz = qw * bz + qx * by - qy * bx + qz * bw;
        const nw = qw * bw - qx * bx - qy * by - qz * bz;
        qx = nx;
        qy = ny;
        qz = nz;
        qw = nw;
      }
      track.node.quaternion?.set?.(qx, qy, qz, qw);
    }

    // Emotion weights approach their targets within the crossfade budget.
    const budget = this.expressionCrossfadeMs;
    this.envelopeOptions.attackMs = budget;
    this.envelopeOptions.releaseMs = budget;
    for (let i = 0; i < this.emotionNames.length; i += 1) {
      const current = this.emotionCurrent[i] ?? 0;
      const target = this.emotionTarget[i] ?? 0;
      let next = envelopeStep(current, target, dt, this.envelopeOptions);
      if (Math.abs(next - target) < 1e-4) next = target;
      this.emotionCurrent[i] = next;
    }

    this.updateBlink();
    this.applyExpressionAndBlink();
  }

  /**
   * Pose channel: blend toward the preset for `key` within `crossfadeMs`
   * (`<= 0` snaps). The preset is `expression_map[key]` when it names an
   * existing expression, else the alias in `VRM_EMOTION_ALIASES[key]` when it
   * exists on the model, else `key` itself when it is one of the five emotion
   * presets; `neutral` and every other key mean no preset (all weights → 0).
   */
  setExpression(key: string, crossfadeMs: number): void {
    const requested = typeof key === "string" && key.trim() !== "" ? key : "neutral";
    this.expressionKey = requested;
    const targetIndex = this.resolveExpressionTarget(requested);
    this.activeExpressionPreset =
      targetIndex >= 0 ? (this.emotionNames[targetIndex] ?? null) : null;
    this.expressionCrossfadeMs =
      typeof crossfadeMs === "number" && Number.isFinite(crossfadeMs)
        ? Math.max(0, crossfadeMs)
        : 0;
    for (let i = 0; i < this.emotionNames.length; i += 1) {
      const target = i === targetIndex ? 1 : 0;
      this.emotionTarget[i] = target;
      if (this.expressionCrossfadeMs <= 0) this.emotionCurrent[i] = target;
    }
  }

  /**
   * Mouth channel: drive `viseme` at `amplitude` (clamped 0..1) with ~40 ms
   * attack / ~120 ms release smoothing; `viseme === null` closes every viseme.
   * The preset is `viseme_map[viseme]` when it names an existing expression,
   * else the core's `toVrm1Preset(viseme)`. `sil` with no manifest mapping is
   * silence (every viseme weight → 0) regardless of amplitude. Never writes an
   * emotion preset.
   */
  setSpeaking(viseme: Viseme | null, amplitude: number): void {
    let targetIndex = -1;
    let weight = 0;
    if (viseme !== null && viseme !== undefined) {
      targetIndex = this.resolveVisemeTarget(viseme);
      if (targetIndex >= 0) {
        weight =
          typeof amplitude === "number" && Number.isFinite(amplitude)
            ? Math.min(1, Math.max(0, amplitude))
            : 0;
      }
    }

    const dt = this.lastDtMs;
    let mouthWeight = 0;
    for (let i = 0; i < this.visemeNames.length; i += 1) {
      const target = i === targetIndex ? weight : 0;
      const current = this.visemeCurrent[i] ?? 0;
      let next = envelopeStep(current, target, dt, MOUTH_ENVELOPE);
      if (Math.abs(next - target) < 1e-4) next = target;
      else if (next < 1e-4 && target === 0) next = 0;
      this.visemeCurrent[i] = next;
      if (next > mouthWeight) mouthWeight = next;
    }
    this.mouthWeight = mouthWeight;

    const manager = this.expressionManager;
    if (!manager || typeof manager.setValue !== "function") return;
    for (let i = 0; i < this.visemeNames.length; i += 1) {
      if (this.visemeAvailable[i] !== true) continue;
      const name = this.visemeNames[i];
      if (!name) continue;
      const applied = clamp01(this.visemeCurrent[i] ?? 0);
      try {
        manager.setValue(name, applied);
      } catch {
        // A rig rejecting a write must not break the frame.
      }
    }
  }

  /** Elapsed rig time in seconds (accumulated from `update()`'s `dtMs`). */
  getElapsedSeconds(): number {
    return this.elapsedSeconds;
  }

  /** The last requested expression key (`"neutral"` initially). */
  getExpressionKey(): string {
    return this.expressionKey;
  }

  /** The active expression preset, or `null` when no emotion preset applies. */
  getExpressionPreset(): string | null {
    return this.activeExpressionPreset;
  }

  /** The largest viseme weight currently applied (0..1). */
  getMouthWeight(): number {
    return this.mouthWeight;
  }

  /** The current blink weight (0..1). */
  getBlinkWeight(): number {
    return this.blinkWeight;
  }

  /** Motion diagnostics for the adapter's `getDiagnostics().motion`. */
  getDiagnostics(): VrmMotionDiagnostics {
    return {
      restPose: this.hasRestPose,
      expression: this.activeExpressionPreset ?? "neutral",
      blink: this.hasBlink,
    };
  }

  private hasExpression(name: string): boolean {
    const manager = this.expressionManager;
    if (!manager || typeof manager.setValue !== "function") return false;
    if (typeof manager.getExpression === "function") {
      try {
        const expression = manager.getExpression(name);
        return expression !== null && expression !== undefined && expression !== false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private findEmotionIndex(name: string): number {
    const index = this.emotionIndex.get(name);
    if (index === undefined) return -1;
    return this.emotionAvailable[index] === true ? index : -1;
  }

  private findVisemeIndex(name: string): number {
    const index = this.visemeIndex.get(name);
    if (index === undefined) return -1;
    return this.visemeAvailable[index] === true ? index : -1;
  }

  private resolveExpressionTarget(key: string): number {
    const mapped = this.expressionMap[key];
    if (typeof mapped === "string" && mapped.trim() !== "") {
      const mappedIndex = this.findEmotionIndex(mapped.trim());
      if (mappedIndex >= 0) return mappedIndex;
    }
    if (Object.prototype.hasOwnProperty.call(VRM_EMOTION_ALIASES, key)) {
      const alias = VRM_EMOTION_ALIASES[key];
      if (alias === null || alias === undefined) return -1;
      return this.findEmotionIndex(alias);
    }
    if ((VRM_EMOTION_PRESETS as readonly string[]).includes(key)) {
      return this.findEmotionIndex(key);
    }
    return -1;
  }

  private resolveVisemeTarget(viseme: Viseme): number {
    if (typeof viseme !== "string") return -1;
    if (Object.prototype.hasOwnProperty.call(this.visemeMap, viseme)) {
      const mapped = this.visemeMap[viseme];
      if (typeof mapped === "string" && mapped.trim() !== "") {
        const mappedIndex = this.findVisemeIndex(mapped.trim());
        if (mappedIndex >= 0) return mappedIndex;
      }
    }
    // Silence closes the mouth: unlike the vowel fallback of `toVrm1Preset`,
    // `sil` never opens it, whatever the amplitude.
    if (viseme === "sil") return -1;
    return this.findVisemeIndex(toVrm1Preset(viseme));
  }

  private updateBlink(): void {
    if (!this.hasBlink) {
      this.blinkWeight = 0;
      return;
    }
    if (this.blinkStartAt === null && this.elapsedSeconds >= this.nextBlinkAt) {
      this.blinkStartAt = this.nextBlinkAt;
    }
    if (this.blinkStartAt === null) {
      this.blinkWeight = 0;
      return;
    }
    const ms = (this.elapsedSeconds - this.blinkStartAt) * 1000;
    let weight = 0;
    if (ms < BLINK_CLOSE_MS) {
      weight = ms / BLINK_CLOSE_MS;
    } else if (ms < BLINK_CLOSE_MS + BLINK_HOLD_MS) {
      weight = 1;
    } else if (ms < BLINK_CLOSE_MS + BLINK_HOLD_MS + BLINK_OPEN_MS) {
      weight = 1 - (ms - BLINK_CLOSE_MS - BLINK_HOLD_MS) / BLINK_OPEN_MS;
    } else {
      weight = 0;
      this.blinkStartAt = null;
      this.nextBlinkAt = this.elapsedSeconds + this.sampleBlinkDelay();
    }
    this.blinkWeight = clamp01(weight);
  }

  private sampleBlinkDelay(): number {
    let sample = 0;
    try {
      sample = this.random();
    } catch {
      sample = 0;
    }
    if (typeof sample !== "number" || !Number.isFinite(sample)) sample = 0;
    if (sample < 0) sample = 0;
    else if (sample > 1) sample = 1;
    return BLINK_MIN_DELAY_S + sample * (BLINK_MAX_DELAY_S - BLINK_MIN_DELAY_S);
  }

  private applyExpressionAndBlink(): void {
    const manager = this.expressionManager;
    if (!manager || typeof manager.setValue !== "function") return;
    const scale = 1 - 0.5 * this.mouthWeight;
    for (let i = 0; i < this.emotionNames.length; i += 1) {
      if (this.emotionAvailable[i] !== true) continue;
      const name = this.emotionNames[i];
      if (!name) continue;
      const applied = clamp01((this.emotionCurrent[i] ?? 0) * scale);
      try {
        manager.setValue(name, applied);
      } catch {
        // A rig rejecting a write must not break the frame.
      }
    }
    if (this.hasBlink) {
      try {
        manager.setValue("blink", clamp01(this.blinkWeight));
      } catch {
        // A rig rejecting a write must not break the frame.
      }
    }
  }
}
