/**
 * The VRM motion rig with the gaze, head pose, life layer, blink modulation
 * and composition order (0.15.0, 7-4e), on fakes only. No GL, no three.
 */

import { describe, expect, it } from "vitest";

import {
  EYE_FALLBACK_LIMITS,
  GAZE_HEAD_SHARE_DEFAULT,
  GAZE_HEAD_SHARE_EASE_MS,
  HEAD_EMOTION_BUFFER_MS,
  HEAD_EMOTION_EASE_MS,
  HEAD_POSE_EASE_MS,
  HEAD_SHARE_HEAD_PART,
  HEAD_SHARE_NECK_PART,
  THINKING_HEAD_TILT_DEGREES,
  VRM_EXPRESSION_HEAD_POSE,
  VRM_IDLE_MOTION,
  VrmMotionRig,
  type VrmMotionOptions,
} from "../../../src/adapters/vrm/motion.js";
import {
  parseVrmBehaviour,
  type VrmBehaviourSpec,
  type VrmExpressionSpec,
} from "../../../src/adapters/vrm/manifest.js";
import type { VrmLookAtLike, VrmLike } from "../../../src/adapters/vrm/runtime.js";
import { FakeBoneNode, FakeExpressionManager, FakeHumanoid } from "./fakes.js";

const DEG = Math.PI / 180;

interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

function identity(): Quat {
  return { x: 0, y: 0, z: 0, w: 1 };
}

