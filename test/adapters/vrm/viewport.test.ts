import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class MockRenderer {
    canvas: unknown;
    context: unknown;
    sizes: Array<{ width: number; height: number; updateStyle: boolean }> = [];
    renders: Array<{ scene: unknown; camera: unknown }> = [];
    disposed = false;

    constructor(parameters: { canvas?: unknown; context?: unknown } = {}) {
      this.canvas = parameters.canvas;
      this.context = parameters.context;
      state.renderers.push(this);
    }

    setSize(width: number, height: number, updateStyle?: boolean): void {
      this.sizes.push({ width, height, updateStyle: updateStyle === true });
    }

    render(scene: unknown, camera: unknown): void {
      this.renders.push({ scene, camera });
    }

    dispose(): void {
      this.disposed = true;
      state.events.push("renderer.dispose");
    }
  }

  class MockScene {
    objects: unknown[] = [];

    constructor() {
      state.scenes.push(this);
    }

    add(object: unknown): void {
      this.objects.push(object);
    }

    remove(object: unknown): void {
      const index = this.objects.indexOf(object);
      if (index >= 0) this.objects.splice(index, 1);
    }
  }

  class MockCamera {
    fov: number;
    aspect: number;
    projectionUpdates = 0;
    positionSetCalls: Array<[number, number, number]> = [];
    lookAtCalls: number[][] = [];
    position: { x: number; y: number; z: number; set: (x: number, y: number, z: number) => void };
    lookAt: (...args: number[]) => void;

    constructor(fov: number, aspect: number) {
      this.fov = fov;
      this.aspect = aspect;
      this.position = {
        x: 0,
        y: 0,
        z: 0,
        set: (x: number, y: number, z: number) => {
          this.position.x = x;
          this.position.y = y;
          this.position.z = z;
          this.positionSetCalls.push([x, y, z]);
        },
      };
      this.lookAt = (...args: number[]) => {
        this.lookAtCalls.push(args);
      };
      state.cameras.push(this);
    }

    updateProjectionMatrix(): void {
      this.projectionUpdates += 1;
    }
  }

  class MockVector3 {
    constructor(
      public x = 0,
      public y = 0,
      public z = 0,
    ) {}
  }

  class MockBox3 {
    min = new MockVector3();
    max = new MockVector3();
    private empty = true;

    setFromObject(object: unknown): this {
      const spec = state.boxes.get(object as object);
      if (!spec || spec.empty) {
        this.empty = true;
        return this;
      }
      this.empty = false;
      this.min = new MockVector3(...spec.min);
      this.max = new MockVector3(...spec.max);
      return this;
    }

    isEmpty(): boolean {
      return this.empty;
    }

    getSize(target: MockVector3): MockVector3 {
      target.x = this.max.x - this.min.x;
      target.y = this.max.y - this.min.y;
      target.z = this.max.z - this.min.z;
      return target;
    }

    getCenter(target: MockVector3): MockVector3 {
      target.x = (this.min.x + this.max.x) / 2;
      target.y = (this.min.y + this.max.y) / 2;
      target.z = (this.min.z + this.max.z) / 2;
      return target;
    }
  }

  class MockAmbientLight {
    constructor(
      public color?: number,
      public intensity?: number,
    ) {}
  }

  class MockDirectionalLight {
    position = { set: vi.fn() };
    constructor(
      public color?: number,
      public intensity?: number,
    ) {}
  }

  type BoxSpec = { min: [number, number, number]; max: [number, number, number]; empty?: boolean };

  const state = {
    renderers: [] as MockRenderer[],
    cameras: [] as MockCamera[],
    scenes: [] as MockScene[],
    events: [] as string[],
    boxes: new Map<object, BoxSpec>(),
  };

  return {
    state,
    MockRenderer,
    MockScene,
    MockCamera,
    MockVector3,
    MockBox3,
    MockAmbientLight,
    MockDirectionalLight,
  };
});

vi.mock("three", () => ({
  WebGLRenderer: mocks.MockRenderer,
  Scene: mocks.MockScene,
  PerspectiveCamera: mocks.MockCamera,
  Vector3: mocks.MockVector3,
  Box3: mocks.MockBox3,
  AmbientLight: mocks.MockAmbientLight,
  DirectionalLight: mocks.MockDirectionalLight,
}));

