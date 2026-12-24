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

const RIVE_MANIFEST = {
  artboard: "Character",
  stateMachine: "Main",
  mappings: { neutral: { input: "expr_neutral", value: true } },
  views: {
    body: { center: [0.5, 0.5], scale: 1 },
    face: { center: [0.5, 0.1], scale: 3 },
  },
};

const ARMATURE = { bones: ["Hips", "Spine"], height_m: 1.6, scale: 1 };

function riveDocument(id = "look-rive", appearanceId = "app-1"): Record<string, unknown> {
  return {
    appearance_id: appearanceId,
    set_id: "soulbits.test",
    outfit_id: "default",
    stance: "",
    nsfw: false,
    disabled: false,
    look: {
      library_item_id: id,
      name: id,
      variant: "rive",
      manifest: RIVE_MANIFEST,
      provenance: {},
      assets: [{ id: `${id}-riv`, kind: "riv", url: `/api/avatar/assets/${id}-riv` }],
    },
    body: null,
    garments: [],
    state: null,
  };
}

function vrmDocument(id = "look-vrm", appearanceId = "app-2"): Record<string, unknown> {
  return {
    appearance_id: appearanceId,
    set_id: "soulbits.test",
    outfit_id: "default",
    stance: "",
    nsfw: false,
    disabled: false,
    look: {
      library_item_id: id,
      name: id,
      variant: "vrm",
      manifest: { outfit_states: { default: { show: ["Body"], hide: [] } } },
      provenance: {},
      assets: [
        {
          id: `${id}-model`,
          kind: "model",
          mime: "model/gltf-binary",
          url: `/api/avatar/assets/${id}-model`,
        },
      ],
    },
    body: null,
    garments: [],
    state: null,
  };
}

function vrmBodyDocument(bodyId = "body-1", garmentId = "garment-top"): Record<string, unknown> {
  return {
    appearance_id: "app-b",
    set_id: "soulbits.test",
    outfit_id: "clothed",
    stance: "",
    nsfw: false,
    disabled: false,
    look: null,
    body: {
      library_item_id: bodyId,
      name: bodyId,
      variant: "vrm",
      manifest: { armature: ARMATURE },
      provenance: {},
      assets: [{ id: `${bodyId}-model`, kind: "model", url: `/api/avatar/assets/${bodyId}-model` }],
    },
    garments: [
      {
        library_item_id: garmentId,
        name: garmentId,
        variant: "vrm",
        manifest: { armature: ARMATURE, attach: "skinned" },
        provenance: {},
        assets: [
          {
            id: `${garmentId}-model`,
            kind: "model",
            flags: { garment: true },
            url: `/api/avatar/assets/${garmentId}-model`,
          },
        ],
      },
    ],
    state: null,
  };
}

interface AdapterBehaviour {
  failLoad?: Error;
  failMount?: Error;
}

class SwapRecordingAdapter implements StageAdapter {
  readonly loads: unknown[] = [];
  readonly mounts: StageMountTarget[] = [];
  readonly viewCalls: Array<{ view: unknown; options: unknown }> = [];
  destroyed = false;

  constructor(
    readonly variant: string,
    private readonly events: string[],
    private readonly behaviour: AdapterBehaviour = {},
  ) {}

  mount(target: StageMountTarget, _state: AvatarStageState): void {
    this.mounts.push(target);
    this.events.push(`${this.variant}.mount`);
    if (this.behaviour.failMount) throw this.behaviour.failMount;
  }

  update(_state: AvatarStageState, _dtMs: number): void {}

  setSpeaking(): void {}

  loadAppearance(manifest: AppearanceManifest | AppearanceDocument): void {
    this.loads.push(manifest);
    this.events.push(`${this.variant}.load`);
    if (this.behaviour.failLoad) throw this.behaviour.failLoad;
  }

  transition(): void {}

  setView(view: unknown, options?: unknown): { ok: false; code: "unsupported"; reason: string } {
    this.viewCalls.push({ view, options });
    return { ok: false, code: "unsupported", reason: "recording adapter" };
  }

  destroy(): void {
    this.destroyed = true;
    this.events.push(`${this.variant}.destroy`);
  }
}

interface VariantRecord {
  variant: string;
  options: AdapterCreateOptions[];
  adapters: SwapRecordingAdapter[];
}

function installVariant(
  variant: string,
  events: string[],
  behaviours: AdapterBehaviour[] = [],
): VariantRecord {
  const record: VariantRecord = { variant, options: [], adapters: [] };
  registerAdapter(variant, (options) => {
    record.options.push(options);
    const behaviour = behaviours[record.adapters.length] ?? {};
    const adapter = new SwapRecordingAdapter(variant, events, behaviour);
    record.adapters.push(adapter);
    events.push(`${variant}.create`);
    return adapter;
  });
  return record;
}

