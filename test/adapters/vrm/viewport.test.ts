import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class MockRenderer {
    canvas: unknown;
    context: unknown;
    sizes: Array<{ width: number; height: number; updateStyle: boolean }> = [];
    renders: Array<{ scene: unknown; camera: unknown }> = [];
    shadowMap = { enabled: false, type: 0, needsUpdate: false };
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
    castShadow = false;
    shadow = {
      mapSize: {
        x: 512,
        y: 512,
        set(x: number, y: number) {
          this.x = x;
          this.y = y;
        },
      },
      bias: 0,
      normalBias: 0,
      radius: 1,
      intensity: 1,
      needsUpdate: false,
      camera: {
        left: -5,
        right: 5,
        top: 5,
        bottom: -5,
        near: 0.5,
        far: 500,
        updateProjectionMatrix: vi.fn(),
      },
    };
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
  PCFShadowMap: 1,
}));

import { VrmAdapter, VrmAdapterError } from "../../../src/adapters/vrm/adapter.js";
import { defaultVrmViewportFactory } from "../../../src/adapters/vrm/runtime.js";
import {
  RENDER_SHADOW_RADIUS,
  lightDirectionPosition,
  resolveRenderSettings,
} from "../../../src/render.js";
import {
  VRM_SHADOW_BIAS,
  VRM_SHADOW_MAP_SIZE,
  VRM_SHADOW_NORMAL_BIAS,
  fitDirectionalShadowCamera,
} from "../../../src/adapters/vrm/runtime.js";
import { createInitialState } from "../../../src/reducer.js";
import {
  ARMATURE,
  FakeHumanoid,
  FakeModelLoader,
  FakeNode,
  bodyDocument,
  bodyLook,
  garmentLook,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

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

  it("exposes the camera's world position for the gaze look-at (0.15.0)", async () => {
    const { canvas } = fakeCanvas({ width: 640, height: 480 });
    const viewport = defaultVrmViewportFactory(canvas as never);
    expect(viewport).not.toBeNull();
    expect(viewport!.getCameraWorldPosition?.()).toBeNull();

    const root = { name: "ModelRoot" };
    mocks.state.boxes.set(root, { min: [-0.6, 0, -0.2], max: [0.6, 1.6, 0.2] });
    viewport!.render(root as never, 0);
    await waitForRenderer();
    viewport!.render(root as never, 16);
    const camera = mocks.state.cameras[0]!;
    const bodyPosition = camera.positionSetCalls.at(-1)!;
    expect(viewport!.getCameraWorldPosition!()).toEqual(bodyPosition);

    // Framing changes (a new view) move the accessor with the camera.
    viewport!.setView!("face");
    const facePosition = camera.positionSetCalls.at(-1)!;
    expect(facePosition).not.toEqual(bodyPosition);
    expect(viewport!.getCameraWorldPosition!()).toEqual(facePosition);

    viewport!.dispose();
    expect(viewport!.getCameraWorldPosition!()).toBeNull();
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

describe("defaultVrmViewportFactory ? Face / Body views (D295, 0.9.0)", () => {
  it("frames body, face (with the head bone), a custom preset, clear and keeps the chosen view", async () => {
    const { canvas } = fakeCanvas({ width: 640, height: 480 });
    const root = { name: "Body" };
    const bounds = { min: [-0.6, 0, -0.2] as [number, number, number], max: [0.6, 1.6, 0.2] as [number, number, number] };
    mocks.state.boxes.set(root, bounds);
    const head = {
      name: "head",
      getWorldPosition(target: { x?: number; y?: number; z?: number }) {
        target.x = 0.05;
        target.y = 1.4;
        target.z = -0.015;
        return target;
      },
    };
    const viewport = defaultVrmViewportFactory(canvas as never)!;
    viewport.render(root as never, 0, head as never);
    await waitForRenderer();
    viewport.render(root as never, 16, head as never);

    const camera = mocks.state.cameras[0]!;
    const tan = Math.tan((30 * Math.PI) / 360);
    const bodyDistance = ((1.6 / 2) * 1.1) / tan;
    const expectCamera = (
      position: [number, number, number],
      target: [number, number, number],
    ) => {
      const p = camera.positionSetCalls.at(-1)!;
      const t = camera.lookAtCalls.at(-1)!;
      expect(p).toHaveLength(3);
      expect(t).toHaveLength(3);
      expect(p[0]).toBeCloseTo(position[0], 6);
      expect(p[1]).toBeCloseTo(position[1], 6);
      expect(p[2]).toBeCloseTo(position[2], 6);
      expect(t[0]).toBeCloseTo(target[0], 6);
      expect(t[1]).toBeCloseTo(target[1], 6);
      expect(t[2]).toBeCloseTo(target[2], 6);
    };

    // Body: the whole model with 10 % margins, unchanged from 0.7.0.
    expectCamera([0, 0.8, bodyDistance], [0, 0.8, 0]);

    // Face with a head bone at y=1.4: head height = 0.23 (span 0.2 * 1.15),
    // head ~60 % of the view, head centre 40 % from the top, centred on the head.
    const headHeight = 0.2 * 1.15;
    const visibleHeight = headHeight / 0.6;
    const headCenterY = Math.min(1.6 - headHeight / 2, 1.4 + headHeight * 0.35);
    const targetY = headCenterY - 0.1 * visibleHeight;
    const faceDistance = visibleHeight / 2 / tan;
    viewport.setView!("face");
    expectCamera([0.05, targetY, -0.015 + faceDistance], [0.05, targetY, -0.015]);

    // The same root rendered again (garment / stance update) keeps Face.
    const lookAtCount = camera.lookAtCalls.length;
    viewport.render(root as never, 32, head as never);
    expect(camera.lookAtCalls).toHaveLength(lookAtCount);
    expectCamera([0.05, targetY, -0.015 + faceDistance], [0.05, targetY, -0.015]);

    // Any other known preset frames from its normalised geometry.
    viewport.setView!({ center: [0.5, 0.3], scale: 2 });
    expectCamera([0, 1.12, bodyDistance / 2], [0, 1.12, 0]);

    // Body and a cleared view return to today's framing.
    viewport.setView!("body");
    expectCamera([0, 0.8, bodyDistance], [0, 0.8, 0]);
    viewport.setView!("face");
    viewport.setView!(null);
    expectCamera([0, 0.8, bodyDistance], [0, 0.8, 0]);

    // An unknown direct view leaves the camera untouched.
    viewport.setView!("face");
    const beforeUnknown = camera.positionSetCalls.length;
    viewport.setView!("ghost");
    expect(camera.positionSetCalls).toHaveLength(beforeUnknown);
    expectCamera([0.05, targetY, -0.015 + faceDistance], [0.05, targetY, -0.015]);
    viewport.dispose();
  });

  it("keeps the Face view through a real adapter garment switch (fake model and bounds)", async () => {
    const { canvas } = fakeCanvas({ width: 640, height: 480 });
    const bodyRoot = new FakeNode("BodyRoot");
    const garmentRoot = new FakeNode("GarmentRoot");
    const humanoid = new FakeHumanoid(["head"], { head: [0, 1.4, -0.015] });
    mocks.state.boxes.set(bodyRoot, { min: [-0.6, 0, -0.2], max: [0.6, 1.6, 0.2] });
    mocks.state.boxes.set(garmentRoot, { min: [-0.6, 0, -0.2], max: [0.6, 1.6, 0.2] });
    const loader = new FakeModelLoader();
    loader.add("/api/avatar/assets/body-1-model", {
      root: bodyRoot,
      vrm: { scene: bodyRoot, humanoid },
    });
    loader.add("/api/avatar/assets/garment-top-model", { root: garmentRoot });
    const doc = bodyDocument({
      body: bodyLook(),
      garments: [garmentLook({ id: "garment-top", manifest: { armature: ARMATURE, attach: "skinned" } })],
    });
    const adapter = new VrmAdapter(
      { transitionMs: 300, now: () => 0 },
      { loadModel: loader.load, log: () => {} },
    );
    await adapter.loadAppearance(doc as never);
    await adapter.mount(canvas as never, STATE);
    await waitForRenderer();
    adapter.update(STATE, 16);
    const camera = mocks.state.cameras[0]!;
    const tan = Math.tan((30 * Math.PI) / 360);
    const bodyDistance = ((1.6 / 2) * 1.1) / tan;
    expect(camera.lookAtCalls.at(-1)).toEqual([0, 0.8, 0]);
    expect(camera.positionSetCalls.at(-1)![2]).toBeCloseTo(bodyDistance, 6);

    expect(adapter.setView("face")).toMatchObject({ ok: true, applied: true });
    const headHeight = 0.2 * 1.15;
    const visibleHeight = headHeight / 0.6;
    const targetY = 1.4 + headHeight * 0.35 - 0.1 * visibleHeight;
    const faceDistance = visibleHeight / 2 / tan;
    const expectFace = () => {
      const target = camera.lookAtCalls.at(-1)!;
      const position = camera.positionSetCalls.at(-1)!;
      expect(target[0]).toBeCloseTo(0, 6);
      expect(target[1]).toBeCloseTo(targetY, 6);
      expect(target[2]).toBeCloseTo(-0.015, 6);
      expect(position[0]).toBeCloseTo(0, 6);
      expect(position[1]).toBeCloseTo(targetY, 6);
      expect(position[2]).toBeCloseTo(-0.015 + faceDistance, 6);
    };
    expectFace();

    const loads = adapter.getDiagnostics().modelLoads;
    adapter.setGarments({
      appearance_id: "appearance-1",
      garments: [],
      garments_off: ["garment-top"],
    });
    expect(adapter.getDiagnostics().garmentsOff).toEqual(["garment-top"]);
    expect(adapter.getDiagnostics().modelLoads).toBe(loads);
    // The garment switch drew again but kept the Face camera framing.
    expectFace();
    adapter.destroy();
    expect(adapter.getDiagnostics().status).toBe("destroyed");
  });

  it("falls back to the box's top 15 % for Face when the model has no head bone", async () => {
    const { canvas } = fakeCanvas({ width: 320, height: 240 });
    const root = { name: "BodyNoHead" };
    mocks.state.boxes.set(root, { min: [0, 0, 0], max: [0, 1.6, 0] });
    const viewport = defaultVrmViewportFactory(canvas as never)!;
    viewport.render(root as never, 0);
    await waitForRenderer();
    viewport.render(root as never, 16);

    const camera = mocks.state.cameras[0]!;
    viewport.setView!("face");
    const tan = Math.tan((30 * Math.PI) / 360);
    const headHeight = 1.6 * 0.15;
    const visibleHeight = headHeight / 0.6;
    const targetY = 1.6 - headHeight / 2 - 0.1 * visibleHeight;
    const distance = visibleHeight / 2 / tan;
    const target = camera.lookAtCalls.at(-1)!;
    const position = camera.positionSetCalls.at(-1)!;
    expect(target[0]).toBeCloseTo(0, 6);
    expect(target[1]).toBeCloseTo(targetY, 6);
    expect(target[2]).toBeCloseTo(0, 6);
    expect(position[0]).toBeCloseTo(0, 6);
    expect(position[1]).toBeCloseTo(targetY, 6);
    expect(position[2]).toBeCloseTo(distance, 6);

    // Re-framing a changed root keeps the chosen Face view.
    const next = { name: "BodyNext" };
    mocks.state.boxes.set(next, { min: [0, 0, 0], max: [0, 1.2, 0] });
    viewport.render(next as never, 32);
    expect(camera.lookAtCalls.at(-1)![1]).toBeGreaterThan(0.8);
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

describe("defaultVrmViewportFactory — light rig and render settings (0.7.0)", () => {
  function lights(scene: unknown): {
    ambient: InstanceType<typeof mocks.MockAmbientLight>[];
    directional: InstanceType<typeof mocks.MockDirectionalLight>[];
  } {
    const objects = (scene as { objects: unknown[] }).objects;
    return {
      ambient: objects.filter(
        (object): object is InstanceType<typeof mocks.MockAmbientLight> =>
          object instanceof mocks.MockAmbientLight,
      ),
      directional: objects.filter(
        (object): object is InstanceType<typeof mocks.MockDirectionalLight> =>
          object instanceof mocks.MockDirectionalLight,
      ),
    };
  }

  function lastPositionCalls(light: InstanceType<typeof mocks.MockDirectionalLight>): unknown[][] {
    const set = light.position.set as unknown as { mock: { calls: unknown[][] } };
    return set.mock.calls;
  }

  async function mountedViewport() {
    const { canvas } = fakeCanvas({ width: 640, height: 480 });
    const viewport = defaultVrmViewportFactory(canvas as never);
    expect(viewport).not.toBeNull();
    const root = { name: "ModelRoot" };
    viewport!.render(root as never, 0);
    await waitForRenderer();
    viewport!.render(root as never, 16);
    return { viewport: viewport!, root };
  }

  it("without render uses exactly the 0.6.0 two lights, at their values, with no fill and no tone mapping", async () => {
    const { viewport, root } = await mountedViewport();
    const renderer = mocks.state.renderers[0]!;
    const scene = mocks.state.scenes[0]!;
    const { ambient, directional } = lights(scene);

    expect(ambient).toHaveLength(1);
    expect(ambient[0]?.color).toBe(0xffffff);
    expect(ambient[0]?.intensity).toBeCloseTo(1.6, 6);

    expect(directional).toHaveLength(1);
    expect(directional[0]?.color).toBe(0xffffff);
    expect(directional[0]?.intensity).toBeCloseTo(1.4, 6);
    expect(lastPositionCalls(directional[0]!).at(-1)).toEqual([1, 2, 2]);

    const renderLike = renderer as unknown as { toneMapping?: number; toneMappingExposure?: number };
    expect(renderLike.toneMapping).toBe(0);
    expect(renderLike.toneMappingExposure).toBe(1);
    expect(scene.objects).toContain(root);
    viewport.dispose();
  });

  it("setRender moves and scales the key and ambient, adds the Toon fill, and switches tone mapping", async () => {
    const { viewport } = await mountedViewport();
    const renderer = mocks.state.renderers[0]!;
    const scene = mocks.state.scenes[0]!;

    viewport.setRender!(
      resolveRenderSettings({
        style: "toon",
        outline: { width: 0 },
        light: {
          direction: "left",
          color: "#ffccaa",
          strength: 2,
          ambient: 0.5,
        },
        tone: { mode: "aces", exposure: 1.5 },
      }),
    );

    const toon = lights(scene);
    expect(toon.ambient).toHaveLength(1);
    expect(toon.ambient[0]?.color).toBe(0xffccaa);
    expect(toon.ambient[0]?.intensity).toBeCloseTo(0.8, 6);
    expect(toon.directional).toHaveLength(2);
    const key = toon.directional[0]!;
    const fill = toon.directional[1]!;
    expect(key.intensity).toBeCloseTo(2.8, 6);
    expect(key.color).toBe(0xffccaa);
    expect(lastPositionCalls(key).at(-1)).toEqual(
      expect.arrayContaining(lightDirectionPosition("left").map((n) => expect.closeTo(n, 6))),
    );
    expect(fill.intensity).toBeCloseTo(0.56, 6);
    expect(fill.color).toBe(0xffccaa);
    expect(lastPositionCalls(fill).at(-1)).toEqual(
      expect.arrayContaining(lightDirectionPosition("right").map((n) => expect.closeTo(n, 6))),
    );
    const renderLike = renderer as unknown as { toneMapping?: number; toneMappingExposure?: number };
    expect(renderLike.toneMapping).toBe(4);
    expect(renderLike.toneMappingExposure).toBe(1.5);

    viewport.setRender!(resolveRenderSettings({ style: "toon", outline: { width: 0 } }));
    const toonDefaults = lights(scene);
    expect(toonDefaults.directional).toHaveLength(2);
    expect(toonDefaults.ambient[0]?.intensity).toBeCloseTo(1.6, 6);
    expect(toonDefaults.directional[0]?.intensity).toBeCloseTo(1.4, 6);
    // D294: Toon without settings lights from the left (Soft keeps frontRight).
    expect(lastPositionCalls(toonDefaults.directional[0]!).at(-1)).toEqual(
      expect.arrayContaining(lightDirectionPosition("left").map((n) => expect.closeTo(n, 6))),
    );
    expect(renderLike.toneMapping).toBe(0);
    expect(renderLike.toneMappingExposure).toBe(1);

    viewport.setRender!(resolveRenderSettings(null));
    const soft = lights(scene);
    expect(soft.directional).toHaveLength(1);
    expect(soft.directional[0]?.intensity).toBeCloseTo(1.4, 6);
    expect(soft.ambient[0]?.intensity).toBeCloseTo(1.6, 6);
    expect(lastPositionCalls(soft.directional[0]!).at(-1)).toEqual([1, 2, 2]);
    viewport.dispose();
  });

  it("applies light.height to the key and fill positions while the 40-degree defaults are unchanged", async () => {
    const { viewport } = await mountedViewport();
    const scene = mocks.state.scenes[0]!;

    // Soft default remains the exact 0.6.0 position at height 40.
    const soft = lights(scene);
    expect(lastPositionCalls(soft.directional[0]!).at(-1)).toEqual([1, 2, 2]);

    // Anime/explicit height 60: frontRight uses the radius-3 formula at 60 degrees.
    viewport.setRender!(
      resolveRenderSettings({
        style: "anime",
        light: { direction: "frontRight", height: 60 },
      }),
    );
    const high = lights(scene);
    const expectedHigh = lightDirectionPosition("frontRight", 60);
    expect(lastPositionCalls(high.directional[0]!).at(-1)).toEqual(
      expect.arrayContaining(expectedHigh.map((n) => expect.closeTo(n, 6))),
    );
    expect(lastPositionCalls(high.directional[0]!).at(-1)![1]).toBeGreaterThan(2);

    // Toon's fill follows the same elevation on the opposite azimuth.
    viewport.setRender!(
      resolveRenderSettings({
        style: "toon",
        light: { direction: "left", height: 55 },
      }),
    );
    const toonHigh = lights(scene);
    expect(toonHigh.directional).toHaveLength(2);
    expect(lastPositionCalls(toonHigh.directional[0]!).at(-1)).toEqual(
      expect.arrayContaining(
        lightDirectionPosition("left", 55).map((n) => expect.closeTo(n, 6)),
      ),
    );
    expect(lastPositionCalls(toonHigh.directional[1]!).at(-1)).toEqual(
      expect.arrayContaining(
        lightDirectionPosition("right", 55).map((n) => expect.closeTo(n, 6)),
      ),
    );

    // Back to Soft with no fields: the built-in 40-degree default is unchanged.
    viewport.setRender!(resolveRenderSettings(null));
    const back = lights(scene);
    expect(lastPositionCalls(back.directional[0]!).at(-1)).toEqual([1, 2, 2]);
    viewport.dispose();
  });

  it("keeps the shadow map disabled and the key light non-casting by default (off for every style)", async () => {
    const { viewport, root } = await mountedViewport();
    const renderer = mocks.state.renderers[0]!;
    const scene = mocks.state.scenes[0]!;
    const key = lights(scene).directional[0]!;

    expect(renderer.shadowMap.enabled).toBe(false);
    expect(key.castShadow).toBe(false);
    expect(key.shadow.intensity).toBe(0);
    expect(key.shadow.camera.left).toBe(-1.5);
    expect(scene.objects).toContain(root);
    viewport.dispose();
  });

  it("enables the 1024 PCF shadow map for soft and strong, sets the strength and fits the camera to the bounds", async () => {
    const { canvas } = fakeCanvas({ width: 640, height: 480 });
    const viewport = defaultVrmViewportFactory(canvas as never);
    expect(viewport).not.toBeNull();
    const root = { name: "ModelRoot" };
    mocks.state.boxes.set(root, {
      min: [-0.5, 0, -0.5],
      max: [0.5, 1.8, 0.5],
    });
    viewport!.render(root as never, 0);
    await waitForRenderer();
    viewport!.render(root as never, 16);
    const renderer = mocks.state.renderers[0]!;
    const scene = mocks.state.scenes[0]!;
    const key = lights(scene).directional[0]!;

    // Default off: no shadow map, no casting, fallback frustum remains.
    expect(renderer.shadowMap.enabled).toBe(false);
    expect(key.castShadow).toBe(false);

    viewport!.setRender!(
      resolveRenderSettings({ style: "anime", light: { shadows: "soft", height: 40 } }),
    );
    expect(renderer.shadowMap.enabled).toBe(true);
    // PCFShadowMap is 1 (three r188's soft PCF; PCFSoftShadowMap is removed).
    expect(renderer.shadowMap.type).toBe(1);
    expect(key.castShadow).toBe(true);
    expect(key.shadow.intensity).toBeCloseTo(0.6, 6);
    expect(key.shadow.mapSize.x).toBe(VRM_SHADOW_MAP_SIZE);
    expect(key.shadow.mapSize.y).toBe(VRM_SHADOW_MAP_SIZE);
    expect(key.shadow.radius).toBe(RENDER_SHADOW_RADIUS);
    expect(key.shadow.bias).toBe(VRM_SHADOW_BIAS);
    expect(key.shadow.normalBias).toBe(VRM_SHADOW_NORMAL_BIAS);
    expect(key.shadow.camera.updateProjectionMatrix).toHaveBeenCalled();
    const expectedFit = fitDirectionalShadowCamera(
      [1, 2, 2],
      { min: [-0.5, 0, -0.5], max: [0.5, 1.8, 0.5] },
    );
    expect(key.shadow.camera.left).toBeCloseTo(expectedFit.left, 6);
    expect(key.shadow.camera.right).toBeCloseTo(expectedFit.right, 6);
    expect(key.shadow.camera.top).toBeCloseTo(expectedFit.top, 6);
    expect(key.shadow.camera.bottom).toBeCloseTo(expectedFit.bottom, 6);
    expect(key.shadow.camera.near).toBeCloseTo(expectedFit.near, 6);
    expect(key.shadow.camera.far).toBeCloseTo(expectedFit.far, 6);
    // The frustum covers the avatar box (inside the ±radius square).
    const radius = expectedFit.right;
    expect(radius).toBeGreaterThan(0.9);
    expect(expectedFit.near).toBeGreaterThan(0);
    expect(expectedFit.far).toBeGreaterThan(expectedFit.near);

    viewport!.setRender!(
      resolveRenderSettings({ style: "anime", light: { shadows: "strong", height: 60 } }),
    );
    expect(renderer.shadowMap.enabled).toBe(true);
    expect(key.shadow.intensity).toBe(1);
    // The light moved to height 60: the fitted frustum is recomputed.
    const highFit = fitDirectionalShadowCamera(
      lightDirectionPosition("frontRight", 60),
      { min: [-0.5, 0, -0.5], max: [0.5, 1.8, 0.5] },
    );
    expect(key.shadow.camera.right).toBeCloseTo(highFit.right, 6);

    // Off again: the shadow map is disabled and the key stops casting.
    viewport!.setRender!(resolveRenderSettings({ style: "anime", light: { shadows: "off" } }));
    expect(renderer.shadowMap.enabled).toBe(false);
    expect(key.castShadow).toBe(false);
    expect(key.shadow.intensity).toBe(0);
    viewport!.dispose();
  });
});

describe("fitDirectionalShadowCamera", () => {
  it("fits the box with margins and falls back without bounds", () => {
    const fallback = fitDirectionalShadowCamera([1, 2, 2], null);
    expect(fallback).toEqual({
      left: -1.5,
      right: 1.5,
      top: 1.5,
      bottom: -1.5,
      near: 0.1,
      far: 10,
    });
    const fit = fitDirectionalShadowCamera([1, 2, 2], {
      min: [-0.5, 0, -0.5],
      max: [0.5, 1.8, 0.5],
    });
    expect(fit.right).toBe(-fit.left);
    expect(fit.top).toBe(fit.right);
    expect(fit.bottom).toBe(-fit.right);
    expect(fit.near).toBeLessThan(fit.far);
    expect(fit.right).toBeGreaterThan(0);
  });
});

describe("defaultVrmViewportFactory — graphics shortage seam (0.8.0)", () => {
  it("notifies on webglcontextlost once per loss, re-notifies after restore, and removes listeners on dispose", () => {
    const listeners = new Map<string, (event?: unknown) => void>();
    const removeEventListener = vi.fn((type: string, listener: (event?: unknown) => void) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    });
    const canvas = {
      width: 640,
      height: 480,
      getContext: vi.fn(() => ({ webgl2: true })),
      addEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
        listeners.set(type, listener);
      }),
      removeEventListener,
    };
    const viewport = defaultVrmViewportFactory(canvas as never);
    expect(viewport).not.toBeNull();
    expect(listeners.has("webglcontextlost")).toBe(true);
    expect(listeners.has("webglcontextrestored")).toBe(true);
    const seen: unknown[] = [];
    viewport!.onGraphicsMemoryError?.((error) => seen.push(error));
    const event = { preventDefault: vi.fn() };

    listeners.get("webglcontextlost")?.(event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect((seen[0] as Error).message).toMatch(/context lost/i);

    listeners.get("webglcontextlost")?.(event);
    expect(seen).toHaveLength(1);

    listeners.get("webglcontextrestored")?.({});
    listeners.get("webglcontextlost")?.(event);
    expect(seen).toHaveLength(2);

    // A handler registered after a loss is told immediately.
    const late: unknown[] = [];
    viewport!.onGraphicsMemoryError?.((error) => late.push(error));
    expect(late).toHaveLength(1);

    viewport!.dispose();
    expect(removeEventListener).toHaveBeenCalledWith("webglcontextlost", expect.any(Function));
    expect(removeEventListener).toHaveBeenCalledWith("webglcontextrestored", expect.any(Function));
  });

  it("throws on render when the context is lost or getError reports OUT_OF_MEMORY", async () => {
    let lost = false;
    let glError = 0;
    const context = {
      webgl2: true,
      isContextLost: () => lost,
      getError: () => glError,
    };
    const { canvas } = fakeCanvas({ width: 320, height: 240, context });
    const viewport = defaultVrmViewportFactory(canvas as never);
    expect(viewport).not.toBeNull();
    const root = { name: "ModelRoot" };
    viewport!.render(root as never, 0);
    await waitForRenderer();
    viewport!.render(root as never, 16);

    lost = true;
    expect(() => viewport!.render(root as never, 16)).toThrow(/context lost/i);
    lost = false;
    glError = 0x0505;
    expect(() => viewport!.render(root as never, 16)).toThrow(/OUT_OF_MEMORY/);
    glError = 0;
    viewport!.render(root as never, 16);
    viewport!.dispose();
  });
});
