/**
 * The VRM motion rig (phase 7-1, first slice; face channel 0.11.0, 7-4a):
 * relaxed standing rest pose, additive idle motion, blinking, expression
 * presets and composed raw morph expressions, and lip-sync visemes.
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
 *   - **Expression (pose channel)** — a manifest `expressions[key]` entry with
 *     raw morphs is composed through `VrmFaceChannel` (`face.ts`), scaled by
 *     the engine intensity unless `scaleWithIntensity: false`; its mouth group
 *     yields to an active viseme while eyes and brows stay. Resolution order
 *     is `expressions[key]`, legacy `expression_map`, `VRM_EMOTION_ALIASES`,
 *     then a VRM preset name. An expression resolved to a file preset (a
 *     preset-only entry, `expression_map`, alias or preset name) keeps the
 *     0.4.0 manager path and its `1 - 0.5 × mouthWeight` halving.
 *   - **Blink** — the shared `BlinkScheduler` (`src/blink.ts`, 0.6.0), with
 *     optional manifest `interval`/`duration`; `blink.morphs` writes raw morphs
 *     through the face channel instead of the `blink` preset, and an active
 *     expression with `blink: "none"` suspends the scheduler. While the face
 *     channel reports the eyes closed (0.12.2) a running blink is released at
 *     once and no blink starts; when the eyes open the scheduler resumes with
 *     a fresh first delay. Open eyes keep the blink additive.
 *   - **Mouth (viseme channel)** — `visemes[viseme]` (raw morphs and/or a
 *     preset), else a legacy `viseme_map` target, else the five VRM 1.0 vowel
 *     presets / vowel fallback. `sil` is closed unless mapped. `setSpeaking()`
 *     never writes an emotion or blink preset; `update()` never writes a
 *     viseme preset.
 *
 * ## Mouth wins
 *
 * For a file-preset expression the manager weight is scaled by
 * `1 - 0.5 × mouthWeight` (0.4.0 path). A composed expression instead scales
 * only its mouth group's raw weights by `1 - mouthWeight`; eyes and brows stay.
 */

import { BlinkScheduler, type BlinkSchedulerOptions } from "../../blink.js";
import {
  POSE_PROBE_LIMITS,
  type PoseProbeAngles,
  type SetPoseProbePayload,
} from "../../events.js";
import {
  VRM1_VISEME_PRESETS,
  envelopeStep,
  toVrm1Preset,
  type EnvelopeOptions,
  type Viseme,
} from "../../viseme.js";
import {
  VrmFaceChannel,
  blendGradeWeights,
  classifyFaceMorph,
  type VrmFaceGroupWeights,
} from "./face.js";
import type {
  VrmBlinkSpec,
  VrmExpressionSpec,
  VrmVisemeSpec,
} from "./manifest.js";
import type {
  VrmBoneNodeLike,
  VrmExpressionManagerLike,
  VrmHumanoidLike,
  VrmLike,
  VrmNodeLike,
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
  /** Parsed manifest expression grammar (0.11.0); a Map or a plain record. */
  expressions?: ReadonlyMap<string, VrmExpressionSpec> | Record<string, VrmExpressionSpec>;
  /** Parsed manifest viseme grammar (0.11.0); a Map or a plain record. */
  visemes?: ReadonlyMap<string, VrmVisemeSpec> | Record<string, VrmVisemeSpec>;
  /** Parsed manifest blink block (0.11.0). */
  blink?: VrmBlinkSpec | null;
  /** Model root whose meshes carry the raw morph targets (`morphTargetDictionary`). */
  root?: VrmNodeLike | null;
}

function grammarMap<T>(
  value: ReadonlyMap<string, T> | Record<string, T> | undefined,
): ReadonlyMap<string, T> {
  if (!value) return new Map();
  if (value instanceof Map) return value;
  if (typeof value === "object") {
    return new Map(Object.entries(value as Record<string, T>));
  }
  return new Map();
}

/** Motion diagnostics reported by `VrmAdapter.getDiagnostics().motion`. */
export interface VrmMotionDiagnostics {
  /** At least one rest-pose bone was bound and is being posed. */
  restPose: boolean;
  /** Active expression preset, or `"neutral"` when none is active. */
  expression: string;
  /** The model has a `blink` expression and is being blinked. */
  blink: boolean;
  /** Applied pose probe in degrees (0.14.0; all 0 when unset). */
  poseProbe: PoseProbeAngles;
}

