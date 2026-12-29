import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const state = {
    registered: [] as Array<(parser: unknown) => unknown>,
    pluginParsers: [] as unknown[],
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
    constructor(parser: unknown) {
      state.pluginParsers.push(parser);
    }
  }
  return { state, GLTFLoader, VRMLoaderPlugin };
});

vi.mock("three", () => ({}));
vi.mock("three/examples/jsm/loaders/GLTFLoader.js", () => ({ GLTFLoader: mocks.GLTFLoader }));
vi.mock("@pixiv/three-vrm", () => ({ VRMLoaderPlugin: mocks.VRMLoaderPlugin }));

import {
  VrmRuntimeLoadError,
  defaultVrmModelLoader,
  defaultVrmViewportFactory,
  loadVrmModel,
  modelHasToonMaterials,
  type VrmBytesFetch,
} from "../../../src/adapters/vrm/runtime.js";

function fakeScene(name: string) {
  const disposed: string[] = [];
  const scene = {
    name,
    traverse(callback: (object: unknown) => void) {
      callback({
        geometry: { dispose: () => disposed.push(`${name}:geometry`) },
        material: { dispose: () => disposed.push(`${name}:material`) },
      });
    },
  };
  return { scene, disposed };
}

beforeEach(() => {
  mocks.state.registered.length = 0;
  mocks.state.pluginParsers.length = 0;
  mocks.state.loadAsync.mockReset();
  mocks.state.parseAsync.mockReset();
});

function bytesResponse(
  buffer: ArrayBuffer,
  status = 200,
): { ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> } {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => buffer,
  };
}

