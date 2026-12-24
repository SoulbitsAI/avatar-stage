import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  registerAdapter,
  resetAdapterRegistry,
  type AdapterCreateOptions,
  type AppearanceManifest,
  type StageAdapter,
  type StageMountTarget,
} from "../src/adapter.js";
import type { AppearanceDocument } from "../src/document.js";
import type { AvatarStageState } from "../src/reducer.js";
import { createStage } from "../src/stage.js";
import type { Viseme } from "../src/viseme.js";
import {
  RiveAdapter,
  registerRiveAdapter,
} from "../src/adapters/rive/adapter.js";
import { FakeRuntime, fakeCanvas } from "./adapters/rive/fakes.js";
import { VrmAdapter, registerVrmAdapter } from "../src/adapters/vrm/adapter.js";
import {
  ARMATURE,
  FakeModelLoader,
  FakeNode,
  bodyDocument,
  bodyLook,
  garmentLook,
} from "./adapters/vrm/fakes.js";

const RIVE_MANIFEST = {
  artboard: "Character",
  stateMachine: "Main",
  mappings: { neutral: { input: "expr_neutral", value: true } },
};

function riveLook(
  id = "look-front",
  manifest: Record<string, unknown> = RIVE_MANIFEST,
): Record<string, unknown> {
  return {
    library_item_id: id,
    name: id,
    variant: "rive",
    manifest,
    provenance: {},
    assets: [{ id: `${id}-riv`, kind: "riv", url: `/api/avatar/assets/${id}-riv` }],
  };
}

function vrmLook(id = "look-vrm"): Record<string, unknown> {
  return {
    library_item_id: id,
    name: id,
    variant: "vrm",
    manifest: {
      outfit_states: {
        default: { show: ["Body"], hide: ["BodyAlt"] },
        alt: { show: ["BodyAlt"], hide: ["Body"] },
      },
    },
    provenance: {},
    assets: [
      {
        id: `${id}-model`,
        kind: "model",
        mime: "model/gltf-binary",
        url: `/api/avatar/assets/${id}-model`,
      },
    ],
  };
}

function formR(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appearance_id: "app-1",
    set_id: "soulbits.test",
    outfit_id: "default",
    stance: "",
    nsfw: false,
    disabled: false,
    look: riveLook(),
    body: null,
    garments: [],
    state: null,
    ...overrides,
  };
}

function formS(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return formR({ look: vrmLook(), state: "alt", ...overrides });
}

function formB(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return formR({
    look: null,
    body: bodyLook(),
    garments: [garmentLook({ id: "garment-top", manifest: { armature: ARMATURE } })],
    state: null,
    ...overrides,
  });
}

class RecordingAdapter implements StageAdapter {
  readonly loads: unknown[] = [];
  readonly mounted: StageMountTarget[] = [];
  filled = 0;

  constructor(readonly variant: string) {}

  mount(target: StageMountTarget): void {
    this.mounted.push(target);
  }

  update(_state: AvatarStageState, _dtMs: number): void {}

  setSpeaking(_viseme: Viseme | null, _amplitude: number): void {}

  loadAppearance(manifest: AppearanceManifest | AppearanceDocument): void {
    this.loads.push(manifest);
  }

  transition(): void {}

  setView(): { ok: false; code: "unsupported"; reason: string } {
    return { ok: false, code: "unsupported", reason: "recording adapter" };
  }

  destroy(): void {
    this.filled += 1;
  }
}

function installRecording(variant: string): {
  adapter: RecordingAdapter;
  created: AdapterCreateOptions[];
} {
  const adapter = new RecordingAdapter(variant);
  const created: AdapterCreateOptions[] = [];
  registerAdapter(variant, (options) => {
    created.push(options);
    return adapter;
  });
  return { adapter, created };
}

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const TARGET = { tagName: "DIV" } as unknown as StageMountTarget;

beforeEach(() => {
  resetAdapterRegistry();
});

afterEach(() => {
  resetAdapterRegistry();
});

