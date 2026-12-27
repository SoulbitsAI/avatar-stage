import { describe, expect, it, vi } from "vitest";

import {
  VRM_EMOTION_ALIASES,
  VRM_IDLE_MOTION,
  VRM_REST_POSE,
  VrmMotionRig,
  type VrmRestPoseEntry,
} from "../../../src/adapters/vrm/motion.js";
import {
  CANONICAL_VISEMES,
  createMouthWriteGuard,
  toVrm1Preset,
  type Viseme,
} from "../../../src/viseme.js";
import {
  FakeBoneNode,
  FakeExpressionManager,
  FakeHumanoid,
  VRM1_STANDARD_EXPRESSIONS,
  fakeMotionVrm,
} from "./fakes.js";

const REST_BONES = [...new Set(VRM_REST_POSE.map((entry) => entry.bone))];
const IDLE_BONES = [
  "upperChest",
  "chest",
  "hips",
  "spine",
  "head",
  "leftShoulder",
  "rightShoulder",
  "leftUpperArm",
  "rightUpperArm",
  "leftLowerArm",
  "rightLowerArm",
];

const EMOTION_NAMES = ["happy", "angry", "sad", "relaxed", "surprised"];

interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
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

function quat(node: FakeBoneNode | null): Quat {
  if (!node) throw new Error("missing fake bone node");
  return { x: node.quaternion.x, y: node.quaternion.y, z: node.quaternion.z, w: node.quaternion.w };
}

/** Quaternion angle in degrees from identity (or between two unit quats). */
function angleBetweenDeg(a: Quat, b: Quat): number {
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w);
  const clamped = Math.min(1, Math.max(0, dot));
  return (2 * Math.acos(clamped) * 180) / Math.PI;
}

function motionRig(options: {
  bones?: string[];
  expressions?: string[];
  idle?: boolean;
  random?: () => number;
  expressionMap?: Record<string, string>;
  visemeMap?: Record<string, string>;
} = {}) {
  const humanoid = new FakeHumanoid(options.bones ?? []);
  const manager = new FakeExpressionManager(options.expressions ?? []);
  const rig = new VrmMotionRig(fakeMotionVrm({ humanoid, expressionManager: manager }), {
    idle: options.idle,
    random: options.random,
    expressionMap: options.expressionMap,
    visemeMap: options.visemeMap,
  });
  return { rig, humanoid, manager };
}

describe("VRM rest pose", () => {
  it("exports the table as data with the expected rotations", () => {
    const byBone = new Map<string, VrmRestPoseEntry>(
      VRM_REST_POSE.map((entry) => [entry.bone, entry]),
    );
    expect(byBone.get("leftUpperArm")).toEqual({ bone: "leftUpperArm", axis: "z", degrees: -66 });
    expect(byBone.get("rightUpperArm")).toEqual({ bone: "rightUpperArm", axis: "z", degrees: 66 });
    expect(byBone.get("leftLowerArm")).toEqual({ bone: "leftLowerArm", axis: "y", degrees: -14 });
    expect(byBone.get("rightLowerArm")).toEqual({ bone: "rightLowerArm", axis: "y", degrees: 14 });
    expect(byBone.get("leftShoulder")).toEqual({ bone: "leftShoulder", axis: "z", degrees: -3 });
    expect(byBone.get("rightShoulder")).toEqual({ bone: "rightShoulder", axis: "z", degrees: 3 });
    expect(byBone.get("leftIndexProximal")?.degrees).toBe(-14);
    expect(byBone.get("leftIndexIntermediate")?.degrees).toBe(-18);
    expect(byBone.get("rightLittleProximal")?.degrees).toBe(14);
    expect(byBone.get("rightLittleIntermediate")?.degrees).toBe(18);
    expect(VRM_REST_POSE.some((entry) => entry.bone.toLowerCase().includes("thumb"))).toBe(false);
  });

  it("brings both arms down beside the hips and bends the elbows forward", () => {
    const { rig, humanoid } = motionRig({ bones: REST_BONES });
    rig.update(0);

    // Left arm T-pose direction is +X; right arm is -X.
    const leftUpper = rotateVector(quat(humanoid.bone("leftUpperArm")), { x: 1, y: 0, z: 0 });
    const rightUpper = rotateVector(quat(humanoid.bone("rightUpperArm")), { x: -1, y: 0, z: 0 });
    expect(leftUpper.y).toBeLessThan(-0.8);
    expect(rightUpper.y).toBeLessThan(-0.8);

    // Elbows bend forward (+Z).
    const leftForearm = rotateVector(quat(humanoid.bone("leftLowerArm")), { x: 1, y: 0, z: 0 });
    const rightForearm = rotateVector(quat(humanoid.bone("rightLowerArm")), { x: -1, y: 0, z: 0 });
    expect(leftForearm.z).toBeGreaterThan(0.15);
    expect(rightForearm.z).toBeGreaterThan(0.15);
    expect(rig.getDiagnostics().restPose).toBe(true);
  });

  it("skips bones the model does not have silently", () => {
    const { rig, humanoid } = motionRig({ bones: ["leftUpperArm"], idle: false });
    expect(() => rig.update(16)).not.toThrow();
    expect(humanoid.bone("leftUpperArm")?.quaternion.x).toBe(0);
    expect(humanoid.bone("leftUpperArm")?.quaternion.y).toBe(0);
    expect(humanoid.bone("leftUpperArm")?.quaternion.z).toBeCloseTo(Math.sin(-33 * Math.PI / 180), 6);
    expect(rig.getDiagnostics().restPose).toBe(true);

    const empty = motionRig({ bones: [] });
    expect(() => empty.rig.update(16)).not.toThrow();
    expect(empty.rig.getDiagnostics().restPose).toBe(false);
  });
});

