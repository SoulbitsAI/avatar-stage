/**
 * The VRM runtime seam: three.js + `@pixiv/three-vrm` loading and the minimal
 * renderer shell.
 *
 * `three` and `@pixiv/three-vrm` are **adapter-scoped optional peer
 * dependencies**: hosts install them; the core never imports them. This module
 * is the only place that names the packages, and it reaches them through
 * dynamic `import()` inside the default loader / viewport factory, so a host
 * that never renders a VRM appearance never downloads or evaluates them and
 * the `adapters/vrm` entry stays tree-shakeable.
 *
 * The adapter is written against the small **structural** interfaces below —
 * not against three's own types — so tests substitute plain recording fakes
 * with no GL context and no three.js in CI. The shapes mirror three's
 * `Object3D` / `SkinnedMesh` / `Skeleton` / `Bone` and three-vrm's `VRM`.
 *
 * The renderer shell here is deliberately minimal (a WebGL2 renderer, a scene
 * and a camera when the mount target exposes a WebGL2 context); the full
 * renderer, camera/lighting defaults, idle motion and the device-tier presets
 * are the VRM adapter's rendering work (phases 7-1 and 7-2).
 */

import type { StageMountTarget } from "../../adapter.js";

/** Minimal scene-node surface (three's `Object3D` / `Mesh` / `SkinnedMesh` / `Bone`). */
export interface VrmNodeLike {
  name?: string;
  visible: boolean;
  children?: VrmNodeLike[];
  parent?: VrmNodeLike | null;
  isSkinnedMesh?: boolean;
  isMesh?: boolean;
  skeleton?: VrmSkeletonLike | null;
  bindMatrix?: unknown;
  bind?(skeleton: VrmSkeletonLike, bindMatrix?: unknown): void;
  add?(child: VrmNodeLike): void;
  remove?(child: VrmNodeLike): void;
  traverse?(callback: (node: VrmNodeLike) => void): void;
  updateMatrixWorld?(force?: boolean): void;
}

/** Minimal bone surface (three's `Bone`). */
export interface VrmBoneLike {
  name?: string;
  visible?: boolean;
}

/** Minimal skeleton surface (three's `Skeleton`). */
export interface VrmSkeletonLike {
  bones: VrmBoneLike[];
}

/** Minimal bone node surface (three-vrm's normalized humanoid bone node). */
export interface VrmBoneNodeLike {
  name?: string;
  quaternion?: { set?(x: number, y: number, z: number, w: number): void };
}

/** Minimal three-vrm humanoid surface (normalized bones). */
export interface VrmHumanoidLike {
  getNormalizedBoneNode?(name: string): VrmBoneNodeLike | null | undefined;
}

/** Minimal three-vrm expression manager surface. */
export interface VrmExpressionManagerLike {
  getExpression?(name: string): unknown;
  setValue?(name: string, weight: number): void;
}

/** Minimal three-vrm `VRM` surface (the parts this adapter touches). */
export interface VrmLike {
  scene?: VrmNodeLike;
  humanoid?: VrmHumanoidLike | null;
  expressionManager?: VrmExpressionManagerLike | null;
  update?(deltaSeconds: number): void;
  dispose?(): void;
}

/** Model formats the loader understands. */
export type VrmModelFormat = "vrm" | "glb";

/** One loaded model (a VRM look/body or a garment `.glb`). */
export interface LoadedVrmModel {
  /** Root node of the loaded model (the VRM scene, or the glTF scene). */
  root: VrmNodeLike;
  /** The three-vrm `VRM` instance when a `.vrm` was loaded (null for a `.glb`). */
  vrm?: VrmLike | null;
  /** Release GPU resources (geometries, materials, textures). */
  dispose?: () => void;
}

/** Loads one model URL. Injected in tests; defaults to three + three-vrm. */
export type VrmModelLoader = (url: string, format: VrmModelFormat) => Promise<LoadedVrmModel>;

/**
 * An authenticated bytes fetch for model URLs (the shape the Rive adapter's
 * `fetchBytes` takes): returns the `fetch` `Response` for the URL. A host whose
 * asset route needs a token (e.g. the app's loopback token) passes this so the
 * default loader reads the bytes here and parses them with `parseAsync`
 * instead of letting `GLTFLoader` request the URL itself.
 */
export type VrmBytesFetch = (url: string) => Promise<Response>;

/** The minimal renderer shell: draws the current root. */
export interface VrmViewport {
  /** Draw one frame of `root` (a no-op when there is nothing to draw). */
  render(root: VrmNodeLike | null, dtSeconds: number): void;
  dispose(): void;
}