import { VrmAdapter, VrmAdapterError } from "../../../src/adapters/vrm/adapter.js";
import { defaultVrmViewportFactory } from "../../../src/adapters/vrm/runtime.js";
import { createInitialState } from "../../../src/reducer.js";
import { FakeModelLoader, FakeNode, lookDocument, modelAsset, resolvedLook } from "./fakes.js";

const STATE = createInitialState({ entityId: "entity-1" });

/** Wait for the lazily imported three renderer to be constructed. */
async function waitForRenderer(count = 1): Promise<void> {
  for (let attempt = 0; attempt < 100 && mocks.state.renderers.length < count; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(mocks.state.renderers.length).toBeGreaterThanOrEqual(count);
}

interface FakeCanvasTarget {
  width?: number;
  height?: number;
  getContext: (type: string) => unknown;
  parentNode?: { removeChild: (child: unknown) => unknown } | null;
}

/** A canvas that yields a WebGL2 context (or none, with `context: null`). */
function fakeCanvas(options: { width?: number; height?: number; context?: unknown } = {}): {
  canvas: FakeCanvasTarget;
  getContext: ReturnType<typeof vi.fn>;
} {
  const context = options.context === undefined ? { webgl2: true } : options.context;
  const getContext = vi.fn((type: string) => (type === "webgl2" ? context : null));
  return {
    canvas: {
      width: options.width ?? 0,
      height: options.height ?? 0,
      getContext,
      parentNode: null,
    },
    getContext,
  };
}

beforeEach(() => {
  mocks.state.renderers.length = 0;
  mocks.state.cameras.length = 0;
  mocks.state.scenes.length = 0;
  mocks.state.events.length = 0;
  mocks.state.boxes.clear();
});

describe("defaultVrmViewportFactory", () => {
  it("creates and appends a canvas for a container element, sized from client size × dpr, and removes it on dispose", async () => {
    const { canvas: created } = fakeCanvas();
    const container = {
      clientWidth: 300,
      clientHeight: 200,
      ownerDocument: {
        createElement: vi.fn((_tag: string) => created),
        defaultView: { devicePixelRatio: 2 },
      },
      appendChild: vi.fn((child: unknown) => {
        mocks.state.events.push("canvas.append");
        created.parentNode = {
          removeChild: (grandchild: unknown) => {
            if (grandchild === created) {
              mocks.state.events.push("canvas.remove");
              created.parentNode = null;
            }
            return grandchild;
          },
        };
        return child;
      }),
    };

    const viewport = defaultVrmViewportFactory(container as never);
    expect(viewport).not.toBeNull();
    expect(container.ownerDocument.createElement).toHaveBeenCalledWith("canvas");
    expect(container.appendChild).toHaveBeenCalledWith(created);
    expect(created.width).toBe(600);
    expect(created.height).toBe(400);

    const root = { name: "ModelRoot" };
    viewport!.render(root as never, 0);
    await waitForRenderer();
    const renderer = mocks.state.renderers[0]!;
    expect(renderer.canvas).toBe(created);
    expect(renderer.sizes).toEqual([{ width: 600, height: 400, updateStyle: false }]);
    expect(mocks.state.cameras[0]?.aspect).toBeCloseTo(600 / 400);

    viewport!.render(root as never, 16);
    expect(renderer.renders).toHaveLength(1);
    expect((renderer.renders[0]?.scene as { objects: unknown[] }).objects).toContain(root);

    viewport!.dispose();
    expect(renderer.disposed).toBe(true);
    expect(created.parentNode).toBeNull();
    expect(mocks.state.events).toEqual(["canvas.append", "renderer.dispose", "canvas.remove"]);
  });

  it("uses a canvas target unchanged and leaves it in place on dispose", async () => {
    const removeChild = vi.fn();
    const { canvas, getContext } = fakeCanvas({ width: 640, height: 480 });
    canvas.parentNode = { removeChild };

    const viewport = defaultVrmViewportFactory(canvas as never);
    expect(viewport).not.toBeNull();
    expect(getContext).toHaveBeenCalledWith("webgl2");

    const root = { name: "ModelRoot" };
    viewport!.render(root as never, 0);
    await waitForRenderer();
    const renderer = mocks.state.renderers[0]!;
    expect(renderer.canvas).toBe(canvas);
    expect(renderer.sizes).toEqual([{ width: 640, height: 480, updateStyle: false }]);
    expect(mocks.state.cameras[0]?.aspect).toBeCloseTo(640 / 480);

    viewport!.dispose();
    expect(renderer.disposed).toBe(true);
    expect(removeChild).not.toHaveBeenCalled();
    expect(canvas.parentNode).toBeTruthy();
  });

  it("falls back to 512 × 512 and dpr 1 for a container without layout size or defaultView", () => {
    const { canvas: created } = fakeCanvas();
    const container = {
      ownerDocument: {
        createElement: () => created,
        defaultView: { devicePixelRatio: 0 },
      },
      appendChild: vi.fn(),
    };

    const viewport = defaultVrmViewportFactory(container as never);
    expect(viewport).not.toBeNull();
    expect(created.width).toBe(512);
    expect(created.height).toBe(512);
    viewport!.dispose();
  });

  it("returns null when no canvas can be resolved (no getContext, no ownerDocument)", () => {
    expect(defaultVrmViewportFactory({} as never)).toBeNull();
    expect(defaultVrmViewportFactory({ appendChild: () => {} } as never)).toBeNull();
    expect(
      defaultVrmViewportFactory({ ownerDocument: {}, appendChild: () => {} } as never),
    ).toBeNull();
  });

  it("returns null and detaches the created canvas when WebGL2 is unavailable", () => {
    const { canvas: created } = fakeCanvas({ context: null });
    const container = {
      ownerDocument: { createElement: () => created },
      appendChild: vi.fn(() => {
        created.parentNode = {
          removeChild: (grandchild: unknown) => {
            if (grandchild === created) created.parentNode = null;
            return grandchild;
          },
        };
      }),
    };

    expect(defaultVrmViewportFactory(container as never)).toBeNull();
    expect(container.appendChild).toHaveBeenCalledWith(created);
    expect(created.parentNode).toBeNull();
  });

  it("follows the canvas size between renders: setSize with the new size and the camera aspect updated", async () => {
    const { canvas } = fakeCanvas({ width: 320, height: 240 });
    const viewport = defaultVrmViewportFactory(canvas as never)!;
    const root = { name: "ModelRoot" };

    viewport.render(root as never, 0);
    await waitForRenderer();
    const renderer = mocks.state.renderers[0]!;
    const camera = mocks.state.cameras[0]!;
    expect(renderer.sizes).toEqual([{ width: 320, height: 240, updateStyle: false }]);
    expect(camera.aspect).toBeCloseTo(320 / 240);
    expect(camera.projectionUpdates).toBe(0);

    // Renderer exists, size unchanged: no extra setSize or projection update.
    viewport.render(root as never, 8);
    expect(renderer.sizes).toHaveLength(1);
    expect(camera.projectionUpdates).toBe(0);

    // The host resizes the canvas backing store between frames.
    canvas.width = 800;
    canvas.height = 400;
    viewport.render(root as never, 16);
    expect(renderer.sizes).toEqual([
      { width: 320, height: 240, updateStyle: false },
      { width: 800, height: 400, updateStyle: false },
    ]);
    expect(camera.aspect).toBe(2);
    expect(camera.projectionUpdates).toBe(1);

    viewport.render(root as never, 32);
    expect(renderer.sizes).toHaveLength(2);
    expect(camera.projectionUpdates).toBe(1);
  });

  it("render(null) removes the attached root and renders the empty scene; after dispose nothing draws", async () => {
    const { canvas } = fakeCanvas({ width: 320, height: 240 });
    const viewport = defaultVrmViewportFactory(canvas as never)!;
    const root = { name: "ModelRoot" };

    viewport.render(root as never, 0);
    await waitForRenderer();
    viewport.render(root as never, 16);
    const renderer = mocks.state.renderers[0]!;
    expect(renderer.renders).toHaveLength(1);
    const scene = renderer.renders[0]!.scene as { objects: unknown[] };
    expect(scene.objects).toContain(root);

    // A failed/cleared load: the previous root is detached and the (now empty)
    // scene is drawn so the canvas keeps no stale frame.
    viewport.render(null, 32);
    expect(scene.objects).not.toContain(root);
    expect(renderer.renders).toHaveLength(2);
    expect(renderer.renders[1]!.scene).toBe(renderer.renders[0]!.scene);
    expect((renderer.renders[1]!.scene as { objects: unknown[] }).objects).not.toContain(root);

    // Disposed: neither a root nor null draws anything.
    viewport.dispose();
    const drawsBefore = renderer.renders.length;
    viewport.render(root as never, 48);
    viewport.render(null, 64);
    expect(renderer.renders).toHaveLength(drawsBefore);
  });

  it("keeps the lazy renderer creation for a non-null root only (render(null) creates nothing)", async () => {
    const { canvas } = fakeCanvas({ width: 320, height: 240 });
    const viewport = defaultVrmViewportFactory(canvas as never)!;
    viewport.render(null, 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.state.renderers).toHaveLength(0);
    viewport.dispose();
  });

  it("frames an attached root from its bounds: full height with 10 % margin above and below", async () => {
    const { canvas } = fakeCanvas({ width: 320, height: 240 });
    const root = { name: "Body" };
    mocks.state.boxes.set(root, { min: [0, 0, 0], max: [0, 1.6, 0] });
    const viewport = defaultVrmViewportFactory(canvas as never)!;

    viewport.render(root as never, 0);
    await waitForRenderer();
    viewport.render(root as never, 16);

    const camera = mocks.state.cameras[0]!;
    expect(camera.lookAtCalls.at(-1)).toEqual([0, 0.8, 0]);
    const [x, y, z] = camera.positionSetCalls.at(-1)!;
    expect(x).toBe(0);
    expect(y).toBeCloseTo(0.8, 9);
    const halfFov = (30 * Math.PI) / 360;
    const distance = z - 0; // box centre z = 0
    expect(distance).toBeCloseTo(((1.6 / 2) * 1.1) / Math.tan(halfFov), 6);
    const halfVisible = distance * Math.tan(halfFov);
    // Visible vertical extent at the box plane covers at least -0.08 m to 1.68 m.
    expect(y - halfVisible).toBeLessThanOrEqual(-0.08 + 1e-6);
    expect(y + halfVisible).toBeGreaterThanOrEqual(1.68 - 1e-6);
    expect(y - halfVisible).toBeCloseTo(-0.08, 6);
    expect(y + halfVisible).toBeCloseTo(1.68, 6);
    viewport.dispose();
  });

  it("keeps the default camera for an empty box or one with no size", async () => {
    const { canvas } = fakeCanvas({ width: 320, height: 240 });
    const empty = { name: "Empty" };
    const zero = { name: "Zero" };
    mocks.state.boxes.set(empty, { min: [0, 0, 0], max: [0, 0, 0], empty: true });
    mocks.state.boxes.set(zero, { min: [0, 0, 0], max: [0, 0, 0] });
    const viewport = defaultVrmViewportFactory(canvas as never)!;

    viewport.render(empty as never, 0);
    await waitForRenderer();
    viewport.render(empty as never, 16);
    const camera = mocks.state.cameras[0]!;
    // Only the initial default setup touched the camera.
    expect(camera.positionSetCalls).toEqual([[0, 1.0, 3.2]]);
    expect(camera.lookAtCalls).toEqual([[0, 0.9, 0]]);

    // A non-empty box with zero height has no size: still the default camera.
    viewport.render(zero as never, 32);
    expect(camera.positionSetCalls).toEqual([[0, 1.0, 3.2]]);
    expect(camera.lookAtCalls).toEqual([[0, 0.9, 0]]);
    viewport.dispose();
  });

  it("re-frames when the attached root changes and keeps the camera for an empty box", async () => {
    const { canvas } = fakeCanvas({ width: 320, height: 240 });
    const tall = { name: "Tall" };
    const short = { name: "Short" };
    const empty = { name: "Empty" };
    mocks.state.boxes.set(tall, { min: [0, 0, 0], max: [0, 1.6, 0] });
    mocks.state.boxes.set(short, { min: [0, 0, 0], max: [0, 1.0, 0] });
    mocks.state.boxes.set(empty, { min: [0, 0, 0], max: [0, 0, 0], empty: true });
    const viewport = defaultVrmViewportFactory(canvas as never)!;

    viewport.render(tall as never, 0);
    await waitForRenderer();
    viewport.render(tall as never, 8);
    const camera = mocks.state.cameras[0]!;
    expect(camera.lookAtCalls.at(-1)).toEqual([0, 0.8, 0]);

    // The same root again: no new framing.
    const positionCalls = camera.positionSetCalls.length;
    viewport.render(tall as never, 16);
    expect(camera.positionSetCalls).toHaveLength(positionCalls);

    // A changed root is framed from its own bounds.
    viewport.render(short as never, 24);
    expect(camera.lookAtCalls.at(-1)).toEqual([0, 0.5, 0]);

    // An empty box keeps the current camera.
    const before = camera.positionSetCalls.length;
    viewport.render(empty as never, 32);
    expect(camera.positionSetCalls).toHaveLength(before);
    expect(camera.lookAtCalls.at(-1)).toEqual([0, 0.5, 0]);
    viewport.dispose();
  });
});

describe("VrmAdapter — mount (container target and no blank ready)", () => {
  it("rejects with mount_failed and reports not mounted when no WebGL2 canvas can be resolved", async () => {
    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { log: () => {} }, // default viewport factory
    );

    for (const target of [
      {}, // no getContext, no ownerDocument
      { getContext: () => null }, // canvas without WebGL2
    ]) {
      const error = await adapter.mount(target as never, STATE).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(VrmAdapterError);
      expect((error as VrmAdapterError).code).toBe("mount_failed");
      expect((error as Error).message).toMatch(/WebGL2/);
      expect(adapter.getDiagnostics().mounted).toBe(false);
    }

    // A container whose created canvas has no WebGL2: the canvas is cleaned up
    // and the mount fails too.
    const { canvas: child } = fakeCanvas({ context: null });
    let removeChild: ReturnType<typeof vi.fn> | null = null;
    const container = {
      ownerDocument: { createElement: () => child },
      appendChild: vi.fn(() => {
        removeChild = vi.fn((grandchild: unknown) => {
          if (grandchild === child) child.parentNode = null;
          return grandchild;
        });
        child.parentNode = { removeChild };
      }),
    };
    await expect(adapter.mount(container as never, STATE)).rejects.toMatchObject({
      name: "VrmAdapterError",
      code: "mount_failed",
    });
    expect(removeChild).not.toBeNull();
    expect(removeChild).toHaveBeenCalledWith(child);
    expect(adapter.getDiagnostics().mounted).toBe(false);
    adapter.destroy();
  });

  it("mounts into a container element through the default factory and draws once the renderer exists", async () => {
    const loader = new FakeModelLoader();
    const modelRoot = new FakeNode("ModelRoot");
    loader.add("/api/avatar/assets/look-r-model", { root: modelRoot });
    const look = resolvedLook({
      id: "look-r",
      manifest: {},
      assets: [modelAsset("m", "/api/avatar/assets/look-r-model")],
    });

    const { canvas: created } = fakeCanvas();
    const removeChild = vi.fn((child: unknown) => {
      if (child === created) {
        mocks.state.events.push("canvas.remove");
        created.parentNode = null;
      }
      return child;
    });
    const container = {
      clientWidth: 200,
      clientHeight: 100,
      ownerDocument: {
        createElement: vi.fn(() => created),
        defaultView: { devicePixelRatio: 1 },
      },
      appendChild: vi.fn((child: unknown) => {
        created.parentNode = { removeChild };
        return child;
      }),
    };

    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { loadModel: loader.load, log: () => {} }, // default viewport factory
    );
    await adapter.loadAppearance(lookDocument({ look }) as never);
    await adapter.mount(container as never, STATE);

    expect(adapter.getDiagnostics().mounted).toBe(true);
    expect(container.appendChild).toHaveBeenCalledWith(created);
    expect(created.width).toBe(200);
    expect(created.height).toBe(100);

    await waitForRenderer();
    adapter.update(STATE, 16);
    const renderer = mocks.state.renderers[0]!;
    expect(renderer.canvas).toBe(created);
    expect(renderer.renders).toHaveLength(1);
    expect((renderer.renders[0]?.scene as { objects: unknown[] }).objects).toContain(modelRoot);

    adapter.destroy();
    expect(renderer.disposed).toBe(true);
    expect(created.parentNode).toBeNull();
    expect(mocks.state.events).toContain("canvas.remove");
  });
});
