import { describe, expect, it, vi } from "vitest";

import type { AppearanceManifest, StageMountTarget } from "../../../src/adapter.js";
import { DEFAULT_RENDER_SETTINGS, resolveRenderSettings } from "../../../src/render.js";
import { createInitialState } from "../../../src/reducer.js";
import {
  VrmAdapter,
  VrmAdapterError,
  type VrmAdapterOptions,
} from "../../../src/adapters/vrm/adapter.js";
import {
  ARMATURE,
  FakeExpressionManager,
  FakeHumanoid,
  FakeModelLoader,
  FakeMorphMesh,
  FakeNode,
  FakeSkeleton,
  VRM1_STANDARD_EXPRESSIONS,
  bodyDocument,
  bodyLook,
  fakeViewportFactory,
  garmentLook,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

const TARGET = {} as StageMountTarget;
const STATE = createInitialState({ entityId: "entity-1" });

function withExpression(key: string) {
  return {
    ...STATE,
    expression: { ...STATE.expression, key },
  };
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

/** A model root with a skinned body mesh and named nodes. */
function bodyRoot(nodeNames: string[] = ["body_skin", "body_cover_top", "body_cover_mune"]) {
  const root = new FakeNode("BodyRoot");
  const skeleton = new FakeSkeleton(ARMATURE.bones);
  const mesh = new FakeNode("Body", { skinned: true, skeleton });
  root.add(mesh);
  for (const name of nodeNames) root.add(new FakeNode(name));
  return { root, skeleton, mesh };
}

/** A garment root with one skinned mesh and optional named nodes. */
function garmentRoot(nodeNames: string[] = []) {
  const root = new FakeNode("GarmentRoot");
  const skeleton = new FakeSkeleton(["Hips", "Spine"]);
  const mesh = new FakeNode("GarmentMesh", { skinned: true, skeleton });
  root.add(mesh);
  for (const name of nodeNames) root.add(new FakeNode(name));
  return { root, skeleton, mesh };
}

function lookWithStates(id = "look-s") {
  return resolvedLook({
    id,
    manifest: {
      outfit_states: {
        default: { show: ["Body"], hide: ["BodyAlt"] },
        alt: { show: ["BodyAlt"], hide: ["Body"] },
      },
    },
    assets: [modelAsset(`${id}-model`, `/api/avatar/assets/${id}-model`)],
  });
}

/** States with no `"default"` key: no default state exists. */
function lookWithoutDefaultState(id = "look-s") {
  return resolvedLook({
    id,
    manifest: {
      outfit_states: {
        alt: { show: ["BodyAlt"], hide: ["Body"] },
      },
    },
    assets: [modelAsset(`${id}-model`, `/api/avatar/assets/${id}-model`)],
  });
}

function stateRoot() {
  const root = new FakeNode("Root");
  const body = new FakeNode("Body", { visible: false });
  const alt = new FakeNode("BodyAlt", { visible: true });
  const extra = new FakeNode("Extra", { visible: true });
  root.add(body);
  root.add(alt);
  root.add(extra);
  return { root, body, alt, extra };
}

describe("VrmAdapter — form R and S", () => {
  it("loads form R: the model asset of look, with no state visibility applied", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const look = resolvedLook({ id: "look-r", manifest: {}, assets: [modelAsset("m-r", "/api/avatar/assets/look-r-model")] });
    loader.add("/api/avatar/assets/look-r-model", { root });

    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);

    expect(loader.calls).toEqual([{ url: "/api/avatar/assets/look-r-model", format: "vrm" }]);
    expect(adapter.getSceneRoot()).toBe(root);
    expect(adapter.getDiagnostics()).toMatchObject({
      status: "ready",
      mounted: true,
      form: "r",
      libraryItemId: "look-r",
      state: null,
      garmentIds: [],
      hiddenNodes: [],
      modelLoads: 1,
    });
    expect(viewport.renders.at(-1)?.root).toBe(root);
  });

  it("accepts a legacy resolved look document (no document wrapper)", async () => {
    const { adapter, loader } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const look = resolvedLook({ id: "look-legacy", manifest: {}, assets: [modelAsset("m", "/api/avatar/assets/legacy")] });
    loader.add("/api/avatar/assets/legacy", { root });
    await adapter.loadAppearance(asManifest(look));
    expect(adapter.getSceneRoot()).toBe(root);
    expect(adapter.getDiagnostics().form).toBe("r");
  });

  it("form S applies the state's show and hide lists", async () => {
    const { adapter, loader, log } = makeAdapter();
    const { root, body, alt, extra } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });

    await adapter.loadAppearance(asManifest(lookDocument({ look: lookWithStates(), state: "alt" })));

    expect(body.visible).toBe(false);
    expect(alt.visible).toBe(true);
    expect(extra.visible).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({
      form: "s",
      state: "alt",
      hiddenNodes: ["Body"],
      warnings: [],
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("form S with a null state applies the default state", async () => {
    const { adapter, loader } = makeAdapter();
    const { root, body, alt } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });

    await adapter.loadAppearance(asManifest(lookDocument({ look: lookWithStates(), state: null })));

    expect(body.visible).toBe(true);
    expect(alt.visible).toBe(false);
    expect(adapter.getDiagnostics()).toMatchObject({ form: "r", state: null, hiddenNodes: ["BodyAlt"] });
  });

  it("form S with an unknown state warns and falls back to the default state", async () => {
    const { adapter, loader, log } = makeAdapter();
    const { root, body, alt } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });

    await adapter.loadAppearance(asManifest(lookDocument({ look: lookWithStates(), state: "ghost" })));

    // The default state ("default") is applied: Body shown, BodyAlt hidden.
    expect(body.visible).toBe(true);
    expect(alt.visible).toBe(false);
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain('unknown outfit state "ghost"');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unknown outfit state "ghost"'));
  });

  it("form S with a null state and no default key applies no state (authored visibility kept)", async () => {
    const { adapter, loader, log } = makeAdapter();
    const { root, body, alt, extra } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });

    await adapter.loadAppearance(
      asManifest(lookDocument({ look: lookWithoutDefaultState(), state: null })),
    );

    expect(body.visible).toBe(false);
    expect(alt.visible).toBe(true);
    expect(extra.visible).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({
      form: "r",
      state: null,
      hiddenNodes: [],
      warnings: [],
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("form S with an unknown state and no default key warns and keeps authored visibility", async () => {
    const { adapter, loader, log } = makeAdapter();
    const { root, body, alt, extra } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });

    await adapter.loadAppearance(
      asManifest(lookDocument({ look: lookWithoutDefaultState(), state: "ghost" })),
    );

    expect(body.visible).toBe(false);
    expect(alt.visible).toBe(true);
    expect(extra.visible).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({ hiddenNodes: [] });
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain('unknown outfit state "ghost"');
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no default state"));
  });

  it("form S switching state on the same look re-applies visibility without reloading", async () => {
    const { adapter, loader } = makeAdapter();
    const { root, body, alt } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });

    await adapter.loadAppearance(asManifest(lookDocument({ look: lookWithStates(), state: "default" })));
    expect(body.visible).toBe(true);
    expect(alt.visible).toBe(false);

    await adapter.loadAppearance(asManifest(lookDocument({ look: lookWithStates(), state: "alt" })));
    expect(body.visible).toBe(false);
    expect(alt.visible).toBe(true);
    expect(loader.calls).toHaveLength(1);
    expect(adapter.getDiagnostics().modelLoads).toBe(1);
  });

  it("form S warns when a state names a node that is not in the model", async () => {
    const { adapter, loader, log } = makeAdapter();
    const { root } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });
    const look = resolvedLook({
      id: "look-s",
      manifest: { outfit_states: { plain: { show: ["Body", "NoSuchNode"], hide: [] } } },
      assets: [modelAsset("m", "/api/avatar/assets/look-s-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look, state: "plain" })));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("NoSuchNode"));
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain("NoSuchNode");
  });

  it("refuses a document whose look is not vrm", async () => {
    const { adapter, loader } = makeAdapter();
    const riveLook = resolvedLook({ id: "look-rive", variant: "rive", manifest: {} });
    await expect(
      adapter.loadAppearance(asManifest(lookDocument({ look: riveLook }))),
    ).rejects.toMatchObject({ name: "VrmAdapterError", code: "unsupported_document" });
    expect(adapter.getDiagnostics().status).toBe("failed");
    expect(adapter.getSceneRoot()).toBeNull();
    expect(loader.calls).toHaveLength(0);
  });

  it("fails with missing_source when the look has no model asset", async () => {
    const { adapter } = makeAdapter();
    const look = resolvedLook({
      id: "look-empty",
      manifest: {},
      assets: [{ id: "p", kind: "poster", url: "/api/avatar/assets/p" }],
    });
    await expect(
      adapter.loadAppearance(asManifest(lookDocument({ look }))),
    ).rejects.toMatchObject({ code: "missing_source" });
    expect(adapter.getDiagnostics().status).toBe("failed");
  });
});