/** Creates the renderer shell for a mount target; `null` when the target has no GL. */
export type VrmViewportFactory = (target: StageMountTarget) => VrmViewport | null;

/** Debug/warning sink. */
export type VrmLog = (message: string, detail?: unknown) => void;

/** Thrown when the three/three-vrm modules cannot be loaded. */
export class VrmRuntimeLoadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions | undefined);
    this.name = "VrmRuntimeLoadError";
  }
}

/**
 * Load one `.vrm` or `.glb` model with three's GLTFLoader.
 *
 * A `.vrm` registers three-vrm's `VRMLoaderPlugin` on the loader and yields
 * the `VRM` instance (`gltf.userData.vrm`); its `scene` is the root. A garment
 * `.glb` is plain glTF (no VRM plugin) and its `gltf.scene` is the root.
 *
 * When `options.fetchBytes` is given, the model bytes are fetched through it
 * and parsed with `loader.parseAsync(buffer, "")` (asset routes that need an
 * authenticated fetch); a non-ok response throws `VrmRuntimeLoadError` naming
 * the URL and the status. Without it, `loader.loadAsync(url)` is used.
 */
export async function loadVrmModel(
  url: string,
  format: VrmModelFormat,
  options: { fetchBytes?: VrmBytesFetch } = {},
): Promise<LoadedVrmModel> {
  let THREE: typeof import("three");
  let GLTFLoader: typeof import("three/examples/jsm/loaders/GLTFLoader.js").GLTFLoader;
  try {
    THREE = await import("three");
    ({ GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js"));
  } catch (cause) {
    throw new VrmRuntimeLoadError(
      "three is not installed; add three and @pixiv/three-vrm to the host",
      { cause },
    );
  }

  const loader = new GLTFLoader();
  if (format === "vrm") {
    let VRMLoaderPlugin: typeof import("@pixiv/three-vrm").VRMLoaderPlugin;
    try {
      ({ VRMLoaderPlugin } = await import("@pixiv/three-vrm"));
    } catch (cause) {
      throw new VrmRuntimeLoadError(
        "the VRM runtime is not installed; add @pixiv/three-vrm to the host",
        { cause },
      );
    }
    loader.register((parser) => new VRMLoaderPlugin(parser));
  }

  let gltf: Awaited<ReturnType<typeof loader.loadAsync>>;
  const fetchBytes = options.fetchBytes;
  if (typeof fetchBytes === "function") {
    let response: Response;
    try {
      response = await fetchBytes(url);
    } catch (cause) {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
    }
    if (!response || response.ok !== true) {
      throw new VrmRuntimeLoadError(
        `failed to load the model: ${url} (status ${response?.status ?? "unknown"})`,
      );
    }
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (cause) {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
    }
    try {
      gltf = await loader.parseAsync(buffer, "");
    } catch (cause) {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
    }
  } else {
    try {
      gltf = await loader.loadAsync(url);
    } catch (cause) {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
    }
  }

  const vrm = ((gltf.userData as { vrm?: VrmLike } | undefined)?.vrm ?? null) as VrmLike | null;
  const root = (vrm?.scene ?? gltf.scene) as unknown as VrmNodeLike;
  return {
    root,
    vrm,
    dispose: () => {
      const scene = (vrm?.scene ?? gltf.scene) as unknown as {
        traverse?: (callback: (object: unknown) => void) => void;
      };
      scene.traverse?.((object) => {
        const mesh = object as {
          geometry?: { dispose?: () => void };
          material?: { dispose?: () => void } | Array<{ dispose?: () => void }>;
        };
        mesh.geometry?.dispose?.();
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of materials) material?.dispose?.();
      });
      vrm?.dispose?.();
      void THREE;
    },
  };
}

/** The default model loader (three + three-vrm, lazily imported). */
export const defaultVrmModelLoader: VrmModelLoader = (url, format) => loadVrmModel(url, format);

/** A canvas-like mount target (an `HTMLCanvasElement` or an `OffscreenCanvas`). */
interface CanvasLikeTarget {
  getContext?: (type: string) => unknown;
  width?: number;
  height?: number;
  parentNode?: { removeChild?: (child: unknown) => unknown } | null;
}

/** A container-like mount target (an element the viewport appends its own canvas to). */
interface ContainerLikeTarget {
  ownerDocument?: {
    createElement?: (tag: string) => unknown;
    defaultView?: { devicePixelRatio?: number } | null;
  };
  appendChild?: (child: unknown) => unknown;
  clientWidth?: number;
  clientHeight?: number;
}

/** A positive finite number, else null. */
function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Detach a viewport-owned canvas from its parent (never throws). */
function removeOwnedCanvas(canvas: CanvasLikeTarget): void {
  const parent = canvas.parentNode;
  if (parent && typeof parent.removeChild === "function") {
    try {
      parent.removeChild(canvas);
    } catch {
      // teardown must never throw
    }
  }
}

/** Renderer surface the default viewport drives (the parts it calls). */
interface VrmRendererLike {
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: unknown, camera: unknown): void;
  dispose(): void;
}

