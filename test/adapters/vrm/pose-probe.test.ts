/**
 * The pose probe (0.14.0, 7-5): the additive head and hips rotations of the
 * emulator run. Fakes only: no GL, no three.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppearanceManifest, StageMountTarget } from "../../../src/adapter.js";
import { resetAdapterRegistry } from "../../../src/adapter.js";
import {
  POSE_PROBE_LIMITS,
  STAGE_EVENT_TYPES,
  STAGE_LOCAL_EVENT_TYPE,
  parseSetPoseProbePayload,
  type SetPoseProbeEvent,
  type SetPoseProbePayload,
} from "../../../src/events.js";
import { createInitialState, reduce } from "../../../src/reducer.js";
import { createStage, type Stage } from "../../../src/stage.js";
import { registerVrmAdapter, VrmAdapter, type VrmAdapterOptions } from "../../../src/adapters/vrm/adapter.js";
import {
  POSE_PROBE_TIME_CONSTANT_MS,
  VrmMotionRig,
  type VrmMotionOptions,
} from "../../../src/adapters/vrm/motion.js";
import {
  FakeHumanoid,
  FakeModelLoader,
  FakeNode,
  FakeSpringBoneManager,
  fakeMotionVrm,
  fakeSpringVrm,
  fakeViewportFactory,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

const TARGET = {} as StageMountTarget;
const STATE = createInitialState({ entityId: "entity-1" });

function asManifest(value: unknown): AppearanceManifest {
  return value as AppearanceManifest;
}

interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

function quat(node: { quaternion?: { x?: number; y?: number; z?: number; w?: number } } | null): Quat {
  if (!node) throw new Error("missing fake bone node");
  return {
    x: node.quaternion?.x ?? 0,
    y: node.quaternion?.y ?? 0,
    z: node.quaternion?.z ?? 0,
    w: node.quaternion?.w ?? 1,
  };
}

function multiply(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

function conjugate(q: Quat): Quat {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

function angleDeg(q: Quat): number {
  const w = Math.min(1, Math.max(-1, Math.abs(q.w)));
  return (2 * Math.acos(w) * 180) / Math.PI;
}

const IDLE_BONES = [
  "head",
  "hips",
  "upperChest",
  "spine",
  "leftShoulder",
  "rightShoulder",
  "leftUpperArm",
  "rightUpperArm",
  "leftLowerArm",
  "rightLowerArm",
];

function motionRig(options: { bones?: string[]; idle?: boolean; root?: FakeNode | null } = {}) {
  const humanoid = new FakeHumanoid(options.bones ?? IDLE_BONES);
  const motion: VrmMotionOptions = { idle: options.idle, root: options.root ?? null };
  const rig = new VrmMotionRig(fakeMotionVrm({ humanoid }), motion);
  return { rig, humanoid };
}

function makeAdapter(overrides: VrmAdapterOptions = {}) {
  const loader = new FakeModelLoader();
  const log = vi.fn();
  const { viewport, factory } = fakeViewportFactory();
  const adapter = new VrmAdapter(
    { transitionMs: 300, now: () => 0 },
    { loadModel: loader.load, createViewport: factory, log, ...overrides },
  );
  return { adapter, loader, log, viewport };
}

function simpleLook(id: string) {
  return resolvedLook({
    id,
    manifest: {},
    assets: [modelAsset(`${id}-model`, `/api/avatar/assets/${id}-model`)],
  });
}

function humanoidModel(bones: string[]) {
  return {
    root: new FakeNode("LookRoot"),
    humanoid: new FakeHumanoid(bones),
    manager: new FakeSpringBoneManager(),
  };
}

describe("pose probe payload (0.14.0)", () => {
  it("is registered as a stage event and clamps head ±60 and hips ±45", () => {
    expect(STAGE_EVENT_TYPES).toContain("setPoseProbe");
    expect(POSE_PROBE_LIMITS).toEqual({ head: 60, hips: 45 });
    expect(parseSetPoseProbePayload({})).toEqual({});
    expect(
      parseSetPoseProbePayload({
        headYaw: 90,
        headPitch: -90,
        headRoll: 75,
        hipsYaw: 100,
      }),
    ).toEqual({ headYaw: 60, headPitch: -60, headRoll: 60, hipsYaw: 45 });
    expect(
      parseSetPoseProbePayload({
        headYaw: 30,
        headPitch: null,
        headRoll: undefined,
        hipsYaw: -100,
      }),
    ).toEqual({ headYaw: 30, headPitch: 0, hipsYaw: -45 });
  });

  it("ignores non-number fields with issues and rejects a non-object payload", () => {
    const issues: Array<{ path: string; message: string }> = [];
    expect(
      parseSetPoseProbePayload(
        { headYaw: "10", headPitch: 25, headRoll: true, hipsYaw: Number.NaN },
        issues,
      ),
    ).toEqual({ headPitch: 25 });
    expect(issues.map((issue) => issue.path)).toEqual(["headYaw", "headRoll", "hipsYaw"]);
    expect(parseSetPoseProbePayload(null)).toBeNull();
    expect(parseSetPoseProbePayload([])).toBeNull();
    expect(parseSetPoseProbePayload("nope")).toBeNull();
  });

  it("reports an invalid field once as an invalid_pose_probe warning and a malformed payload as unhandled_event", () => {
    const invalid: SetPoseProbeEvent = {
      type: STAGE_LOCAL_EVENT_TYPE.SET_POSE_PROBE,
      payload: { headYaw: "10" as never, headPitch: 20 },
      t: 5,
    };
    const once = reduce(createInitialState({ entityId: "entity-1" }), invalid);
    expect(once.warnings).toEqual([
      {
        code: "invalid_pose_probe",
        detail: "headYaw: expected a number; dropped",
        at: 5,
      },
    ]);
    expect(reduce(once, invalid).warnings).toHaveLength(1);
    expect(once.lastEventAt).toBe(5);

    const malformed = reduce(createInitialState({ entityId: "entity-1" }), {
      type: STAGE_LOCAL_EVENT_TYPE.SET_POSE_PROBE,
      payload: "bad" as never,
      t: 6,
    });
    expect(malformed.warnings).toEqual([
      { code: "unhandled_event", detail: "setPoseProbe without a valid payload", at: 6 },
    ]);
  });
});

describe("VrmMotionRig — pose probe (0.14.0)", () => {
  it("is zero unless set: an unset probe leaves the rest + idle pose unchanged", () => {
    const plain = motionRig();
    const probed = motionRig();
    for (let step = 0; step < 20; step += 1) {
      plain.rig.update(16);
      probed.rig.update(16);
    }
    for (const bone of IDLE_BONES) {
      expect(quat(probed.humanoid.bone(bone))).toEqual(quat(plain.humanoid.bone(bone)));
    }
    expect(probed.rig.getPoseProbe()).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });
  });

  it("adds yaw/pitch/roll on the normalized head and yaw on hips after the idle", () => {
    const cases: Array<{
      field: "headYaw" | "headPitch" | "headRoll" | "hipsYaw";
      bone: "head" | "hips";
      axis: "x" | "y" | "z";
      degrees: number;
    }> = [
      { field: "headYaw", bone: "head", axis: "y", degrees: 35 },
      { field: "headPitch", bone: "head", axis: "x", degrees: 20 },
      { field: "headRoll", bone: "head", axis: "z", degrees: -15 },
      { field: "hipsYaw", bone: "hips", axis: "y", degrees: 20 },
    ];
    for (const entry of cases) {
      const plain = motionRig();
      const probed = motionRig();
      const action: SetPoseProbePayload = {};
      action[entry.field] = entry.degrees;
      probed.rig.setPoseProbe(action);
      for (let step = 0; step < 200; step += 1) {
        plain.rig.update(16);
        probed.rig.update(16);
      }
      const base = quat(plain.humanoid.bone(entry.bone));
      const final = quat(probed.humanoid.bone(entry.bone));
      // final = (rest × idle) × probe, so base⁻¹ × final = probe.
      const delta = multiply(conjugate(base), final);
      expect(angleDeg(delta), entry.field).toBeCloseTo(Math.abs(entry.degrees), 3);
      const sign = Math.sign(entry.degrees);
      const half = (Math.abs(entry.degrees) * Math.PI) / 360;
      expect(delta[entry.axis] * sign, `${entry.field} axis`).toBeCloseTo(
        Math.sin(half),
        3,
      );
      for (const other of ["x", "y", "z"] as const) {
        if (other === entry.axis) continue;
        expect(Math.abs(delta[other]), `${entry.field} ${other}`).toBeLessThan(1e-3);
      }
      // The other probe bone is untouched by this field.
      const otherBone = entry.bone === "head" ? "hips" : "head";
      expect(quat(probed.humanoid.bone(otherBone))).toEqual(
        quat(plain.humanoid.bone(otherBone)),
      );
    }
  });

  it("approaches the target with a 120 ms time constant, frame-rate independent", () => {
    expect(POSE_PROBE_TIME_CONSTANT_MS).toBe(120);
    const target = 60;
    const expectedAt120 = target * (1 - Math.exp(-1));

    const single = motionRig({ bones: ["head", "hips"], idle: false });
    single.rig.setPoseProbe({ headYaw: target });
    single.rig.update(120);
    expect(single.rig.getPoseProbe().headYaw).toBeCloseTo(expectedAt120, 6);

    // The same elapsed time in four 30 ms frames lands at the same angle.
    const stepped = motionRig({ bones: ["head", "hips"], idle: false });
    stepped.rig.setPoseProbe({ headYaw: target });
    for (let i = 0; i < 4; i += 1) stepped.rig.update(30);
    expect(stepped.rig.getPoseProbe().headYaw).toBeCloseTo(expectedAt120, 6);
    expect(quat(stepped.humanoid.bone("head")).y).toBeCloseTo(
      quat(single.humanoid.bone("head")).y,
      6,
    );

    // It converges to the target over several time constants.
    for (let i = 0; i < 100; i += 1) single.rig.update(16);
    expect(single.rig.getPoseProbe().headYaw).toBeCloseTo(target, 4);
    expect(single.rig.getDiagnostics().poseProbe.headYaw).toBeCloseTo(target, 4);

    // A step back to 0 is smooth, while an empty action zeroes at once.
    single.rig.setPoseProbe({ headYaw: 0 });
    single.rig.update(120);
    expect(single.rig.getPoseProbe().headYaw).toBeCloseTo(target * Math.exp(-1), 4);
    single.rig.setPoseProbe({});
    expect(single.rig.getPoseProbe()).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });
    single.rig.update(16);
    expect(single.rig.getPoseProbe().headYaw).toBe(0);
  });

  it("clamps direct rig values and tolerates a model without head or hips", () => {
    const { rig } = motionRig({ bones: ["head"] });
    rig.setPoseProbe({ headYaw: 100, headPitch: -100, headRoll: 100, hipsYaw: 100 });
    rig.update(0);
    const empty = motionRig({ bones: [] });
    expect(() => {
      empty.rig.setPoseProbe({ headYaw: 35, hipsYaw: 20 });
      empty.rig.update(120);
    }).not.toThrow();
    rig.update(2_000);
    expect(rig.getPoseProbe()).toEqual({
      headYaw: 60,
      headPitch: -60,
      headRoll: 60,
      hipsYaw: 45,
    });
  });
});

describe("VrmAdapter — pose probe lifecycle and reports (0.14.0)", () => {
  it("does not reset the springs on its account and reports the applied probe in diagnostics", async () => {
    const { adapter, loader, log } = makeAdapter();
    const model = humanoidModel(["head", "hips"]);
    loader.add("/api/avatar/assets/look-a-model", {
      root: model.root,
      vrm: fakeSpringVrm({ manager: model.manager, root: model.root, humanoid: model.humanoid }),
    });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-a") })),
    );
    await adapter.mount(TARGET, STATE);
    expect(model.manager.resets).toBe(1);
    model.manager.updates.length = 0;

    adapter.setPoseProbe({ headYaw: 35, headPitch: 10, headRoll: 5, hipsYaw: 20 });
    for (let step = 0; step < 120; step += 1) adapter.update(STATE, 16);
    expect(model.manager.resets).toBe(1);
    expect(model.manager.updates.length).toBe(120);
    expect(adapter.getDiagnostics().poseProbe.headYaw).toBeCloseTo(35, 2);
    expect(adapter.getDiagnostics().poseProbe.hipsYaw).toBeCloseTo(20, 2);
    expect(adapter.getDiagnostics().motion.poseProbe).toEqual(
      adapter.getDiagnostics().poseProbe,
    );
    expect(quat(model.humanoid.bone("head")).y).not.toBe(0);
    expect(quat(model.humanoid.bone("hips")).y).not.toBe(0);

    // Clearing at once resets nothing.
    adapter.setPoseProbe({});
    expect(adapter.getDiagnostics().poseProbe).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });
    adapter.update(STATE, 16);
    expect(model.manager.resets).toBe(1);

    // A non-number field is dropped with one warning; valid siblings apply.
    adapter.setPoseProbe({ headYaw: "10" as never, hipsYaw: 15 });
    adapter.setPoseProbe({ headYaw: "10" as never, hipsYaw: 15 });
    expect(adapter.getDiagnostics().warnings.filter((w) => w.includes("pose probe"))).toHaveLength(1);
    adapter.update(STATE, 2_000);
    expect(adapter.getDiagnostics().poseProbe.hipsYaw).toBeCloseTo(15, 4);
    expect(adapter.getDiagnostics().poseProbe.headYaw).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("clears the probe on a look change: the new session starts at zero", async () => {
    const { adapter, loader } = makeAdapter();
    const lookA = humanoidModel(["head", "hips"]);
    const lookB = humanoidModel(["head", "hips"]);
    loader.add("/api/avatar/assets/look-a-model", {
      root: lookA.root,
      vrm: fakeSpringVrm({ manager: lookA.manager, root: lookA.root, humanoid: lookA.humanoid }),
    });
    loader.add("/api/avatar/assets/look-b-model", {
      root: lookB.root,
      vrm: fakeSpringVrm({ manager: lookB.manager, root: lookB.root, humanoid: lookB.humanoid }),
    });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-a") })),
    );
    await adapter.mount(TARGET, STATE);
    adapter.setPoseProbe({ headYaw: 35 });
    for (let step = 0; step < 100; step += 1) adapter.update(STATE, 16);
    expect(adapter.getDiagnostics().poseProbe.headYaw).toBeCloseTo(35, 2);

    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-b") })),
    );
    expect(adapter.getDiagnostics().poseProbe).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });
    for (let step = 0; step < 20; step += 1) adapter.update(STATE, 16);
    const base = motionRig({ bones: ["head", "hips"] });
    base.rig.update(16 * 20);
    expect(quat(lookB.humanoid.bone("head")).y).toBeCloseTo(
      quat(base.humanoid.bone("head")).y,
      6,
    );
    expect(lookA.manager.resets).toBe(1);
    expect(lookB.manager.resets).toBe(0);
  });
});

describe("stage pose probe action and snapshot (0.14.0)", () => {
  let stage: Stage | null = null;

  beforeEach(() => {
    resetAdapterRegistry();
    registerVrmAdapter();
  });

  it("dispatches the validated action, mirrors the applied probe into the snapshot and clears on a look change", async () => {
    const loader = new FakeModelLoader();
    const lookA = humanoidModel(["head", "hips"]);
    const lookB = humanoidModel(["head", "hips"]);
    loader.add("/api/avatar/assets/look-a-model", {
      root: lookA.root,
      vrm: fakeSpringVrm({ manager: lookA.manager, root: lookA.root, humanoid: lookA.humanoid }),
    });
    loader.add("/api/avatar/assets/look-b-model", {
      root: lookB.root,
      vrm: fakeSpringVrm({ manager: lookB.manager, root: lookB.root, humanoid: lookB.humanoid }),
    });
    let clock = 0;
    stage = await createStage({
      manifest: lookDocument({ look: simpleLook("look-a") }) as never,
      transitionMs: 300,
      now: () => clock,
      adapterOptions: {
        loadModel: loader.load,
        createViewport: () => null,
        log: () => {},
      },
    });
    expect(stage.snapshot().poseProbe).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });

    stage.setPoseProbe({ headYaw: 35, hipsYaw: 90 });
    stage.tick(0);
    clock = 120;
    stage.tick(120);
    expect(stage.snapshot().poseProbe.headYaw).toBeCloseTo(35 * (1 - Math.exp(-1)), 5);
    expect(stage.snapshot().poseProbe.hipsYaw).toBeCloseTo(45 * (1 - Math.exp(-1)), 5);
    const adapter = stage.adapter as VrmAdapter;
    expect(adapter.getPoseProbe()).toEqual(stage.snapshot().poseProbe);
    expect(adapter.getDiagnostics().poseProbe).toEqual(stage.snapshot().poseProbe);

    // Invalid field: warning once, the rest applies.
    stage.setPoseProbe({ headPitch: "bad" as never, headRoll: 10 });
    stage.tick(140);
    stage.setPoseProbe({ headPitch: "bad" as never, headRoll: 10 });
    stage.tick(160);
    expect(
      stage.snapshot().warnings.filter((warning) => warning.code === "invalid_pose_probe"),
    ).toHaveLength(1);

    // Empty action zeroes the snapshot at once.
    stage.setPoseProbe({});
    stage.tick(180);
    expect(stage.snapshot().poseProbe).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });

    // A look change clears the probe on the new session.
    stage.setPoseProbe({ headYaw: 35 });
    clock = 400;
    stage.tick(400);
    expect(stage.snapshot().poseProbe.headYaw).toBeGreaterThan(0);
    await stage.loadAppearance(
      lookDocument({ look: simpleLook("look-b") }) as never,
    );
    expect(stage.snapshot().poseProbe).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });
    clock = 416;
    stage.tick(416);
    expect(stage.snapshot().poseProbe).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });
    expect((stage.adapter as VrmAdapter).getDiagnostics().poseProbe).toEqual({
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    });
    stage.destroy();
    stage = null;
  });
});
