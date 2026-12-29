import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getAdapterFactory, hasAdapter, resetAdapterRegistry } from "../../../src/adapter.js";
import { BRIDGE_CHANNEL, channelOf } from "../../../src/bridge.js";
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

  it("switches garments through the setGarments action without reloading the body", async () => {
    const loader = new FakeModelLoader();
    const bodyRoot = new FakeNode("BodyRoot");
    bodyRoot.add(new FakeNode("body_skin"));
    bodyRoot.add(new FakeNode("body_cover_mune"));
    bodyRoot.add(new FakeNode("body_cover_top"));
    const braRoot = new FakeNode("BraRoot");
    const topRoot = new FakeNode("TopRoot");
    loader.add("/api/avatar/assets/body-1-model", { root: bodyRoot });
    loader.add("/api/avatar/assets/garment-bra-model", { root: braRoot });
    loader.add("/api/avatar/assets/garment-top-model", { root: topRoot });
    const document = bodyDocument({
      body: bodyLook(),
      garments: [
        garmentLook({
          id: "garment-bra",
          manifest: { armature: ARMATURE, attach: "skinned", hides: ["body_cover_mune"] },
        }),
      ],
      garmentsOff: [
        garmentLook({
          id: "garment-top",
          manifest: { armature: ARMATURE, attach: "skinned", hides: ["body_cover_top"] },
        }),
      ],
    });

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
    const adapter = stage.adapter as VrmAdapter;
    expect(loader.calls).toHaveLength(3);
    expect(bodyRoot.find("body_cover_mune")?.visible).toBe(false);
    expect(bodyRoot.find("body_cover_top")?.visible).toBe(true);
    const expressionBefore = stage.getState().expression.key;

    stage.setGarments({
      appearance_id: "appearance-1",
      garments: ["garment-top"],
      garments_off: ["garment-bra"],
    });
    stage.tick(0);

    expect(loader.calls).toHaveLength(3);
    expect(bodyRoot.find("body_cover_mune")?.visible).toBe(true);
    expect(bodyRoot.find("body_cover_top")?.visible).toBe(false);
    expect(braRoot.visible).toBe(false);
    expect(topRoot.visible).toBe(true);
    expect(adapter.getDiagnostics()).toMatchObject({
      garmentsOn: ["garment-top"],
      garmentsOff: ["garment-bra"],
    });
    // The state's expression is untouched by the switch.
    expect(stage.getState().expression.key).toBe(expressionBefore);
  });

  it("rejects a malformed setGarments action with a warning and leaves the adapter alone", async () => {
    const loader = new FakeModelLoader();
    const bodyRoot = new FakeNode("BodyRoot");
    const garmentRoot = new FakeNode("GarmentRoot");
    loader.add("/api/avatar/assets/body-1-model", { root: bodyRoot });
    loader.add("/api/avatar/assets/garment-top-model", { root: garmentRoot });
    stage = await createStage({
      manifest: bodyDocument({
        body: bodyLook(),
        garments: [garmentLook({ id: "garment-top" })],
      }) as never,
      transitionMs: 300,
      now: () => 0,
      adapterOptions: { loadModel: loader.load, createViewport: () => null, log: () => {} },
    });
    stage.dispatch({
      type: "setGarments",
      payload: { appearance_id: "", garments: [], garments_off: [] },
    });
    stage.tick(0);
    expect(
      stage.getState().warnings.some((warning) => warning.code === "unhandled_event"),
    ).toBe(true);
    expect((stage.adapter as VrmAdapter).getDiagnostics()).toMatchObject({
      garmentsOn: ["garment-top"],
      garmentsOff: [],
    });
  });

  it("routes setGarments on the appearance bridge channel", () => {
    expect(
      channelOf({
        v: 1,
        type: "stage/event",
        event: {
          type: "setGarments",
          payload: { appearance_id: "appearance-1", garments: [], garments_off: [] },
        },
      }),
    ).toBe(BRIDGE_CHANNEL.APPEARANCE);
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

  it("reports the effective built-in style in the stage snapshot (0.12.1)", async () => {
    const loader = new FakeModelLoader();
    const toonRoot = new FakeNode("ToonRoot");
    toonRoot.add(new FakeNode("Body", { material: { isMToonMaterial: true } }));
    const plainRoot = new FakeNode("PlainRoot");
    loader.add("/api/avatar/assets/toon-model", { root: toonRoot });
    loader.add("/api/avatar/assets/plain-model", { root: plainRoot });
    const toonLook = resolvedLook({
      id: "look-toon",
      manifest: {},
      assets: [modelAsset("toon-model", "/api/avatar/assets/toon-model")],
    });
    const plainLook = resolvedLook({
      id: "look-plain",
      manifest: {},
      assets: [modelAsset("plain-model", "/api/avatar/assets/plain-model")],
    });
    stage = await createStage({
      manifest: lookDocument({ look: toonLook }) as never,
      transitionMs: 300,
      now: () => 0,
      adapterOptions: { loadModel: loader.load, createViewport: () => null, log: () => {} },
    });
    expect(stage.snapshot().builtInStyle).toBe("anime");
    expect(stage.getState().builtInStyle).toBe("anime");
    expect((stage.adapter as VrmAdapter).getDiagnostics().builtInStyle).toBe("anime");

    await stage.loadAppearance(lookDocument({ look: plainLook }) as never);
    expect(stage.snapshot().builtInStyle).toBe("pbr");
    expect((stage.adapter as VrmAdapter).getDiagnostics().builtInStyle).toBe("pbr");
    expect((stage.adapter as VrmAdapter).getDiagnostics().render.style).toBe("pbr");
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