describe("VRM idle motion layer", () => {
  it("is a deterministic function of elapsed seconds", () => {
    const a = motionRig({ bones: [...REST_BONES, ...IDLE_BONES] });
    const b = motionRig({ bones: [...REST_BONES, ...IDLE_BONES] });
    a.rig.update(500);
    a.rig.update(500);
    b.rig.update(1000);
    expect(a.rig.getElapsedSeconds()).toBeCloseTo(1, 9);
    expect(b.rig.getElapsedSeconds()).toBeCloseTo(1, 9);
    for (const bone of [...REST_BONES, ...IDLE_BONES]) {
      expect(quat(a.humanoid.bone(bone))).toEqual(quat(b.humanoid.bone(bone)));
    }
    // Same elapsed time through different step sizes.
    const c = motionRig({ bones: [...REST_BONES, ...IDLE_BONES] });
    c.rig.update(333);
    c.rig.update(667);
    for (const bone of [...REST_BONES, ...IDLE_BONES]) {
      expect(quat(a.humanoid.bone(bone))).toEqual(quat(c.humanoid.bone(bone)));
    }
  });

  it("keeps each bone's oscillation within the table amplitudes", () => {
    const { rig, humanoid } = motionRig({ bones: [...REST_BONES, ...IDLE_BONES] });
    const rest = new Map<string, Quat>();
    rig.update(0);
    for (const bone of [...REST_BONES, ...IDLE_BONES]) {
      rest.set(bone, quat(humanoid.bone(bone)));
    }
    const maxDegrees = new Map<string, number>();
    for (const entry of VRM_IDLE_MOTION) {
      // With every candidate present, the first candidate is selected.
      const bone = entry.bones[0]!;
      maxDegrees.set(bone, (maxDegrees.get(bone) ?? 0) + entry.amplitudeDeg);
    }
    for (let step = 1; step <= 400; step += 1) {
      rig.update(100);
      for (const [bone, bound] of maxDegrees) {
        const angle = angleBetweenDeg(quat(humanoid.bone(bone)), rest.get(bone)!);
        expect(angle, `${bone} at step ${step}`).toBeLessThanOrEqual(bound + 1e-3);
      }
    }
  });

  it("falls back to chest then spine for breathing", () => {
    const chest = motionRig({ bones: ["chest"] });
    chest.rig.update(961); // a quarter-ish second where sin(2π*0.26*t) > 0
    const chestAngle = angleBetweenDeg(quat(chest.humanoid.bone("chest")), {
      x: 0,
      y: 0,
      z: 0,
      w: 1,
    });
    expect(chestAngle).toBeGreaterThan(0);

    const spine = motionRig({ bones: ["spine"] });
    spine.rig.update(961);
    const spineAngle = angleBetweenDeg(quat(spine.humanoid.bone("spine")), {
      x: 0,
      y: 0,
      z: 0,
      w: 1,
    });
    expect(spineAngle).toBeGreaterThan(0);
  });

  it("idle: false gives the rest pose only", () => {
    const { rig, humanoid } = motionRig({ bones: [...REST_BONES, ...IDLE_BONES], idle: false });
    rig.update(0);
    const atZero = new Map(REST_BONES.map((bone) => [bone, quat(humanoid.bone(bone))]));
    const hipsAtZero = quat(humanoid.bone("hips"));
    rig.update(1234);
    rig.update(5678);
    for (const bone of REST_BONES) {
      expect(quat(humanoid.bone(bone))).toEqual(atZero.get(bone));
    }
    expect(quat(humanoid.bone("hips"))).toEqual(hipsAtZero);
  });
});

