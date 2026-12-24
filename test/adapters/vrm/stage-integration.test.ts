import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getAdapterFactory, hasAdapter, resetAdapterRegistry } from "../../../src/adapter.js";
import { createStage, type Stage } from "../../../src/stage.js";
import { VrmAdapter, registerVrmAdapter } from "../../../src/adapters/vrm/adapter.js";
import "../../../src/adapters/vrm/index.js";
import {
  ARMATURE,
  FakeModelLoader,
  FakeNode,
  bodyDocument,
  bodyLook,
  garmentLook,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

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

describe("createStage + vrm adapter", () => {
  it("registers the variant from the entry point", () => {
    expect(hasAdapter("vrm")).toBe(true);
    expect(getAdapterFactory("vrm")).toBeTypeOf("function");
  });

  it("mounts a form B document as fetched, deriving the vrm variant from body.variant", async () => {
    const loader = new FakeModelLoader();
    const bodyRoot = new FakeNode("BodyRoot");
    const garmentRoot = new FakeNode("GarmentRoot");
    loader.add("/api/avatar/assets/body-1-model", { root: bodyRoot });
    loader.add("/api/avatar/assets/garment-top-model", { root: garmentRoot });

    const document = bodyDocument({
      body: bodyLook(),
      garments: [
        garmentLook({
          id: "garment-top",
          manifest: { armature: ARMATURE, attach: "skinned", hides: ["body_cover_top"] },
        }),
      ],
    });

    // No `variant` option and no wrapper: the document is mounted as fetched.
    stage = await createStage({
      manifest: document as never,
      transitionMs: 300,
      now: () => 0,
      adapterOptions: {
        loadModel: loader.load,
        createViewport: () => null,
        log: () => {},
      },
    });

    expect(stage.variant).toBe("vrm");
    expect(stage.getManifest()).toBe(document);
    expect(stage.getMountedLookId()).toBe("body-1");
    const adapter = stage.adapter as VrmAdapter;
    expect(adapter.getSceneRoot()).toBe(bodyRoot);
    expect(adapter.getDiagnostics()).toMatchObject({
      status: "ready",
      form: "b",
      garmentIds: ["garment-top"],
    });
    expect(bodyRoot.children).toContain(garmentRoot);
  });

  it("mounts a legacy resolved vrm look through the stage", async () => {
    const loader = new FakeModelLoader();
    const root = new FakeNode("LookRoot");
    loader.add("/api/avatar/assets/look-r-model", { root });
    const look = resolvedLook({
      id: "look-r",
      manifest: {},
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });

    stage = await createStage({
      variant: "vrm",
      manifest: { ...look, id: "binding-1" } as never,
      transitionMs: 300,
      now: () => 0,
      adapterOptions: { loadModel: loader.load, createViewport: () => null, log: () => {} },
    });

    expect((stage.adapter as VrmAdapter).getSceneRoot()).toBe(root);
    expect((stage.adapter as VrmAdapter).getDiagnostics().form).toBe("r");
  });

  it("refuses a document whose look is another variant, before anything is mounted", async () => {
    const loader = new FakeModelLoader();
    const riveLook = resolvedLook({ id: "look-rive", variant: "rive", manifest: {} });
    await expect(
      createStage({
        variant: "vrm",
        manifest: lookDocument({ look: riveLook }) as never,
        transitionMs: 300,
        now: () => 0,
        adapterOptions: { loadModel: loader.load, createViewport: () => null, log: () => {} },
      }),
    ).rejects.toMatchObject({ name: "StageError", code: "document_unsupported" });
    expect(loader.calls).toHaveLength(0);
  });
});
