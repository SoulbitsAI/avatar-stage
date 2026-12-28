import { describe, expect, it, vi } from "vitest";

import { createInitialState } from "../../../src/reducer.js";
import { estimateTextureBytes, type TextureImageInfo } from "../../../src/texture.js";
import {
  VrmAdapter,
  type VrmAdapterOptions,
  type VrmModelInspector,
} from "../../../src/adapters/vrm/adapter.js";
import type { VrmModelLoader } from "../../../src/adapters/vrm/runtime.js";
import {
  ARMATURE,
  FakeModelLoader,
  FakeNode,
  FakeSkeleton,
  FakeViewport,
  bodyDocument,
  bodyLook,
  garmentLook,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

const TARGET = {} as never;
const STATE = createInitialState({ entityId: "entity-1" });

function makeAdapter(overrides: VrmAdapterOptions = {}) {
  const loader = new FakeModelLoader();
  const viewport = new FakeViewport();
  const log = vi.fn();
  const events: unknown[] = [];
  const errors: unknown[] = [];
  const adapter = new VrmAdapter(
    { transitionMs: 300, now: () => 0 },
    {
      loadModel: loader.load,
      createViewport: () => viewport,
      log,
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error),
      ...overrides,
    },
  );
  return { adapter, loader, viewport, log, events, errors };
}

function makeBodyRoot() {
  const root = new FakeNode("BodyRoot");
  const skeleton = new FakeSkeleton(ARMATURE.bones);
  root.add(new FakeNode("Body", { skinned: true, skeleton }));
  root.add(new FakeNode("body_skin"));
  return root;
}

function makeGarmentRoot() {
  const root = new FakeNode("GarmentRoot");
  const skeleton = new FakeSkeleton(["Hips", "Spine"]);
  root.add(new FakeNode("GarmentMesh", { skinned: true, skeleton }));
  return root;
}

function lookWithModel(id = "look-r", url = `/api/avatar/assets/${id}-model`) {
  return resolvedLook({
    id,
    manifest: {},
    assets: [modelAsset(`${id}-model`, url)],
  });
}

function inspectFrom(map: Record<string, TextureImageInfo[]>): VrmModelInspector {
  return async (url) => map[url] ?? [];
}

