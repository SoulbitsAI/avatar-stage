import { describe, expect, it, vi } from "vitest";

import type { AppearanceManifest, StageMountTarget } from "../../../src/adapter.js";
import { createInitialState } from "../../../src/reducer.js";
import {
  VrmAdapter,
  VrmAdapterError,
  type VrmAdapterOptions,
} from "../../../src/adapters/vrm/adapter.js";
import {
  ARMATURE,
  FakeModelLoader,
  FakeNode,
  FakeSkeleton,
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

  it("reports setView as unsupported (the VRM renderer work is phase 7-1)", () => {
    const { adapter } = makeAdapter();
    expect(adapter.setView("face")).toMatchObject({ ok: false, code: "unsupported" });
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
