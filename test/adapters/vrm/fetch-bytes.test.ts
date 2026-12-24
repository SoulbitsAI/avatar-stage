import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const state = {
    registered: [] as Array<(parser: unknown) => unknown>,
    loadAsync: vi.fn(),
    parseAsync: vi.fn(),
  };
  class GLTFLoader {
    register(callback: (parser: unknown) => unknown): this {
      state.registered.push(callback);
      return this;
    }
    loadAsync(url: string): Promise<unknown> {
      return state.loadAsync(url) as Promise<unknown>;
    }
    parseAsync(data: ArrayBuffer | string, path: string): Promise<unknown> {
      return state.parseAsync(data, path) as Promise<unknown>;
    }
  }
  class VRMLoaderPlugin {
    constructor(_parser: unknown) {}
  }
  return { state, GLTFLoader, VRMLoaderPlugin };
});

vi.mock("three", () => ({}));
vi.mock("three/examples/jsm/loaders/GLTFLoader.js", () => ({ GLTFLoader: mocks.GLTFLoader }));
vi.mock("@pixiv/three-vrm", () => ({ VRMLoaderPlugin: mocks.VRMLoaderPlugin }));

import {
  VrmAdapter,
  VrmAdapterError,
  createVrmAdapter,
} from "../../../src/adapters/vrm/adapter.js";
import type { VrmBytesFetch } from "../../../src/adapters/vrm/runtime.js";
import {
  ARMATURE,
  FakeModelLoader,
  FakeNode,
  FakeSkeleton,
  bodyDocument,
  bodyLook,
  garmentLook,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

const LOOK_URL = "/api/avatar/assets/look-r-model";

function lookDocumentWithModel() {
  const look = resolvedLook({
    id: "look-r",
    manifest: {},
    assets: [modelAsset("m", LOOK_URL)],
  });
  return lookDocument({ look });
}

function bytesResponse(buffer: ArrayBuffer, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => buffer,
  };
}

beforeEach(() => {
  mocks.state.registered.length = 0;
  mocks.state.loadAsync.mockReset();
  mocks.state.parseAsync.mockReset();
});