/** Pose-probe smoothing time constant in ms (0.14.0). */
export const POSE_PROBE_TIME_CONSTANT_MS = 120;

function zeroPoseProbe(): PoseProbeAngles {
  return { headYaw: 0, headPitch: 0, headRoll: 0, hipsYaw: 0 };
}

function clampProbeAngle(value: number, limit: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(limit, Math.max(-limit, value));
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

function expressionIntensityOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return clamp01(value);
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
  /** Which pose-probe bone this track receives (0.14.0). */
  probeBone: "head" | "hips" | null;
}

/**
 * A model's motion rig: owns the rest pose, idle layer, blink timer, emotion
 * channel and viseme channel for one loaded VRM.
 */
export class VrmMotionRig {
  private readonly expressionManager: VrmExpressionManagerLike | null;
  private readonly expressionMap: Record<string, string>;
  private readonly visemeMap: Record<string, string>;
  private readonly expressions: ReadonlyMap<string, VrmExpressionSpec>;
  private readonly visemes: ReadonlyMap<string, VrmVisemeSpec>;
  private readonly blinkSpec: VrmBlinkSpec | null;
  private readonly face: VrmFaceChannel | null;
  private readonly missingMorphs: string[];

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
  private readonly usesBlinkMorphs: boolean;
  private readonly blinkMorphs: Record<string, number> | null;
  private readonly blinkScheduler: BlinkScheduler | null;
  private readonly envelopeOptions: EnvelopeOptions = { attackMs: 0, releaseMs: 0 };

  private elapsedSeconds = 0;
  private lastDtMs = 0;
  private mouthWeight = 0;
  private rawVisemeMorphs: Record<string, number> | null = null;
  private rawVisemeCurrent = 0;

  private expressionKey = "neutral";
  private activeExpressionPreset: string | null = null;
  private activeComposed = false;
  private expressionIntensity = 1;
  private expressionCrossfadeMs = 0;
  private lastRuleKey: string | null = null;
  private speakingActive = false;

  private blinkWeight = 0;
  private blinkHostEnabled = true;
  private expressionBlinkNone = false;
  private expressionClosedEyes = false;

  /** Pose probe (0.14.0): target and smoothed applied angles in degrees. */
  private poseProbeTarget: PoseProbeAngles = zeroPoseProbe();
  private poseProbeApplied: PoseProbeAngles = zeroPoseProbe();