describe("VRM blink", () => {
  it("schedules the first blink 1.5 to 4 s out, reaches 1, and returns to 0", () => {
    let call = 0;
    // First delay 0 -> 1500 ms; no double blink; interval 0.5.
    const random = vi.fn(() => (call++ === 0 ? 0 : 0.5));
    const { rig, manager } = motionRig({
      expressions: VRM1_STANDARD_EXPRESSIONS,
      random,
    });
    expect(random).toHaveBeenCalledTimes(1);
    expect(rig.getDiagnostics().blink).toBe(true);

    let firstPositiveAt: number | null = null;
    let maxWeight = 0;
    for (let step = 0; step < 20; step += 1) {
      rig.update(100);
      const weight = manager.value("blink");
      if (firstPositiveAt === null && weight > 0) firstPositiveAt = rig.getElapsedSeconds();
      if (weight > maxWeight) maxWeight = weight;
    }
    expect(firstPositiveAt).not.toBeNull();
    // random 0 schedules the first blink at 1.5 s.
    expect(firstPositiveAt!).toBeGreaterThanOrEqual(1.5);
    expect(firstPositiveAt!).toBeLessThanOrEqual(4);
    expect(firstPositiveAt!).toBeLessThan(1.7);
    expect(maxWeight).toBe(1);
    // After the 320 ms close/hold/open curve the weight is back at 0.
    const weights = manager.writesFor("blink");
    expect(weights.at(-1)).toBe(0);
  });

  it("honours an injected random delay", () => {
    const { rig, manager } = motionRig({
      expressions: VRM1_STANDARD_EXPRESSIONS,
      random: () => 0.5,
    });
    // 0.5 schedules the first blink at 1.5 + 0.5 * 2.5 = 2.75 s.
    for (let step = 0; step < 27; step += 1) rig.update(100);
    expect(manager.writesFor("blink").every((weight) => weight === 0)).toBe(true);
    for (let step = 0; step < 10; step += 1) rig.update(100);
    expect(Math.max(...manager.writesFor("blink"))).toBe(1);
  });

  it("uses the shared 80/70/170 ms curve and stops when disabled", () => {
    let call = 0;
    const { rig, manager } = motionRig({
      expressions: VRM1_STANDARD_EXPRESSIONS,
      // First delay 0 (1.5 s); no double blink; 6 s intervals.
      random: () => (call++ === 0 ? 0 : 1),
    });
    rig.update(1500);
    expect(manager.value("blink")).toBe(0);
    rig.update(40);
    expect(manager.value("blink")).toBeCloseTo(0.5, 9);
    rig.update(40); // elapsed 80: closed
    expect(manager.value("blink")).toBe(1);
    rig.update(70); // elapsed 150: hold complete
    expect(manager.value("blink")).toBe(1);
    rig.update(85); // elapsed 235: opening, 85 ms into 170
    expect(manager.value("blink")).toBeCloseTo(0.5, 9);
    rig.update(85); // elapsed 320: open
    expect(manager.value("blink")).toBe(0);

    manager.clearWrites();
    rig.setBlinkEnabled(false);
    for (let step = 0; step < 100; step += 1) rig.update(100);
    expect(manager.writesFor("blink").every((weight) => weight === 0)).toBe(true);
    expect(rig.getBlinkWeight()).toBe(0);

    rig.setBlinkEnabled(true);
    for (let step = 0; step < 100; step += 1) rig.update(100);
    expect(Math.max(...manager.writesFor("blink"))).toBe(1);
  });

  it("is skipped when the model has no blink expression", () => {
    const random = vi.fn(() => 0);
    const { rig, manager } = motionRig({
      expressions: ["happy", "aa"],
      random,
    });
    expect(random).not.toHaveBeenCalled();
    for (let step = 0; step < 100; step += 1) rig.update(100);
    expect(manager.writesFor("blink")).toEqual([]);
    expect(rig.getDiagnostics().blink).toBe(false);
  });
});

