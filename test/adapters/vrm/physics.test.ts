/**
 * Spring bones at the stage seam (0.13.0, 7-5 B1/B2): the clamped delta handed
 * to `vrm.update`, the resets on a stance change, a mount and the explicit
 * call, and garments following simulated body bones by identity across all of
 * the body's skeletons. Fakes only: no GL, no three.
 */

import { describe, expect, it, vi } from "vitest";

import type { AppearanceManifest, StageMountTarget } from "../../../src/adapter.js";
import { createInitialState, type AvatarStageState } from "../../../src/reducer.js";
import {
  VRM_MAX_SPRING_STEP_SECONDS,
  VrmAdapter,
  type VrmAdapterOptions,
} from "../../../src/adapters/vrm/adapter.js";
import { VrmMotionRig } from "../../../src/adapters/vrm/motion.js";
import {
  ARMATURE,
  FakeBone,
  FakeHumanoid,
  FakeModelLoader,
  FakeNode,
  FakeSkeleton,
  FakeSpringBoneManager,
  bodyDocument,
  bodyLook,
  fakeSpringVrm,
  fakeViewportFactory,
  garmentLook,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

const TARGET = {} as StageMountTarget;
const STATE = createInitialState({ entityId: "entity-1" });

function withStance(stance: string | null): AvatarStageState {
  return { ...STATE, stance };
}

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

function simpleLook(id: string) {
  return resolvedLook({
    id,
    manifest: {},
    assets: [modelAsset(`${id}-model`, `/api/avatar/assets/${id}-model`)],
  });
}

function bodyWithSkeletons(nodeNames: string[] = []) {
  const root = new FakeNode("BodyRoot");
  const first = new FakeSkeleton(ARMATURE.bones);
  const second = new FakeSkeleton(["Hair1", "Hair2"]);
  root.add(new FakeNode("Body", { skinned: true, skeleton: first }));
  root.add(new FakeNode("Hair", { skinned: true, skeleton: second }));
  for (const name of nodeNames) root.add(new FakeNode(name));
  return { root, first, second };
}

function garmentWith(boneNames: string[]) {
  const root = new FakeNode("GarmentRoot");
  const skeleton = new FakeSkeleton(boneNames);
  const mesh = new FakeNode("GarmentMesh", { skinned: true, skeleton });
  root.add(mesh);
  return { root, skeleton, mesh };
}

describe("VrmAdapter — spring bone update and clamp (0.13.0)", () => {
  it("clamps the seconds handed to vrm.update at 50 ms; the rig keeps the real delta", async () => {
    const { adapter, loader, log } = makeAdapter();
    const humanoid = new FakeHumanoid(["head"]);
    const manager = new FakeSpringBoneManager();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-p-model", {
      root,
      vrm: fakeSpringVrm({ manager, root, humanoid }),
    });

    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-p") })),
    );
    await adapter.mount(TARGET, STATE);
    manager.updates.length = 0;

    adapter.update(STATE, 16);
    expect(manager.updates).toEqual([0.016]);
    expect(VRM_MAX_SPRING_STEP_SECONDS).toBe(0.05);

    // A five-second stall reaches vrm.update as at most 50 ms.
    adapter.update(STATE, 5000);
    expect(manager.updates.at(-1)).toBe(0.05);

    // Zero and negative deltas stay zero.
    adapter.update(STATE, 0);
    expect(manager.updates.at(-1)).toBe(0);
    adapter.update(STATE, -25);
    expect(manager.updates.at(-1)).toBe(0);

    // The rig saw the real deltas: its deterministic idle matches a standalone rig.
    const expectedHumanoid = new FakeHumanoid(["head"]);
    const expectedRig = new VrmMotionRig({ humanoid: expectedHumanoid });
    expectedRig.update(16);
    expectedRig.update(5000);
    expectedRig.update(0);
    expectedRig.update(-25);
    const actual = humanoid.bone("head")!.quaternion;
    const expected = expectedHumanoid.bone("head")!.quaternion;
    expect(actual.x).toBeCloseTo(expected.x, 6);
    expect(actual.y).toBeCloseTo(expected.y, 6);
    expect(actual.z).toBeCloseTo(expected.z, 6);
    expect(actual.w).toBeCloseTo(expected.w, 6);
    expect(log).not.toHaveBeenCalled();
  });

  it("a model without springs updates exactly as before and resets without effect", async () => {
    const { adapter, loader, log } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const update = vi.fn();
    loader.add("/api/avatar/assets/look-p-model", {
      root,
      vrm: { scene: root, update },
    });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-p") })),
    );
    await adapter.mount(TARGET, STATE);
    adapter.update(STATE, 16);
    expect(update).toHaveBeenCalledWith(0.016);
    expect(() => adapter.resetSpringBones()).not.toThrow();
    adapter.transition(withStance("seated"), { crossfadeMs: 0, reason: "expression" });
    adapter.update(withStance("seated"), 16);
    expect(update).toHaveBeenLastCalledWith(0.016);
    expect(log).not.toHaveBeenCalled();
  });

  it("a fake without the springBoneManager seam behaves as today", async () => {
    const { adapter, loader, log } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const update = vi.fn();
    loader.add("/api/avatar/assets/look-p-model", {
      root,
      vrm: { scene: root, update, springBoneManager: null },
    });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-p") })),
    );
    await adapter.mount(TARGET, STATE);
    adapter.resetSpringBones();
    adapter.update(STATE, 16);
    expect(update).toHaveBeenCalledWith(0.016);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("VrmAdapter — spring bone resets (0.13.0)", () => {
  async function mountedLook(options: { stance?: string } = {}) {
    const { adapter, loader, log, viewport } = makeAdapter();
    const manager = new FakeSpringBoneManager();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-p-model", {
      root,
      vrm: fakeSpringVrm({ manager, root }),
    });
    const look = resolvedLook({
      id: "look-p",
      manifest: {},
      assets: [modelAsset("m", "/api/avatar/assets/look-p-model")],
    });
    const document = lookDocument({
      look,
      stance: options.stance ?? "",
    });
    await adapter.loadAppearance(asManifest(document));
    return { adapter, loader, log, viewport, manager, root, look };
  }

  it("resets once on a stance change, not on the frames after or on an expression change", async () => {
    const { adapter, manager, log } = await mountedLook();
    await adapter.mount(TARGET, STATE);
    expect(manager.resets).toBe(1); // the mount reset

    const seated = withStance("seated");
    adapter.transition(seated, { crossfadeMs: 0, reason: "expression" });
    expect(manager.resets).toBe(2);
    // The same frame's update sees the same stance: no second reset.
    adapter.update(seated, 16);
    expect(manager.resets).toBe(2);
    adapter.update(seated, 16);
    expect(manager.resets).toBe(2);

    // An expression change keeps the stance and resets nothing.
    const joy = { ...seated, expression: { ...seated.expression, key: "joy" } };
    adapter.transition(joy, { crossfadeMs: 0, reason: "expression" });
    adapter.update(joy, 16);
    expect(manager.resets).toBe(2);

    // A stance arriving without a transition still resets once.
    const standing = withStance("standing");
    adapter.update(standing, 16);
    expect(manager.resets).toBe(3);
    adapter.update(standing, 16);
    expect(manager.resets).toBe(3);
    expect(log).not.toHaveBeenCalled();
  });

  it("starts from the document's stance without a spurious reset", async () => {
    const { adapter, manager } = await mountedLook({ stance: "seated" });
    await adapter.mount(TARGET, STATE);
    expect(manager.resets).toBe(1);
    const seated = withStance("seated");
    adapter.transition(seated, { crossfadeMs: 0, reason: "expression" });
    adapter.update(seated, 16);
    expect(manager.resets).toBe(1);
  });

  it("resets on every mount and on the explicit reset call", async () => {
    const { adapter, manager } = await mountedLook();
    expect(manager.resets).toBe(0);
    await adapter.mount(TARGET, STATE);
    expect(manager.resets).toBe(1);
    // The model shown again after it was hidden.
    await adapter.mount(TARGET, STATE);
    expect(manager.resets).toBe(2);

    adapter.resetSpringBones();
    expect(manager.resets).toBe(3);
    // A reset error is contained and warned once.
    manager.resetError = new Error("boom");
    adapter.resetSpringBones();
    expect(manager.resets).toBe(4);
    adapter.resetSpringBones();
    expect(manager.resets).toBe(5);
    expect(adapter.getDiagnostics().warnings.filter((w) => w.includes("spring reset"))).toHaveLength(1);
  });

  it("resets nothing on a form S state reuse", async () => {
    const { adapter, loader } = makeAdapter();
    const manager = new FakeSpringBoneManager();
    const root = new FakeNode("Root");
    root.add(new FakeNode("Body"));
    root.add(new FakeNode("BodyAlt"));
    loader.add("/api/avatar/assets/look-s-model", {
      root,
      vrm: fakeSpringVrm({ manager, root }),
    });
    const stateLook = resolvedLook({
      id: "look-s",
      manifest: {
        outfit_states: {
          default: { show: ["Body"], hide: ["BodyAlt"] },
          alt: { show: ["BodyAlt"], hide: ["Body"] },
        },
      },
      assets: [modelAsset("m-s", "/api/avatar/assets/look-s-model")],
    });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: stateLook, state: "default" })),
    );
    await adapter.mount(TARGET, STATE);
    expect(manager.resets).toBe(1);
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: stateLook, state: "alt" })),
    );
    expect(manager.resets).toBe(1);
    expect(loader.calls).toHaveLength(1);
    adapter.update(STATE, 16);
    expect(manager.updates).toEqual([0.016]);
  });

  it("a look change gives a fresh runtime and resets only the new one", async () => {
    const { adapter, loader } = makeAdapter();
    const managerA = new FakeSpringBoneManager();
    const managerB = new FakeSpringBoneManager();
    const rootA = new FakeNode("LookA");
    const rootB = new FakeNode("LookB");
    loader.add("/api/avatar/assets/look-a-model", {
      root: rootA,
      vrm: fakeSpringVrm({ manager: managerA, root: rootA }),
    });
    loader.add("/api/avatar/assets/look-b-model", {
      root: rootB,
      vrm: fakeSpringVrm({ manager: managerB, root: rootB }),
    });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-a") })),
    );
    await adapter.mount(TARGET, STATE);
    expect(managerA.resets).toBe(1);
    adapter.update(STATE, 16);
    expect(managerA.updates).toEqual([0.016]);
    expect(managerB.updates).toEqual([]);

    // A look change builds a new model with a new runtime: its own reset.
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: simpleLook("look-b") })),
    );
    expect(managerB.resets).toBe(0);
    adapter.update(STATE, 16);
    expect(managerB.updates).toEqual([0.016]);
    expect(managerA.updates).toEqual([0.016]);
    adapter.transition(withStance("seated"), { crossfadeMs: 0, reason: "expression" });
    expect(managerB.resets).toBe(1);
    expect(managerA.resets).toBe(1);
  });

  it("resets nothing on a garment switch", async () => {
    const { adapter, loader } = makeAdapter();
    const manager = new FakeSpringBoneManager();
    const body = bodyWithSkeletons(["body_skin"]);
    const garment = garmentWith(["Hips", "Spine"]);
    loader.add("/api/avatar/assets/body-p-model", {
      root: body.root,
      vrm: fakeSpringVrm({ manager, root: body.root }),
    });
    loader.add("/api/avatar/assets/garment-top-model", { root: garment.root });
    await adapter.loadAppearance(
      asManifest(
        bodyDocument({
          body: bodyLook({ id: "body-p", url: "/api/avatar/assets/body-p-model" }),
          garments: [
            garmentLook({ id: "garment-top", url: "/api/avatar/assets/garment-top-model" }),
          ],
        }),
      ),
    );
    await adapter.mount(TARGET, STATE);
    expect(manager.resets).toBe(1);
    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: [],
      garments_off: ["garment-top"],
    });
    expect(manager.resets).toBe(1);
    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: ["garment-top"],
      garments_off: [],
    });
    expect(manager.resets).toBe(1);
    adapter.removeGarment("garment-top");
    expect(manager.resets).toBe(1);
  });
});

