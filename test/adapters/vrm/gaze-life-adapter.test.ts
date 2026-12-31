/**
 * The VRM adapter and stage with the 0.15.0 reports (7-4e): the behaviour
 * block read from raw manifest json with its issues, the gaze and life
 * reports in the snapshot, wire and diagnostics, the camera accessor and the
 * look-at written before `vrm.update`, without resetting the springs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppearanceManifest, StageMountTarget } from "../../../src/adapter.js";
import { resetAdapterRegistry } from "../../../src/adapter.js";
import { toWireState } from "../../../src/bridge.js";
import { createInitialState, type AvatarStageState } from "../../../src/reducer.js";
import { createStage, type Stage } from "../../../src/stage.js";
import {
  VrmAdapter,
  registerVrmAdapter,
  type VrmAdapterOptions,
} from "../../../src/adapters/vrm/adapter.js";
import type { VrmLookAtLike, VrmLike } from "../../../src/adapters/vrm/runtime.js";
import {
  FakeHumanoid,
  FakeModelLoader,
  FakeNode,
  FakeSpringBoneManager,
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

function lookWithBehaviour(
  id: string,
  behaviour: unknown,
  options: { rootAlias?: boolean } = {},
) {
  const url = `/api/avatar/assets/${id}-model`;
  const look = resolvedLook({
    id,
    manifest: options.rootAlias ? {} : { behaviour },
    assets: [modelAsset(`${id}-model`, url)],
  });
  if (options.rootAlias) (look as Record<string, unknown>).behavior = behaviour;
  return { url, look };
}

function humanoidModel(
  bones: string[],
  options: { lookAt?: VrmLookAtLike | null; worldHead?: boolean } = {},
) {
  const root = new FakeNode("LookRoot");
  const humanoid = new FakeHumanoid(bones);
  const head = humanoid.bone("head");
  if (head && options.worldHead) {
    head.getWorldPosition = (target) => {
      const point = target as { x?: number; y?: number; z?: number };
      point.x = 0;
      point.y = 1.5;
      point.z = 0;
      return target;
    };
    head.getWorldQuaternion = (target) => {
      const q = target as { x?: number; y?: number; z?: number; w?: number };
      q.x = 0;
      q.y = 0;
      q.z = 0;
      q.w = 1;
      return target;
    };
  }
  return { root, humanoid };
}

describe("VrmAdapter — behaviour block, reports and issues (0.15.0)", () => {
  it("reads the block from the manifest, reports its issues, and exposes the gaze/life reports", async () => {
    const { adapter, loader, log } = makeAdapter();
    const { url, look } = lookWithBehaviour("look-bh", {
      gaze: { mode: "life", headShare: 0.6, bogus: 1 },
      life: { idle: "sine" },
      states: { speaking: { glance: "fast" } },
    });
    const model = humanoidModel(["neck", "head", "upperChest", "hips"]);
    loader.add(url, { root: model.root, vrm: { humanoid: model.humanoid } });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));

    const issues = adapter.getDiagnostics().issues;
    expect(issues.some((issue) => issue.code === "unknown_field" && issue.path === "behaviour.gaze.bogus")).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.code === "malformed_behaviour" &&
          issue.path === "behaviour.states.speaking.glance",
      ),
    ).toBe(true);
    expect(
      log.mock.calls.some(
        ([message]) =>
          String(message).includes("unknown_field") && String(message).includes("bogus"),
      ),
    ).toBe(true);

    // Before any frame the reports are the initial values.
    expect(adapter.getLife()).toEqual({ idle: "sine" });
    expect(adapter.getGaze()).toEqual({ kind: "none", yaw: 0, pitch: 0, headShare: 0.6 });
    expect(adapter.getDiagnostics().motion.life).toEqual({ idle: "sine" });
    expect(adapter.getDiagnostics().motion.gaze.headShare).toBe(0.6);
    expect(adapter.getDiagnostics().motion.state).toEqual({
      listening: false,
      thinking: false,
      speaking: false,
    });

    await adapter.mount(TARGET, STATE);
    adapter.update(STATE, 16);
    const gaze = adapter.getGaze();
    expect(gaze.kind).toBe("user");
    expect(gaze.headShare).toBe(0.6);
    expect(adapter.getDiagnostics().motion.gaze).toMatchObject(gaze);
    expect(adapter.getDiagnostics().motion.gaze.camera).toBe("unavailable");
    expect(adapter.getDiagnostics().motion.life).toEqual({ idle: "sine" });
    adapter.destroy();
  });

  it("accepts the US spelling behavior at the root and defaults to the life idle", async () => {
    const { adapter, loader } = makeAdapter();
    const { url, look } = lookWithBehaviour(
      "look-us",
      { gaze: { mode: "none" } },
      { rootAlias: true },
    );
    const model = humanoidModel(["neck", "head"]);
    loader.add(url, { root: model.root, vrm: { humanoid: model.humanoid } });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    expect(adapter.getLife()).toEqual({ idle: "life" });
    await adapter.mount(TARGET, STATE);
    adapter.update(STATE, 16);
    expect(adapter.getGaze()).toMatchObject({ kind: "none", yaw: 0, pitch: 0, headShare: 0.3 });
    expect(adapter.getDiagnostics().issues.some((issue) => issue.code === "unknown_field")).toBe(false);
    adapter.destroy();
  });

  it("reports the default gaze/life/motion fields before a model is loaded", () => {
    const { adapter } = makeAdapter();
    expect(adapter.getGaze()).toEqual({ kind: "none", yaw: 0, pitch: 0, headShare: 0 });
    expect(adapter.getLife()).toEqual({ idle: "none" });
    expect(adapter.getDiagnostics().motion).toEqual({
      restPose: false,
      expression: "neutral",
      blink: false,
      poseProbe: { headYaw: 0, headPitch: 0, headRoll: 0, hipsYaw: 0 },
      gaze: {
        kind: "none",
        yaw: 0,
        pitch: 0,
        headShare: 0,
        camera: "unavailable",
        cameraError: null,
      },
      life: { idle: "none" },
      state: { listening: false, thinking: false, speaking: false },
    });
    adapter.destroy();
  });

  it("tracks the listening, thinking and speaking states in diagnostics and the gaze kind", async () => {
    const { adapter, loader } = makeAdapter({
      motion: { idle: "none", seed: 11 },
    });
    const { url, look } = lookWithBehaviour("look-st", { gaze: { mode: "life" } });
    const model = humanoidModel(["neck", "head", "leftEye", "rightEye"]);
    loader.add(url, { root: model.root, vrm: { humanoid: model.humanoid } });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);

    adapter.update(STATE, 16);
    expect(adapter.getDiagnostics().motion.state).toEqual({
      listening: false,
      thinking: false,
      speaking: false,
    });
    expect(adapter.getGaze().kind).toBe("user");

    const thinking: AvatarStageState = { ...STATE, thinking: true };
    adapter.update(thinking, 16);
    expect(adapter.getDiagnostics().motion.state).toEqual({
      listening: false,
      thinking: true,
      speaking: false,
    });
    expect(adapter.getGaze().kind).toBe("thinking");
    expect(adapter.getGaze().yaw).toBeLessThan(-10);
    expect(adapter.getGaze().pitch).toBeGreaterThan(8);

    const listening: AvatarStageState = { ...STATE, listening: true };
    adapter.update(listening, 16);
    expect(adapter.getDiagnostics().motion.state).toEqual({
      listening: true,
      thinking: false,
      speaking: false,
    });

    const speaking: AvatarStageState = {
      ...STATE,
      listening: true,
      thinking: true,
      speaking: { ...STATE.speaking, active: true, until: 500 },
    };
    adapter.update(speaking, 16);
    expect(adapter.getDiagnostics().motion.state).toEqual({
      listening: true,
      thinking: true,
      speaking: true,
    });
    adapter.destroy();
  });
});

describe("VrmAdapter — look-at, camera accessor and springs (0.15.0)", () => {
  it("writes the look-at before vrm.update from the viewport camera position and never resets springs", async () => {
    const lookAt: VrmLookAtLike = { autoUpdate: true, target: {}, yaw: 0, pitch: 0 };
    const manager = new FakeSpringBoneManager();
    const webcam = vi.fn();
    const recorded: Array<{
      yaw: number | undefined;
      pitch: number | undefined;
      autoUpdate: boolean | undefined;
      target: unknown;
      order: number;
    }> = [];
    const model = humanoidModel(["neck", "head"], { worldHead: true });
    const vrm: VrmLike = {
      scene: model.root,
      humanoid: model.humanoid,
      lookAt,
      springBoneManager: manager,
      update: (deltaSeconds: number) => {
        recorded.push({
          yaw: lookAt.yaw,
          pitch: lookAt.pitch,
          autoUpdate: lookAt.autoUpdate,
          target: lookAt.target,
          order: recorded.length,
        });
        manager.update(deltaSeconds);
        webcam();
      },
    };

    const make = async (id: string, camera: [number, number, number] | null) => {
      const loader = new FakeModelLoader();
      const { viewport, factory } = fakeViewportFactory();
      viewport.cameraPosition = camera;
      const adapter = new VrmAdapter(
        { transitionMs: 300, now: () => 0 },
        {
          loadModel: loader.load,
          createViewport: factory,
          log: () => {},
          motion: { idle: "none", seed: 1234 },
        },
      );
      const { url, look } = lookWithBehaviour(id, {
        gaze: { mode: "user", headShare: 0 },
      });
      loader.add(url, { root: model.root, vrm });
      await adapter.loadAppearance(asManifest(lookDocument({ look })));
      await adapter.mount(TARGET, STATE);
      return { adapter, viewport };
    };

    const a = await make("look-a", [1, 1.5, 3]);
    expect(lookAt.autoUpdate).toBe(false);
    expect(lookAt.target).toBeNull();
    manager.updates.length = 0;
    recorded.length = 0;

    a.adapter.update(STATE, 16);
    expect(recorded).toHaveLength(1);
    const gazeA = a.adapter.getGaze();
    expect(gazeA.kind).toBe("user");
    // The rig wrote the look-at before vrm.update ran.
    expect(recorded[0]!.yaw).toBeCloseTo(-gazeA.yaw, 6);
    expect(recorded[0]!.pitch).toBeCloseTo(-gazeA.pitch, 6);
    expect(recorded[0]!.autoUpdate).toBe(false);
    expect(recorded[0]!.target).toBeNull();
    expect(manager.updates).toHaveLength(1);

    // A second adapter with no camera shows the camera direction in the gaze.
    const b = await make("look-b", null);
    b.adapter.update(STATE, 16);
    const gazeB = b.adapter.getGaze();
    expect(gazeA.yaw - gazeB.yaw).toBeCloseTo((Math.atan2(-1, 3) * 180) / Math.PI, 3);
    expect(gazeA.pitch - gazeB.pitch).toBeCloseTo(0, 3);

    // Many frames and state changes: vrm.update once per frame, springs never reset again.
    const resetsBefore = manager.resets;
    manager.updates.length = 0;
    recorded.length = 0;
    a.adapter.update({ ...STATE, listening: true }, 16);
    a.adapter.update({ ...STATE, thinking: true }, 16);
    a.adapter.update(
      { ...STATE, speaking: { ...STATE.speaking, active: true, until: 600 } },
      16,
    );
    for (let i = 0; i < 30; i += 1) a.adapter.update(STATE, 16);
    expect(manager.resets).toBe(resetsBefore);
    expect(manager.updates).toHaveLength(1 + 1 + 1 + 30);
    expect(recorded).toHaveLength(33);
    for (let i = 1; i < recorded.length; i += 1) {
      expect(recorded[i]!.order).toBeGreaterThan(recorded[i - 1]!.order);
    }

    a.viewport.dispose();
    a.adapter.destroy();
    b.adapter.destroy();
  });

  it("reports a throwing camera accessor in diagnostics instead of silently looking ahead (0.15.0 fix)", async () => {
    const { adapter, loader, log, viewport } = makeAdapter({
      motion: { idle: "none", seed: 5 },
    });
    viewport.getCameraWorldPosition = () => {
      throw new Error("camera not ready");
    };
    const { url, look } = lookWithBehaviour("look-cam-error", {
      gaze: { mode: "user", headShare: 0, saccade: { degrees: 0 } },
    });
    const model = humanoidModel(["neck", "head", "leftEye", "rightEye"], {
      worldHead: true,
    });
    loader.add(url, { root: model.root, vrm: { humanoid: model.humanoid } });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);
    adapter.update(STATE, 16);

    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.motion.gaze.camera).toBe("error");
    expect(diagnostics.motion.gaze.cameraError).toContain("camera not ready");
    expect(
      log.mock.calls.some(
        ([message]) =>
          String(message).includes("camera world position failed") &&
          String(message).includes("camera not ready"),
      ),
    ).toBe(true);
    // The snapshot/wire gaze report stays the four-field shape and carries
    // only the module's small jitter (no camera direction).
    const gaze = adapter.getGaze();
    expect(Object.keys(gaze).sort()).toEqual(["headShare", "kind", "pitch", "yaw"]);
    expect(Math.abs(gaze.yaw)).toBeLessThan(1);
    expect(Math.abs(gaze.pitch)).toBeLessThan(1);
    adapter.destroy();
  });

  it("falls back to the eye bones when the model has no look-at", async () => {
    const { adapter, loader, viewport } = makeAdapter({
      motion: { idle: "none", seed: 21 },
    });
    viewport.cameraPosition = [10, 1.5, 0.1];
    const { url, look } = lookWithBehaviour("look-eyes", {
      gaze: { mode: "user", headShare: 0 },
    });
    const model = humanoidModel(["neck", "head", "leftEye", "rightEye"], {
      worldHead: true,
    });
    const gaze = adapter.getGaze();
    expect(gaze.kind).toBe("none");
    loader.add(url, { root: model.root, vrm: { humanoid: model.humanoid } });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);
    adapter.update(STATE, 16);
    const report = adapter.getGaze();
    expect(report.kind).toBe("user");
    // The eye bones clamp at 30° yaw / 15° pitch.
    expect(report.yaw).toBe(-30);
    expect(Math.abs(report.pitch)).toBeLessThanOrEqual(15);
    expect(adapter.getDiagnostics().motion.gaze).toMatchObject(report);
    expect(adapter.getDiagnostics().motion.gaze.camera).toBe("applied");
    const left = model.humanoid.bone("leftEye")!;
    const right = model.humanoid.bone("rightEye")!;
    const DEG = Math.PI / 180;
    const yHalf = (-report.yaw * DEG) / 2;
    const pHalf = (-report.pitch * DEG) / 2;
    // Y(-yaw) · X(-pitch) per the internal axis convention.
    expect(left.quaternion.y).toBeCloseTo(Math.sin(yHalf) * Math.cos(pHalf), 5);
    expect(left.quaternion.x).toBeCloseTo(Math.cos(yHalf) * Math.sin(pHalf), 5);
    expect(left.quaternion.z).toBeCloseTo(-Math.sin(yHalf) * Math.sin(pHalf), 5);
    expect(left.quaternion.w).toBeCloseTo(Math.cos(yHalf) * Math.cos(pHalf), 5);
    for (const key of ["x", "y", "z", "w"] as const) {
      expect(left.quaternion[key]).toBeCloseTo(right.quaternion[key], 9);
    }
    adapter.destroy();
  });
});

describe("stage snapshot and wire with gaze and life (0.15.0)", () => {
  let stage: Stage | null = null;

  beforeEach(() => {
    resetAdapterRegistry();
    registerVrmAdapter();
  });

  afterEach(() => {
    stage?.destroy();
    stage = null;
    resetAdapterRegistry();
  });

  it("mirrors gaze and life into the snapshot and the wire state", async () => {
    const loader = new FakeModelLoader();
    const model = humanoidModel(["neck", "head", "upperChest", "hips"]);
    const url = "/api/avatar/assets/look-gaze-model";
    loader.add(url, { root: model.root, vrm: { humanoid: model.humanoid } });
    const look = resolvedLook({
      id: "look-gaze",
      manifest: {
        behaviour: {
          gaze: { mode: "life", headShare: 0.4 },
          life: { idle: "sine" },
        },
      },
      assets: [modelAsset("look-gaze-model", url)],
    });
    let clock = 0;
    stage = await createStage({
      manifest: lookDocument({ look }) as never,
      transitionMs: 300,
      now: () => clock,
      adapterOptions: {
        loadModel: loader.load,
        createViewport: () => null,
        log: () => {},
        motion: { seed: 33 },
      },
    });

    expect(stage.snapshot().life).toEqual({ idle: "sine" });
    const adapter = stage.adapter as VrmAdapter;
    expect(stage.snapshot().gaze).toEqual(adapter.getGaze());
    expect(stage.snapshot().gaze.headShare).toBe(0.4);
    expect(adapter.getDiagnostics().motion.life).toEqual({ idle: "sine" });
    expect(adapter.getDiagnostics().motion.gaze).toMatchObject(adapter.getGaze());

    stage.tick(0);
    expect(stage.snapshot().life).toEqual({ idle: "sine" });
    expect(stage.snapshot().gaze).toEqual(adapter.getGaze());
    expect(stage.snapshot().gaze).toMatchObject({
      kind: "user",
      headShare: 0.4,
    });

    clock = 100;
    stage.tick(100);
    expect(stage.snapshot().gaze).toEqual(adapter.getGaze());
    const wire = toWireState(stage.snapshot());
    expect(wire.gaze).toEqual(stage.snapshot().gaze);
  });

  it("carries gaze in the wire projection and initial state defaults", () => {
    const initial = createInitialState({ entityId: "entity-1" });
    expect(initial.gaze).toEqual({ kind: "none", yaw: 0, pitch: 0, headShare: 0 });
    expect(initial.life).toEqual({ idle: "none" });
    const wire = toWireState({
      ...initial,
      gaze: { kind: "glance", yaw: 21.5, pitch: -3, headShare: 0.3 },
      life: { idle: "life" },
    });
    expect(wire.gaze).toEqual({ kind: "glance", yaw: 21.5, pitch: -3, headShare: 0.3 });
    expect(Object.keys(wire)).toContain("gaze");
  });
});