const TARGET = { id: "stage-root" } as unknown as StageMountTarget;
const TARGET_B = { id: "stage-root-b" } as unknown as StageMountTarget;

beforeEach(() => {
  resetAdapterRegistry();
});

afterEach(() => {
  resetAdapterRegistry();
});

describe("stage cross-variant loadAppearance", () => {
  it("swaps Rive to VRM: destroys the old adapter, creates the new one with the same create options, loads and mounts it on the same target", async () => {
    const events: string[] = [];
    const rive = installVariant("rive", events);
    const vrm = installVariant("vrm", events);
    const adapterOptions = { token: "secret-token" };
    const clock = () => 1234;
    const riveDoc = riveDocument();
    const vrmDoc = vrmBodyDocument();

    const stage = await createStage({
      manifest: riveDoc as never,
      canvas: TARGET,
      transitionMs: 250,
      now: clock,
      adapterOptions,
    });

    const riveAdapter = rive.adapters[0]!;
    expect(stage.variant).toBe("rive");
    expect(stage.adapter).toBe(riveAdapter);
    expect(rive.options[0]).toMatchObject({ target: TARGET, transitionMs: 250 });
    expect(rive.options[0]?.now).toBe(clock);
    expect(rive.options[0]?.options).toBe(adapterOptions);
    expect(riveAdapter.loads).toEqual([riveDoc]);
    expect(riveAdapter.mounts).toEqual([TARGET]);

    events.length = 0;
    await stage.loadAppearance(vrmDoc as never);

    expect(events).toEqual(["rive.destroy", "vrm.create", "vrm.load", "vrm.mount"]);
    expect(riveAdapter.destroyed).toBe(true);
    expect(vrm.adapters).toHaveLength(1);
    const vrmAdapter = vrm.adapters[0]!;
    expect(vrm.options[0]).toMatchObject({ target: TARGET, transitionMs: 250 });
    expect(vrm.options[0]?.now).toBe(clock);
    expect(vrm.options[0]?.options).toBe(adapterOptions);
    expect(vrmAdapter.loads).toHaveLength(1);
    expect(vrmAdapter.loads[0]).toBe(vrmDoc);
    expect(vrmAdapter.mounts).toEqual([TARGET]);
    expect(stage.adapter).toBe(vrmAdapter);
    expect(stage.variant).toBe("vrm");
    expect(stage.getManifest()).toBe(vrmDoc);
    expect(stage.getMountedLookId()).toBe("body-1");

    stage.destroy();
    expect(vrmAdapter.destroyed).toBe(true);
    expect(riveAdapter.destroyed).toBe(true);
  });

  it("swaps VRM to Rive and re-resolves the views from the new look's manifest", async () => {
    const events: string[] = [];
    const vrm = installVariant("vrm", events);
    const rive = installVariant("rive", events);
    const vrmDoc = vrmDocument();
    const riveDoc = riveDocument();

    const stage = await createStage({
      manifest: vrmDoc as never,
      canvas: TARGET,
      transitionMs: 200,
      now: () => 0,
    });
    // Ask for the face view before the swap: after it the named target follows
    // the rive look's own `views` preset.
    stage.setView("face", { durationMs: 0 });
    stage.tick(0);
    const vrmAdapter = vrm.adapters[0]!;
    expect(stage.variant).toBe("vrm");
    expect(stage.snapshot().view.target).toEqual({ center: [0.5, 0.22], scale: 2 });

    events.length = 0;
    await stage.loadAppearance(riveDoc as never);

    expect(events).toEqual(["vrm.destroy", "rive.create", "rive.load", "rive.mount"]);
    expect(vrmAdapter.destroyed).toBe(true);
    const riveAdapter = rive.adapters[0]!;
    expect(riveAdapter.loads).toEqual([riveDoc]);
    expect(riveAdapter.mounts).toEqual([TARGET]);
    expect(stage.adapter).toBe(riveAdapter);
    expect(stage.variant).toBe("rive");
    expect(stage.getManifest()).toBe(riveDoc);
    expect(stage.getMountedLookId()).toBe("look-rive");
    expect(stage.getViews().face).toEqual({ center: [0.5, 0.1], scale: 3 });
    expect(stage.snapshot().view.target).toEqual({ center: [0.5, 0.1], scale: 3 });
    expect(riveAdapter.viewCalls.at(-1)).toMatchObject({
      view: { center: [0.5, 0.1], scale: 3 },
      options: { durationMs: 0 },
    });
    stage.destroy();
  });

  it("mounts the swapped-in adapter on the target passed to stage.mount(target)", async () => {
    const events: string[] = [];
    const rive = installVariant("rive", events);
    const vrm = installVariant("vrm", events);
    const riveDoc = riveDocument();
    const vrmDoc = vrmDocument();

    // No create-time canvas: the host mounts explicitly.
    const stage = await createStage({
      variant: "rive",
      manifest: riveDoc as never,
      transitionMs: 200,
      now: () => 0,
    });
    const riveAdapter = rive.adapters[0]!;
    expect(riveAdapter.loads).toEqual([riveDoc]);
    expect(riveAdapter.mounts).toEqual([]);

    await stage.mount(TARGET);
    expect(riveAdapter.mounts).toEqual([TARGET]);

    // Re-mount on another target: that becomes the current mount target.
    await stage.mount(TARGET_B);
    expect(riveAdapter.mounts).toEqual([TARGET, TARGET_B]);

    events.length = 0;
    await stage.loadAppearance(vrmDoc as never);

    expect(events).toEqual(["rive.destroy", "vrm.create", "vrm.load", "vrm.mount"]);
    const vrmAdapter = vrm.adapters[0]!;
    expect(vrm.options[0]?.target).toBe(TARGET_B);
    expect(vrmAdapter.mounts).toEqual([TARGET_B]);
    expect(stage.adapter).toBe(vrmAdapter);
    stage.destroy();
  });

  it("legacy manifests also swap by their own variant", async () => {
    const events: string[] = [];
    const rive = installVariant("rive", events);
    const vrm = installVariant("vrm", events);
    const legacyRive: AppearanceManifest = {
      id: "binding-rive",
      variant: "rive",
      library_item_id: "item-rive",
    };
    const legacyVrm: AppearanceManifest = {
      id: "binding-vrm",
      variant: "vrm",
      library_item_id: "item-vrm",
    };

    const stage = await createStage({
      variant: "rive",
      manifest: legacyRive,
      canvas: TARGET,
      now: () => 0,
    });
    expect(stage.variant).toBe("rive");

    events.length = 0;
    await stage.loadAppearance(legacyVrm);

    expect(events).toEqual(["rive.destroy", "vrm.create", "vrm.load", "vrm.mount"]);
    expect(rive.adapters[0]!.destroyed).toBe(true);
    expect(vrm.adapters[0]!.loads).toEqual([legacyVrm]);
    expect(vrm.adapters[0]!.mounts).toEqual([TARGET]);
    expect(stage.variant).toBe("vrm");
    expect(stage.adapter).toBe(vrm.adapters[0]);
    expect(stage.getManifest()).toBe(legacyVrm);
    expect(stage.getMountedLookId()).toBe("item-vrm");
    stage.destroy();
  });

  it("a failing swap leaves no adapter and nothing drawn; a later load recovers", async () => {
    const events: string[] = [];
    const rive = installVariant("rive", events);
    const vrm = installVariant("vrm", events, [
      { failLoad: new Error("model 401") },
      {}, // the retry succeeds
    ]);
    const riveDoc = riveDocument();
    const vrmDoc = vrmDocument();

    const stage = await createStage({
      manifest: riveDoc as never,
      canvas: TARGET,
      now: () => 0,
    });
    const riveAdapter = rive.adapters[0]!;

    events.length = 0;
    const failure = await stage.loadAppearance(vrmDoc as never).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("model 401");
    // The old adapter is destroyed, the new one was created, failed to load and
    // was destroyed too: no adapter, nothing drawn.
    expect(events).toEqual(["rive.destroy", "vrm.create", "vrm.load", "vrm.destroy"]);
    expect(riveAdapter.destroyed).toBe(true);
    expect(vrm.adapters[0]!.destroyed).toBe(true);
    expect(stage.adapter).toBeNull();
    expect(stage.variant).toBe("vrm");
    expect(stage.getManifest()).toBeNull();
    expect(stage.getMountedLookId()).toBeNull();

    // The stage tolerates a missing adapter: update/tick, setSpeaking, setView
    // and destroy do not throw.
    expect(() => stage.tick(16)).not.toThrow();
    stage.setSpeaking("aa", 0.5);
    stage.setView("face", { durationMs: 0 });
    expect(() => stage.tick(32)).not.toThrow();

    // A later load creates an adapter again and mounts it on the same target.
    events.length = 0;
    const riveDocB = riveDocument("look-rive-b", "app-3");
    await stage.loadAppearance(riveDocB as never);
    expect(events).toEqual(["rive.create", "rive.load", "rive.mount"]);
    expect(rive.adapters).toHaveLength(2);
    const recovered = rive.adapters[1]!;
    expect(recovered.loads).toEqual([riveDocB]);
    expect(recovered.mounts).toEqual([TARGET]);
    expect(stage.adapter).toBe(recovered);
    expect(stage.variant).toBe("rive");
    expect(stage.getManifest()).toBe(riveDocB);
    expect(stage.getMountedLookId()).toBe("look-rive-b");

    // And swapping back to VRM retries with a fresh adapter (factory call 2).
    events.length = 0;
    await stage.loadAppearance(vrmDoc as never);
    expect(events).toEqual(["rive.destroy", "vrm.create", "vrm.load", "vrm.mount"]);
    expect(vrm.adapters).toHaveLength(2);
    const vrmAdapter = vrm.adapters[1]!;
    expect(vrmAdapter.mounts).toEqual([TARGET]);
    expect(stage.adapter).toBe(vrmAdapter);
    expect(stage.variant).toBe("vrm");
    expect(stage.getManifest()).toBe(vrmDoc);
    expect(stage.getMountedLookId()).toBe("look-vrm");

    // destroy tolerates the adapter and is idempotent.
    stage.destroy();
    expect(vrmAdapter.destroyed).toBe(true);
    expect(stage.adapter).toBeNull();
    expect(() => stage.destroy()).not.toThrow();
    expect(() => stage.tick(48)).toThrowError(/destroyed/);
  });

  it("a swap whose mount fails also leaves no adapter and rejects with mount_failed", async () => {
    const events: string[] = [];
    installVariant("rive", events);
    const vrm = installVariant("vrm", events, [{ failMount: new Error("no webgl2") }]);
    const riveDoc = riveDocument();
    const vrmDoc = vrmDocument();

    const stage = await createStage({
      manifest: riveDoc as never,
      canvas: TARGET,
      now: () => 0,
    });

    await expect(stage.loadAppearance(vrmDoc as never)).rejects.toMatchObject({
      name: "StageError",
      code: "mount_failed",
    });
    expect(stage.adapter).toBeNull();
    expect(stage.getManifest()).toBeNull();
    expect(stage.getMountedLookId()).toBeNull();
    expect(vrm.adapters[0]!.destroyed).toBe(true);

    // Mounting with no adapter is refused with a typed error, but the target
    // is remembered for the next load.
    await expect(stage.mount(TARGET_B)).rejects.toMatchObject({
      name: "StageError",
      code: "adapter_not_registered",
    });
    stage.destroy();
  });

  it("same-variant loads are unchanged: no swap, same adapter, no re-mount", async () => {
    const events: string[] = [];
    const rive = installVariant("rive", events);
    const riveDocA = riveDocument("look-a", "app-a");
    const riveDocB = riveDocument("look-b", "app-b");

    const stage = await createStage({
      manifest: riveDocA as never,
      canvas: TARGET,
      now: () => 0,
    });
    const riveAdapter = rive.adapters[0]!;
    events.length = 0;

    await stage.loadAppearance(riveDocB as never);

    expect(events).toEqual(["rive.load"]);
    expect(rive.adapters).toHaveLength(1);
    expect(riveAdapter.destroyed).toBe(false);
    expect(riveAdapter.loads).toEqual([riveDocA, riveDocB]);
    expect(riveAdapter.mounts).toEqual([TARGET]);
    expect(stage.adapter).toBe(riveAdapter);
    expect(stage.variant).toBe("rive");
    expect(stage.getManifest()).toBe(riveDocB);
    expect(stage.getMountedLookId()).toBe("look-b");

    // A legacy manifest of the same variant goes to the same adapter as well.
    const legacy: AppearanceManifest = {
      id: "binding-1",
      variant: "rive",
      library_item_id: "item-1",
    };
    events.length = 0;
    await stage.loadAppearance(legacy);
    expect(events).toEqual(["rive.load"]);
    expect(rive.adapters).toHaveLength(1);
    expect(riveAdapter.loads.at(-1)).toBe(legacy);
    expect(stage.getMountedLookId()).toBe("item-1");
    stage.destroy();
  });

  it("an unregistered variant still rejects with adapter_not_registered and leaves the current adapter untouched", async () => {
    const events: string[] = [];
    const rive = installVariant("rive", events);
    const riveDoc = riveDocument();
    const vrmDoc = vrmDocument();

    const stage = await createStage({
      manifest: riveDoc as never,
      canvas: TARGET,
      now: () => 0,
    });
    const riveAdapter = rive.adapters[0]!;
    events.length = 0;

    await expect(stage.loadAppearance(vrmDoc as never)).rejects.toMatchObject({
      name: "StageError",
      code: "adapter_not_registered",
    });

    expect(events).toEqual([]);
    expect(riveAdapter.destroyed).toBe(false);
    expect(stage.adapter).toBe(riveAdapter);
    expect(stage.variant).toBe("rive");
    expect(stage.getManifest()).toBe(riveDoc);
    expect(stage.getMountedLookId()).toBe("look-rive");
    stage.destroy();
  });
});