  constructor(vrm: VrmLike | null | undefined, options: VrmMotionOptions = {}) {
    const humanoid: VrmHumanoidLike | null = vrm?.humanoid ?? null;
    this.expressionManager = vrm?.expressionManager ?? null;
    this.expressionMap = options.expressionMap ?? {};
    this.visemeMap = options.visemeMap ?? {};
    this.expressions = grammarMap(options.expressions);
    this.visemes = grammarMap(options.visemes);
    this.blinkSpec = options.blink ?? null;
    this.face = options.root ? new VrmFaceChannel(options.root) : null;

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
        probeBone: bone === "head" || bone === "hips" ? bone : null,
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
    // The pose probe targets the normalized head and hips even when the idle
    // layer is off or the rest pose does not name them (0.14.0).
    trackFor("head");
    trackFor("hips");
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
    for (const spec of this.expressions.values()) {
      addUnique(emotionNames, spec.preset);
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
    for (const spec of this.visemes.values()) {
      addUnique(visemeNames, spec.preset);
    }
    this.visemeNames = visemeNames;
    this.visemeAvailable = visemeNames.map((name) => this.hasExpression(name));
    this.visemeCurrent = visemeNames.map(() => 0);
    visemeNames.forEach((name, index) => this.visemeIndex.set(name, index));

    // --- referenced raw morphs (missing names become load issues) -------------
    const required: string[] = [];
    for (const spec of this.expressions.values()) {
      required.push(...Object.keys(spec.morphs), ...Object.keys(spec.mouth));
    }
    for (const spec of this.visemes.values()) {
      required.push(...Object.keys(spec.morphs));
    }
    this.blinkMorphs = this.blinkSpec?.morphs ?? null;
    this.usesBlinkMorphs = this.blinkSpec !== null && this.blinkSpec.morphs !== null;
    if (this.blinkMorphs) required.push(...Object.keys(this.blinkMorphs));
    if (this.face) {
      this.missingMorphs = this.face.missingMorphs(required);
    } else {
      this.missingMorphs = [...new Set(required)];
    }

    // --- blink ----------------------------------------------------------------
    // The shared stage blink scheduler (0.6.0): varied intervals, double blink
    // and the 80/70/170 ms curve. `blink.morphs` replaces the `blink` preset;
    // `blink.interval` and `blink.duration` tune the shared scheduler. Only
    // created when there is something to blink, so the random source is never
    // consumed otherwise.
    const hasBlinkMorphTarget =
      this.blinkMorphs !== null &&
      this.face !== null &&
      Object.keys(this.blinkMorphs).some((name) => this.face!.hasMorph(name));
    this.hasBlink = this.usesBlinkMorphs
      ? hasBlinkMorphTarget
      : this.expressionManager !== null &&
        typeof this.expressionManager.setValue === "function" &&
        this.hasExpression("blink");
    if (this.hasBlink) {
      const schedulerOptions: BlinkSchedulerOptions = { random: options.random };
      if (this.blinkSpec?.interval) {
        schedulerOptions.intervalMs = [
          this.blinkSpec.interval[0] * 1000,
          this.blinkSpec.interval[1] * 1000,
        ];
      }
      if (typeof this.blinkSpec?.duration === "number") {
        schedulerOptions.durationMs = this.blinkSpec.duration;
      }
      this.blinkScheduler = new BlinkScheduler(schedulerOptions);
    } else {
      this.blinkScheduler = null;
    }

    // A composed `neutral` expression is the model's starting face.
    if (this.expressions.has("neutral")) this.setExpression("neutral", 0, 1);
  }

  /**
   * Advance the rig by `dtMs`: write the rest + idle pose to the normalized
   * bones, smooth and apply the expression weights (scaled by mouth weight),
   * and advance/write the blink weight. Never writes a viseme preset.
   */
  update(dtMs: number, options: { speaking?: boolean } = {}): void {
    if (typeof options.speaking === "boolean") {
      this.speakingActive = options.speaking;
      this.face?.setSpeakingActive(this.speakingActive);
    }
    const dt = typeof dtMs === "number" && Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
    this.lastDtMs = dt;
    this.elapsedSeconds += dt / 1000;

    // Pose probe smoothing (0.14.0): exponential approach with a 120 ms time
    // constant, frame-rate independent on the rig's real delta.
    const decay = Math.exp(-(dt / 1000) / (POSE_PROBE_TIME_CONSTANT_MS / 1000));
    for (const key of ["headYaw", "headPitch", "headRoll", "hipsYaw"] as const) {
      const target = this.poseProbeTarget[key];
      const next = target + (this.poseProbeApplied[key] - target) * decay;
      this.poseProbeApplied[key] = Math.abs(next - target) < 1e-4 ? target : next;
    }

    // Pose: rest × idle (idle applied after rest) × probe, per bone.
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
      let pose: QuaternionLike = { x: qx, y: qy, z: qz, w: qw };
      if (track.probeBone === "head") {
        // Yaw about Y, pitch about X, roll about Z (the idle axes).
        pose = multiplyQuaternion(
          pose,
          axisAngleQuaternion("y", this.poseProbeApplied.headYaw * DEG_TO_RAD),
        );
        pose = multiplyQuaternion(
          pose,
          axisAngleQuaternion("x", this.poseProbeApplied.headPitch * DEG_TO_RAD),
        );
        pose = multiplyQuaternion(
          pose,
          axisAngleQuaternion("z", this.poseProbeApplied.headRoll * DEG_TO_RAD),
        );
      } else if (track.probeBone === "hips") {
        pose = multiplyQuaternion(
          pose,
          axisAngleQuaternion("y", this.poseProbeApplied.hipsYaw * DEG_TO_RAD),
        );
      }
      track.node.quaternion?.set?.(pose.x, pose.y, pose.z, pose.w);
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

    this.syncBlinkEnabled();
    this.updateBlink(dt);
    if (this.face) {
      this.face.setMouthYield(this.mouthWeight);
      this.face.setVisemeMorphs(this.rawVisemeMorphs, this.rawVisemeCurrent);
      this.face.setBlinkMorphs(this.usesBlinkMorphs ? this.blinkMorphs : null, this.blinkWeight);
      this.face.update(dt, { speaking: this.speakingActive });
      this.face.apply();
    }
    // The closing-eyes budget may have been spent in face.update(); sync so
    // the scheduler resumes at the moment the eyes open again.
    this.syncBlinkEnabled();
    this.applyExpressionAndBlink();
  }

  /**
   * Re-apply the raw morph-target layer after the VRM's own update (the
   * expression manager clears and reapplies its bound presets there).
   */
  applyFace(): void {
    this.face?.apply(true);
  }

  /** Reference a raw morph missing from the model at load (deduplicated). */
  getMissingMorphNames(): string[] {
    return [...this.missingMorphs];
  }

  private syncBlinkEnabled(): void {
    const closed = this.face !== null && this.face.hasClosedEyes();
    const freshFirstDelay = this.expressionClosedEyes && !closed;
    this.expressionClosedEyes = closed;
    const active = this.blinkHostEnabled && !this.expressionBlinkNone && !closed;
    this.blinkScheduler?.setEnabled(active, { freshFirstDelay });
    if (!active) this.blinkWeight = 0;
  }

  /**
   * Turn the shared blink scheduler on or off (0.6.0). Disabling stops the
   * schedule at once and leaves the face as it is (no blink weight).
   */
  setBlinkEnabled(enabled: boolean): void {
    this.blinkHostEnabled = enabled === true;
    this.syncBlinkEnabled();
  }

  /** Speaking-window state for the closing-eyes rule (0.12.0). */
  setSpeakingActive(active: boolean): void {
    this.speakingActive = active === true;
    this.face?.setSpeakingActive(this.speakingActive);
    this.syncBlinkEnabled();
  }

  /** Alias for `setSpeakingActive`. */
  setSpeakingWindow(active: boolean): void {
    this.setSpeakingActive(active);
  }

  /**
   * Set the pose probe target (0.14.0): additive head and hips rotations in
   * degrees. Absent or `null` fields resolve to 0; values clamp to the head
   * ±60° / hips ±45° limits; an empty action clears to zero at once. The
   * applied angles approach the target in `update()` (120 ms time constant).
   */
  setPoseProbe(action: SetPoseProbePayload | null | undefined): void {
    const record =
      action && typeof action === "object" && !Array.isArray(action) ? action : null;
    const keys = ["headYaw", "headPitch", "headRoll", "hipsYaw"] as const;
    const hasField =
      record !== null &&
      keys.some(
        (key) =>
          Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined,
      );
    if (!hasField) {
      this.poseProbeTarget = zeroPoseProbe();
      this.poseProbeApplied = zeroPoseProbe();
      return;
    }
    const read = (key: (typeof keys)[number], limit: number): number => {
      const value = record?.[key];
      return typeof value === "number" ? clampProbeAngle(value, limit) : 0;
    };
    this.poseProbeTarget = {
      headYaw: read("headYaw", POSE_PROBE_LIMITS.head),
      headPitch: read("headPitch", POSE_PROBE_LIMITS.head),
      headRoll: read("headRoll", POSE_PROBE_LIMITS.head),
      hipsYaw: read("hipsYaw", POSE_PROBE_LIMITS.hips),
    };
  }

  /** The applied pose probe in degrees (0.14.0; all 0 when unset). */
  getPoseProbe(): PoseProbeAngles {
    return { ...this.poseProbeApplied };
  }

  /**
   * Expression (pose) channel: blend toward `key` within `crossfadeMs`
   * (`<= 0` snaps), at the engine `intensity` (0..1, default 1). A manifest
   * `expressions[key]` entry with raw morphs composes through the face
   * channel, and a `grades` entry blends its neighbouring grades through the
   * face channel; a preset-only entry, `expression_map`, an alias or a plain
   * preset name keeps the 0.4.0 preset path.
   */
  setExpression(key: string, crossfadeMs: number, intensity = 1): void {
    const requested = typeof key === "string" && key.trim() !== "" ? key : "neutral";
    const level = expressionIntensityOf(intensity);
    const keyChanged = this.lastRuleKey !== requested;
    this.lastRuleKey = requested;
    this.expressionKey = requested;
    this.expressionIntensity = level;
    this.expressionCrossfadeMs =
      typeof crossfadeMs === "number" && Number.isFinite(crossfadeMs)
        ? Math.max(0, crossfadeMs)
        : 0;

    const spec = this.expressions.get(requested) ?? null;
    let targetIndex = -1;
    let targetWeight = 1;
    let presetTargets: number[] | null = null;

    if (spec && Array.isArray(spec.grades)) {
      const grades = spec.grades;
      this.activeComposed = true;
      const gradeWeights = blendGradeWeights(grades, level);
      const factor = spec.scaleWithIntensity ? level : 1;
      presetTargets = this.emotionNames.map(() => 0);
      let dominantPreset: string | null = null;
      let dominantWeight = 0;
      for (let index = 0; index < grades.length; index += 1) {
        const grade = grades[index]!;
        const blend = gradeWeights[index] ?? 0;
        if (grade.preset === null || blend <= 0) continue;
        const presetIndex = this.findEmotionIndex(grade.preset);
        if (presetIndex < 0) continue;
        const weight = Math.min(1, (presetTargets[presetIndex] ?? 0) + blend * factor);
        presetTargets[presetIndex] = weight;
        if (weight > dominantWeight) {
          dominantWeight = weight;
          dominantPreset = this.emotionNames[presetIndex] ?? null;
        }
      }
      this.activeExpressionPreset = dominantPreset;
      this.face?.setGradedExpression(grades, {
        intensity: level,
        scaleWithIntensity: spec.scaleWithIntensity,
        crossfadeMs: this.expressionCrossfadeMs,
        resetRule: keyChanged,
        speaking: this.speakingActive,
      });
      this.expressionBlinkNone = spec.blink === "none";
    } else if (spec) {
      if (spec.composed) {
        this.activeComposed = true;
        const presetIndex =
          spec.preset !== null ? this.findEmotionIndex(spec.preset) : -1;
        targetIndex = presetIndex;
        targetWeight = spec.scaleWithIntensity ? level : 1;
        const weights: VrmFaceGroupWeights = { eyes: {}, brows: {}, mouth: {} };
        for (const [name, weight] of Object.entries(spec.morphs)) {
          const group = classifyFaceMorph(name, "eyes");
          weights[group][name] = (weights[group][name] ?? 0) + weight;
        }
        for (const [name, weight] of Object.entries(spec.mouth)) {
          weights.mouth[name] = (weights.mouth[name] ?? 0) + weight;
        }
        this.face?.setExpression(weights, {
          intensity: level,
          scaleWithIntensity: spec.scaleWithIntensity,
          crossfadeMs: this.expressionCrossfadeMs,
        });
      } else {
        this.activeComposed = false;
        targetIndex =
          spec.preset !== null ? this.findEmotionIndex(spec.preset) : -1;
        targetWeight = 1;
        this.face?.clearExpression(this.expressionCrossfadeMs);
      }
      this.expressionBlinkNone = spec.blink === "none";
    } else {
      this.activeComposed = false;
      targetIndex = this.resolveExpressionTarget(requested);
      targetWeight = 1;
      this.face?.clearExpression(this.expressionCrossfadeMs);
      this.expressionBlinkNone = false;
    }

    if (!presetTargets) {
      this.activeExpressionPreset =
        targetIndex >= 0 ? (this.emotionNames[targetIndex] ?? null) : null;
    }
    for (let i = 0; i < this.emotionNames.length; i += 1) {
      const target = presetTargets
        ? (presetTargets[i] ?? 0)
        : i === targetIndex
          ? targetWeight
          : 0;
      this.emotionTarget[i] = target;
      if (this.expressionCrossfadeMs <= 0) this.emotionCurrent[i] = target;
    }
    this.syncBlinkEnabled();
  }

  /**
   * Mouth channel: drive `viseme` at `amplitude` (clamped 0..1) with ~40 ms
   * attack / ~120 ms release smoothing; `viseme === null` closes every viseme.
   * Resolution is `visemes[viseme]` (raw morphs and/or a preset), else a legacy
   * `viseme_map` target, else the core's `toVrm1Preset(viseme)`. `sil` with no
   * manifest mapping is silence regardless of amplitude. Never writes an
   * emotion preset.
   */
  setSpeaking(viseme: Viseme | null, amplitude: number): void {
    let targetIndex = -1;
    let rawTarget = 0;
    let resolution: { targetIndex: number; rawMorphs: Record<string, number> | null } = {
      targetIndex: -1,
      rawMorphs: null,
    };
    if (viseme !== null && viseme !== undefined) {
      resolution = this.resolveViseme(viseme);
      targetIndex = resolution.targetIndex;
    }
    const amplitudeValue =
      typeof amplitude === "number" && Number.isFinite(amplitude)
        ? Math.min(1, Math.max(0, amplitude))
        : 0;
    const weight =
      targetIndex >= 0 || resolution.rawMorphs !== null ? amplitudeValue : 0;
    if (viseme !== null && viseme !== undefined && amplitudeValue > 0) {
      this.speakingActive = true;
    }
    if (resolution.rawMorphs !== null) {
      this.rawVisemeMorphs = resolution.rawMorphs;
      rawTarget = weight;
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

    let nextRaw = envelopeStep(this.rawVisemeCurrent, rawTarget, dt, MOUTH_ENVELOPE);
    if (Math.abs(nextRaw - rawTarget) < 1e-4) nextRaw = rawTarget;
    else if (nextRaw < 1e-4 && rawTarget === 0) nextRaw = 0;
    this.rawVisemeCurrent = nextRaw;
    if (nextRaw === 0 && resolution.rawMorphs === null) this.rawVisemeMorphs = null;
    if (nextRaw > mouthWeight) mouthWeight = nextRaw;
    this.mouthWeight = mouthWeight;

    if (this.face) {
      this.face.setSpeakingActive(this.speakingActive);
      this.syncBlinkEnabled();
      this.face.setMouthYield(this.mouthWeight);
      this.face.setVisemeMorphs(this.rawVisemeMorphs, this.rawVisemeCurrent);
      this.face.setBlinkMorphs(this.usesBlinkMorphs ? this.blinkMorphs : null, this.blinkWeight);
      this.face.apply();
    }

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

  /** The last intensity passed to `setExpression` (0..1). */
  getExpressionIntensity(): number {
    return this.expressionIntensity;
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
      poseProbe: { ...this.poseProbeApplied },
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

  private resolveViseme(viseme: Viseme): {
    targetIndex: number;
    rawMorphs: Record<string, number> | null;
  } {
    if (typeof viseme !== "string") return { targetIndex: -1, rawMorphs: null };
    const spec = this.visemes.get(viseme);
    if (spec) {
      const targetIndex =
        spec.preset !== null ? this.findVisemeIndex(spec.preset) : -1;
      const rawMorphs = Object.keys(spec.morphs).length > 0 ? spec.morphs : null;
      return { targetIndex, rawMorphs };
    }
    if (Object.prototype.hasOwnProperty.call(this.visemeMap, viseme)) {
      const mapped = this.visemeMap[viseme];
      if (typeof mapped === "string" && mapped.trim() !== "") {
        const mappedIndex = this.findVisemeIndex(mapped.trim());
        if (mappedIndex >= 0) return { targetIndex: mappedIndex, rawMorphs: null };
      }
    }
    // Silence closes the mouth: unlike the vowel fallback of `toVrm1Preset`,
    // `sil` never opens it, whatever the amplitude.
    if (viseme === "sil") return { targetIndex: -1, rawMorphs: null };
    return {
      targetIndex: this.findVisemeIndex(toVrm1Preset(viseme)),
      rawMorphs: null,
    };
  }

  private updateBlink(dtMs: number): void {
    if (!this.hasBlink || !this.blinkScheduler) {
      this.blinkWeight = 0;
      return;
    }
    const documentLike = (
      globalThis as { document?: { hidden?: boolean; visibilityState?: string } }
    ).document;
    const hidden =
      documentLike?.hidden === true || documentLike?.visibilityState === "hidden";
    try {
      this.blinkWeight = clamp01(this.blinkScheduler.update(dtMs, { hidden }).weight);
    } catch {
      this.blinkWeight = 0;
    }
  }

  private applyExpressionAndBlink(): void {
    const manager = this.expressionManager;
    if (!manager || typeof manager.setValue !== "function") return;
    // A composed expression yields only its raw mouth group in the face
    // channel; the 0.4.0 whole-emotion halving stays on the preset path.
    const scale = this.activeComposed ? 1 : 1 - 0.5 * this.mouthWeight;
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
    if (this.hasBlink && !this.usesBlinkMorphs) {
      try {
        manager.setValue("blink", clamp01(this.blinkWeight));
      } catch {
        // A rig rejecting a write must not break the frame.
      }
    }
  }
}
