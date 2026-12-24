import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const state = {
    registered: [] as Array<(parser: unknown) => unknown>,
    pluginParsers: [] as unknown[],
    loadAsync: vi.fn(),
  };
  class GLTFLoader {
    register(callback: (parser: unknown) => unknown): this {
      state.registered.push(callback);
      return this;
    }
    loadAsync(url: string): Promise<unknown> {
      return state.loadAsync(url) as Promise<unknown>;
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
  defaultVrmViewportFactory,
  loadVrmModel,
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
});

describe("loadVrmModel (three + three-vrm, mocked)", () => {
  it("loads a .vrm with the VRM loader plugin and returns the VRM scene", async () => {
    const gltfScene = fakeScene("gltf");
    const vrmScene = fakeScene("vrm");
    const vrmDispose = vi.fn();
    const vrm = { scene: vrmScene.scene, dispose: vrmDispose };
    mocks.state.loadAsync.mockResolvedValue({ scene: gltfScene.scene, userData: { vrm } });

    const model = await loadVrmModel("/api/avatar/assets/m.vrm", "vrm");

    expect(mocks.state.loadAsync).toHaveBeenCalledWith("/api/avatar/assets/m.vrm");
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

  it("loads a garment .glb without the VRM plugin and returns the glTF scene", async () => {
    const gltfScene = fakeScene("gltf");
    mocks.state.loadAsync.mockResolvedValue({ scene: gltfScene.scene, userData: {} });

    const model = await loadVrmModel("/api/avatar/assets/g.glb", "glb");

    expect(mocks.state.registered).toHaveLength(0);
    expect(model.root).toBe(gltfScene.scene);
    expect(model.vrm).toBeNull();
    model.dispose?.();
    expect(gltfScene.disposed).toEqual(["gltf:geometry", "gltf:material"]);
  });

  it("wraps a loader failure as VrmRuntimeLoadError", async () => {
    mocks.state.loadAsync.mockRejectedValue(new Error("404"));
    await expect(loadVrmModel("/missing.vrm", "vrm")).rejects.toBeInstanceOf(VrmRuntimeLoadError);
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
