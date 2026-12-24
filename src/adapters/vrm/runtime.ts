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

/** Minimal three-vrm `VRM` surface (the parts this phase touches). */
export interface VrmLike {
  scene?: VrmNodeLike;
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

/**
 * The default renderer shell: a three `WebGLRenderer` when the mount target
 * exposes a WebGL2 context, `null` otherwise (no GL in CI, or a host that
 * renders the scene itself). The renderer is created lazily on the first
 * frame; the full camera/lighting/preset work is phase 7-1/7-2.
 */
export function defaultVrmViewportFactory(target: StageMountTarget): VrmViewport | null {
  const canvas = target as {
    getContext?: (type: string) => unknown;
    width?: number;
    height?: number;
  };
  if (!canvas || typeof canvas.getContext !== "function") return null;
  let context: unknown = null;
  try {
    context = canvas.getContext("webgl2");
  } catch {
    context = null;
  }
  if (!context) return null;

  let disposed = false;
  let pending: Promise<void> | null = null;
  let renderer: { render(scene: unknown, camera: unknown): void; dispose(): void } | null = null;
  let scene: { add(object: unknown): void; remove(object: unknown): void } | null = null;
  let camera: unknown = null;
  let attached: unknown = null;

  const ensure = (): Promise<void> => {
    if (!pending) {
      pending = (async () => {
        const THREE = await import("three");
        const created = new THREE.WebGLRenderer({
          canvas: canvas as unknown as HTMLCanvasElement,
          context: context as WebGL2RenderingContext,
        });
        const width = typeof canvas.width === "number" && canvas.width > 0 ? canvas.width : 512;
        const height = typeof canvas.height === "number" && canvas.height > 0 ? canvas.height : 512;
        created.setSize(width, height, false);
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

  return {
    render(root) {
      if (disposed || !root) return;
      if (!renderer) {
        void ensure().catch(() => {});
        return;
      }
      if (attached !== root) {
        if (attached) scene?.remove(attached);
        scene?.add(root);
        attached = root;
      }
      renderer.render(scene, camera);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (attached) scene?.remove(attached);
      attached = null;
      renderer?.dispose();
      renderer = null;
      scene = null;
      camera = null;
    },
  };
}