/** Camera surface the default viewport drives (aspect and framing). */
interface VrmCameraLike {
  aspect?: number;
  fov?: number;
  position?: { set?: (x: number, y: number, z: number) => void };
  lookAt?: (...args: number[]) => void;
  updateProjectionMatrix?: () => void;
}

/** The `Box3` surface used to frame an attached root (three's `Box3`). */
interface VrmBoxLike {
  isEmpty?: () => boolean;
  getSize?: (target: unknown) => { x?: number; y?: number; z?: number } | null;
  getCenter?: (target: unknown) => { x?: number; y?: number; z?: number } | null;
}

/**
 * The default renderer shell: a three `WebGLRenderer` when a WebGL2 canvas is
 * available, `null` otherwise (no GL in CI, or a host that renders the scene
 * itself). The mount target may be a canvas (an `HTMLCanvasElement` /
 * `OffscreenCanvas`, used as-is) or a container element: a canvas is created
 * through `target.ownerDocument.createElement("canvas")`, appended to the
 * target and owned by the viewport (sized from the target's `clientWidth`/
 * `clientHeight` × `devicePixelRatio`, fallback 512 × 1), and removed from its
 * parent on `dispose()`. A passed-in canvas is left alone on `dispose()`.
 *
 * The renderer is created lazily on the first non-null root; once it exists,
 * `render(null)` detaches the previous root and draws the empty scene, so a
 * failed or cleared load never leaves a stale frame on the canvas. `render()`
 * follows the canvas's backing-store size: when the canvas's `width`/`height`
 * change, the renderer is re-sized (`setSize(width, height, false)`) and the
 * camera aspect updated, so a host that keeps the backing store in sync with
 * the layout gets a correctly sized picture without a remount.
 *
 * When a root is attached (or the attached root changes), the camera is framed
 * from the root's bounds (`Box3().setFromObject(root)`): the box's full height
 * with a 10 % margin above and below, camera at the box centre's x/y on the
 * +Z side (the models face +Z). An empty box (or one with no height) keeps the
 * current camera. The full camera/lighting/preset work is phase 7-1/7-2.
 */