describe("VrmAdapter — form B", () => {
  it("attaches two garments to the body skeleton and applies their hides", async () => {
    const { adapter, loader, log } = makeAdapter();
    const body = bodyRoot();
    const top = garmentRoot(["bra_cover_top"]);
    const bottom = garmentRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });
    loader.add("/api/avatar/assets/garment-bottom-model", { root: bottom.root });

    const doc = bodyDocument({
      body: bodyLook(),
      garments: [
        garmentLook({
          id: "garment-top",
          manifest: {
            armature: ARMATURE,
            attach: "skinned",
            hides: ["body_cover_top", "body_cover_mune", "bra_cover_top"],
          },
        }),
        garmentLook({ id: "garment-bottom", manifest: { armature: ARMATURE, attach: "skinned" } }),
      ],
    });
    await adapter.loadAppearance(asManifest(doc));

    expect(loader.calls).toEqual([
      { url: "/api/avatar/assets/body-1-model", format: "vrm" },
      { url: "/api/avatar/assets/garment-top-model", format: "glb" },
      { url: "/api/avatar/assets/garment-bottom-model", format: "glb" },
    ]);
    expect(adapter.getSceneRoot()).toBe(body.root);
    expect(body.root.children).toContain(top.root);
    expect(body.root.children).toContain(bottom.root);
    // Skinned meshes re-bound to the body's bones.
    expect(top.mesh.bindCalls).toBe(1);
    expect(bottom.mesh.bindCalls).toBe(1);
    expect(top.skeleton.bones[0]).toBe(body.skeleton.bones[0]);
    // Hides applied across the scene.
    expect(body.root.find("body_cover_top")?.visible).toBe(false);
    expect(body.root.find("body_cover_mune")?.visible).toBe(false);
    expect(top.root.find("bra_cover_top")?.visible).toBe(false);
    expect(body.root.find("body_skin")?.visible).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({
      status: "ready",
      form: "b",
      libraryItemId: "body-1",
      garmentIds: ["garment-top", "garment-bottom"],
      hiddenNodes: ["body_cover_top", "body_cover_mune", "bra_cover_top"],
      warnings: [],
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("with no garments it is the undressed outfit", async () => {
    const { adapter, loader } = makeAdapter();
    const body = bodyRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    await adapter.loadAppearance(asManifest(bodyDocument({ body: bodyLook(), garments: [] })));

    expect(loader.calls).toEqual([{ url: "/api/avatar/assets/body-1-model", format: "vrm" }]);
    expect(body.root.find("body_cover_top")?.visible).toBe(true);
    expect(body.root.find("body_skin")?.visible).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({
      form: "b",
      garmentIds: [],
      hiddenNodes: [],
      warnings: [],
    });
  });

  it("a mismatched armature logs a warning and the garment still attaches", async () => {
    const { adapter, loader, log } = makeAdapter();
    const body = bodyRoot();
    const top = garmentRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });

    const doc = bodyDocument({
      body: bodyLook(),
      garments: [
        garmentLook({
          id: "garment-top",
          manifest: {
            armature: { bones: ["Hips", "Spine", "Tail"], height_m: 1.8, scale: 1.0 },
            attach: "skinned",
          },
        }),
      ],
    });
    await adapter.loadAppearance(asManifest(doc));

    expect(adapter.getDiagnostics().status).toBe("ready");
    expect(body.root.children).toContain(top.root);
    expect(top.mesh.bindCalls).toBe(1);
    const warnings = adapter.getDiagnostics().warnings.join("\n");
    expect(warnings).toContain("armature mismatch");
    expect(warnings).toContain("Tail");
    expect(warnings).toContain("height");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("armature mismatch"));
  });

  it("a clothed outfit whose garment fails to load is not shown as a bare body", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const body = bodyRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-top-model", { fail: new Error("corrupt glb") });

    const doc = bodyDocument({
      body: bodyLook(),
      garments: [garmentLook({ id: "garment-top" })],
    });
    await expect(adapter.loadAppearance(asManifest(doc))).rejects.toMatchObject({
      name: "VrmAdapterError",
      code: "garment_load_failed",
    });

    expect(adapter.getDiagnostics().status).toBe("failed");
    expect(adapter.getSceneRoot()).toBeNull();
    // The body was dropped (disposed), never left on screen.
    expect(loader.spec("/api/avatar/assets/body-1-model")?.disposed).toBe(true);
    expect(viewport.renders.every((render) => render.root === null)).toBe(true);
  });

  it("a failing clothed outfit also clears a previously loaded outfit", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const firstBody = bodyRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: firstBody.root });
    await adapter.loadAppearance(
      asManifest(bodyDocument({ body: bodyLook(), garments: [] })),
    );
    expect(adapter.getSceneRoot()).toBe(firstBody.root);
    await adapter.mount(TARGET, STATE);
    expect(viewport.renders.at(-1)?.root).toBe(firstBody.root);

    const secondBody = bodyRoot();
    loader.add("/api/avatar/assets/body-2-model", { root: secondBody.root });
    loader.add("/api/avatar/assets/garment-top-model", { fail: new Error("network") });
    await expect(
      adapter.loadAppearance(
        asManifest(
          bodyDocument({
            body: bodyLook({ id: "body-2" }),
            garments: [garmentLook({ id: "garment-top" })],
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "garment_load_failed" });
    expect(adapter.getSceneRoot()).toBeNull();
    expect(adapter.getDiagnostics().status).toBe("failed");
    // The cleared scene was drawn: the previous root is no longer on screen.
    expect(viewport.renders.at(-1)?.root).toBeNull();
  });

  it("cover: a body node named by one worn garment is hidden and shown again when that garment is removed", async () => {
    const { adapter, loader } = makeAdapter();
    const body = bodyRoot(["body_skin", "body_cover_top"]);
    const top = garmentRoot();
    const bottom = garmentRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });
    loader.add("/api/avatar/assets/garment-bottom-model", { root: bottom.root });

    const doc = bodyDocument({
      body: bodyLook(),
      garments: [
        garmentLook({
          id: "garment-top",
          manifest: { armature: ARMATURE, attach: "skinned", hides: ["body_cover_top"] },
        }),
        garmentLook({ id: "garment-bottom", manifest: { armature: ARMATURE, attach: "skinned" } }),
      ],
    });
    await adapter.loadAppearance(asManifest(doc));
    expect(body.root.find("body_cover_top")?.visible).toBe(false);
    expect(adapter.getDiagnostics().hiddenNodes).toEqual(["body_cover_top"]);

    expect(adapter.removeGarment("garment-top")).toBe(true);
    expect(body.root.find("body_cover_top")?.visible).toBe(true);
    expect(body.root.children).not.toContain(top.root);
    expect(loader.spec("/api/avatar/assets/garment-top-model")?.disposed).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({
      garmentIds: ["garment-bottom"],
      hiddenNodes: [],
    });
    expect(adapter.removeGarment("garment-top")).toBe(false);
  });

  it("cover: a hides name that matches no node warns", async () => {
    const { adapter, loader, log } = makeAdapter();
    const body = bodyRoot();
    const top = garmentRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });

    const doc = bodyDocument({
      body: bodyLook(),
      garments: [
        garmentLook({
          id: "garment-top",
          manifest: { armature: ARMATURE, attach: "skinned", hides: ["no_such_node"] },
        }),
      ],
    });
    await adapter.loadAppearance(asManifest(doc));

    expect(adapter.getDiagnostics().status).toBe("ready");
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain("no_such_node");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("no_such_node"));
    expect(body.root.children).toContain(top.root);
  });
});