describe("VrmAdapter — garments follow simulated bones (0.13.0)", () => {
  it("shares body bones by name across both body skeletons and follows a simulated joint", async () => {
    const { adapter, loader, log } = makeAdapter();
    const manager = new FakeSpringBoneManager();
    const body = bodyWithSkeletons(["body_cover_mune"]);
    const garment = garmentWith(["Hips", "Hair1", "Tail"]);
    const garmentOwnHair = garment.skeleton.bones[1]!;
    const garmentOwnTail = garment.skeleton.bones[2]!;
    loader.add("/api/avatar/assets/body-p-model", {
      root: body.root,
      vrm: fakeSpringVrm({ manager, root: body.root }),
    });
    loader.add("/api/avatar/assets/garment-top-model", { root: garment.root });

    // The fake spring runtime rotates the body's own Hair1 joint (on the
    // second skeleton) every update.
    const bodyHair = body.second.bones[0] as FakeBone;
    manager.onUpdate = () => {
      bodyHair.quaternion.x = 0.5;
    };

    await adapter.loadAppearance(
      asManifest(
        bodyDocument({
          body: bodyLook({ id: "body-p", url: "/api/avatar/assets/body-p-model" }),
          garments: [
            garmentLook({ id: "garment-top", url: "/api/avatar/assets/garment-top-model" }),
          ],
        }),
      ),
    );
    await adapter.mount(TARGET, STATE);
    manager.updates.length = 0;

    expect(garment.skeleton.bones[0]).toBe(body.first.bones[0]);
    expect(garment.skeleton.bones[1]).toBe(bodyHair);
    expect(garment.skeleton.bones[1]).not.toBe(garmentOwnHair);
    // A bone the body lacks stays the garment's own (rigid).
    expect(garment.skeleton.bones[2]).toBe(garmentOwnTail);
    expect(garment.skeleton.bones[2]!.name).toBe("Tail");
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain("not on the body");

    adapter.update(STATE, 16);
    expect(manager.updates).toEqual([0.016]);
    expect(bodyHair.quaternion.x).toBe(0.5);
    // The garment's skeleton still holds the very same simulated bone object.
    expect(garment.mesh.skeleton?.bones[1]).toBe(bodyHair);
    expect((garment.mesh.skeleton?.bones[1] as FakeBone).quaternion.x).toBe(0.5);
    expect((garmentOwnHair as FakeBone).quaternion.x).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("not on the body"));
  });
});