async function waitFor(predicate: () => boolean, steps = 50): Promise<void> {
  for (let i = 0; i < steps && !predicate(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(predicate()).toBe(true);
}

describe("VrmAdapter — texture quality (0.8.0)", () => {
  it("document.textureQuality is optional: absent uses auto and emits the auto notice", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const textures: TextureImageInfo[] = [
      { name: "face_light", width: 2048, height: 2048 },
    ];
    const { adapter, loader, events, log } = makeAdapter({
      inspectModel: inspectFrom({ [url]: textures }),
    });
    const root = new FakeNode("LookRoot");
    loader.add(url, { root });
    const doc = {
      ...lookDocument({ look: lookWithModel() }),
      textureBudgetBytes: 6_000_000,
    };
    await adapter.loadAppearance(doc as never);
    await adapter.mount(TARGET, STATE);

    expect(loader.loadOptions[0]?.options?.textureCap).toBe(1024);
    expect(events).toEqual([
      {
        type: "texture_quality",
        payload: {
          quality: "auto",
          cap: 1024,
          shrunk: 1,
          estimated_bytes: estimateTextureBytes(textures, 1024),
          reason: "auto",
        },
      },
    ]);
    expect(adapter.getDiagnostics().textureQuality).toMatchObject({
      quality: "auto",
      cap: 1024,
      shrunk: 1,
      reason: "auto",
      budgetBytes: 6_000_000,
    });
    expect(adapter.getDiagnostics().warnings).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it("unknown textureQuality falls back to auto with a warning", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const textures: TextureImageInfo[] = [
      { name: "face_light", width: 2048, height: 2048 },
    ];
    const { adapter, loader, events } = makeAdapter({
      inspectModel: inspectFrom({ [url]: textures }),
    });
    loader.add(url, { root: new FakeNode("LookRoot") });
    const doc = {
      ...lookDocument({ look: lookWithModel() }),
      textureQuality: "ultra",
      textureBudgetBytes: 6_000_000,
    };
    await adapter.loadAppearance(doc as never);
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain(
      'unknown textureQuality "ultra"',
    );
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain('using "auto"');
    expect(loader.loadOptions[0]?.options?.textureCap).toBe(1024);
    expect(events[0]).toMatchObject({
      type: "texture_quality",
      payload: { quality: "auto", cap: 1024, reason: "auto", shrunk: 1 },
    });
  });

  it("an explicit level sets its cap and emits reason level, including the notice payload", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const textures: TextureImageInfo[] = [
      { name: "face_light", width: 4096, height: 4096 },
      { name: "eye_light", width: 1024, height: 1024 },
    ];
    const { adapter, loader, events } = makeAdapter({
      inspectModel: inspectFrom({ [url]: textures }),
    });
    loader.add(url, { root: new FakeNode("LookRoot") });
    const doc = {
      ...lookDocument({ look: lookWithModel() }),
      textureQuality: "medium",
    };
    await adapter.loadAppearance(doc as never);

    expect(loader.loadOptions[0]?.options?.textureCap).toBe(1024);
    expect(events).toEqual([
      {
        type: "texture_quality",
        payload: {
          quality: "medium",
          cap: 1024,
          shrunk: 1,
          estimated_bytes: estimateTextureBytes(textures, 1024),
          reason: "level",
        },
      },
    ]);
  });

  it("does not emit a notice when no texture was shrunk, and an absent field is optional", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const { adapter, loader, events } = makeAdapter({
      inspectModel: inspectFrom({
        [url]: [{ name: "small", width: 512, height: 512 }],
      }),
    });
    loader.add(url, { root: new FakeNode("LookRoot") });
    await adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureQuality: "high",
      } as never,
    );
    expect(loader.loadOptions[0]?.options?.textureCap).toBe(2048);
    expect(events).toEqual([]);
    expect(adapter.getDiagnostics().textureQuality).toMatchObject({
      quality: "high",
      cap: 2048,
      shrunk: 0,
      reason: "level",
    });
  });

  it("auto uses one cap for the whole form B model and counts body and garment textures together", async () => {
    const bodyUrl = "/api/avatar/assets/body-1-model";
    const garmentUrl = "/api/avatar/assets/garment-top-model";
    const bodyTextures: TextureImageInfo[] = [
      { name: "body_face", width: 4096, height: 4096 },
    ];
    const garmentTextures: TextureImageInfo[] = [
      { name: "top_tex", width: 2048, height: 2048 },
    ];
    const all = [...bodyTextures, ...garmentTextures];
    const { adapter, loader, events } = makeAdapter({
      inspectModel: inspectFrom({
        [bodyUrl]: bodyTextures,
        [garmentUrl]: garmentTextures,
      }),
    });
    loader.add(bodyUrl, { root: makeBodyRoot() });
    loader.add(garmentUrl, { root: makeGarmentRoot() });
    const doc = {
      ...bodyDocument({
        body: bodyLook(),
        garments: [garmentLook({ id: "garment-top" })],
      }),
      textureQuality: "auto",
      textureBudgetBytes: 20_000_000,
    };
    await adapter.loadAppearance(doc as never);

    expect(loader.loadOptions.map((call) => call.options?.textureCap)).toEqual([1024, 1024]);
    expect(events).toEqual([
      {
        type: "texture_quality",
        payload: {
          quality: "auto",
          cap: 1024,
          shrunk: 2,
          estimated_bytes: estimateTextureBytes(all, 1024),
          reason: "auto",
        },
      },
    ]);
    expect(adapter.getDiagnostics().textureQuality).toMatchObject({
      cap: 1024,
      shrunk: 2,
      reason: "auto",
      budgetBytes: 20_000_000,
    });
  });

  it("textureBudgetBytes overrides the device budget; an invalid override warns", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const textures: TextureImageInfo[] = [
      { name: "face_light", width: 2048, height: 2048 },
    ];
    const override = makeAdapter({
      inspectModel: inspectFrom({ [url]: textures }),
    });
    override.loader.add(url, { root: new FakeNode("LookRoot") });
    await override.adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureBudgetBytes: 1_000_000,
      } as never,
    );
    expect(override.loader.loadOptions[0]?.options?.textureCap).toBe(512);
    expect(override.events[0]).toMatchObject({
      payload: { cap: 512, reason: "auto", quality: "auto" },
    });

    const many: TextureImageInfo[] = Array.from({ length: 20 }, (_, i) => ({
      name: `tex-${i}`,
      width: 2048,
      height: 2048,
    }));
    const invalid = makeAdapter({
      inspectModel: inspectFrom({ [url]: many }),
    });
    invalid.loader.add(url, { root: new FakeNode("LookRoot") });
    await invalid.adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureBudgetBytes: -1,
      } as never,
    );
    const warnings = invalid.adapter.getDiagnostics().warnings.join("\n");
    expect(warnings).toContain("textureBudgetBytes");
    // Falls back to the 384 MiB default budget: high (~448 MiB) does not fit
    // 20×2048², medium (~120 MiB) does -> cap 1024.
    expect(invalid.loader.loadOptions[0]?.options?.textureCap).toBe(1024);
  });

  it("load-time OOM steps down a level, reloads, and emits the notice with reason shortage", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const textures: TextureImageInfo[] = [
      { name: "face_light", width: 1024, height: 1024 },
      { name: "eye_light", width: 512, height: 512 },
    ];
    const { adapter, loader, events, errors } = makeAdapter({
      inspectModel: inspectFrom({ [url]: textures }),
    });
    loader.add(url, {
      root: new FakeNode("LookRoot"),
      failAtCap: (cap) => (cap !== undefined && cap > 256 ? new Error("WebGL out of memory") : null),
    });
    await adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureQuality: "low",
      } as never,
    );

    expect(loader.loadOptions.map((call) => call.options?.textureCap)).toEqual([512, 256]);
    expect(events).toEqual([
      {
        type: "texture_quality",
        payload: {
          quality: "low",
          cap: 256,
          shrunk: 2,
          estimated_bytes: estimateTextureBytes(textures, 256),
          reason: "shortage",
        },
      },
    ]);
    expect(errors).toEqual([]);
    expect(adapter.getDiagnostics().status).toBe("ready");
    expect(adapter.getDiagnostics().textureQuality).toMatchObject({
      cap: 256,
      reason: "shortage",
    });
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain("stepping down to 256px");
  });

  it("a load-time shortage at the 256 px floor rejects with texture_memory_exhausted and reports it", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const { adapter, loader, events, errors } = makeAdapter({
      inspectModel: inspectFrom({
        [url]: [{ name: "face_light", width: 1024, height: 1024 }],
      }),
    });
    loader.add(url, {
      root: new FakeNode("LookRoot"),
      failAtCap: () => new Error("out of memory"),
    });
    const error = await adapter
      .loadAppearance(
        {
          ...lookDocument({ look: lookWithModel() }),
          textureQuality: "low",
        } as never,
      )
      .catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      name: "VrmAdapterError",
      code: "texture_memory_exhausted",
    });
    expect(loader.loadOptions.map((call) => call.options?.textureCap)).toEqual([512, 256]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "texture_memory_exhausted" });
    expect(events).toEqual([]);
    expect(adapter.getDiagnostics().status).toBe("failed");
    expect(adapter.getDiagnostics().warnings.join("\n")).toContain("memory exhausted");
  });

  it("runtime context loss steps down and reloads, emitting reason shortage", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const textures: TextureImageInfo[] = [
      { name: "face_light", width: 4096, height: 4096 },
    ];
    const { adapter, loader, viewport, events, errors } = makeAdapter({
      inspectModel: inspectFrom({ [url]: textures }),
    });
    loader.add(url, { root: new FakeNode("LookRoot") });
    await adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureQuality: "high",
      } as never,
    );
    await adapter.mount(TARGET, STATE);
    expect(loader.loadOptions.map((call) => call.options?.textureCap)).toEqual([2048]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      payload: { quality: "high", cap: 2048, reason: "level", shrunk: 1 },
    });

    viewport.triggerGraphicsMemoryError(new Error("WebGL context lost"));
    await waitFor(() => events.length >= 2);

    expect(loader.loadOptions.map((call) => call.options?.textureCap)).toEqual([2048, 1024]);
    expect(events[1]).toEqual({
      type: "texture_quality",
      payload: {
        quality: "high",
        cap: 1024,
        shrunk: 1,
        estimated_bytes: estimateTextureBytes(textures, 1024),
        reason: "shortage",
      },
    });
    expect(errors).toEqual([]);
    expect(adapter.getDiagnostics().status).toBe("ready");
    expect(adapter.getDiagnostics().textureQuality).toMatchObject({
      cap: 1024,
      reason: "shortage",
    });
  });

  it("runtime render OOM steps down, and a shortage at the floor reports texture_memory_exhausted", async () => {
    const url = "/api/avatar/assets/look-r-model";
    const success = makeAdapter({
      inspectModel: inspectFrom({
        [url]: [{ name: "face_light", width: 1024, height: 1024 }],
      }),
    });
    success.loader.add(url, { root: new FakeNode("LookRoot") });
    await success.adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureQuality: "medium",
      } as never,
    );
    await success.adapter.mount(TARGET, STATE);
    success.events.length = 0;

    success.viewport.failNextRender = new Error("out of memory");
    success.adapter.update(STATE, 16);
    await waitFor(() => success.events.length >= 1);
    expect(success.loader.loadOptions.map((call) => call.options?.textureCap)).toEqual([
      1024, 512,
    ]);
    expect(success.events[0]).toMatchObject({
      payload: { cap: 512, reason: "shortage", quality: "medium" },
    });

    const floor = makeAdapter({
      inspectModel: inspectFrom({
        [url]: [{ name: "face_light", width: 1024, height: 1024 }],
      }),
    });
    floor.loader.add(url, {
      root: new FakeNode("LookRoot"),
      failAtCap: (cap) => (cap !== undefined && cap <= 256 ? new Error("out of memory") : null),
    });
    await floor.adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureQuality: "low",
      } as never,
    );
    await floor.adapter.mount(TARGET, STATE);
    floor.viewport.triggerGraphicsMemoryError(new Error("context lost"));
    await waitFor(() => floor.errors.length >= 1);
    expect(floor.errors[0]).toMatchObject({ code: "texture_memory_exhausted" });
    expect(floor.adapter.getDiagnostics().status).toBe("failed");
    expect(floor.loader.loadOptions.map((call) => call.options?.textureCap)).toEqual([
      512, 256,
    ]);
  });

  it("a custom loader without inspectModel still receives the explicit cap", async () => {
    const seen: Array<number | undefined> = [];
    const loadModel: VrmModelLoader = async (_url, _format, options) => {
      seen.push(options?.textureCap);
      return { root: new FakeNode("LookRoot") };
    };
    const viewport = new FakeViewport();
    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { loadModel, createViewport: () => viewport, log: vi.fn() },
    );
    await adapter.loadAppearance(
      {
        ...lookDocument({ look: lookWithModel() }),
        textureQuality: "low",
      } as never,
    );
    expect(seen).toEqual([512]);
    expect(adapter.getDiagnostics().textureQuality).toMatchObject({
      quality: "low",
      cap: 512,
      shrunk: 0,
      reason: "level",
    });
  });
});