describe("stage accepts the appearance document directly", () => {
  it("mounts a form R document with the rive variant (derived from look.variant)", async () => {
    const { adapter, created } = installRecording("rive");
    const document = formR();

    const stage = await createStage({
      manifest: document as never,
      canvas: TARGET,
      now: () => 0,
    });

    expect(stage.variant).toBe("rive");
    expect(created).toHaveLength(1);
    // The adapter receives the document itself (no wrapper).
    expect(adapter.loads).toHaveLength(1);
    expect(adapter.loads[0]).toBe(document);
    expect(adapter.mounted).toEqual([TARGET]);
    expect(stage.getManifest()).toBe(document);
    expect(stage.getMountedLookId()).toBe("look-front");
    stage.destroy();
  });

  it("mounts a form R document through the real Rive adapter", async () => {
    registerRiveAdapter();
    const runtime = new FakeRuntime({
      inputs: [{ name: "expr_neutral", type: "bool" }],
      artboards: [{ name: "Character", stateMachines: ["Main"] }],
    });

    const stage = await createStage({
      manifest: formR() as never,
      canvas: fakeCanvas(),
      transitionMs: 300,
      now: () => 0,
      adapterOptions: {
        runtimeLoader: async () => runtime,
        fetchBytes: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(16),
        }),
        document: null,
        log: () => {},
      },
    });

    expect(stage.variant).toBe("rive");
    const adapter = stage.adapter as RiveAdapter;
    expect(adapter).toBeInstanceOf(RiveAdapter);
    expect(adapter.getDiagnostics()).toMatchObject({
      status: "ready",
      manifestId: "app-1",
      artboardName: "Character",
      stateMachineName: "Main",
      expressionKey: "neutral",
    });
    expect(runtime.instances).toHaveLength(1);
    stage.destroy();
  });

  it("mounts a form B document with the vrm adapter registered (variant from body.variant)", async () => {
    registerVrmAdapter();
    const loader = new FakeModelLoader();
    const bodyRoot = new FakeNode("BodyRoot");
    const garmentRoot = new FakeNode("GarmentRoot");
    loader.add("/api/avatar/assets/body-1-model", { root: bodyRoot });
    loader.add("/api/avatar/assets/garment-top-model", { root: garmentRoot });

    const document = formB();
    const stage = await createStage({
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
    expect(adapter).toBeInstanceOf(VrmAdapter);
    expect(adapter.getSceneRoot()).toBe(bodyRoot);
    expect(adapter.getDiagnostics()).toMatchObject({
      status: "ready",
      form: "b",
      libraryItemId: "body-1",
      garmentIds: ["garment-top"],
    });
    stage.destroy();
  });

  it("refuses a form B document on a non-vrm adapter and mounts nothing", async () => {
    const { adapter, created } = installRecording("rive");

    await expect(
      createStage({
        variant: "rive",
        manifest: formB() as never,
        canvas: TARGET,
        now: () => 0,
      }),
    ).rejects.toMatchObject({ name: "StageError", code: "document_unsupported" });

    // Nothing was created, loaded or mounted.
    expect(created).toHaveLength(0);
    expect(adapter.loads).toEqual([]);
    expect(adapter.mounted).toEqual([]);

    // A form B document whose body names a non-vrm variant is refused the same way.
    const sheetBody = formB({ body: bodyLook(), garments: [] });
    (sheetBody.body as Record<string, unknown>).variant = "sheet";
    await expect(
      createStage({ manifest: sheetBody as never, canvas: TARGET, now: () => 0 }),
    ).rejects.toMatchObject({ name: "StageError", code: "document_unsupported" });
  });

  it("refuses an invalid document before creating an adapter", async () => {
    const { adapter, created } = installRecording("vrm");

    await expect(
      createStage({
        variant: "vrm",
        manifest: { appearance_id: "app-1", look: null, body: null } as never,
        now: () => 0,
      }),
    ).rejects.toMatchObject({ name: "StageError", code: "manifest_invalid" });

    await expect(
      createStage({
        variant: "vrm",
        manifest: { appearance_id: "app-1", look: { variant: "vrm" } } as never,
        now: () => 0,
      }),
    ).rejects.toMatchObject({ name: "StageError", code: "manifest_invalid" });

    expect(created).toHaveLength(0);
    expect(adapter.loads).toEqual([]);
  });

  it("refuses a document whose variant has no registered adapter", async () => {
    await expect(
      createStage({ manifest: formR() as never, canvas: TARGET, now: () => 0 }),
    ).rejects.toMatchObject({ name: "StageError", code: "adapter_not_registered" });
  });

  it("uses the look manifest's views/anchors for the stage view presets", async () => {
    installRecording("rive");
    const views = {
      body: { center: [0.5, 0.5], scale: 1 },
      face: { center: [0.25, 0.25], scale: 3 },
    };
    const document = formR({ look: riveLook("look-front", { ...RIVE_MANIFEST, views }) });
    const stage = await createStage({ manifest: document as never, now: () => 0 });
    expect(stage.getViews().face).toEqual({ center: [0.25, 0.25], scale: 3 });
    stage.destroy();
  });

  it("loadAppearance with a document whose look id differs re-seeds the look", async () => {
    const { adapter } = installRecording("rive");
    const docA = formR({ appearance_id: "app-1", look: riveLook("look-a") });
    const docB = formR({ appearance_id: "app-2", stance: "seated", look: riveLook("look-b") });

    const stage = await createStage({ manifest: docA as never, now: () => 0 });
    expect(stage.getMountedLookId()).toBe("look-a");
    expect(stage.getManifest()).toBe(docA);
    expect(adapter.loads).toEqual([docA]);

    // A different look id: re-seeded — the adapter receives the new document
    // and the mounted look id follows it.
    await stage.loadAppearance(docB as never);
    expect(adapter.loads).toEqual([docA, docB]);
    expect(adapter.loads[1]).toBe(docB);
    expect(stage.getMountedLookId()).toBe("look-b");
    expect(stage.getManifest()).toBe(docB);

    // The same look id (another stance on the same look): not a re-seed.
    const docB2 = formR({ appearance_id: "app-2", stance: "standing", look: riveLook("look-b") });
    await stage.loadAppearance(docB2 as never);
    expect(adapter.loads).toHaveLength(3);
    expect(stage.getMountedLookId()).toBe("look-b");
    expect(stage.getManifest()).toBe(docB2);
    stage.destroy();
  });

  it("loadAppearance with an unregistered document variant rejects and leaves the current adapter untouched", async () => {
    const { adapter } = installRecording("rive");
    const docA = formR();

    const stage = await createStage({ manifest: docA as never, now: () => 0 });
    // A form B document names its own variant (`body.variant` = vrm); no vrm
    // adapter is registered here, so the load is refused before any swap.
    await expect(stage.loadAppearance(formB() as never)).rejects.toMatchObject({
      name: "StageError",
      code: "adapter_not_registered",
    });

    expect(adapter.loads).toEqual([docA]);
    expect(stage.adapter).toBe(adapter);
    expect(stage.variant).toBe("rive");
    expect(stage.getManifest()).toBe(docA);
    expect(stage.getMountedLookId()).toBe("look-front");

    // A document whose own variant cannot render its form (form B with a rive
    // body) is refused outright.
    const brokenFormB = formB();
    (brokenFormB.body as Record<string, unknown>).variant = "rive";
    await expect(stage.loadAppearance(brokenFormB as never)).rejects.toMatchObject({
      name: "StageError",
      code: "document_unsupported",
    });
    expect(adapter.loads).toEqual([docA]);
    expect(stage.adapter).toBe(adapter);
    stage.destroy();
  });

  it("fetches appearance documents through createStage and loadAppearanceUrl", async () => {
    const { adapter } = installRecording("rive");
    const docA = formR({ appearance_id: "app-a", look: riveLook("look-a") });
    const docB = formR({ appearance_id: "app-b", stance: "seated", look: riveLook("look-b") });
    const documents: Record<string, unknown> = {
      "https://engine.local/api/avatar/appearances/a/manifest": docA,
      "https://engine.local/api/avatar/appearances/b/manifest": docB,
    };
    const fetchImpl = async (url: string) => jsonResponse(documents[url]);

    const stage = await createStage({
      manifestUrl: "https://engine.local/api/avatar/appearances/a/manifest",
      fetchImpl,
      now: () => 0,
    });
    expect(stage.variant).toBe("rive");
    expect(stage.getMountedLookId()).toBe("look-a");

    const loaded = await stage.loadAppearanceUrl(
      "https://engine.local/api/avatar/appearances/b/manifest",
    );
    expect(loaded).toBe(docB);
    expect(adapter.loads).toEqual([docA, docB]);
    expect(stage.getMountedLookId()).toBe("look-b");
    stage.destroy();
  });

  it("keeps the legacy stage manifest path unchanged", async () => {
    const { adapter } = installRecording("fake");
    const legacy: AppearanceManifest = {
      id: "binding-1",
      variant: "fake",
      library_item_id: "item-1",
      assets: [],
    };

    const stage = await createStage({
      variant: "fake",
      manifest: legacy,
      canvas: TARGET,
      now: () => 0,
    });
    expect(stage.variant).toBe("fake");
    expect(adapter.loads).toHaveLength(1);
    expect(adapter.loads[0]).toBe(legacy);
    expect(stage.getManifest()).toBe(legacy);
    expect(stage.getMountedLookId()).toBe("item-1");

    // Mismatch and missing id/variant behave as before.
    await expect(
      createStage({ variant: "fake", manifest: { ...legacy, variant: "vrm" }, now: () => 0 }),
    ).rejects.toMatchObject({ code: "manifest_variant_mismatch" });
    await expect(
      createStage({ variant: "fake", manifest: { variant: "fake" } as never, now: () => 0 }),
    ).rejects.toMatchObject({ code: "manifest_invalid" });

    // A legacy manifest without library_item_id has no mounted look id.
    await stage.loadAppearance({ id: "binding-2", variant: "fake" });
    expect(stage.getMountedLookId()).toBeNull();
    expect(stage.getManifest()).toEqual({ id: "binding-2", variant: "fake" });
    stage.destroy();
  });

  it("form S documents mount through the stage with their state intact", async () => {
    const { adapter } = installRecording("vrm");
    const document = formS({ state: "alt" });
    const stage = await createStage({ manifest: document as never, now: () => 0 });
    expect(stage.variant).toBe("vrm");
    expect(adapter.loads[0]).toBe(document);
    expect((adapter.loads[0] as Record<string, unknown>).state).toBe("alt");
    expect(stage.getMountedLookId()).toBe("look-vrm");
    stage.destroy();
  });

  it("refuses a form B document built inline (garments) on a non-vrm adapter", async () => {
    const { created } = installRecording("sheet");
    const document = bodyDocument({ body: bodyLook(), garments: [] });
    await expect(
      createStage({ variant: "sheet", manifest: document as never, canvas: TARGET, now: () => 0 }),
    ).rejects.toMatchObject({ name: "StageError", code: "document_unsupported" });
    expect(created).toHaveLength(0);
  });
});