describe("VrmAdapter — lifecycle", () => {
  it("renders on mount and update, advances the VRM, and disposes on destroy", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const update = vi.fn();
    loader.add("/api/avatar/assets/look-r-model", {
      root,
      vrm: { scene: root, update },
    });
    const look = resolvedLook({
      id: "look-r",
      manifest: {},
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);
    adapter.update(STATE, 16);
    expect(update).toHaveBeenCalledWith(0.016);
    expect(viewport.renders.length).toBeGreaterThanOrEqual(2);

    adapter.destroy();
    adapter.destroy();
    expect(viewport.disposed).toBe(true);
    expect(loader.spec("/api/avatar/assets/look-r-model")?.disposed).toBe(true);
    expect(adapter.getDiagnostics().status).toBe("destroyed");
    // loadAppearance after destroy is a no-op.
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    expect(loader.calls).toHaveLength(1);
  });

  it("answers setView before mount and reports destroyed after destroy", () => {
    const { adapter } = makeAdapter();
    expect(adapter.setView("face")).toMatchObject({
      ok: true,
      view: { center: [0.5, 0.22], scale: 2 },
      applied: true,
    });
    adapter.destroy();
    expect(adapter.setView("face")).toMatchObject({ ok: false, code: "destroyed" });
  });

  it("wraps a model load failure as model_load_failed", async () => {
    const { adapter, loader } = makeAdapter();
    loader.add("/api/avatar/assets/look-r-model", { root: new FakeNode("x"), fail: new Error("404") });
    const look = resolvedLook({
      id: "look-r",
      manifest: {},
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await expect(
      adapter.loadAppearance(asManifest(lookDocument({ look }))),
    ).rejects.toBeInstanceOf(VrmAdapterError);
    await expect(
      adapter.loadAppearance(asManifest(lookDocument({ look }))),
    ).rejects.toMatchObject({ code: "model_load_failed" });
  });
});

describe("VrmAdapter — motion rig (phase 7-1)", () => {
  it("poses the rest/idle rig, applies expressions on transition and visemes on setSpeaking", async () => {
    const { adapter, loader } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const humanoid = new FakeHumanoid(["leftUpperArm", "rightUpperArm", "hips", "head"]);
    const manager = new FakeExpressionManager([
      ...VRM1_STANDARD_EXPRESSIONS,
      "joy",
      "custom",
    ]);
    const update = vi.fn();
    loader.add("/api/avatar/assets/look-r-model", {
      root,
      vrm: { scene: root, update, humanoid, expressionManager: manager },
    });
    const look = resolvedLook({
      id: "look-r",
      manifest: {
        expression_map: { happy: "joy" },
        viseme_map: { E: "custom" },
      },
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);

    expect(adapter.getDiagnostics().motion).toEqual({
      restPose: true,
      expression: "neutral",
      blink: true,
      poseProbe: { headYaw: 0, headPitch: 0, headRoll: 0, hipsYaw: 0 },
      gaze: {
        kind: "none",
        yaw: 0,
        pitch: 0,
        headShare: 0.3,
        camera: "unavailable",
        cameraError: null,
      },
      life: { idle: "life" },
      state: { listening: false, thinking: false, speaking: false },
    });

    const happy = withExpression("happy");
    adapter.transition(happy, { crossfadeMs: 0, reason: "expression" });
    adapter.update(happy, 16);
    expect(update).toHaveBeenCalledWith(0.016);
    expect(manager.value("joy")).toBe(1);
    expect(manager.value("happy")).toBe(0);
    expect(adapter.getDiagnostics().motion.expression).toBe("joy");
    // The rest pose was written to the normalized shoulder bone.
    const shoulder = humanoid.bone("leftUpperArm");
    expect(shoulder?.quaternion.z).toBeLessThan(-0.4);

    // Mouth channel: manifest viseme_map wins and no emotion preset is written.
    adapter.update(happy, 400);
    manager.clearWrites();
    adapter.setSpeaking("E", 1);
    expect(manager.value("custom")).toBeGreaterThan(0.9);
    for (const name of ["happy", "angry", "sad", "relaxed", "surprised", "joy"]) {
      expect(manager.writesFor(name)).toEqual([]);
    }
  });

  it("drops the rig on session replacement and destroy", async () => {
    const { adapter, loader } = makeAdapter();
    const root1 = new FakeNode("Look1");
    const humanoid1 = new FakeHumanoid(["leftUpperArm"]);
    const manager1 = new FakeExpressionManager(VRM1_STANDARD_EXPRESSIONS);
    loader.add("/api/avatar/assets/look-1-model", {
      root: root1,
      vrm: { scene: root1, humanoid: humanoid1, expressionManager: manager1 },
    });
    const look1 = resolvedLook({
      id: "look-1",
      manifest: {},
      assets: [modelAsset("m1", "/api/avatar/assets/look-1-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look: look1 })));
    await adapter.mount(TARGET, STATE);
    adapter.transition(withExpression("happy"), { crossfadeMs: 0, reason: "expression" });
    adapter.update(withExpression("happy"), 16);
    expect(manager1.value("happy")).toBe(1);
    manager1.clearWrites();

    const root2 = new FakeNode("Look2");
    const humanoid2 = new FakeHumanoid(["leftUpperArm"]);
    const manager2 = new FakeExpressionManager(VRM1_STANDARD_EXPRESSIONS);
    loader.add("/api/avatar/assets/look-2-model", {
      root: root2,
      vrm: { scene: root2, humanoid: humanoid2, expressionManager: manager2 },
    });
    const look2 = resolvedLook({
      id: "look-2",
      manifest: {},
      assets: [modelAsset("m2", "/api/avatar/assets/look-2-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look: look2 })));
    adapter.transition(withExpression("sad"), { crossfadeMs: 0, reason: "expression" });
    adapter.update(withExpression("sad"), 16);
    expect(manager2.value("sad")).toBe(1);
    expect(manager1.writesFor("sad")).toEqual([]);

    manager2.clearWrites();
    adapter.destroy();
    adapter.update(withExpression("happy"), 16);
    adapter.setSpeaking("aa", 1);
    expect(manager2.writes).toEqual([]);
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
  });

  it("models without a humanoid or expression manager report no motion and are unaffected", async () => {
    const { adapter, loader } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const update = vi.fn();
    loader.add("/api/avatar/assets/look-r-model", { root, vrm: { scene: root, update } });
    const look = resolvedLook({
      id: "look-r",
      manifest: {},
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);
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
    expect(() => {
      adapter.transition(withExpression("happy"), { crossfadeMs: 0, reason: "expression" });
      adapter.update(STATE, 16);
      adapter.setSpeaking("aa", 1);
    }).not.toThrow();
    expect(update).toHaveBeenCalledWith(0.016);
  });
});

describe("VrmAdapter — expression reconciliation on update", () => {
  function motionModel() {
    const root = new FakeNode("LookRoot");
    const manager = new FakeExpressionManager([...VRM1_STANDARD_EXPRESSIONS, "joy", "custom"]);
    return {
      root,
      manager,
      vrm: { scene: root, humanoid: new FakeHumanoid(["leftUpperArm"]), expressionManager: manager },
    };
  }

  it("a state expression key reaches a fresh rig without a transition() call", async () => {
    const { adapter, loader } = makeAdapter();
    const model = motionModel();
    loader.add("/api/avatar/assets/look-r-model", { root: model.root, vrm: model.vrm });
    const look = resolvedLook({
      id: "look-r",
      manifest: {
        expression_map: { happy: "joy" },
        viseme_map: { E: "custom" },
      },
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);

    const happy = withExpression("happy");
    for (let i = 0; i < 3; i += 1) adapter.update(happy, 16);
    expect(model.manager.writesFor("joy").length).toBeGreaterThan(0);
    expect(model.manager.value("joy")).toBeGreaterThan(0);
    expect(adapter.getDiagnostics().motion.expression).toBe("joy");

    for (let i = 0; i < 60; i += 1) adapter.update(happy, 50);
    expect(model.manager.value("joy")).toBe(1);
    // update still never writes a viseme preset.
    for (const name of ["aa", "ih", "ou", "ee", "oh", "custom"]) {
      expect(model.manager.writesFor(name)).toEqual([]);
    }
  });

  it("after loadAppearance with another look the new rig keeps the state's expression", async () => {
    const { adapter, loader } = makeAdapter();
    const model1 = motionModel();
    loader.add("/api/avatar/assets/look-1-model", { root: model1.root, vrm: model1.vrm });
    const look1 = resolvedLook({
      id: "look-1",
      manifest: { expression_map: { happy: "joy" } },
      assets: [modelAsset("m1", "/api/avatar/assets/look-1-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look: look1 })));
    await adapter.mount(TARGET, STATE);
    const happy = withExpression("happy");
    for (let i = 0; i < 60; i += 1) adapter.update(happy, 50);
    expect(model1.manager.value("joy")).toBe(1);
    model1.manager.clearWrites();

    const model2 = motionModel();
    loader.add("/api/avatar/assets/look-2-model", { root: model2.root, vrm: model2.vrm });
    const look2 = resolvedLook({
      id: "look-2",
      manifest: {},
      assets: [modelAsset("m2", "/api/avatar/assets/look-2-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look: look2 })));
    // The new session's rig starts neutral; no transition() call follows.
    expect(adapter.getDiagnostics().motion.expression).toBe("neutral");

    for (let i = 0; i < 60; i += 1) adapter.update(happy, 50);
    expect(model2.manager.value("happy")).toBe(1);
    expect(adapter.getDiagnostics().motion.expression).toBe("happy");
    expect(model1.manager.writes).toEqual([]);
  });

  it("transition() with a different key still wins and its budget is used", async () => {
    const { adapter, loader } = makeAdapter();
    const model = motionModel();
    loader.add("/api/avatar/assets/look-r-model", { root: model.root, vrm: model.vrm });
    const look = resolvedLook({
      id: "look-r",
      manifest: { expression_map: { happy: "joy" } },
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);

    const happy = withExpression("happy");
    const sad = withExpression("sad");
    adapter.update(happy, 16);
    // A different key with a 0 ms budget snaps.
    adapter.transition(sad, { crossfadeMs: 0, reason: "expression" });
    adapter.update(sad, 16);
    expect(model.manager.value("sad")).toBe(1);
    expect(model.manager.value("joy")).toBe(0);
    expect(adapter.getDiagnostics().motion.expression).toBe("sad");

    // Back to happy with a 1000 ms budget: one 16 ms frame moves only a little,
    // proving the transition's budget is used (not the stored 300 ms).
    model.manager.clearWrites();
    adapter.transition(happy, { crossfadeMs: 1000, reason: "expression" });
    adapter.update(happy, 16);
    const joy = model.manager.value("joy");
    expect(joy).toBeGreaterThan(0);
    expect(joy).toBeLessThan(0.1);
    expect(model.manager.value("sad")).toBeGreaterThan(0.9);
  });
});

describe("VrmAdapter — composed face channel (0.11.0, 7-4a)", () => {
  it("writes raw face morphs after vrm.update, applies intensity and issues missing morphs once", async () => {
    const { adapter, loader } = makeAdapter();
    const root = new FakeNode("LookRoot");
    const mesh = new FakeMorphMesh("Body", [
      "Eye Happy",
      "Eyebrow Smug",
      "Mouth Happy (Broad)",
      "Mouth Big A",
      "Eye Closed",
    ]);
    root.add(mesh);
    const manager = new FakeExpressionManager(VRM1_STANDARD_EXPRESSIONS);
    const update = vi.fn(() => {
      // Three-vrm's expression manager clears bound morph targets in update.
      mesh.morphTargetInfluences[mesh.morphTargetDictionary["Eye Happy"]!] = 0;
    });
    loader.add("/api/avatar/assets/look-r-model", {
      root,
      vrm: {
        scene: root,
        update,
        humanoid: new FakeHumanoid(["leftUpperArm"]),
        expressionManager: manager,
      },
    });
    const look = resolvedLook({
      id: "look-r",
      manifest: {
        expressions: {
          joy: {
            morphs: { "Eye Happy": 1, "Eyebrow Smug": 0.4, "Missing Eye": 1 },
            mouth: { "Mouth Happy (Broad)": 0.8 },
          },
        },
        visemes: {
          aa: { morphs: { "Mouth Big A": 1 } },
        },
        blink: { morphs: { "Eye Closed": 1 }, interval: [2, 6], duration: 220 },
      },
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);
    expect(adapter.getDiagnostics().issues).toEqual([
      expect.objectContaining({
        code: "missing_morph",
        severity: "warning",
        path: "expressions.joy.morphs.Missing Eye",
      }),
    ]);

    const joyState = {
      ...STATE,
      expression: {
        ...STATE.expression,
        key: "joy",
        intensity: 0.5,
        dominantEmotion: "joy",
      },
    };
    adapter.transition(joyState, { crossfadeMs: 0, reason: "expression" });
    adapter.update(joyState, 16);
    expect(update).toHaveBeenCalled();
    expect(mesh.value("Eye Happy")).toBeCloseTo(0.5, 6);
    expect(mesh.value("Eyebrow Smug")).toBeCloseTo(0.2, 6);
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.4, 6);
    expect(manager.value("happy")).toBe(0);

    // A changed intensity with the same key also reaches the face channel.
    const stronger = {
      ...joyState,
      expression: { ...joyState.expression, intensity: 1 },
    };
    adapter.update(stronger, 16);
    expect(mesh.value("Eye Happy")).toBe(1);
    expect(mesh.value("Mouth Happy (Broad)")).toBeCloseTo(0.8, 6);

    // Raw viseme morphs reach the mesh after update; the missing issue is unique.
    adapter.update(stronger, 400);
    adapter.setSpeaking("aa", 1);
    expect(mesh.value("Mouth Big A")).toBeCloseTo(1, 6);
    expect(mesh.value("Mouth Happy (Broad)")).toBe(0);
    expect(adapter.getDiagnostics().issues.filter((issue) => issue.code === "missing_morph")).toHaveLength(
      1,
    );
  });
});

describe("VrmAdapter — garment switches (0.5.0)", () => {
  function outfit(options: { braOn?: boolean; topOn?: boolean } = {}) {
    const { adapter, loader, viewport, log } = makeAdapter();
    const body = bodyRoot(["body_skin", "body_cover_mune", "body_cover_top"]);
    const bra = garmentRoot(["bra_cover_top"]);
    const top = garmentRoot(["top_cover"]);
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-bra-model", { root: bra.root });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });
    const braLook = garmentLook({
      id: "garment-bra",
      manifest: { armature: ARMATURE, attach: "skinned", hides: ["body_cover_mune"] },
    });
    const topLook = garmentLook({
      id: "garment-top",
      manifest: {
        armature: ARMATURE,
        attach: "skinned",
        hides: ["body_cover_top", "bra_cover_top"],
      },
    });
    const braOn = options.braOn ?? true;
    const topOn = options.topOn ?? true;
    const doc = bodyDocument({
      body: bodyLook(),
      garments: [...(braOn ? [braLook] : []), ...(topOn ? [topLook] : [])],
      garmentsOff: [...(braOn ? [] : [braLook]), ...(topOn ? [] : [topLook])],
    });
    return { adapter, loader, viewport, log, body, bra, top, doc };
  }

  it("loads and attaches every garment at mount: on visible, off hidden", async () => {
    const { adapter, loader, body, bra, top, doc } = outfit({ braOn: true, topOn: false });
    await adapter.loadAppearance(asManifest(doc));
    await adapter.mount(TARGET, STATE);

    expect(loader.calls).toEqual([
      { url: "/api/avatar/assets/body-1-model", format: "vrm" },
      { url: "/api/avatar/assets/garment-bra-model", format: "glb" },
      { url: "/api/avatar/assets/garment-top-model", format: "glb" },
    ]);
    expect(body.root.children).toContain(bra.root);
    expect(body.root.children).toContain(top.root);
    expect(adapter.getDiagnostics()).toMatchObject({
      form: "b",
      garmentIds: ["garment-bra", "garment-top"],
      garmentsOn: ["garment-bra"],
      garmentsOff: ["garment-top"],
      hiddenNodes: ["body_cover_mune"],
    });
    // On garment visible; its hides applied.
    expect(bra.root.visible).toBe(true);
    expect(bra.root.find("GarmentMesh")?.visible).toBe(true);
    expect(bra.root.find("bra_cover_top")?.visible).toBe(true);
    expect(body.root.find("body_cover_mune")?.visible).toBe(false);
    expect(body.root.find("body_cover_top")?.visible).toBe(true);
    // Off garment attached but every node hidden; its hides not applied.
    expect(top.root.visible).toBe(false);
    expect(top.root.find("GarmentMesh")?.visible).toBe(false);
    expect(top.root.find("top_cover")?.visible).toBe(false);
  });

  it("switching a garment off hides its meshes and shows the nodes it hid", async () => {
    const { adapter, body, bra, top, doc } = outfit();
    await adapter.loadAppearance(asManifest(doc));
    expect(body.root.find("body_cover_mune")?.visible).toBe(false);
    expect(body.root.find("body_cover_top")?.visible).toBe(false);
    expect(bra.root.find("bra_cover_top")?.visible).toBe(false);

    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: ["garment-top"],
      garments_off: ["garment-bra"],
    });

    expect(adapter.getDiagnostics()).toMatchObject({
      garmentsOn: ["garment-top"],
      garmentsOff: ["garment-bra"],
    });
    // The bra's hides are gone: the body node it covered shows again.
    expect(body.root.find("body_cover_mune")?.visible).toBe(true);
    expect(body.root.find("body_cover_top")?.visible).toBe(false);
    // The off bra is hidden, mesh included.
    expect(bra.root.visible).toBe(false);
    expect(bra.root.find("GarmentMesh")?.visible).toBe(false);
    expect(bra.root.find("bra_cover_top")?.visible).toBe(false);
    // The top is still on and visible.
    expect(top.root.visible).toBe(true);
    expect(top.root.find("GarmentMesh")?.visible).toBe(true);
  });

  it("all garments off shows the bare body with no hidden node", async () => {
    const { adapter, body, bra, top, doc } = outfit();
    await adapter.loadAppearance(asManifest(doc));
    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: [],
      garments_off: ["garment-bra", "garment-top"],
    });

    expect(body.root.find("body_skin")?.visible).toBe(true);
    expect(body.root.find("body_cover_mune")?.visible).toBe(true);
    expect(body.root.find("body_cover_top")?.visible).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({
      garmentsOn: [],
      garmentsOff: ["garment-bra", "garment-top"],
      hiddenNodes: [],
    });
    expect(bra.root.visible).toBe(false);
    expect(top.root.visible).toBe(false);
  });

  it("taking the top off shows the bra's node it covered while the bra stays on", async () => {
    const { adapter, body, bra, top, doc } = outfit();
    await adapter.loadAppearance(asManifest(doc));
    expect(bra.root.find("bra_cover_top")?.visible).toBe(false);

    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: ["garment-bra"],
      garments_off: ["garment-top"],
    });

    expect(body.root.find("body_cover_mune")?.visible).toBe(false);
    expect(body.root.find("body_cover_top")?.visible).toBe(true);
    expect(bra.root.find("bra_cover_top")?.visible).toBe(true);
    expect(bra.root.find("GarmentMesh")?.visible).toBe(true);
    expect(top.root.visible).toBe(false);
    expect(adapter.getDiagnostics().hiddenNodes).toEqual(["body_cover_mune"]);
  });

  it("ignores unknown garment ids with a warning", async () => {
    const { adapter, log, doc } = outfit();
    await adapter.loadAppearance(asManifest(doc));
    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: ["garment-bra", "ghost-garment"],
      garments_off: ["garment-top", "phantom-garment"],
    });

    expect(log).toHaveBeenCalledWith(expect.stringContaining("ghost-garment"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("phantom-garment"));
    expect(adapter.getDiagnostics()).toMatchObject({
      garmentsOn: ["garment-bra"],
      garmentsOff: ["garment-top"],
    });
    const warnings = adapter.getDiagnostics().warnings.join("\n");
    expect(warnings).toContain("ghost-garment");
    expect(warnings).toContain("phantom-garment");
  });

  it("ignores an action for a different appearance with a warning", async () => {
    const { adapter, log, body, doc } = outfit();
    await adapter.loadAppearance(asManifest(doc));
    adapter.setGarments({
      appearance_id: "appearance-other",
      garments: [],
      garments_off: ["garment-bra", "garment-top"],
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("appearance-other"));
    expect(adapter.getDiagnostics()).toMatchObject({
      garmentsOn: ["garment-bra", "garment-top"],
      garmentsOff: [],
    });
    expect(body.root.find("body_cover_mune")?.visible).toBe(false);
  });

  it("leaves expression, speaking, blink and idle state untouched", async () => {
    const { adapter, loader, body, doc } = outfit();
    const manager = new FakeExpressionManager([...VRM1_STANDARD_EXPRESSIONS, "joy"]);
    loader.add("/api/avatar/assets/body-1-model", {
      root: body.root,
      vrm: {
        scene: body.root,
        humanoid: new FakeHumanoid(["leftUpperArm"]),
        expressionManager: manager,
      },
    });
    const withMap = bodyDocument({
      body: bodyLook({
        manifest: { armature: ARMATURE, expression_map: { happy: "joy" } },
      }),
      garments: (doc.garments as Array<Record<string, unknown>>) ?? [],
      garmentsOff: (doc.garments_off as Array<Record<string, unknown>>) ?? [],
    });
    await adapter.loadAppearance(asManifest(withMap));
    await adapter.mount(TARGET, STATE);

    const happy = withExpression("happy");
    adapter.transition(happy, { crossfadeMs: 0, reason: "expression" });
    adapter.update(happy, 16);
    expect(manager.value("joy")).toBe(1);
    const motionBefore = adapter.getDiagnostics().motion;
    manager.clearWrites();

    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: ["garment-bra"],
      garments_off: ["garment-top"],
    });

    // setGarments itself never advances the rig or writes an expression/viseme.
    expect(manager.writes).toEqual([]);
    expect(adapter.getDiagnostics().motion).toEqual(motionBefore);
    expect(adapter.getDiagnostics().motion.expression).toBe("joy");

    // The following frames keep the expression.
    adapter.update(happy, 16);
    expect(manager.value("joy")).toBe(1);
    expect(adapter.getDiagnostics().motion.expression).toBe("joy");
  });

  it("is a no-op for forms R and S", async () => {
    const { adapter, loader, log } = makeAdapter();
    const { root } = stateRoot();
    loader.add("/api/avatar/assets/look-s-model", { root });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: lookWithStates(), state: "alt" })),
    );
    await adapter.mount(TARGET, STATE);
    const before = adapter.getDiagnostics();
    expect(() =>
      adapter.setGarments({
        appearance_id: "appearance-1",
        garments: [],
        garments_off: ["garment-top"],
      }),
    ).not.toThrow();
    expect(log).not.toHaveBeenCalled();
    expect(adapter.getDiagnostics()).toMatchObject({
      form: "s",
      garmentIds: [],
      garmentsOn: [],
      garmentsOff: [],
      hiddenNodes: before.hiddenNodes,
    });

    const formR = makeAdapter();
    const rRoot = new FakeNode("LookRoot");
    formR.loader.add("/api/avatar/assets/look-r-model", { root: rRoot });
    const lookR = resolvedLook({
      id: "look-r",
      manifest: {},
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await formR.adapter.loadAppearance(asManifest(lookDocument({ look: lookR })));
    const rBefore = formR.adapter.getDiagnostics();
    expect(() =>
      formR.adapter.setGarments({
        appearance_id: "appearance-1",
        garments: ["garment-top"],
        garments_off: [],
      }),
    ).not.toThrow();
    expect(formR.log).not.toHaveBeenCalled();
    expect(formR.adapter.getDiagnostics()).toMatchObject({
      form: "r",
      garmentIds: [],
      garmentsOn: [],
      garmentsOff: [],
      hiddenNodes: rBefore.hiddenNodes,
    });
  });
});

describe("VrmAdapter — blink switch (0.6.0)", () => {
  function blinkModel() {
    const root = new FakeNode("LookRoot");
    const manager = new FakeExpressionManager([...VRM1_STANDARD_EXPRESSIONS]);
    const humanoid = new FakeHumanoid(["leftUpperArm"]);
    return { root, manager, vrm: { scene: root, humanoid, expressionManager: manager } };
  }

  function blinkLook(id = "look-r") {
    return resolvedLook({
      id,
      manifest: {},
      assets: [modelAsset(`${id}-model`, `/api/avatar/assets/${id}-model`)],
    });
  }

  it("turns the shared blink scheduler off and on for the rig", async () => {
    let call = 0;
    // First delay 0 (1.5 s); no double blink; 6 s intervals.
    const random = vi.fn(() => (call++ === 0 ? 0 : 1));
    const { adapter, loader } = makeAdapter({ motion: { random } });
    const model = blinkModel();
    loader.add("/api/avatar/assets/look-r-model", { root: model.root, vrm: model.vrm });
    await adapter.loadAppearance(asManifest(lookDocument({ look: blinkLook() })));
    await adapter.mount(TARGET, STATE);

    adapter.update(STATE, 1490);
    expect(model.manager.value("blink")).toBe(0);
    adapter.update(STATE, 10); // trigger at 1500, weight 0 at the start
    expect(model.manager.writesFor("blink").length).toBeGreaterThan(0);
    adapter.update(STATE, 40);
    expect(model.manager.value("blink")).toBeCloseTo(0.5, 9);

    adapter.setBlink({ enabled: false });
    adapter.update(STATE, 0);
    expect(model.manager.value("blink")).toBe(0);
    model.manager.clearWrites();
    for (let step = 0; step < 100; step += 1) adapter.update(STATE, 100);
    expect(model.manager.writesFor("blink").every((weight) => weight === 0)).toBe(true);

    adapter.setBlink({ enabled: true });
    for (let step = 0; step < 100; step += 1) adapter.update(STATE, 100);
    expect(Math.max(...model.manager.writesFor("blink"))).toBe(1);
  });

  it("applies setBlink to rigs created later and works on forms R and S", async () => {
    const { adapter, loader } = makeAdapter();
    adapter.setBlink({ enabled: false });
    const modelR = blinkModel();
    loader.add("/api/avatar/assets/look-r-model", { root: modelR.root, vrm: modelR.vrm });
    await adapter.loadAppearance(asManifest(lookDocument({ look: blinkLook() })));
    await adapter.mount(TARGET, STATE);
    for (let step = 0; step < 100; step += 1) adapter.update(withExpression("happy"), 100);
    expect(modelR.manager.value("blink")).toBe(0);
    expect(adapter.getDiagnostics()).toMatchObject({ form: "r", state: null });

    const { adapter: adapterS, loader: loaderS } = makeAdapter();
    const modelS = blinkModel();
    loaderS.add("/api/avatar/assets/look-s-model", { root: modelS.root, vrm: modelS.vrm });
    await adapterS.loadAppearance(
      asManifest(lookDocument({ look: lookWithStates(), state: "alt" })),
    );
    await adapterS.mount(TARGET, STATE);
    const expressionBefore = adapterS.getDiagnostics().motion.expression;
    adapterS.setBlink({ enabled: false });
    for (let step = 0; step < 100; step += 1) adapterS.update(STATE, 100);
    expect(modelS.manager.value("blink")).toBe(0);
    expect(adapterS.getDiagnostics()).toMatchObject({ form: "s", state: "alt" });
    expect(adapterS.getDiagnostics().motion.expression).toBe(expressionBefore);
  });
});


describe("VrmAdapter ? Face / Body view (D295, 0.9.0)", () => {
  async function mountedOutfit() {
    const { adapter, loader, viewport, log } = makeAdapter();
    const body = bodyRoot();
    const top = garmentRoot();
    const humanoid = new FakeHumanoid(["head"], { head: [0, 1.4, -0.015] });
    loader.add("/api/avatar/assets/body-1-model", {
      root: body.root,
      vrm: { scene: body.root, humanoid },
    });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });
    const doc = bodyDocument({
      body: bodyLook(),
      garments: [garmentLook({ id: "garment-top" })],
    });
    await adapter.loadAppearance(asManifest(doc));
    await adapter.mount(TARGET, STATE);
    return { adapter, loader, viewport, log, body, top, humanoid };
  }

  it("answers face, body and a cleared view without a remount and keeps the view across a garment switch", async () => {
    const { adapter, viewport, humanoid } = await mountedOutfit();
    const loads = adapter.getDiagnostics().modelLoads;
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "body" });

    const face = adapter.setView("face", { durationMs: 500 });
    expect(face).toEqual({
      ok: true,
      view: { center: [0.5, 0.22], scale: 2 },
      applied: true,
    });
    expect(viewport.viewRequests.at(-1)).toEqual({
      view: { kind: "face" },
      durationMs: 500,
    });
    // The runtime receives the loaded VRM's head bone for the Face view.
    expect(viewport.renderHeads.at(-1)).toBe(humanoid.bone("head"));
    expect(adapter.getDiagnostics().modelLoads).toBe(loads);

    // A garment switch keeps the chosen Face view: no view reset/remount.
    const requestsBefore = viewport.viewRequests.length;
    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: [],
      garments_off: ["garment-top"],
    });
    expect(adapter.getDiagnostics().garmentsOff).toEqual(["garment-top"]);
    expect(viewport.viewRequests).toHaveLength(requestsBefore);
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "face" });
    expect(adapter.getDiagnostics().modelLoads).toBe(loads);

    const body = adapter.setView("body");
    expect(body).toEqual({
      ok: true,
      view: { center: [0.5, 0.5], scale: 1 },
      applied: true,
    });
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "body" });

    adapter.setView("face");
    const cleared = adapter.setView(null);
    expect(cleared).toEqual({
      ok: true,
      view: { center: [0.5, 0.5], scale: 1 },
      applied: true,
    });
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "body" });
  });

  it("uses geometry for other known views and accepts the core's resolved preset objects", async () => {
    const { adapter, viewport } = await mountedOutfit();
    const custom = adapter.setView({ center: [0.5, 0.3], scale: 2 });
    expect(custom).toEqual({
      ok: true,
      view: { center: [0.5, 0.3], scale: 2 },
      applied: true,
    });
    expect(viewport.viewRequests.at(-1)?.view).toEqual({
      kind: "preset",
      preset: { center: [0.5, 0.3], scale: 2 },
    });

    // Stage resolves the default face preset to a geometry object; the adapter
    // still recognises it as the special head-and-shoulders Face view.
    const resolvedFace = adapter.setView({ center: [0.5, 0.22], scale: 2 });
    expect(resolvedFace).toMatchObject({ ok: true, view: { center: [0.5, 0.22], scale: 2 } });
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "face" });

    const resolvedBody = adapter.setView({ center: [0.5, 0.5], scale: 1 });
    expect(resolvedBody).toMatchObject({ ok: true, view: { center: [0.5, 0.5], scale: 1 } });
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "body" });
  });

  it("warns once for an unknown view and changes nothing", async () => {
    const { adapter, viewport, log } = await mountedOutfit();
    adapter.setView("face");
    const requestsBefore = viewport.viewRequests.length;
    const rendersBefore = viewport.renders.length;

    const first = adapter.setView("profile");
    const second = adapter.setView("profile");
    expect(first).toMatchObject({ ok: false, code: "unknown_view" });
    expect(second).toMatchObject({ ok: false, code: "unknown_view" });
    const viewWarnings = adapter
      .getDiagnostics()
      .warnings.filter((warning) => warning.includes("unknown view"));
    expect(viewWarnings).toHaveLength(1);
    expect(viewWarnings[0]).toContain("profile");
    expect(log.mock.calls.filter(([message]) => String(message).includes("unknown view"))).toHaveLength(1);
    expect(viewport.viewRequests).toHaveLength(requestsBefore);
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "face" });
    expect(viewport.renders).toHaveLength(rendersBefore);
  });

  it("resolves a manifest-declared named view from its geometry", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-r-model", { root });
    const look = resolvedLook({
      id: "look-r",
      manifest: { views: { profile: { center: [0.5, 0.3], scale: 1.8 } } },
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });
    await adapter.loadAppearance(asManifest(lookDocument({ look })));
    await adapter.mount(TARGET, STATE);
    const result = adapter.setView("profile");
    expect(result).toEqual({
      ok: true,
      view: { center: [0.5, 0.3], scale: 1.8 },
      applied: true,
    });
    expect(viewport.viewRequests.at(-1)?.view).toEqual({
      kind: "preset",
      preset: { center: [0.5, 0.3], scale: 1.8 },
    });
  });

  it("warns once for malformed geometry and leaves the camera view alone", async () => {
    const { adapter, viewport } = await mountedOutfit();
    adapter.setView("face");
    const before = viewport.viewRequests.length;
    const result = adapter.setView({ center: [0.5, 0.5], scale: 0 } as never);
    expect(result).toMatchObject({ ok: false, code: "invalid_view" });
    adapter.setView({ center: "bad", scale: 2 } as never);
    const warnings = adapter
      .getDiagnostics()
      .warnings.filter((warning) => warning.includes("invalid view"));
    expect(warnings).toHaveLength(1);
    expect(viewport.viewRequests).toHaveLength(before);
    expect(viewport.viewRequests.at(-1)?.view).toEqual({ kind: "face" });
  });
});