function multiply(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

function axisAngle(axis: "x" | "y" | "z", degrees: number): Quat {
  const half = (degrees * DEG) / 2;
  const s = Math.sin(half);
  return {
    x: axis === "x" ? s : 0,
    y: axis === "y" ? s : 0,
    z: axis === "z" ? s : 0,
    w: Math.cos(half),
  };
}

/** Internal axis convention: yaw right (-Y), pitch up (-X), roll +Z. */
function internalAngles(angles: { yaw: number; pitch: number; roll: number }): Quat {
  return multiply(
    multiply(axisAngle("y", -angles.yaw), axisAngle("x", -angles.pitch)),
    axisAngle("z", angles.roll),
  );
}

function conjugate(q: Quat): Quat {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

function rotateVector(q: Quat, v: { x: number; y: number; z: number }) {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

/** The camera direction in the head frame, in the internal yaw/pitch degrees. */
function cameraDirectionDeg(
  headPosition: [number, number, number],
  headQuat: Quat,
  camera: [number, number, number],
): { yaw: number; pitch: number } {
  const dx = camera[0] - headPosition[0];
  const dy = camera[1] - headPosition[1];
  const dz = camera[2] - headPosition[2];
  const length = Math.hypot(dx, dy, dz);
  const local = rotateVector(conjugate(headQuat), {
    x: dx / length,
    y: dy / length,
    z: dz / length,
  });
  return {
    yaw: Math.atan2(-local.x, local.z) / DEG,
    pitch: Math.atan2(local.y, Math.hypot(local.x, local.z)) / DEG,
  };
}

function gazeVector(yaw: number, pitch: number) {
  const cp = Math.cos(pitch * DEG);
  return {
    x: -Math.sin(yaw * DEG) * cp,
    y: Math.sin(pitch * DEG),
    z: Math.cos(yaw * DEG) * cp,
  };
}

/** Angle between two gaze directions given as internal yaw/pitch degrees. */
function gazeErrorDeg(
  a: { yaw: number; pitch: number },
  b: { yaw: number; pitch: number },
): number {
  const va = gazeVector(a.yaw, a.pitch);
  const vb = gazeVector(b.yaw, b.pitch);
  const dot = Math.min(1, Math.max(-1, va.x * vb.x + va.y * vb.y + va.z * vb.z));
  return Math.acos(dot) / DEG;
}

/** Three's column-major Matrix4 elements for a TRS transform. */
function matrixElements(
  position: [number, number, number],
  q: Quat,
  scale = 1,
): number[] {
  const { x, y, z, w } = q;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    (1 - (yy + zz)) * scale,
    (xy + wz) * scale,
    (xz - wy) * scale,
    0,
    (xy - wz) * scale,
    (1 - (xx + zz)) * scale,
    (yz + wx) * scale,
    0,
    (xz + wy) * scale,
    (yz - wx) * scale,
    (1 - (xx + yy)) * scale,
    0,
    position[0],
    position[1],
    position[2],
    1,
  ];
}

/**
 * Make a fake head behave like a real Three Object3D: its matrixWorld holds
 * the column-major transform, and getWorldPosition/getWorldQuaternion refuse
 * plain targets (they require Vector3/Quaternion methods), as Three does.
 */
function setThreeLikeWorld(
  node: FakeBoneNode | null,
  position: [number, number, number],
  quaternion: Quat,
  scale = 1,
): void {
  if (!node) throw new Error("missing head node");
  const target = node as FakeBoneNode & {
    matrixWorld?: { elements: number[] };
    updateWorldMatrix?: (parents?: boolean, children?: boolean) => void;
  };
  target.matrixWorld = { elements: matrixElements(position, quaternion, scale) };
  target.updateWorldMatrix = () => {};
  target.getWorldPosition = ((value: unknown) => {
    const v = value as { setFromMatrixPosition?: (matrix: unknown) => unknown };
    if (typeof v?.setFromMatrixPosition !== "function") {
      throw new TypeError("target must be a THREE.Vector3");
    }
    return v.setFromMatrixPosition(target.matrixWorld);
  }) as FakeBoneNode["getWorldPosition"];
  target.getWorldQuaternion = ((value: unknown) => {
    const q = value as { decompose?: (matrix: unknown) => unknown };
    if (typeof q?.decompose !== "function") {
      throw new TypeError("target must be a THREE.Quaternion");
    }
    return q.decompose(target.matrixWorld);
  }) as FakeBoneNode["getWorldQuaternion"];
}

function nodeQuat(node: FakeBoneNode | null): Quat {
  if (!node) throw new Error("missing fake bone node");
  return {
    x: node.quaternion.x,
    y: node.quaternion.y,
    z: node.quaternion.z,
    w: node.quaternion.w,
  };
}

function expectQuatClose(actual: Quat, expected: Quat, digits = 5): void {
  expect(actual.x).toBeCloseTo(expected.x, digits);
  expect(actual.y).toBeCloseTo(expected.y, digits);
  expect(actual.z).toBeCloseTo(expected.z, digits);
  expect(actual.w).toBeCloseTo(expected.w, digits);
}

function angleDeg(q: Quat): number {
  const w = Math.min(1, Math.max(-1, Math.abs(q.w)));
  return (2 * Math.acos(w)) / DEG;
}

const DEFAULT_BONES = ["neck", "head", "upperChest", "spine", "hips"];

function makeRig(
  options: {
    bones?: string[];
    idle?: VrmMotionOptions["idle"];
    behaviour?: VrmBehaviourSpec | null;
    rawBehaviour?: unknown;
    expressions?: Map<string, VrmExpressionSpec>;
    managerExpressions?: string[];
    lookAt?: VrmLookAtLike | null;
    random?: () => number;
    seed?: number;
    vrm?: VrmLike;
  } = {},
) {
  const humanoid = new FakeHumanoid(options.bones ?? DEFAULT_BONES);
  const manager = new FakeExpressionManager(options.managerExpressions ?? []);
  const behaviour =
    options.behaviour !== undefined
      ? options.behaviour
      : options.rawBehaviour !== undefined
        ? parseVrmBehaviour(options.rawBehaviour)
        : null;
  const lookAt = options.lookAt ?? undefined;
  const vrm: VrmLike =
    options.vrm ??
    {
      humanoid,
      expressionManager: manager,
      ...(lookAt ? { lookAt } : {}),
    };
  const rig = new VrmMotionRig(vrm, {
    idle: "idle" in options ? options.idle : "none",
    behaviour,
    expressions: options.expressions,
    random: options.random,
    seed: options.seed,
  });
  return { rig, humanoid, manager, lookAt: lookAt ?? null, vrm };
}

function setHeadWorld(
  node: FakeBoneNode | null,
  position: [number, number, number] = [0, 1.5, 0],
  quaternion: Quat = identity(),
): void {
  if (!node) throw new Error("missing head node");
  node.getWorldPosition = (target) => {
    const point = target as { x?: number; y?: number; z?: number };
    point.x = position[0];
    point.y = position[1];
    point.z = position[2];
    return target;
  };
  node.getWorldQuaternion = (target) => {
    const q = target as Quat;
    q.x = quaternion.x;
    q.y = quaternion.y;
    q.z = quaternion.z;
    q.w = quaternion.w;
    return target;
  };
}

const GAZE_NONE = parseVrmBehaviour({ gaze: { mode: "none" } });

describe("0.15.0 constants", () => {
  it("exports the head pose, share and blink numbers", () => {
    expect(GAZE_HEAD_SHARE_DEFAULT).toBe(0.3);
    expect(GAZE_HEAD_SHARE_EASE_MS).toBe(150);
    expect(HEAD_POSE_EASE_MS).toBe(250);
    expect(HEAD_EMOTION_BUFFER_MS).toBe(500);
    expect(HEAD_EMOTION_EASE_MS).toBe(600);
    expect(HEAD_SHARE_NECK_PART).toBe(0.4);
    expect(HEAD_SHARE_HEAD_PART).toBe(0.6);
    expect(THINKING_HEAD_TILT_DEGREES).toBe(2.5);
    expect(EYE_FALLBACK_LIMITS).toEqual({ yaw: 30, pitch: 15 });
    expect(VRM_EXPRESSION_HEAD_POSE.joy).toEqual({ pitch: 3, yaw: 0, roll: 3 });
    expect(VRM_EXPRESSION_HEAD_POSE.trust).toEqual({ pitch: 0, yaw: 0, roll: 4 });
    expect(VRM_EXPRESSION_HEAD_POSE.fear).toEqual({ pitch: 4, yaw: 0, roll: 0 });
    expect(VRM_EXPRESSION_HEAD_POSE.surprise).toEqual({ pitch: 5, yaw: 0, roll: 0 });
    expect(VRM_EXPRESSION_HEAD_POSE.sadness).toEqual({ pitch: -6, yaw: 0, roll: 0 });
    expect(VRM_EXPRESSION_HEAD_POSE.disgust).toEqual({ pitch: -3, yaw: 8, roll: 0 });
    expect(VRM_EXPRESSION_HEAD_POSE.anger).toEqual({ pitch: -4, yaw: 0, roll: 0 });
    expect(VRM_EXPRESSION_HEAD_POSE.anticipation).toEqual({ pitch: 0, yaw: 5, roll: -3 });
    expect(VRM_EXPRESSION_HEAD_POSE.neutral).toEqual({ pitch: 0, yaw: 0, roll: 0 });
  });
});

describe("VrmMotionRig — idle sine is the exact 0.14.0 idle (0.15.0)", () => {
  it("gives the 0.14.0 quaternions at a fixed time when the gaze is off", () => {
    const { rig, humanoid } = makeRig({
      bones: ["head", "neck", "upperChest", "spine", "hips"],
      idle: "sine",
      behaviour: GAZE_NONE,
    });
    const t = 1.5;
    rig.update(1500);
    expect(rig.getLifeReport()).toEqual({ idle: "sine" });
    expect(rig.getDiagnostics().life).toEqual({ idle: "sine" });

    const expectedHead = multiply(
      axisAngle("y", 1.6 * Math.sin(2 * Math.PI * 0.05 * t)),
      axisAngle("x", 0.9 * Math.sin(2 * Math.PI * 0.09 * t)),
    );
    expectQuatClose(nodeQuat(humanoid.bone("head")), expectedHead, 6);
    expectQuatClose(nodeQuat(humanoid.bone("neck")), identity(), 6);

    const expectedChest = axisAngle("x", 0.9 * Math.sin(2 * Math.PI * 0.26 * t));
    expectQuatClose(nodeQuat(humanoid.bone("upperChest")), expectedChest, 6);

    const expectedHips = multiply(
      axisAngle("z", 0.7 * Math.sin(2 * Math.PI * 0.07 * t)),
      axisAngle("y", 1.0 * Math.sin(2 * Math.PI * 0.11 * t)),
    );
    expectQuatClose(nodeQuat(humanoid.bone("hips")), expectedHips, 6);
  });

  it("uses the idle table's entries and lets the behaviour block pick sine", () => {
    const { rig, humanoid } = makeRig({
      bones: ["head"],
      idle: undefined,
      behaviour: parseVrmBehaviour({ gaze: { mode: "none" }, life: { idle: "sine" } }),
    });
    rig.update(1000);
    expect(rig.getLifeReport().idle).toBe("sine");
    const t = 1;
    const headEntries = VRM_IDLE_MOTION.filter((entry) => entry.bones.includes("head"));
    let expected = identity();
    for (const entry of headEntries) {
      expected = multiply(
        expected,
        axisAngle(
          entry.axis,
          entry.amplitudeDeg * (entry.sign ?? 1) * Math.sin(2 * Math.PI * entry.frequencyHz * t),
        ),
      );
    }
    expectQuatClose(nodeQuat(humanoid.bone("head")), expected, 6);

    // An explicit rig option wins over the block.
    const explicit = makeRig({
      bones: ["head"],
      idle: "life",
      behaviour: parseVrmBehaviour({ life: { idle: "sine" } }),
    });
    explicit.rig.update(1000);
    expect(explicit.rig.getLifeReport().idle).toBe("life");

    // Default is the life layer.
    const fallback = makeRig({ bones: ["head"], idle: undefined });
    fallback.rig.update(16);
    expect(fallback.rig.getLifeReport().idle).toBe("life");
  });
});

describe("VrmMotionRig — composition order and head share (0.15.0)", () => {
  it("applies rest, idle, expression head, gaze share, nod/breath and probe in that order", () => {
    const { rig, humanoid } = makeRig({
      bones: ["neck", "head", "upperChest", "spine", "hips"],
      idle: "none",
      behaviour: GAZE_NONE,
    });
    // Turn start adopts joy at once and eases over 250 ms.
    rig.setExpression("joy", 0, 1);
    for (let i = 0; i < 200; i += 1) rig.update(16, { speaking: true });
    // Probe settles with its own 120 ms time constant after the head pose.
    rig.setPoseProbe({ headYaw: 10 });
    for (let i = 0; i < 120; i += 1) rig.update(16, { speaking: true });

    const headPose = VRM_EXPRESSION_HEAD_POSE.joy!;
    const expectedHead = multiply(
      internalAngles({
        yaw: headPose.yaw * HEAD_SHARE_HEAD_PART,
        pitch: headPose.pitch * HEAD_SHARE_HEAD_PART,
        roll: headPose.roll * HEAD_SHARE_HEAD_PART,
      }),
      axisAngle("y", 10),
    );
    expectQuatClose(nodeQuat(humanoid.bone("head")), expectedHead, 5);
    expectQuatClose(
      nodeQuat(humanoid.bone("neck")),
      internalAngles({
        yaw: headPose.yaw * HEAD_SHARE_NECK_PART,
        pitch: headPose.pitch * HEAD_SHARE_NECK_PART,
        roll: headPose.roll * HEAD_SHARE_NECK_PART,
      }),
      5,
    );
    // The probe is last: the commuted order would differ because of the roll.
    const commuted = multiply(
      axisAngle("y", 10),
      internalAngles({
        yaw: headPose.yaw * HEAD_SHARE_HEAD_PART,
        pitch: headPose.pitch * HEAD_SHARE_HEAD_PART,
        roll: headPose.roll * HEAD_SHARE_HEAD_PART,
      }),
    );
    expect(Math.abs(commuted.x - nodeQuat(humanoid.bone("head")).x)).toBeGreaterThan(0.001);
  });

  it("eases the head's share of the gaze over 150 ms so the eyes lead", () => {
    const spec: VrmExpressionSpec = {
      preset: null,
      morphs: {},
      mouth: {},
      blink: "additive",
      head: null,
      gaze: "away",
      scaleWithIntensity: true,
      composed: false,
    };
    const { rig, humanoid } = makeRig({
      bones: ["neck", "head"],
      idle: "none",
      behaviour: parseVrmBehaviour({
        gaze: { mode: "user", headShare: 0.5, saccade: { degrees: 0 } },
      }),
      expressions: new Map([["lookaway", spec]]),
    });
    rig.setExpression("lookaway", 0, 1);
    rig.update(150);
    const report = rig.getDiagnostics().gaze;
    expect(report.kind).toBe("expression");
    expect(report.headShare).toBe(0.5);
    expect(report.yaw).toBeGreaterThan(21);
    expect(report.yaw).toBeLessThan(23);
    const k = 1 - Math.exp(-150 / GAZE_HEAD_SHARE_EASE_MS);
    // The head follows the target pose only (away: yaw 22, pitch 0), not the
    // fixation jitter carried by the eye report.
    const shareYaw = 22 * 0.5 * k;
    const sharePitch = 0;
    expectQuatClose(
      nodeQuat(humanoid.bone("head")),
      internalAngles({ yaw: shareYaw * 0.6, pitch: sharePitch * 0.6, roll: 0 }),
      4,
    );
    expectQuatClose(
      nodeQuat(humanoid.bone("neck")),
      internalAngles({ yaw: shareYaw * 0.4, pitch: sharePitch * 0.4, roll: 0 }),
      4,
    );
    expect(nodeQuat(humanoid.bone("head")).x).toBeCloseTo(0, 9);
    // Two more 250 ms steps: the share has caught the gaze.
    rig.update(250);
    rig.update(250);
    const settled = rig.getDiagnostics().gaze;
    expect(angleDeg(nodeQuat(humanoid.bone("head")))).toBeGreaterThan(
      angleDeg(
        internalAngles({
          yaw: shareYaw * 0.6,
          pitch: sharePitch * 0.6,
          roll: 0,
        }),
      ),
    );
    expect(Math.abs(settled.yaw)).toBeGreaterThan(20);
  });

  it("splits the expression head pose over the neck (two fifths) and head (three fifths), scaled by intensity", () => {
    const { rig, humanoid } = makeRig({
      bones: ["neck", "head"],
      idle: "none",
      behaviour: GAZE_NONE,
    });
    rig.setExpression("joy", 0, 0.2);
    for (let i = 0; i < 250; i += 1) rig.update(16, { speaking: true });
    const headPose = VRM_EXPRESSION_HEAD_POSE.joy!;
    const pitch = headPose.pitch * 0.2;
    const roll = headPose.roll * 0.2;
    expectQuatClose(
      nodeQuat(humanoid.bone("head")),
      internalAngles({
        yaw: 0,
        pitch: pitch * 0.6,
        roll: roll * 0.6,
      }),
      5,
    );
    expectQuatClose(
      nodeQuat(humanoid.bone("neck")),
      internalAngles({
        yaw: 0,
        pitch: pitch * 0.4,
        roll: roll * 0.4,
      }),
      5,
    );
    // The full-intensity pose is larger.
    const full = makeRig({ bones: ["neck", "head"], idle: "none", behaviour: GAZE_NONE });
    full.rig.setExpression("joy", 0, 1);
    for (let i = 0; i < 250; i += 1) full.rig.update(16, { speaking: true });
    expect(angleDeg(nodeQuat(full.humanoid.bone("head")))).toBeGreaterThan(
      angleDeg(nodeQuat(humanoid.bone("head"))) * 3,
    );
  });

  it("lets the descriptor's head block win over the built-in table", () => {
    const spec: VrmExpressionSpec = {
      preset: null,
      morphs: {},
      mouth: {},
      blink: "additive",
      head: { pitch: 0, yaw: 10, roll: 0 },
      gaze: null,
      scaleWithIntensity: true,
      composed: false,
    };
    const { rig, humanoid } = makeRig({
      bones: ["neck", "head"],
      idle: "none",
      behaviour: GAZE_NONE,
      expressions: new Map([["joy", spec]]),
    });
    rig.setExpression("joy", 0, 0.5);
    for (let i = 0; i < 250; i += 1) rig.update(16, { speaking: true });
    expectQuatClose(nodeQuat(humanoid.bone("head")), internalAngles({ yaw: 3, pitch: 0, roll: 0 }), 5);
    expectQuatClose(nodeQuat(humanoid.bone("neck")), internalAngles({ yaw: 2, pitch: 0, roll: 0 }), 5);
  });

  it("eases a head pose change over 250 ms and starts face and head on the same frame", () => {
    const { rig, humanoid, manager } = makeRig({
      bones: ["neck", "head"],
      idle: "none",
      behaviour: GAZE_NONE,
      managerExpressions: ["happy"],
    });
    expect(angleDeg(nodeQuat(humanoid.bone("head")))).toBeCloseTo(0, 6);
    rig.setExpression("joy", 0, 1);
    rig.update(250, { speaking: true });
    const headPose = VRM_EXPRESSION_HEAD_POSE.joy!;
    const k = 1 - Math.exp(-250 / 250);
    expectQuatClose(
      nodeQuat(humanoid.bone("head")),
      internalAngles({
        yaw: headPose.yaw * k * 0.6,
        pitch: headPose.pitch * k * 0.6,
        roll: headPose.roll * k * 0.6,
      }),
      5,
    );
    expectQuatClose(
      nodeQuat(humanoid.bone("neck")),
      internalAngles({
        yaw: headPose.yaw * k * 0.4,
        pitch: headPose.pitch * k * 0.4,
        roll: headPose.roll * k * 0.4,
      }),
      5,
    );
    // The face is on the same frame as the head.
    expect(manager.value("happy")).toBe(1);

    // A second frame of 120 ms continues with the same 250 ms time constant.
    rig.update(120, { speaking: true });
    const k2 = 1 - Math.exp(-370 / 250);
    expectQuatClose(
      nodeQuat(humanoid.bone("head")),
      internalAngles({
        yaw: 0,
        pitch: headPose.pitch * k2 * 0.6,
        roll: headPose.roll * k2 * 0.6,
      }),
      5,
    );
  });

  it("buffers a between-turns emotion for 0.5 s and eases it over 600 ms", () => {
    const { rig, humanoid } = makeRig({
      bones: ["neck", "head"],
      idle: "none",
      behaviour: GAZE_NONE,
    });
    rig.update(10); // t = 0.01, neutral
    rig.setExpression("joy", 0, 1);
    for (let i = 0; i < 50; i += 1) rig.update(10); // t up to 0.51: 0.49 s held
    expectQuatClose(nodeQuat(humanoid.bone("head")), identity(), 6);
    rig.update(10); // t = 0.52: held 0.50 s -> adopted and eased 10 ms
    const k = 1 - Math.exp(-10 / HEAD_EMOTION_EASE_MS);
    const headPose = VRM_EXPRESSION_HEAD_POSE.joy!;
    expectQuatClose(
      nodeQuat(humanoid.bone("head")),
      internalAngles({
        yaw: 0,
        pitch: headPose.pitch * k * 0.6,
        roll: headPose.roll * k * 0.6,
      }),
      6,
    );
    expectQuatClose(
      nodeQuat(humanoid.bone("neck")),
      internalAngles({
        yaw: 0,
        pitch: headPose.pitch * k * 0.4,
        roll: headPose.roll * k * 0.4,
      }),
      6,
    );
    // 590 ms more: exp(-600/600) = e^-1 over the 600 ms ease.
    rig.update(590);
    const settled = 1 - Math.exp(-600 / HEAD_EMOTION_EASE_MS);
    expectQuatClose(
      nodeQuat(humanoid.bone("head")),
      internalAngles({
        yaw: 0,
        pitch: headPose.pitch * settled * 0.6,
        roll: headPose.roll * settled * 0.6,
      }),
      5,
    );
  });
});

describe("VrmMotionRig — look-at and eye bones (0.15.0)", () => {
  it("configures the look-at (autoUpdate off, no target) and writes yaw/pitch from the camera direction in the head frame", () => {
    const lookAt: VrmLookAtLike = { autoUpdate: true, target: {}, yaw: 0, pitch: 0 };
    const behaviour = parseVrmBehaviour({ gaze: { mode: "user", headShare: 0 } });
    const a = makeRig({
      bones: ["neck", "head"],
      idle: "none",
      behaviour,
      lookAt,
      seed: 1234,
    });
    const b = makeRig({
      bones: ["neck", "head"],
      idle: "none",
      behaviour,
      seed: 1234,
    });
    expect(lookAt.autoUpdate).toBe(false);
    expect(lookAt.target).toBeNull();
    setHeadWorld(a.humanoid.bone("head"));
    setHeadWorld(b.humanoid.bone("head"));

    a.rig.setViewerPosition([1, 1.5, 3]);
    b.rig.setViewerPosition(null);
    a.rig.update(16);
    b.rig.update(16);
    const gazeA = a.rig.getDiagnostics().gaze;
    const gazeB = b.rig.getDiagnostics().gaze;
    expect(gazeA.kind).toBe("user");
    expect(gazeA.headShare).toBe(0);
    expect(gazeA.yaw - gazeB.yaw).toBeCloseTo((Math.atan2(-1, 3) / DEG), 4);
    expect(gazeA.pitch - gazeB.pitch).toBeCloseTo(0, 4);
    expect(lookAt.yaw).toBeCloseTo(-gazeA.yaw, 6);
    expect(lookAt.pitch).toBeCloseTo(-gazeA.pitch, 6);
    // Both heads stay untouched with headShare 0.
    expectQuatClose(nodeQuat(a.humanoid.bone("head")), identity(), 6);

    // The rig re-asserts autoUpdate off and target null on every frame.
    lookAt.autoUpdate = true;
    lookAt.target = { x: 1 };
    a.rig.setViewerPosition([0, 2.5, 3]);
    a.rig.update(16);
    b.rig.update(16);
    expect(lookAt.autoUpdate).toBe(false);
    expect(lookAt.target).toBeNull();
    const gazeA2 = a.rig.getDiagnostics().gaze;
    const gazeB2 = b.rig.getDiagnostics().gaze;
    expect(gazeA2.yaw - gazeB2.yaw).toBeCloseTo(0, 4);
    expect(gazeA2.pitch - gazeB2.pitch).toBeCloseTo((Math.atan2(1, 3) / DEG), 4);
    expect(lookAt.yaw).toBeCloseTo(-gazeA2.yaw, 6);
    expect(lookAt.pitch).toBeCloseTo(-gazeA2.pitch, 6);

    // A rotated head transforms the direction into the head's frame: 30° yaw.
    const headQuat = axisAngle("y", 30);
    setHeadWorld(a.humanoid.bone("head"), [0, 1.5, 0], headQuat);
    setHeadWorld(b.humanoid.bone("head"), [0, 1.5, 0], headQuat);
    a.rig.setViewerPosition([3, 1.5, 0]);
    b.rig.setViewerPosition(null);
    a.rig.update(16);
    b.rig.update(16);
    const gazeA3 = a.rig.getDiagnostics().gaze;
    const gazeB3 = b.rig.getDiagnostics().gaze;
    expect(gazeA3.yaw - gazeB3.yaw).toBeCloseTo(-60, 4);
    expect(gazeA3.pitch - gazeB3.pitch).toBeCloseTo(0, 4);
  });

  it("falls back to the normalized eye bones at 30° yaw / 15° pitch when there is no look-at", () => {
    const behaviour = parseVrmBehaviour({ gaze: { mode: "user", headShare: 0 } });
    const { rig, humanoid } = makeRig({
      bones: ["neck", "head", "leftEye", "rightEye"],
      idle: "none",
      behaviour,
      seed: 77,
    });
    setHeadWorld(humanoid.bone("head"));
    rig.setViewerPosition([100, 1.5, 0.1]);
    rig.update(16);
    let gaze = rig.getDiagnostics().gaze;
    expect(gaze.kind).toBe("user");
    expect(gaze.yaw).toBe(-EYE_FALLBACK_LIMITS.yaw);
    // Eyes hold the exact axis order Y(-yaw) · X(-pitch).
    const exactEye = multiply(
      axisAngle("y", -gaze.yaw),
      axisAngle("x", -gaze.pitch),
    );
    for (const bone of ["leftEye", "rightEye"] as const) {
      expectQuatClose(nodeQuat(humanoid.bone(bone)), exactEye, 5);
    }

    // Pitch clamps at 15° up.
    const up = makeRig({
      bones: ["neck", "head", "leftEye", "rightEye"],
      idle: "none",
      behaviour,
      seed: 77,
    });
    setHeadWorld(up.humanoid.bone("head"));
    up.rig.setViewerPosition([0, 101.5, 0.001]);
    up.rig.update(16);
    gaze = up.rig.getDiagnostics().gaze;
    expect(gaze.pitch).toBe(EYE_FALLBACK_LIMITS.pitch);
    expect(Math.abs(gaze.yaw)).toBeLessThan(1);
    const upEye = multiply(axisAngle("y", -gaze.yaw), axisAngle("x", -gaze.pitch));
    expectQuatClose(nodeQuat(up.humanoid.bone("leftEye")), upEye, 5);
    expect(nodeQuat(up.humanoid.bone("leftEye")).x).toBeCloseTo(-Math.sin((15 * DEG) / 2), 4);
    expectQuatClose(nodeQuat(up.humanoid.bone("rightEye")), upEye, 5);

    // Mode none leaves the eyes at rest with a zero report.
    const none = makeRig({
      bones: ["neck", "head", "leftEye", "rightEye"],
      idle: "none",
      behaviour: parseVrmBehaviour({ gaze: { mode: "none" } }),
    });
    setHeadWorld(none.humanoid.bone("head"));
    none.rig.setViewerPosition([1, 1.5, 3]);
    none.rig.update(16);
    expect(none.rig.getDiagnostics().gaze).toMatchObject({
      kind: "none",
      yaw: 0,
      pitch: 0,
    });
    expectQuatClose(nodeQuat(none.humanoid.bone("leftEye")), identity(), 6);
    expectQuatClose(nodeQuat(none.humanoid.bone("rightEye")), identity(), 6);

    // No eye bones: no throw.
    const eyeless = makeRig({
      bones: ["head"],
      idle: "none",
      behaviour,
    });
    setHeadWorld(eyeless.humanoid.bone("head"));
    eyeless.rig.setViewerPosition([1, 1.5, 3]);
    expect(() => eyeless.rig.update(16)).not.toThrow();
  });

  it("finds the camera through matrixWorld with a Three-like node that refuses plain objects, under one degree in every view (0.15.0 fix)", () => {
    const behaviour = parseVrmBehaviour({
      gaze: { mode: "user", headShare: 0, saccade: { degrees: 0 } },
    });
    const views: Array<{
      name: string;
      camera: [number, number, number];
      head: [number, number, number];
      quaternion: Quat;
      scale?: number;
    }> = [
      {
        name: "Face",
        camera: [0.001, 1.439, 0.746],
        head: [0, 1.42, 0.03],
        quaternion: identity(),
      },
      {
        name: "Body",
        camera: [-0.0004, 0.798, 3.251],
        head: [0, 1.42, 0.03],
        quaternion: axisAngle("y", 8),
      },
      {
        name: "side",
        camera: [-0.3208, 1.439, 0.6746],
        head: [0, 1.42, 0.03],
        quaternion: multiply(axisAngle("y", -5), axisAngle("x", 4)),
        scale: 2,
      },
    ];
    for (const view of views) {
      const lookAt: VrmLookAtLike = { autoUpdate: true, target: {}, yaw: 0, pitch: 0 };
      const { rig, humanoid } = makeRig({
        bones: ["neck", "head"],
        idle: "none",
        behaviour,
        lookAt,
        seed: 1,
      });
      const head = humanoid.bone("head")!;
      setThreeLikeWorld(head, view.head, view.quaternion, view.scale ?? 1);
      // The old plain-object target throws on this node, as it does in Three.
      expect(() => head.getWorldPosition?.({})).toThrow(/Vector3/);
      expect(() => head.getWorldQuaternion?.({})).toThrow(/Quaternion/);

      rig.setViewerPosition(view.camera);
      rig.update(16);
      const gaze = rig.getDiagnostics().gaze;
      expect(gaze.camera, view.name).toBe("applied");
      expect(gaze.cameraError).toBeNull();
      expect(lookAt.yaw).toBeCloseTo(-gaze.yaw, 6);
      expect(lookAt.pitch).toBeCloseTo(-gaze.pitch, 6);

      const expected = cameraDirectionDeg(view.head, view.quaternion, view.camera);
      // Only the module's small fixation jitter remains: under one degree.
      expect(gazeErrorDeg(gaze, expected), view.name).toBeLessThan(1);
      if (view.name === "Body" || view.name === "side") {
        expect(gazeErrorDeg(gaze, { yaw: 0, pitch: 0 }), view.name).toBeGreaterThan(5);
      }
    }
  });

  it("reports a world-transform read failure in diagnostics instead of silently looking ahead (0.15.0 fix)", () => {
    const behaviour = parseVrmBehaviour({
      gaze: { mode: "user", headShare: 0, saccade: { degrees: 0 } },
    });
    const { rig, humanoid } = makeRig({
      bones: ["head"],
      idle: "none",
      behaviour,
      seed: 1,
    });
    const head = humanoid.bone("head")!;
    head.getWorldPosition = ((value: unknown) => {
      if (typeof (value as { setFromMatrixPosition?: unknown })?.setFromMatrixPosition !== "function") {
        throw new TypeError("target must be a THREE.Vector3");
      }
      return value;
    }) as FakeBoneNode["getWorldPosition"];
    head.getWorldQuaternion = ((value: unknown) => {
      if (typeof (value as { decompose?: unknown })?.decompose !== "function") {
        throw new TypeError("target must be a THREE.Quaternion");
      }
      return value;
    }) as FakeBoneNode["getWorldQuaternion"];
    rig.setViewerPosition([0, 1.5, 3]);
    rig.update(16);
    const gaze = rig.getDiagnostics().gaze;
    expect(gaze.camera).toBe("error");
    expect(gaze.cameraError).toContain("getWorldPosition failed");
    expect(gaze.cameraError).toContain("Vector3");
    // No camera direction was applied: only the module's small jitter.
    expect(Math.abs(gaze.yaw)).toBeLessThan(1);
    expect(Math.abs(gaze.pitch)).toBeLessThan(1);
  });

  it("moves the eyes on microsaccades and fixation jitter while the head stays still (0.15.0 fix)", () => {
    const behaviour = parseVrmBehaviour({
      gaze: {
        mode: "user",
        headShare: 0.5,
        saccade: { degrees: 0 },
      },
    });
    let found = false;
    for (let seed = 1; seed <= 40 && !found; seed += 1) {
      const { rig, humanoid } = makeRig({
        bones: ["neck", "head"],
        idle: "none",
        behaviour,
        seed,
      });
      let maxEye = 0;
      let maxHead = 0;
      for (let i = 0; i < 160; i += 1) {
        rig.update(16);
        const gaze = rig.getDiagnostics().gaze;
        maxEye = Math.max(maxEye, Math.abs(gaze.yaw), Math.abs(gaze.pitch));
        maxHead = Math.max(
          maxHead,
          angleDeg(nodeQuat(humanoid.bone("head"))),
          angleDeg(nodeQuat(humanoid.bone("neck"))),
        );
      }
      // A microsaccade (or microsaccade plus jitter) moved the eyes beyond
      // the jitter alone (≤ 0.25°), while the user target never moved.
      if (maxEye > 0.3) {
        expect(maxHead).toBeLessThan(1e-6);
        found = true;
      }
    }
    expect(found).toBe(true);
  });
});

describe("VrmMotionRig — blink modulation by state (0.15.0)", () => {
  function blinkCrossings(
    state: { speaking?: boolean; listening?: boolean; thinking?: boolean },
    durationMs: number,
    rawBehaviour?: unknown,
  ): number[] {
    const manager = new FakeExpressionManager(["happy", "blink"]);
    const humanoid = new FakeHumanoid(["head"]);
    const behaviour = rawBehaviour !== undefined ? parseVrmBehaviour(rawBehaviour) : null;
    const rig = new VrmMotionRig(
      { humanoid, expressionManager: manager },
      { idle: "none", random: () => 0.15, behaviour },
    );
    const crossings: number[] = [];
    let previous = 0;
    for (let t = 10; t <= durationMs; t += 10) {
      rig.update(10, state);
      const weight = manager.values.get("blink") ?? 0;
      if (previous < 0.5 && weight >= 0.5) crossings.push(t);
      previous = weight;
    }
    return crossings;
  }

  it("speaks at 1.4–3.2 s with a double blink in a fifth of them", () => {
    const crossings = blinkCrossings({ speaking: true }, 5000);
    // random 0.15: interval 1400 + 0.15 * 1800 = 1670 ms; double gap 301 ms.
    // A 0.5 crossing happens 40 ms into each close phase.
    expect(crossings.length).toBeGreaterThanOrEqual(4);
    expect(crossings[0]!).toBeGreaterThanOrEqual(1670 + 40 - 20);
    expect(crossings[0]!).toBeLessThanOrEqual(1670 + 40 + 20);
    expect(crossings[1]! - crossings[0]!).toBeGreaterThanOrEqual(301 - 25);
    expect(crossings[1]! - crossings[0]!).toBeLessThanOrEqual(301 + 25);
    expect(crossings[2]! - crossings[1]!).toBeGreaterThanOrEqual(1670 - 25);
    expect(crossings[2]! - crossings[1]!).toBeLessThanOrEqual(1670 + 25);
    expect(crossings[3]! - crossings[2]!).toBeGreaterThanOrEqual(301 - 25);
    expect(crossings[3]! - crossings[2]!).toBeLessThanOrEqual(301 + 25);
  });

  it("slows the blink by 1.5 while thinking and leaves listening unchanged", () => {
    const thinking = blinkCrossings({ thinking: true }, 5000);
    // (2500..6000) * 1.5 = 3750..9000; random 0.15 -> 4537.5 ms.
    expect(thinking).toHaveLength(1);
    expect(thinking[0]!).toBeGreaterThanOrEqual(4537.5 + 40 - 20);
    expect(thinking[0]!).toBeLessThanOrEqual(4537.5 + 40 + 20);

    const listening = blinkCrossings({ listening: true }, 2500);
    const idle = blinkCrossings({}, 2500);
    // Both keep the initial first delay: 1500 + 0.15 * 2500 = 1875 ms.
    expect(listening).toHaveLength(1);
    expect(idle).toHaveLength(1);
    expect(listening[0]!).toBeGreaterThanOrEqual(1875 + 40 - 20);
    expect(listening[0]!).toBeLessThanOrEqual(1875 + 40 + 20);
    expect(idle[0]).toBe(listening[0]);
  });

  it("takes the block's speaking and state blink overrides", () => {
    const raw = {
      life: { blink: { speakingEvery: [1, 2], double: 0.5 } },
      states: { speaking: { blink: 0.5 } },
    };
    const crossings = blinkCrossings({ speaking: true }, 2000, raw);
    // [1, 2] s * 0.5 = 500..1000 ms; random 0.15 -> 575 ms; double on.
    expect(crossings.length).toBeGreaterThanOrEqual(2);
    expect(crossings[0]!).toBeGreaterThanOrEqual(575 + 40 - 20);
    expect(crossings[0]!).toBeLessThanOrEqual(575 + 40 + 20);
    expect(crossings[1]! - crossings[0]!).toBeGreaterThanOrEqual(301 - 25);
    expect(crossings[1]! - crossings[0]!).toBeLessThanOrEqual(301 + 25);

    // thinking factor from the block: 2500..6000 * 2 -> 5000..12000; 0.15 -> 6050 ms.
    const slowed = blinkCrossings(
      { thinking: true },
      6500,
      { states: { thinking: { blink: 2 } } },
    );
    expect(slowed).toHaveLength(1);
    expect(slowed[0]!).toBeGreaterThanOrEqual(6050 + 40 - 20);
    expect(slowed[0]!).toBeLessThanOrEqual(6050 + 40 + 20);
  });
});