describe("VrmAdapter — authenticated bytes fetch (fetchBytes)", () => {
  it("an adapter created with fetchBytes and without loadModel loads its model through the fetch", async () => {
    const buffer = new ArrayBuffer(16);
    const fetchBytes = vi.fn(async () => bytesResponse(buffer)) as unknown as VrmBytesFetch;
    const root = new FakeNode("LookRoot");
    mocks.state.parseAsync.mockResolvedValue({ scene: root, userData: {} });

    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { fetchBytes, createViewport: () => null, log: () => {} },
    );
    await adapter.loadAppearance(lookDocumentWithModel() as never);

    expect(fetchBytes).toHaveBeenCalledWith(LOOK_URL);
    expect(mocks.state.parseAsync).toHaveBeenCalledWith(buffer, "");
    expect(mocks.state.loadAsync).not.toHaveBeenCalled();
    expect(adapter.getSceneRoot()).toBe(root);
    expect(adapter.getDiagnostics()).toMatchObject({
      status: "ready",
      form: "r",
      libraryItemId: "look-r",
      modelLoads: 1,
    });
  });

  it("passes fetchBytes through the registry factory options (readVrmOptions)", async () => {
    const buffer = new ArrayBuffer(8);
    const fetchBytes = vi.fn(async () => bytesResponse(buffer)) as unknown as VrmBytesFetch;
    const root = new FakeNode("LookRoot");
    mocks.state.parseAsync.mockResolvedValue({ scene: root, userData: {} });

    const adapter = createVrmAdapter({
      transitionMs: 300,
      now: () => 0,
      options: { fetchBytes, createViewport: () => null, log: () => {} },
    });
    await adapter.loadAppearance(lookDocumentWithModel() as never);

    expect(fetchBytes).toHaveBeenCalledWith(LOOK_URL);
    expect(mocks.state.parseAsync).toHaveBeenCalledWith(buffer, "");
    expect(adapter.getSceneRoot()).toBe(root);
  });

  it("fails the load with model_load_failed naming the URL and status on a non-ok response", async () => {
    const fetchBytes = vi.fn(async () => bytesResponse(new ArrayBuffer(0), 401)) as unknown as VrmBytesFetch;
    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { fetchBytes, createViewport: () => null, log: () => {} },
    );

    const error = await adapter.loadAppearance(lookDocumentWithModel() as never).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(VrmAdapterError);
    expect((error as VrmAdapterError).code).toBe("model_load_failed");
    expect((error as Error).message).toContain(LOOK_URL);
    const inner = (error as Error).cause as Error | undefined;
    expect(inner?.message ?? "").toContain(LOOK_URL);
    expect(inner?.message ?? "").toContain("401");
    expect(mocks.state.parseAsync).not.toHaveBeenCalled();
    expect(mocks.state.loadAsync).not.toHaveBeenCalled();
    expect(adapter.getSceneRoot()).toBeNull();
    expect(adapter.getDiagnostics().status).toBe("failed");
  });

  it("an explicit loadModel takes precedence over fetchBytes", async () => {
    const loader = new FakeModelLoader();
    const root = new FakeNode("InjectedRoot");
    loader.add(LOOK_URL, { root });
    const fetchBytes = vi.fn(async () => bytesResponse(new ArrayBuffer(4))) as unknown as VrmBytesFetch;

    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { loadModel: loader.load, fetchBytes, createViewport: () => null, log: () => {} },
    );
    await adapter.loadAppearance(lookDocumentWithModel() as never);

    expect(loader.calls).toEqual([{ url: LOOK_URL, format: "vrm" }]);
    expect(fetchBytes).not.toHaveBeenCalled();
    expect(mocks.state.parseAsync).not.toHaveBeenCalled();
    expect(adapter.getSceneRoot()).toBe(root);
  });

  it("form B fetches and parses the body and every garment through fetchBytes", async () => {
    const bodyUrl = "/api/avatar/assets/body-1-model";
    const garmentUrl = "/api/avatar/assets/garment-top-model";
    const buffers = new Map<string, ArrayBuffer>([
      [bodyUrl, new ArrayBuffer(8)],
      [garmentUrl, new ArrayBuffer(16)],
    ]);
    const fetchBytesMock = vi.fn(async (url: string) =>
      bytesResponse(buffers.get(url) ?? new ArrayBuffer(0)),
    );
    const fetchBytes = fetchBytesMock as unknown as VrmBytesFetch;
    const bodyRoot = new FakeNode("BodyRoot");
    bodyRoot.add(new FakeNode("Body", { skinned: true, skeleton: new FakeSkeleton(ARMATURE.bones) }));
    const garmentRoot = new FakeNode("GarmentRoot");
    garmentRoot.add(
      new FakeNode("GarmentMesh", { skinned: true, skeleton: new FakeSkeleton(["Hips", "Spine"]) }),
    );
    mocks.state.parseAsync.mockImplementation(async (buffer: ArrayBuffer) => ({
      scene: buffer === buffers.get(bodyUrl) ? bodyRoot : garmentRoot,
      userData: {},
    }));

    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { fetchBytes, createViewport: () => null, log: () => {} },
    );
    await adapter.loadAppearance(
      bodyDocument({
        body: bodyLook(),
        garments: [garmentLook({ id: "garment-top" })],
      }) as never,
    );

    expect(fetchBytesMock.mock.calls.map((call) => call[0])).toEqual([bodyUrl, garmentUrl]);
    expect(mocks.state.parseAsync).toHaveBeenCalledTimes(2);
    expect(mocks.state.parseAsync).toHaveBeenNthCalledWith(1, buffers.get(bodyUrl), "");
    expect(mocks.state.parseAsync).toHaveBeenNthCalledWith(2, buffers.get(garmentUrl), "");
    expect(mocks.state.loadAsync).not.toHaveBeenCalled();
    expect(adapter.getSceneRoot()).toBe(bodyRoot);
    expect(adapter.getDiagnostics()).toMatchObject({
      status: "ready",
      form: "b",
      libraryItemId: "body-1",
      garmentIds: ["garment-top"],
    });
  });
});