export function defaultVrmViewportFactory(target: StageMountTarget): VrmViewport | null {
  if (!target) return null;
  const candidate = target as unknown as CanvasLikeTarget & ContainerLikeTarget;

  let canvas: CanvasLikeTarget;
  let ownedCanvas: CanvasLikeTarget | null = null;

  if (typeof candidate.getContext === "function") {
    canvas = candidate;
  } else {
    const doc = candidate.ownerDocument;
    if (typeof candidate.appendChild !== "function" || !doc || typeof doc.createElement !== "function") {
      return null;
    }
    let created: unknown = null;
    try {
      created = doc.createElement("canvas");
    } catch {
      created = null;
    }
    const createdCanvas = created as CanvasLikeTarget | null;
    if (!createdCanvas || typeof createdCanvas.getContext !== "function") return null;
    try {
      candidate.appendChild(created);
    } catch {
      return null;
    }
    canvas = createdCanvas;
    ownedCanvas = createdCanvas;
    // Backing store at creation: layout size × devicePixelRatio (fallbacks 512, 1).
    const dpr = positiveNumber(doc.defaultView?.devicePixelRatio) ?? 1;
    const width = Math.max(1, Math.round((positiveNumber(candidate.clientWidth) ?? 512) * dpr));
    const height = Math.max(1, Math.round((positiveNumber(candidate.clientHeight) ?? 512) * dpr));
    canvas.width = width;
    canvas.height = height;
  }

  let context: unknown = null;
  try {
    context = canvas.getContext!("webgl2");
  } catch {
    context = null;
  }
  if (!context) {
    if (ownedCanvas) removeOwnedCanvas(ownedCanvas);
    return null;
  }

  let disposed = false;
  let pending: Promise<void> | null = null;
  let threeModule: typeof import("three") | null = null;
  let renderer: VrmRendererLike | null = null;
  let scene: { add(object: unknown): void; remove(object: unknown): void } | null = null;
  let camera: VrmCameraLike | null = null;
  let attached: unknown = null;
  let lastWidth = 0;
  let lastHeight = 0;

  const ensure = (): Promise<void> => {
    if (!pending) {
      pending = (async () => {
        const THREE = await import("three");
        threeModule = THREE;
        const created = new THREE.WebGLRenderer({
          canvas: canvas as unknown as HTMLCanvasElement,
          context: context as WebGL2RenderingContext,
        });
        const width = positiveNumber(canvas.width) ?? 512;
        const height = positiveNumber(canvas.height) ?? 512;
        created.setSize(width, height, false);
        lastWidth = width;
        lastHeight = height;
        const nextScene = new THREE.Scene();
        const nextCamera = new THREE.PerspectiveCamera(30, width / height, 0.1, 100);
        nextCamera.position.set(0, 1.0, 3.2);
        nextCamera.lookAt(0, 0.9, 0);
        nextScene.add(new THREE.AmbientLight(0xffffff, 1.6));
        const key = new THREE.DirectionalLight(0xffffff, 1.4);
        key.position.set(1, 2, 2);
        nextScene.add(key);
        if (disposed) {
          created.dispose();
          return;
        }
        renderer = created;
        scene = nextScene as unknown as { add(object: unknown): void; remove(object: unknown): void };
        camera = nextCamera;
      })();
    }
    return pending;
  };

  /** Follow the canvas's backing-store size (the host may resize it between frames). */
  const syncCanvasSize = (): void => {
    const width = positiveNumber(canvas.width);
    const height = positiveNumber(canvas.height);
    if (width === null || height === null) return;
    if (width === lastWidth && height === lastHeight) return;
    lastWidth = width;
    lastHeight = height;
    try {
      renderer?.setSize(width, height, false);
    } catch {
      // a renderer stub without setSize: nothing to resize
    }
    if (camera) {
      try {
        camera.aspect = width / height;
        camera.updateProjectionMatrix?.();
      } catch {
        // a camera stub without updateProjectionMatrix: aspect kept as set
      }
    }
  };

  /**
   * Frame an attached root from its bounds: fit the box's full height with a
   * 10 % margin above and below, camera at the box centre's x/y on the +Z side
   * at `distance = (height / 2 × 1.1) / tan(fov / 2)`, looking at the centre.
   * An empty box (or one with no height) keeps the current camera.
   */
  const frameRoot = (root: VrmNodeLike): void => {
    const three = threeModule;
    if (!three || !camera) return;
    if (typeof three.Box3 !== "function" || typeof three.Vector3 !== "function") return;
    let box: VrmBoxLike | null = null;
    try {
      box = new three.Box3().setFromObject(root as unknown as import("three").Object3D) as unknown as VrmBoxLike;
    } catch {
      box = null;
    }
    if (!box || typeof box.isEmpty !== "function" || box.isEmpty()) return;
    const size = box.getSize?.(new three.Vector3());
    const height = size?.y;
    if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return;
    const center = box.getCenter?.(new three.Vector3());
    const cx = center?.x;
    const cy = center?.y;
    const cz = center?.z;
    if (
      typeof cx !== "number" ||
      typeof cy !== "number" ||
      typeof cz !== "number" ||
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(cz)
    ) {
      return;
    }
    const fovDeg = typeof camera.fov === "number" && camera.fov > 0 ? camera.fov : 30;
    const halfFovRad = (fovDeg * Math.PI) / 360;
    const distance = ((height / 2) * 1.1) / Math.tan(halfFovRad);
    if (!Number.isFinite(distance) || distance <= 0) return;
    camera.position?.set?.(cx, cy, cz + distance);
    camera.lookAt?.(cx, cy, cz);
  };

  return {
    render(root) {
      if (disposed) return;
      if (!renderer) {
        // Lazy renderer creation only when there is something to draw.
        if (root) void ensure().catch(() => {});
        return;
      }
      syncCanvasSize();
      if (!root) {
        // No root (a failed or cleared load): detach the previous root and draw
        // the now-empty scene so no stale frame stays on the canvas.
        if (attached) {
          scene?.remove(attached);
          attached = null;
        }
        renderer.render(scene, camera);
        return;
      }
      if (attached !== root) {
        if (attached) scene?.remove(attached);
        scene?.add(root);
        attached = root;
        frameRoot(root);
      }
      renderer.render(scene, camera);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (attached) scene?.remove(attached);
      attached = null;
      try {
        renderer?.dispose();
      } catch {
        // teardown must never throw
      }
      renderer = null;
      scene = null;
      camera = null;
      if (ownedCanvas) {
        removeOwnedCanvas(ownedCanvas);
        ownedCanvas = null;
      }
    },
  };
}