describe("VRM expression channel", () => {
  it("crossfades toward the target and settles within the budget", () => {
    const { rig, manager } = motionRig({ expressions: EMOTION_NAMES });
    rig.setExpression("happy", 300);
    expect(rig.getExpressionPreset()).toBe("happy");
    rig.update(300);
    expect(manager.value("happy")).toBeGreaterThan(0.9);
    expect(manager.value("happy")).toBeLessThanOrEqual(1);
    for (const other of ["angry", "sad", "relaxed", "surprised"]) {
      expect(manager.value(other)).toBe(0);
    }
    rig.update(1000);
    expect(manager.value("happy")).toBe(1);
  });

  it("snaps with crossfadeMs <= 0", () => {
    const { rig, manager } = motionRig({ expressions: EMOTION_NAMES });
    rig.setExpression("sad", 0);
    rig.update(0);
    expect(manager.value("sad")).toBe(1);
    rig.setExpression("neutral", 0);
    rig.update(0);
    for (const name of EMOTION_NAMES) expect(manager.value(name)).toBe(0);
  });

  it("treats unknown keys and neutral as neutral", () => {
    const { rig, manager } = motionRig({ expressions: EMOTION_NAMES });
    rig.setExpression("happy", 0);
    rig.update(0);
    expect(manager.value("happy")).toBe(1);
    rig.setExpression("excited", 0);
    rig.update(0);
    for (const name of EMOTION_NAMES) expect(manager.value(name)).toBe(0);
    expect(rig.getExpressionPreset()).toBeNull();
    expect(rig.getDiagnostics().expression).toBe("neutral");
  });

  it("lets a manifest expression_map override win", () => {
    const { rig, manager } = motionRig({
      expressions: [...EMOTION_NAMES, "joy"],
      expressionMap: { happy: "joy" },
    });
    rig.setExpression("happy", 0);
    rig.update(0);
    expect(manager.value("joy")).toBe(1);
    expect(manager.value("happy")).toBe(0);

    const mappedKey = motionRig({
      expressions: EMOTION_NAMES,
      expressionMap: { joy: "relaxed" },
    });
    mappedKey.rig.setExpression("joy", 0);
    mappedKey.rig.update(0);
    expect(mappedKey.manager.value("relaxed")).toBe(1);
  });

  it("maps the engine's core expression names through VRM_EMOTION_ALIASES", () => {
    const cases: Array<[string, string]> = [
      ["joy", "happy"],
      ["sadness", "sad"],
      ["trust", "relaxed"],
      ["disgust", "angry"],
      ["fear", "surprised"],
      ["anger", "angry"],
      ["surprise", "surprised"],
    ];
    for (const [engineName, preset] of cases) {
      expect(VRM_EMOTION_ALIASES[engineName]).toBe(preset);
      const { rig, manager } = motionRig({ expressions: EMOTION_NAMES });
      rig.setExpression(engineName, 0);
      rig.update(0);
      expect(rig.getExpressionPreset(), `${engineName} -> ${preset}`).toBe(preset);
      expect(manager.value(preset), `${engineName} -> ${preset}`).toBe(1);
      for (const other of EMOTION_NAMES) {
        if (other !== preset) expect(manager.value(other)).toBe(0);
      }
    }
  });

  it("maps anticipation and neutral to no preset", () => {
    expect(VRM_EMOTION_ALIASES.anticipation).toBeNull();
    expect(VRM_EMOTION_ALIASES.neutral).toBeNull();
    for (const key of ["anticipation", "neutral"]) {
      const { rig, manager } = motionRig({ expressions: EMOTION_NAMES });
      rig.setExpression("happy", 0);
      rig.update(0);
      expect(manager.value("happy")).toBe(1);
      rig.setExpression(key, 0);
      rig.update(0);
      for (const name of EMOTION_NAMES) expect(manager.value(name), `${key} / ${name}`).toBe(0);
      expect(rig.getExpressionPreset()).toBeNull();
    }
  });

  it("lets an expression_map entry for joy win over the alias", () => {
    const { rig, manager } = motionRig({
      expressions: EMOTION_NAMES,
      expressionMap: { joy: "sad" },
    });
    rig.setExpression("joy", 0);
    rig.update(0);
    expect(manager.value("sad")).toBe(1);
    expect(manager.value("happy")).toBe(0);
    expect(rig.getExpressionPreset()).toBe("sad");
  });

  it("an alias whose target the model lacks goes to no preset", () => {
    const { rig, manager } = motionRig({ expressions: ["sad", "angry"] });
    rig.setExpression("joy", 0);
    rig.update(0);
    expect(rig.getExpressionPreset()).toBeNull();
    expect(manager.value("sad")).toBe(0);
    expect(manager.value("angry")).toBe(0);
  });

  it("writes only emotion presets and never viseme or look presets", () => {
    const { rig, manager } = motionRig({ expressions: VRM1_STANDARD_EXPRESSIONS });
    rig.setExpression("happy", 0);
    rig.setSpeaking("aa", 1);
    manager.clearWrites();
    rig.update(16);
    const written = manager.writtenNames();
    expect(written).toContain("happy");
    for (const name of written) {
      expect(
        [...EMOTION_NAMES, "blink"].includes(name),
        `unexpected expression write ${name}`,
      ).toBe(true);
    }
    // A viseme key is not an emotion key and resolves to neutral.
    manager.clearWrites();
    rig.setExpression("aa", 0);
    rig.update(16);
    expect(manager.writesFor("aa")).toEqual([]);
  });
});