describe("VrmAdapter — render settings (0.7.0)", () => {
  function blinkLook() {
    return resolvedLook({
      id: "look-r",
      manifest: {},
      assets: [modelAsset("look-r-model", "/api/avatar/assets/look-r-model")],
    });
  }

  it("mounts with the Soft defaults when the document has no render", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-r-model", { root });
    await adapter.loadAppearance(
      asManifest(lookDocument({ look: blinkLook() })),
    );
    await adapter.mount(TARGET, STATE);
    expect(viewport.renderSettings.at(-1)).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(adapter.getDiagnostics().render).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(adapter.getDiagnostics().warnings).toEqual([]);
  });

  it("reads document.render at mount, drops invalid fields with a warning, and resolves defaults", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-r-model", { root });
    const doc = {
      ...lookDocument({ look: blinkLook() }),
      render: {
        style: "toon",
        outline: { width: 3, color: "#AABBCC" },
        shading: { depth: 0.8 },
        light: { direction: "left" },
      },
    };
    await adapter.loadAppearance(asManifest(doc));
    await adapter.mount(TARGET, STATE);
    expect(viewport.renderSettings.at(-1)).toMatchObject({
      style: "toon",
      outline: { width: 0.25, color: "#aabbcc" },
      shading: { depth: 0.8 },
      light: { direction: "left" },
    });
    expect(adapter.getDiagnostics().render).toEqual(viewport.renderSettings.at(-1));
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain("render outline.width");
  });

  it("applies setRender live without remounting or reloading, latest wins, null resets", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-r-model", { root });
    await adapter.loadAppearance(asManifest(lookDocument({ look: blinkLook() })));
    await adapter.mount(TARGET, STATE);
    const loadsBefore = adapter.getDiagnostics().modelLoads;
    const rendersBefore = viewport.renders.length;
    viewport.renderSettings.length = 0;

    adapter.setRender({ render: { style: "toon", outline: { width: 0.2 }, shading: { rim: 0.8 } } });
    expect(viewport.renderSettings.at(-1)).toMatchObject({
      style: "toon",
      outline: { width: 0.2 },
      shading: { rim: 0.8, depth: 0.5 },
    });
    adapter.setRender({
      render: { style: "toon", outline: { width: 0.9, color: "#000000" }, light: { direction: "right" } },
    });
    expect(viewport.renderSettings.at(-1)).toMatchObject({
      style: "toon",
      outline: { width: 0.9, color: "#000000" },
      light: { direction: "right" },
    });
    expect(viewport.renderSettings).toHaveLength(2);
    expect(adapter.getDiagnostics().modelLoads).toBe(loadsBefore);
    expect(adapter.getDiagnostics().status).toBe("ready");
    expect(viewport.renders.length).toBeGreaterThan(rendersBefore);
    expect(viewport.disposed).toBe(false);

    adapter.setRender({ render: null });
    expect(viewport.renderSettings.at(-1)).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(adapter.getDiagnostics().render).toEqual(DEFAULT_RENDER_SETTINGS);

    adapter.setRender({ render: {} });
    expect(adapter.getDiagnostics().render).toEqual(DEFAULT_RENDER_SETTINGS);
  });

  it("drops invalid setRender fields with warnings and ignores malformed payloads", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    loader.add("/api/avatar/assets/look-r-model", { root: new FakeNode("LookRoot") });
    await adapter.loadAppearance(asManifest(lookDocument({ look: blinkLook() })));
    await adapter.mount(TARGET, STATE);
    viewport.renderSettings.length = 0;

    adapter.setRender({
      render: { style: "toon", outline: { width: 4 }, tone: { mode: "film" } } as never,
    });
    expect(viewport.renderSettings.at(-1)).toMatchObject({ style: "toon", tone: { mode: "none" } });
    const warnings = adapter.getDiagnostics().warnings.join("\n");
    expect(warnings).toContain("render outline.width");
    expect(warnings).toContain("render tone.mode");

    const before = viewport.renderSettings.length;
    adapter.setRender({ render: "toon" } as never);
    expect(viewport.renderSettings).toHaveLength(before);
  });

  it("gives garments the style when a form B outfit is mounted and on every setRender", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const body = bodyRoot();
    const top = garmentRoot();
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });
    const doc = {
      ...bodyDocument({ body: bodyLook(), garments: [garmentLook({ id: "garment-top" })] }),
      render: { style: "toon", outline: { width: 0.4 } },
    };
    await adapter.loadAppearance(asManifest(doc));
    await adapter.mount(TARGET, STATE);
    expect(viewport.renderSettings.at(-1)).toMatchObject({
      style: "toon",
      outline: { width: 0.4 },
    });
    expect(viewport.renders.at(-1)?.root).toBe(body.root);
    expect(adapter.getDiagnostics().garmentIds).toEqual(["garment-top"]);

    viewport.renderSettings.length = 0;
    adapter.setRender({ render: { style: "toon", outline: { width: 0.8 } } });
    expect(viewport.renderSettings.at(-1)).toMatchObject({ outline: { width: 0.8 } });
    expect(adapter.getDiagnostics().modelLoads).toBe(2);
    expect(viewport.renders.at(-1)?.root).toBe(body.root);
  });

  it("starts a model with toon materials in Anime and one without in Soft (0.12.1)", async () => {
    const toon = makeAdapter();
    const toonRoot = new FakeNode("ToonRoot");
    toonRoot.add(
      new FakeNode("Body", {
        material: [{ isMToonMaterial: false }, { isMToonMaterial: true }],
      }),
    );
    toon.loader.add("/api/avatar/assets/toon-model", { root: toonRoot });
    const toonLook = resolvedLook({
      id: "look-toon",
      manifest: {},
      assets: [modelAsset("toon-model", "/api/avatar/assets/toon-model")],
    });
    await toon.adapter.loadAppearance(asManifest(lookDocument({ look: toonLook })));
    await toon.adapter.mount(TARGET, STATE);
    expect(toon.viewport.renderSettings.at(-1)).toEqual(resolveRenderSettings({}, "anime"));
    expect(toon.viewport.renderSettings.at(-1)?.style).toBe("anime");
    expect(toon.adapter.getDiagnostics().render.style).toBe("anime");
    expect(toon.adapter.getDiagnostics().builtInStyle).toBe("anime");
    expect(toon.adapter.getBuiltInStyle()).toBe("anime");

    const plain = makeAdapter();
    const plainRoot = new FakeNode("PlainRoot");
    plainRoot.add(new FakeNode("Body", { material: { isMToonMaterial: false } }));
    plain.loader.add("/api/avatar/assets/plain-model", { root: plainRoot });
    const plainLook = resolvedLook({
      id: "look-plain",
      manifest: {},
      assets: [modelAsset("plain-model", "/api/avatar/assets/plain-model")],
    });
    await plain.adapter.loadAppearance(asManifest(lookDocument({ look: plainLook })));
    await plain.adapter.mount(TARGET, STATE);
    expect(plain.viewport.renderSettings.at(-1)).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(plain.adapter.getDiagnostics().builtInStyle).toBe("pbr");
  });

  it("lets an authored style win from the set tier and from the user tier, and falls back to the model style when absent", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const toonRoot = new FakeNode("ToonRoot");
    toonRoot.add(new FakeNode("Body", { material: { isMToonMaterial: true } }));
    loader.add("/api/avatar/assets/toon-model", { root: toonRoot });
    const look = resolvedLook({
      id: "look-toon",
      manifest: {},
      assets: [modelAsset("toon-model", "/api/avatar/assets/toon-model")],
    });
    await adapter.loadAppearance(
      asManifest({ ...lookDocument({ look }), render: { style: "toon" } }),
    );
    await adapter.mount(TARGET, STATE);
    expect(viewport.renderSettings.at(-1)?.style).toBe("toon");
    expect(adapter.getDiagnostics().builtInStyle).toBe("anime");

    viewport.renderSettings.length = 0;
    adapter.setRender({ render: { style: "pbr" } });
    expect(viewport.renderSettings.at(-1)).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(adapter.getDiagnostics().builtInStyle).toBe("anime");

    adapter.setRender({ render: { outline: { width: 0.6 } } });
    expect(viewport.renderSettings.at(-1)).toMatchObject({
      style: "anime",
      outline: { width: 0.6 },
    });
    adapter.setRender({ render: null });
    expect(viewport.renderSettings.at(-1)).toEqual(resolveRenderSettings({}, "anime"));
  });

  it("re-evaluates the built-in style when the look changes", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const toonRoot = new FakeNode("ToonRoot");
    toonRoot.add(new FakeNode("Body", { material: { isMToonMaterial: true } }));
    const plainRoot = new FakeNode("PlainRoot");
    const otherToonRoot = new FakeNode("OtherToonRoot");
    otherToonRoot.add(
      new FakeNode("Mesh", { material: [{ isMToonMaterial: true }, { isMToonMaterial: false }] }),
    );
    loader.add("/api/avatar/assets/look-a", { root: toonRoot });
    loader.add("/api/avatar/assets/look-b", { root: plainRoot });
    loader.add("/api/avatar/assets/look-c", { root: otherToonRoot });
    const load = (id: string, url: string) =>
      adapter.loadAppearance(
        asManifest(
          lookDocument({
            look: resolvedLook({
              id,
              manifest: {},
              assets: [modelAsset(id, url)],
            }),
          }),
        ),
      );
    await adapter.mount(TARGET, STATE);

    await load("look-a", "/api/avatar/assets/look-a");
    expect(adapter.getDiagnostics().builtInStyle).toBe("anime");
    expect(adapter.getDiagnostics().render.style).toBe("anime");

    await load("look-b", "/api/avatar/assets/look-b");
    expect(adapter.getDiagnostics().builtInStyle).toBe("pbr");
    expect(adapter.getDiagnostics().render.style).toBe("pbr");
    expect(viewport.renderSettings.at(-1)).toEqual(DEFAULT_RENDER_SETTINGS);

    await load("look-c", "/api/avatar/assets/look-c");
    expect(adapter.getDiagnostics().builtInStyle).toBe("anime");
    expect(adapter.getDiagnostics().render.style).toBe("anime");
  });

  it("considers the outfit's garments when deciding the built-in style", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const body = bodyRoot();
    const top = garmentRoot();
    top.mesh.material = { isMToonMaterial: true };
    loader.add("/api/avatar/assets/body-1-model", { root: body.root });
    loader.add("/api/avatar/assets/garment-top-model", { root: top.root });
    await adapter.loadAppearance(
      asManifest(
        bodyDocument({ body: bodyLook(), garments: [garmentLook({ id: "garment-top" })] }),
      ),
    );
    await adapter.mount(TARGET, STATE);
    expect(adapter.getDiagnostics().builtInStyle).toBe("anime");
    expect(adapter.getDiagnostics().render.style).toBe("anime");
    expect(viewport.renderSettings.at(-1)?.style).toBe("anime");
  });

  it("treats a document with a retired style value as an unknown style", async () => {
    const { adapter, loader, viewport } = makeAdapter();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-r-model", { root });
    const retiredStyle = ["koi", "katsu"].join("");
    const doc = {
      ...lookDocument({ look: blinkLook() }),
      render: { style: retiredStyle, outline: { width: 0.4 } },
    };
    await adapter.loadAppearance(asManifest(doc));
    await adapter.mount(TARGET, STATE);
    expect(viewport.renderSettings.at(-1)).toMatchObject({
      style: "pbr",
      outline: { width: 0.4 },
    });
    const warnings = adapter.getDiagnostics().warnings.join("\n");
    expect(warnings).toContain("render style");
    expect(warnings).toContain("expected one of pbr, toon, anime; dropped");
  });
});