describe("loadVrmModel (three + three-vrm, mocked)", () => {
  it("loads a .vrm with the VRM loader plugin and returns the VRM scene", async () => {
    const gltfScene = fakeScene("gltf");
    const vrmScene = fakeScene("vrm");
    const vrmDispose = vi.fn();
    const vrm = { scene: vrmScene.scene, dispose: vrmDispose };
    mocks.state.loadAsync.mockResolvedValue({ scene: gltfScene.scene, userData: { vrm } });

    const model = await loadVrmModel("/api/avatar/assets/m.vrm", "vrm");

    expect(mocks.state.loadAsync).toHaveBeenCalledWith("/api/avatar/assets/m.vrm");
    expect(mocks.state.parseAsync).not.toHaveBeenCalled();
    expect(mocks.state.registered).toHaveLength(1);
    const parser = { parser: true };
    const plugin = mocks.state.registered[0]!(parser);
    expect(plugin).toBeInstanceOf(mocks.VRMLoaderPlugin);
    expect(mocks.state.pluginParsers).toEqual([parser]);
    expect(model.root).toBe(vrmScene.scene);
    expect(model.vrm).toBe(vrm);

    model.dispose?.();
    expect(vrmDispose).toHaveBeenCalled();
    expect(vrmScene.disposed).toEqual(["vrm:geometry", "vrm:material"]);
  });

  it("loads a garment .glb with the VRM loader plugin (for VRMC_materials_mtoon) and returns the glTF scene", async () => {
    const gltfScene = fakeScene("gltf");
    mocks.state.loadAsync.mockResolvedValue({ scene: gltfScene.scene, userData: {} });

    const model = await loadVrmModel("/api/avatar/assets/g.glb", "glb");

    expect(mocks.state.registered).toHaveLength(1);
    const parser = { parser: true };
    const plugin = mocks.state.registered[0]!(parser);
    expect(plugin).toBeInstanceOf(mocks.VRMLoaderPlugin);
    expect(mocks.state.pluginParsers).toEqual([parser]);
    expect(model.root).toBe(gltfScene.scene);
    expect(model.vrm).toBeNull();
    model.dispose?.();
    expect(gltfScene.disposed).toEqual(["gltf:geometry", "gltf:material"]);
  });

  it("wraps a loader failure as VrmRuntimeLoadError", async () => {
    mocks.state.loadAsync.mockRejectedValue(new Error("404"));
    await expect(loadVrmModel("/missing.vrm", "vrm")).rejects.toBeInstanceOf(VrmRuntimeLoadError);
  });

  it("uses fetchBytes + parseAsync with the fetched buffer when fetchBytes is given", async () => {
    const gltfScene = fakeScene("gltf");
    const vrmScene = fakeScene("vrm");
    const vrm = { scene: vrmScene.scene };
    mocks.state.parseAsync.mockResolvedValue({ scene: gltfScene.scene, userData: { vrm } });
    const buffer = new ArrayBuffer(8);
    const fetchBytes = vi.fn(async () => bytesResponse(buffer)) as unknown as VrmBytesFetch;

    const model = await loadVrmModel("/api/avatar/assets/m.vrm", "vrm", { fetchBytes });

    expect(fetchBytes).toHaveBeenCalledWith("/api/avatar/assets/m.vrm");
    expect(mocks.state.parseAsync).toHaveBeenCalledWith(buffer, "");
    expect(mocks.state.loadAsync).not.toHaveBeenCalled();
    expect(mocks.state.registered).toHaveLength(1);
    expect(model.root).toBe(vrmScene.scene);
    expect(model.vrm).toBe(vrm);
  });

  it("throws VrmRuntimeLoadError naming the URL and status on a non-ok fetchBytes response", async () => {
    const fetchBytes = vi.fn(async () => bytesResponse(new ArrayBuffer(0), 401)) as unknown as VrmBytesFetch;

    const failure = await loadVrmModel("/api/avatar/assets/m.vrm", "vrm", { fetchBytes }).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(VrmRuntimeLoadError);
    expect((failure as Error).message).toContain("/api/avatar/assets/m.vrm");
    expect((failure as Error).message).toContain("401");
    expect(mocks.state.parseAsync).not.toHaveBeenCalled();
    expect(mocks.state.loadAsync).not.toHaveBeenCalled();
  });

  it("wraps a fetchBytes rejection, an unreadable body and a parse failure", async () => {
    const rejecting = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as VrmBytesFetch;
    const fetchFailure = await loadVrmModel("/a.vrm", "vrm", { fetchBytes: rejecting }).catch(
      (error: unknown) => error,
    );
    expect(fetchFailure).toBeInstanceOf(VrmRuntimeLoadError);
    expect((fetchFailure as Error).message).toContain("/a.vrm");

    const unreadable = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => {
        throw new Error("body lost");
      },
    })) as unknown as VrmBytesFetch;
    const bodyFailure = await loadVrmModel("/b.vrm", "vrm", { fetchBytes: unreadable }).catch(
      (error: unknown) => error,
    );
    expect(bodyFailure).toBeInstanceOf(VrmRuntimeLoadError);
    expect((bodyFailure as Error).message).toContain("/b.vrm");

    mocks.state.parseAsync.mockRejectedValue(new Error("bad gltf"));
    const good = vi.fn(async () => bytesResponse(new ArrayBuffer(4))) as unknown as VrmBytesFetch;
    const parseFailure = await loadVrmModel("/c.vrm", "vrm", { fetchBytes: good }).catch(
      (error: unknown) => error,
    );
    expect(parseFailure).toBeInstanceOf(VrmRuntimeLoadError);
    expect((parseFailure as Error).message).toContain("/c.vrm");
  });

  it("defaultVrmModelLoader still loads through loadAsync when given nothing", async () => {
    const gltfScene = fakeScene("gltf");
    mocks.state.loadAsync.mockResolvedValue({ scene: gltfScene.scene, userData: {} });
    const model = await defaultVrmModelLoader("/api/avatar/assets/legacy.glb", "glb");
    expect(mocks.state.loadAsync).toHaveBeenCalledWith("/api/avatar/assets/legacy.glb");
    expect(model.root).toBe(gltfScene.scene);
  });
});

describe("modelHasToonMaterials (0.12.1)", () => {
  it("is true when a node carries an MToon material (single or in a list)", () => {
    const single = {
      children: [{ material: { isMToonMaterial: true } }],
    };
    const listed = {
      children: [
        {
          children: [{ material: [{ isMToonMaterial: false }, { isMToonMaterial: true }] }],
        },
      ],
    };
    expect(modelHasToonMaterials(single as never)).toBe(true);
    expect(modelHasToonMaterials(listed as never)).toBe(true);
  });

  it("is false without a toon material or without a root", () => {
    expect(modelHasToonMaterials(null)).toBe(false);
    expect(modelHasToonMaterials(undefined)).toBe(false);
    expect(
      modelHasToonMaterials({
        children: [{ material: { isMToonMaterial: false } }, { children: [] }],
      } as never),
    ).toBe(false);
  });
});

describe("defaultVrmViewportFactory", () => {
  it("returns null when the target has no WebGL2 context (no GL in CI)", () => {
    expect(defaultVrmViewportFactory({} as never)).toBeNull();
    expect(
      defaultVrmViewportFactory({ getContext: () => null } as unknown as HTMLCanvasElement),
    ).toBeNull();
  });
});