describe("VRM viseme channel", () => {
  it("maps canonical vowels and consonants through the core toVrm1Preset table", () => {
    for (const viseme of CANONICAL_VISEMES.filter((name) => name !== "sil")) {
      const { rig, manager } = motionRig({ expressions: VRM1_STANDARD_EXPRESSIONS });
      rig.update(400);
      rig.setSpeaking(viseme as Viseme, 1);
      const preset = toVrm1Preset(viseme as Viseme);
      expect(manager.value(preset), `${viseme} -> ${preset}`).toBe(1);
    }
  });

  it("sil at amplitude 1 closes every viseme weight", () => {
    const { rig, manager } = motionRig({ expressions: VRM1_STANDARD_EXPRESSIONS });
    rig.update(400);
    rig.setSpeaking("aa", 1);
    expect(manager.value("aa")).toBe(1);
    rig.update(400);
    rig.setSpeaking("sil", 1);
    for (const preset of ["aa", "ih", "ou", "ee", "oh"]) {
      expect(manager.value(preset), preset).toBe(0);
    }
    expect(rig.getMouthWeight()).toBe(0);
  });

  it("sil with a viseme_map entry drives that expression", () => {
    const mapped = motionRig({
      expressions: [...VRM1_STANDARD_EXPRESSIONS, "mute"],
      visemeMap: { sil: "mute" },
    });
    mapped.rig.update(400);
    mapped.rig.setSpeaking("sil", 1);
    expect(mapped.manager.value("mute")).toBe(1);
    expect(mapped.manager.value("aa")).toBe(0);
  });

  it("lets a manifest viseme_map override win and falls back when missing", () => {
    const mapped = motionRig({
      expressions: [...VRM1_STANDARD_EXPRESSIONS, "custom"],
      visemeMap: { E: "custom" },
    });
    mapped.rig.update(400);
    mapped.rig.setSpeaking("E", 1);
    expect(mapped.manager.value("custom")).toBe(1);
    expect(mapped.manager.value("ee")).toBe(0);

    const missing = motionRig({
      expressions: VRM1_STANDARD_EXPRESSIONS,
      visemeMap: { E: "does_not_exist" },
    });
    missing.rig.update(400);
    missing.rig.setSpeaking("E", 1);
    expect(missing.manager.value("ee")).toBe(1);
    expect(missing.manager.writesFor("does_not_exist")).toEqual([]);
  });

  it("null closes every viseme weight", () => {
    const { rig, manager } = motionRig({ expressions: VRM1_STANDARD_EXPRESSIONS });
    rig.update(400);
    rig.setSpeaking("aa", 1);
    expect(manager.value("aa")).toBe(1);
    for (let step = 0; step < 10; step += 1) {
      rig.update(120);
      rig.setSpeaking(null, 0);
    }
    expect(manager.value("aa")).toBe(0);
    for (const preset of ["aa", "ih", "ou", "ee", "oh"]) {
      expect(manager.value(preset)).toBe(0);
    }
  });

  it("smooths with ~40 ms attack and ~120 ms release", () => {
    const { rig, manager } = motionRig({ expressions: VRM1_STANDARD_EXPRESSIONS });
    rig.update(40);
    rig.setSpeaking("aa", 1);
    expect(manager.value("aa")).toBeGreaterThan(0.9);
    expect(manager.value("aa")).toBeLessThanOrEqual(1);

    rig.update(120);
    rig.setSpeaking(null, 0);
    expect(manager.value("aa")).toBeLessThan(0.1);
    expect(manager.value("aa")).toBeGreaterThanOrEqual(0);
  });

  it("clamps amplitude and writes only viseme presets", () => {
    const { rig, manager } = motionRig({ expressions: VRM1_STANDARD_EXPRESSIONS });
    rig.update(400);
    manager.clearWrites();
    rig.setSpeaking("aa", 5);
    expect(manager.value("aa")).toBe(1);
    rig.setSpeaking("aa", -2);
    expect(manager.value("aa")).toBe(0);
    expect(manager.writtenNames()).toEqual(["aa", "ih", "ou", "ee", "oh"]);
  });
});

describe("VRM mouth wins and channel order", () => {
  it("scales the applied emotion weight by (1 - 0.5 x mouthWeight)", () => {
    const { rig, manager } = motionRig({ expressions: ["happy", "aa"] });
    rig.setExpression("happy", 0);
    rig.update(16);
    expect(manager.value("happy")).toBe(1);

    rig.update(400);
    rig.setSpeaking("aa", 1);
    expect(rig.getMouthWeight()).toBe(1);
    manager.clearWrites();
    rig.update(16);
    expect(manager.value("happy")).toBeCloseTo(0.5, 5);

    // Closing the mouth lets the emotion weight recover.
    rig.update(400);
    rig.setSpeaking(null, 0);
    expect(rig.getMouthWeight()).toBe(0);
    manager.clearWrites();
    rig.update(16);
    expect(manager.value("happy")).toBeCloseTo(1, 5);
  });

  it("update writes no viseme preset and setSpeaking writes no emotion preset", () => {
    const { rig, manager } = motionRig({ expressions: VRM1_STANDARD_EXPRESSIONS });
    const guard = createMouthWriteGuard();
    rig.setExpression("happy", 0);
    rig.setSpeaking("aa", 1);

    guard.beginFrame();
    manager.clearWrites();
    rig.update(16);
    guard.poseWritten();
    for (const preset of ["aa", "ih", "ou", "ee", "oh"]) {
      expect(manager.writesFor(preset)).toEqual([]);
    }

    manager.clearWrites();
    rig.setSpeaking("aa", 1);
    guard.visemeWritten();
    for (const name of [...EMOTION_NAMES, "blink"]) {
      expect(manager.writesFor(name)).toEqual([]);
    }
    expect(guard.isOrdered()).toBe(true);
  });

  it("a model without humanoid and expression manager is a no-op", () => {
    const rig = new VrmMotionRig(fakeMotionVrm({}));
    expect(() => {
      rig.update(1000);
      rig.setExpression("happy", 0);
      rig.setSpeaking("aa", 1);
      rig.setSpeaking(null, 0);
    }).not.toThrow();
    expect(rig.getDiagnostics()).toEqual({
      restPose: false,
      expression: "neutral",
      blink: false,
    });
    expect(rig.getMouthWeight()).toBe(0);
    expect(rig.getBlinkWeight()).toBe(0);
  });
});
