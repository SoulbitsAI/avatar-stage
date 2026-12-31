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
import {
  lightDirectionPosition,
  oppositeLightDirection,
  resolveRenderSettings,
  RENDER_SHADOW_RADIUS,
  RENDER_SHADOW_STRENGTHS,
  type RenderShadowMode,
  type RenderToneMode,
  type ResolvedRenderSettings,
} from "../../render.js";
import { isGraphicsMemoryError } from "../../texture.js";
import {
  computeVrmViewFrame,
  normalizeVrmViewRequest,
  type VrmViewRequest,
} from "./framing.js";
import { VrmRenderApplier, type MToonMaterialConstructor } from "./render.js";
import {
  collectVrmTextures,
  createTextureCapPlugin,
  type GltfTextureParserLike,
  type VrmTextureSize,
} from "./texture.js";

export {
  TOON_OUTLINE_DERIVE_SCALE,
  VRM_MATERIAL_RULES,
  VrmRenderApplier,
  buildPbrParameters,
  buildToonParameters,
  classifyVrmMaterial,
  toonToonyFactor,
  type MToonMaterialConstructor,
  type VrmMaterialKind,
  type VrmMaterialKindRule,
  type VrmRenderApplierOptions,
} from "./render.js";
/** Cast-shadow map edge in pixels (1024 × 1024). */
export const VRM_SHADOW_MAP_SIZE = 1024;
/** Depth bias in the shadow pass (tuned against face acne). */
export const VRM_SHADOW_BIAS = -0.0005;
/** Normal bias in world units in the shadow pass (tuned against face acne). */
export const VRM_SHADOW_NORMAL_BIAS = 0.02;
export {
  OUTLINE_PIXELS_PER_WIDTH,
  VrmOutlineManager,
  createHullMesh,
  outlinePixelWidth,
} from "./outline.js";
export {
  TEXTURE_CAP_PLUGIN_NAME,
  collectVrmTextures,
  createTextureCapPlugin,
  type GltfTextureParserLike,
  type TextureCapPluginOptions,
  type VrmTextureSize,
} from "./texture.js";
export {
  BODY_FRAME_MARGIN,
  FACE_HEAD_BONE_CENTER_OFFSET,
  FACE_HEAD_FROM_BONE_SCALE,
  FACE_HEAD_HEIGHT_RATIO,
  FACE_HEAD_MAX_HEIGHT_RATIO,
  FACE_HEAD_MIN_HEIGHT_RATIO,
  FACE_HEAD_SCREEN_CENTER_Y,
  FACE_HEAD_VIEW_FRACTION,
  computeVrmViewFrame,
  resolveVrmViewInput,
  type VrmCameraFrame,
  type VrmViewBounds,
  type VrmViewResolution,
  type VrmViewRequest,
} from "./framing.js";

/** Minimal scene-node surface (three's `Object3D` / `Mesh` / `SkinnedMesh` / `Bone`). */
export interface VrmNodeLike {
  name?: string;
  visible: boolean;
  children?: VrmNodeLike[];
  parent?: VrmNodeLike | null;
  isSkinnedMesh?: boolean;
  isMesh?: boolean;
  /**
   * Raw morph-target surface of a mesh (0.11.0, 7-4a): the model's shape
   * names and their influence array. The face channel writes these directly
   * after the VRM's expression manager has updated a frame.
   */
  morphTargetDictionary?: Record<string, number>;
  morphTargetInfluences?: number[];
  /**
   * Material or materials of a mesh (0.12.1, D309): the VRM adapter reads
   * `isMToonMaterial` (set by three-vrm for `VRMC_materials_mtoon`) to decide
   * the model's built-in style.
   */
  material?: VrmMaterialLike | VrmMaterialLike[] | null;
  skeleton?: VrmSkeletonLike | null;
  bindMatrix?: unknown;
  bind?(skeleton: VrmSkeletonLike, bindMatrix?: unknown): void;
  add?(child: VrmNodeLike): void;
  remove?(child: VrmNodeLike): void;
  traverse?(callback: (node: VrmNodeLike) => void): void;
  updateMatrixWorld?(force?: boolean): void;
}

/** Minimal material surface: three-vrm's MToonMaterial carries `isMToonMaterial`. */
export interface VrmMaterialLike {
  isMToonMaterial?: boolean;
  [key: string]: unknown;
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
  position?: { x?: number; y?: number; z?: number };
  matrixWorld?: { elements?: ArrayLike<number> };
  getWorldPosition?(target: unknown): unknown;
  /** World quaternion (0.15.0): used for the head-frame gaze direction. */
  getWorldQuaternion?(target: unknown): unknown;
  updateWorldMatrix?(updateParents?: boolean, updateChildren?: boolean): void;
}

/** Minimal three-vrm humanoid surface (normalized and raw bones). */
export interface VrmHumanoidLike {
  getNormalizedBoneNode?(name: string): VrmBoneNodeLike | null | undefined;
  getRawBoneNode?(name: string): VrmBoneNodeLike | null | undefined;
}

/** Minimal three-vrm expression manager surface. */
export interface VrmExpressionManagerLike {
  getExpression?(name: string): unknown;
  setValue?(name: string, weight: number): void;
}

/**
 * Minimal three-vrm spring bone manager surface (0.13.0, 7-5). The adapter
 * drives the springs through `vrm.update` and calls `reset()` on a pose jump
 * (a stance change, a mount, the explicit reset call). `update` and
 * `setInitState` are named so test fakes match the real manager; the adapter
 * never calls them directly.
 */
export interface VrmSpringBoneManagerLike {
  update?(deltaSeconds: number): void;
  reset?(): void;
  setInitState?(): void;
}

/**
 * Minimal three-vrm look-at surface (0.15.0): `yaw` and `pitch` in degrees,
 * `autoUpdate` and `target` (both switched off so the rig owns the angles and
 * the model's range maps still apply), plus the runtime's `update()`.
 */
export interface VrmLookAtLike {
  yaw?: number;
  pitch?: number;
  autoUpdate?: boolean;
  target?: unknown;
  update?(deltaSeconds: number): void;
}

/** Minimal three-vrm `VRM` surface (the parts this adapter touches). */
export interface VrmLike {
  scene?: VrmNodeLike;
  humanoid?: VrmHumanoidLike | null;
  expressionManager?: VrmExpressionManagerLike | null;
  /** Present when the file declares a look-at (`bone` or `expression`). */
  lookAt?: VrmLookAtLike | null;
  /** Present when the file carries `VRMC_springBone`; absent otherwise. */
  springBoneManager?: VrmSpringBoneManagerLike | null;
  update?(deltaSeconds: number): void;
  dispose?(): void;
}

/**
 * Does this loaded model carry at least one toon material (`VRMC_materials_mtoon`,
 * loaded by three-vrm as `MToonMaterial` with `isMToonMaterial === true`)?
 * Walks every node's material(s); the rule is at least one (0.12.1, D309).
 */
export function modelHasToonMaterials(root: VrmNodeLike | null | undefined): boolean {
  if (!root) return false;
  const seen = new Set<VrmNodeLike>();
  let found = false;
  const hasToon = (node: VrmNodeLike): boolean => {
    const raw = node.material;
    if (!raw) return false;
    const materials = Array.isArray(raw) ? raw : [raw];
    return materials.some((material) => material?.isMToonMaterial === true);
  };
  const visit = (node: VrmNodeLike): void => {
    if (found || seen.has(node)) return;
    seen.add(node);
    if (hasToon(node)) {
      found = true;
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child) visit(child);
        if (found) return;
      }
      return;
    }
    if (typeof node.traverse === "function") {
      try {
        node.traverse((child) => {
          if (child && child !== node) visit(child);
        });
      } catch {
        // a partial node stub: nothing more to inspect
      }
    }
  };
  visit(root);
  return found;
}

/** Model formats the loader understands. */
export type VrmModelFormat = "vrm" | "glb";

/** One loaded model (a VRM look/body or a garment `.glb`). */
export interface LoadedVrmModel {
  /** Root node of the loaded model (the VRM scene, or the glTF scene). */
  root: VrmNodeLike;
  /** The three-vrm `VRM` instance when a `.vrm` was loaded (null for a `.glb`). */
  vrm?: VrmLike | null;
  /** Actual decoded texture sizes after loading (0.8.0), when collected. */
  textures?: VrmTextureSize[];
  /** Release GPU resources (geometries, materials, textures). */
  dispose?: () => void;
}

/** Per-load options passed to a model loader (0.8.0: texture cap + bytes). */
export interface VrmModelLoadOptions {
  /** Longest-edge texture cap in pixels; omitted = no cap. */
  textureCap?: number;
  /** Model bytes already fetched by the adapter's texture pre-scan. */
  buffer?: ArrayBuffer;
  /** Authenticated bytes fetch, when the default loader should fetch itself. */
  fetchBytes?: VrmBytesFetch;
}

/** Loads one model URL. Injected in tests; defaults to three + three-vrm. */
export type VrmModelLoader = (
  url: string,
  format: VrmModelFormat,
  options?: VrmModelLoadOptions,
) => Promise<LoadedVrmModel>;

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
  /**
   * Draw one frame of `root` (a no-op when there is nothing to draw). The
   * optional `headBone` is the loaded VRM's humanoid head bone (D295, 0.9.0):
   * used by the Face view when present; models without one keep the box-based
   * fallback framing.
   */
  render(root: VrmNodeLike | null, dtSeconds: number, headBone?: VrmBoneNodeLike | null): void;
  /**
   * Apply resolved render settings without a remount (0.7.0). Optional: a
   * host-provided viewport that draws the scene itself may ignore it.
   */
  setRender?(settings: ResolvedRenderSettings): void;
  /**
   * Frame a view (D295, 0.9.0): `body`, `face`, or explicit geometry. Optional:
   * a host-provided viewport that draws the scene itself may ignore it.
   */
  setView?(
    view: VrmViewRequest | string | { center: [number, number]; scale: number } | null,
    options?: { durationMs?: number },
  ): void;
  /**
   * Register the graphics-memory shortage handler (0.8.0): called on a lost
   * WebGL context or an out-of-memory error from the graphics interface. The
   * adapter steps down a texture level and reloads. Optional on host-provided
   * viewports.
   */
  onGraphicsMemoryError?(handler: (error: unknown) => void): void;
  /**
   * Register the adapter's warning sink (0.9.0): render-style warnings such as
   * the Anime fallback are forwarded to it. Optional on host viewports.
   */
  onWarning?(handler: (message: string) => void): void;
  /**
   * The camera's world position (0.15.0), so the VRM rig can turn the eyes to
   * the viewer in every view. Optional: host-provided viewports may omit it.
   */
  getCameraWorldPosition?(): readonly [number, number, number] | null;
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
 * Every model registers three-vrm's `VRMLoaderPlugin` on the loader: a `.vrm`
 * yields the `VRM` instance (`gltf.userData.vrm`) and its `scene` is the root;
 * a garment `.glb` stays plain glTF (no `gltf.userData.vrm`) and its
 * `gltf.scene` is the root, but its `VRMC_materials_mtoon` materials are
 * applied by three-vrm's MToon material loader (0.9.0). A garment GLB
 * therefore needs no `extras` conversion in the stage.
 *
 * When `options.fetchBytes` is given, the model bytes are fetched through it
 * and parsed with `loader.parseAsync(buffer, "")` (asset routes that need an
 * authenticated fetch); a non-ok response throws `VrmRuntimeLoadError` naming
 * the URL and the status. Without it, `loader.loadAsync(url)` is used.
 */
export async function loadVrmModel(
  url: string,
  format: VrmModelFormat,
  options: { fetchBytes?: VrmBytesFetch; buffer?: ArrayBuffer; textureCap?: number } = {},
): Promise<LoadedVrmModel> {
  void format;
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
  let VRMLoaderPlugin: typeof import("@pixiv/three-vrm").VRMLoaderPlugin;
  try {
    ({ VRMLoaderPlugin } = await import("@pixiv/three-vrm"));
  } catch (cause) {
    throw new VrmRuntimeLoadError(
      "the VRM runtime is not installed; add @pixiv/three-vrm to the host",
      { cause },
    );
  }
  // VRMLoaderPlugin's MToon material loader is independent of VRMC_vrm and
  // also applies VRMC_materials_mtoon to a plain garment GLB.
  loader.register((parser) => new VRMLoaderPlugin(parser));
  if (
    typeof options.textureCap === "number" &&
    Number.isFinite(options.textureCap) &&
    options.textureCap > 0
  ) {
    const cap = Math.floor(options.textureCap);
    loader.register(
      ((parser: unknown) =>
        createTextureCapPlugin(THREE, parser as unknown as GltfTextureParserLike, {
          cap,
        })) as Parameters<typeof loader.register>[0],
    );
  }

  let gltf: Awaited<ReturnType<typeof loader.loadAsync>>;
  const fetchBytes = options.fetchBytes;
  if (options.buffer !== undefined) {
    try {
      gltf = await loader.parseAsync(options.buffer, "");
    } catch (cause) {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
    }
  } else if (typeof fetchBytes === "function") {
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
    textures: collectVrmTextures(root),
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
export const defaultVrmModelLoader: VrmModelLoader = (url, format, options) =>
  loadVrmModel(url, format, options);

/** A canvas-like mount target (an `HTMLCanvasElement` or an `OffscreenCanvas`). */
interface CanvasLikeTarget {
  getContext?: (type: string) => unknown;
  width?: number;
  height?: number;
  parentNode?: { removeChild?: (child: unknown) => unknown } | null;
  addEventListener?: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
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
  toneMapping?: number;
  toneMappingExposure?: number;
  shadowMap?: {
    enabled?: boolean;
    type?: number;
    needsUpdate?: boolean;
  };
}

/** The light surface the render rig drives. */
interface VrmLightLike {
  color?: unknown;
  intensity?: number;
  position?: { set?: (x: number, y: number, z: number) => void };
  castShadow?: boolean;
  shadow?: VrmLightShadowLike;
}

/** The directional light's shadow surface (three's `DirectionalLightShadow`). */
interface VrmLightShadowLike {
  mapSize?: { x?: number; y?: number; set?: (x: number, y: number) => void };
  bias?: number;
  normalBias?: number;
  radius?: number;
  intensity?: number;
  needsUpdate?: boolean;
  camera?: {
    left?: number;
    right?: number;
    top?: number;
    bottom?: number;
    near?: number;
    far?: number;
    updateProjectionMatrix?: () => void;
  };
}

/** Read a numeric constant from the imported three module (tolerates test mocks). */
function threeNumericConstant(three: unknown, name: string): number | undefined {
  if (!three || typeof three !== "object") return undefined;
  try {
    const value = (three as Record<string, unknown>)[name];
    return typeof value === "number" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A fitted orthographic directional shadow camera. */
export interface DirectionalShadowCameraFit {
  left: number;
  right: number;
  top: number;
  bottom: number;
  near: number;
  far: number;
}

/**
 * Fit the directional shadow's orthographic frustum to the avatar bounds
 * while the shadow camera looks from `lightPosition` toward the origin (three
 * positions the shadow camera at the light and aims it at the light target).
 * The frustum is widened by the box centre's offset from that axis so the
 * whole avatar lies inside it at any light direction or height.
 */
export function fitDirectionalShadowCamera(
  lightPosition: readonly [number, number, number],
  bounds: { min: [number, number, number]; max: [number, number, number] } | null,
): DirectionalShadowCameraFit {
  const fallback: DirectionalShadowCameraFit = {
    left: -1.5,
    right: 1.5,
    top: 1.5,
    bottom: -1.5,
    near: 0.1,
    far: 10,
  };
  if (!bounds) return fallback;
  const [lx, ly, lz] = lightPosition;
  const [minX, minY, minZ] = bounds.min;
  const [maxX, maxY, maxZ] = bounds.max;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  const half = 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  const lightLength = Math.hypot(lx, ly, lz);
  if (
    !(half > 0) ||
    !(lightLength > 0) ||
    ![cx, cy, cz, half, lightLength].every((value) => Number.isFinite(value))
  ) {
    return fallback;
  }
  const axisX = -lx / lightLength;
  const axisY = -ly / lightLength;
  const axisZ = -lz / lightLength;
  const centerAlong = cx * axisX + cy * axisY + cz * axisZ;
  const perpX = cx - centerAlong * axisX;
  const perpY = cy - centerAlong * axisY;
  const perpZ = cz - centerAlong * axisZ;
  const offset = Math.hypot(perpX, perpY, perpZ);
  const radius = Math.max(0.25, (half + offset) * 1.05);
  const distance = (cx - lx) * axisX + (cy - ly) * axisY + (cz - lz) * axisZ;
  const near = Math.max(0.1, distance - half - 0.5);
  const far = Math.max(near + 0.5, distance + half + 0.5);
  return { left: -radius, right: radius, top: radius, bottom: -radius, near, far };
}

function threeFunction(three: unknown, name: string): boolean {
  if (!three || typeof three !== "object") return false;
  try {
    return typeof (three as Record<string, unknown>)[name] === "function";
  } catch {
    return false;
  }
}

/** Tone mapping mode -> three constant (read from the imported module). */
function toneMappingValue(three: unknown, mode: RenderToneMode): number {
  switch (mode) {
    case "neutral":
      return threeNumericConstant(three, "NeutralToneMapping") ?? 7;
    case "agx":
      return threeNumericConstant(three, "AgXToneMapping") ?? 6;
    case "aces":
      return threeNumericConstant(three, "ACESFilmicToneMapping") ?? 4;
    case "none":
    default:
      return threeNumericConstant(three, "NoToneMapping") ?? 0;
  }
}

/** Set a light colour on a three Color-like or a number-storing stub. */
function setLightColor(light: VrmLightLike | null, hex: string): void {
  if (!light) return;
  const raw = light.color as unknown;
  if (raw && typeof raw === "object") {
    const color = raw as { set?: (value: string) => void; setHex?: (value: number) => void };
    try {
      if (typeof color.set === "function") color.set(hex);
      else if (typeof color.setHex === "function") color.setHex(parseInt(hex.slice(1), 16));
    } catch {
      // colour stub without a usable setter
    }
    return;
  }
  // A minimal test stub storing the constructor's numeric colour.
  (light as { color?: unknown }).color = parseInt(hex.slice(1), 16);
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
  min?: { x?: number; y?: number; z?: number };
  max?: { x?: number; y?: number; z?: number };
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
  let mtoonCtor: MToonMaterialConstructor | null = null;
  let renderer: VrmRendererLike | null = null;
  let scene: { add(object: unknown): void; remove(object: unknown): void } | null = null;
  let camera: VrmCameraLike | null = null;
  let ambientLight: VrmLightLike | null = null;
  let keyLight: VrmLightLike | null = null;
  let fillLight: VrmLightLike | null = null;
  let renderApplier: VrmRenderApplier | null = null;
  let desiredRender: ResolvedRenderSettings = resolveRenderSettings(null);
  let renderDirty = true;
  let desiredView: VrmViewRequest = { kind: "body" };
  let headBone: VrmBoneNodeLike | null = null;
  let attached: unknown = null;
  let lastWidth = 0;
  let lastHeight = 0;
  let graphicsErrorHandler: ((error: unknown) => void) | null = null;
  let warningHandler: ((message: string) => void) | null = null;
  let contextLostNotified = false;

  const notifyWarning = (message: string): void => {
    if (disposed) return;
    const handler = warningHandler;
    if (!handler) return;
    try {
      handler(message);
    } catch {
      // a failing warning sink must not break rendering
    }
  };

  const notifyGraphicsError = (error: unknown): void => {
    if (disposed) return;
    const handler = graphicsErrorHandler;
    if (!handler) return;
    try {
      handler(error);
    } catch {
      // the handler owns the retry; a failing host handler must not crash the frame
    }
  };

  const onContextLost = (event?: unknown): void => {
    try {
      const prevent = (event as { preventDefault?: () => void } | undefined)?.preventDefault;
      if (typeof prevent === "function") prevent.call(event);
    } catch {
      // event stub without preventDefault
    }
    if (contextLostNotified) return;
    contextLostNotified = true;
    notifyGraphicsError(new Error("WebGL context lost"));
  };
  const onContextRestored = (): void => {
    contextLostNotified = false;
  };
  try {
    canvas.addEventListener?.("webglcontextlost", onContextLost);
    canvas.addEventListener?.("webglcontextrestored", onContextRestored);
  } catch {
    // a canvas stub without events
  }

  /** Throw when the graphics context is lost or reports OUT_OF_MEMORY. */
  const checkGraphicsHealth = (): void => {
    const gl = context as
      | {
          isContextLost?: () => boolean;
          getError?: () => number;
        }
      | null;
    if (!gl) return;
    try {
      if (typeof gl.isContextLost === "function" && gl.isContextLost()) {
        throw new Error("WebGL context lost");
      }
      if (typeof gl.getError === "function") {
        const error = gl.getError();
        if (error === 0x0505) throw new Error("WebGL OUT_OF_MEMORY");
        if (error === 0x9242) throw new Error("WebGL CONTEXT_LOST_WEBGL");
      }
    } catch (error) {
      if (isGraphicsMemoryError(error)) throw error;
      // a stub getError throwing unrelated: ignore
    }
  };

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
        const createdAmbient = new THREE.AmbientLight(0xffffff, 1.6) as unknown as VrmLightLike;
        nextScene.add(createdAmbient as unknown as import("three").Object3D);
        const key = new THREE.DirectionalLight(0xffffff, 1.4) as unknown as VrmLightLike;
        key.position?.set?.(1, 2, 2);
        nextScene.add(key as unknown as import("three").Object3D);
        if (disposed) {
          created.dispose();
          return;
        }
        renderer = created;
        scene = nextScene as unknown as { add(object: unknown): void; remove(object: unknown): void };
        camera = nextCamera;
        ambientLight = createdAmbient;
        keyLight = key;
        renderApplier = new VrmRenderApplier(THREE, mtoonCtor, { warn: notifyWarning });
        renderDirty = true;
        // MToonMaterial is the preferred toon base; it is loaded in the
        // background so Soft renders immediately and the structural test
        // mocks (no real ShaderMaterial) skip the import.
        if (threeFunction(THREE, "ShaderMaterial")) {
          void import("@pixiv/three-vrm")
            .then((vrmRuntime) => {
              if (disposed) return;
              if (typeof vrmRuntime.MToonMaterial === "function") {
                mtoonCtor = vrmRuntime.MToonMaterial as unknown as MToonMaterialConstructor;
                renderApplier?.dispose();
                renderApplier = new VrmRenderApplier(THREE, mtoonCtor, { warn: notifyWarning });
                renderDirty = true;
              }
            })
            .catch(() => {
              mtoonCtor = null;
            });
        }
      })();
    }
    return pending;
  };

  /**
   * Configure the key light's shadow map: 1024², one fixed softness (PCF),
   * bias/normal bias against face acne, strength from `light.shadows`, and an
   * orthographic camera fitted to the attached root's bounds. The renderer's
   * shadow map is enabled only while a shadow mode is active, so the default
   * off mode costs nothing.
   */
  const applyKeyShadow = (
    light: VrmLightLike,
    mode: RenderShadowMode,
    enabled: boolean,
    lightPosition: readonly [number, number, number],
  ): void => {
    try {
      light.castShadow = enabled;
    } catch {
      // a light stub without castShadow
    }
    const shadow = light.shadow;
    if (!shadow) return;
    const mapSize = shadow.mapSize;
    if (mapSize) {
      if (typeof mapSize.set === "function") {
        try {
          mapSize.set(VRM_SHADOW_MAP_SIZE, VRM_SHADOW_MAP_SIZE);
        } catch {
          // a read-only mapSize stub
        }
      } else {
        try {
          mapSize.x = VRM_SHADOW_MAP_SIZE;
          mapSize.y = VRM_SHADOW_MAP_SIZE;
        } catch {
          // a read-only mapSize stub
        }
      }
    }
    try {
      shadow.bias = VRM_SHADOW_BIAS;
      shadow.normalBias = VRM_SHADOW_NORMAL_BIAS;
      shadow.radius = RENDER_SHADOW_RADIUS;
      shadow.intensity = RENDER_SHADOW_STRENGTHS[mode];
    } catch {
      // a shadow stub with read-only tuning fields
    }
    const camera = shadow.camera;
    if (camera) {
      const bounds = attached ? readBounds(attached as VrmNodeLike) : null;
      const fit = fitDirectionalShadowCamera(lightPosition, bounds);
      try {
        camera.left = fit.left;
        camera.right = fit.right;
        camera.top = fit.top;
        camera.bottom = fit.bottom;
        camera.near = fit.near;
        camera.far = fit.far;
      } catch {
        // a camera stub without frustum fields
      }
      try {
        camera.updateProjectionMatrix?.();
      } catch {
        // a camera stub without updateProjectionMatrix
      }
    }
    if (enabled) {
      try {
        shadow.needsUpdate = true;
      } catch {
        // a shadow stub without needsUpdate
      }
    }
  };

  /**
   * Apply the light rig, tone mapping, toon/Soft materials and outline to the
   * attached root. With the default settings this is exactly the 0.6.0 scene:
   * AmbientLight(0xffffff, 1.6) and DirectionalLight(0xffffff, 1.4) at (1,2,2),
   * with no shadow map.
   */
  const applyRenderState = (): void => {
    if (!renderer || !scene) {
      renderDirty = true;
      return;
    }
    const settings = desiredRender;
    const shadowMode = settings.light.shadows;
    const shadowsOn = shadowMode !== "off";
    if (ambientLight) {
      ambientLight.intensity = settings.light.ambient * 1.6;
      setLightColor(ambientLight, settings.light.color);
    }
    if (keyLight) {
      keyLight.intensity = settings.light.strength * 1.4;
      setLightColor(keyLight, settings.light.color);
      const position = lightDirectionPosition(
        settings.light.direction,
        settings.light.height,
      );
      keyLight.position?.set?.(position[0], position[1], position[2]);
      applyKeyShadow(keyLight, shadowMode, shadowsOn, position);
    }
    try {
      const shadowMap = renderer.shadowMap;
      if (shadowMap) {
        shadowMap.enabled = shadowsOn;
        if (shadowsOn) {
          const pcf = threeNumericConstant(threeModule, "PCFShadowMap");
          if (typeof pcf === "number") shadowMap.type = pcf;
        }
      }
    } catch {
      // a renderer stub without shadowMap
    }
    if (settings.style === "toon") {
      if (!fillLight) {
        const THREE = threeModule;
        if (THREE) {
          const createdFill = new THREE.DirectionalLight(
            settings.light.color,
            0,
          ) as unknown as VrmLightLike;
          scene.add(createdFill);
          fillLight = createdFill;
        }
      }
      if (fillLight) {
        // Soft fill from the opposite side (20% of the key intensity).
        fillLight.intensity = settings.light.strength * 1.4 * 0.2;
        setLightColor(fillLight, settings.light.color);
        const [fx, fy, fz] = lightDirectionPosition(
          oppositeLightDirection(settings.light.direction),
          settings.light.height,
        );
        fillLight.position?.set?.(fx, fy, fz);
      }
    } else if (fillLight) {
      scene.remove(fillLight);
      fillLight = null;
    }
    try {
      renderer.toneMapping = toneMappingValue(threeModule, settings.tone.mode);
      renderer.toneMappingExposure = settings.tone.exposure;
    } catch {
      // a renderer stub without tone mapping: nothing to set
    }
    if (attached && renderApplier) {
      const width = positiveNumber(canvas.width) ?? 1;
      const height = positiveNumber(canvas.height) ?? 1;
      try {
        renderApplier.apply(attached as import("three").Object3D, settings, { width, height });
      } catch {
        // a partial scene stub: keep rendering
      }
    }
    renderDirty = false;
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
    renderApplier?.setResolution(width, height);
    if (camera) {
      try {
        camera.aspect = width / height;
        camera.updateProjectionMatrix?.();
      } catch {
        // a camera stub without updateProjectionMatrix: aspect kept as set
      }
    }
  };

  /** Read the attached root's world-space box bounds (null when unusable). */
  const readBounds = (
    root: VrmNodeLike,
  ): { min: [number, number, number]; max: [number, number, number] } | null => {
    const three = threeModule;
    if (!three || typeof three.Box3 !== "function" || typeof three.Vector3 !== "function") {
      return null;
    }
    let box: VrmBoxLike | null = null;
    try {
      root.updateMatrixWorld?.(true);
      box = new three.Box3().setFromObject(
        root as unknown as import("three").Object3D,
      ) as unknown as VrmBoxLike;
    } catch {
      box = null;
    }
    if (!box || typeof box.isEmpty !== "function" || box.isEmpty()) return null;
    let minX = box.min?.x;
    let minY = box.min?.y;
    let minZ = box.min?.z;
    let maxX = box.max?.x;
    let maxY = box.max?.y;
    let maxZ = box.max?.z;
    if (
      typeof minX !== "number" ||
      typeof minY !== "number" ||
      typeof minZ !== "number" ||
      typeof maxX !== "number" ||
      typeof maxY !== "number" ||
      typeof maxZ !== "number"
    ) {
      const size = box.getSize?.(new three.Vector3());
      const center = box.getCenter?.(new three.Vector3());
      const sx = size?.x;
      const sy = size?.y;
      const sz = size?.z;
      const cx = center?.x;
      const cy = center?.y;
      const cz = center?.z;
      if (
        typeof sx !== "number" ||
        typeof sy !== "number" ||
        typeof sz !== "number" ||
        typeof cx !== "number" ||
        typeof cy !== "number" ||
        typeof cz !== "number"
      ) {
        return null;
      }
      minX = cx - sx / 2;
      maxX = cx + sx / 2;
      minY = cy - sy / 2;
      maxY = cy + sy / 2;
      minZ = cz - sz / 2;
      maxZ = cz + sz / 2;
    }
    if (![minX, minY, minZ, maxX, maxY, maxZ].every((value) => Number.isFinite(value))) {
      return null;
    }
    if (!(maxY > minY)) return null;
    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
  };

  /** Read the optional head bone's world position. */
  const readHeadPosition = (): [number, number, number] | null => {
    const bone = headBone;
    if (!bone) return null;
    const three = threeModule;
    try {
      if (
        typeof bone.getWorldPosition === "function" &&
        three &&
        typeof three.Vector3 === "function"
      ) {
        const target = new three.Vector3() as unknown as {
          x?: number;
          y?: number;
          z?: number;
        };
        const result = bone.getWorldPosition(target) as
          | { x?: number; y?: number; z?: number }
          | undefined;
        const point = result ?? target;
        if (
          typeof point.x === "number" &&
          typeof point.y === "number" &&
          typeof point.z === "number" &&
          Number.isFinite(point.x) &&
          Number.isFinite(point.y) &&
          Number.isFinite(point.z)
        ) {
          return [point.x, point.y, point.z];
        }
      }
      const elements = bone.matrixWorld?.elements;
      if (elements && elements.length >= 16) {
        const x = elements[12];
        const y = elements[13];
        const z = elements[14];
        if (
          x !== undefined &&
          y !== undefined &&
          z !== undefined &&
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          Number.isFinite(z)
        ) {
          return [x, y, z];
        }
      }
      const position = bone.position;
      if (
        position &&
        typeof position.x === "number" &&
        typeof position.y === "number" &&
        typeof position.z === "number" &&
        Number.isFinite(position.x) &&
        Number.isFinite(position.y) &&
        Number.isFinite(position.z)
      ) {
        return [position.x, position.y, position.z];
      }
    } catch {
      // a partial bone stub: treat as missing
    }
    return null;
  };

  /** Frame the attached root in the current view (Body by default). */
  const frameRoot = (root: VrmNodeLike): void => {
    if (!camera) return;
    const bounds = readBounds(root);
    if (!bounds) return;
    const fovDeg = typeof camera.fov === "number" && camera.fov > 0 ? camera.fov : 30;
    const frame = computeVrmViewFrame(bounds, readHeadPosition(), desiredView, fovDeg);
    if (!frame) return;
    camera.position?.set?.(frame.position[0], frame.position[1], frame.position[2]);
    camera.lookAt?.(frame.target[0], frame.target[1], frame.target[2]);
  };

  return {
    render(root, _dtSeconds, headBoneArg) {
      if (disposed) return;
      const nextHead = headBoneArg ?? null;
      const headChanged = nextHead !== headBone;
      headBone = nextHead;
      if (!renderer) {
        // Lazy renderer creation only when there is something to draw.
        if (root) {
          void ensure().catch((error) => {
            pending = null;
            if (isGraphicsMemoryError(error)) notifyGraphicsError(error);
          });
        }
        return;
      }
      syncCanvasSize();
      checkGraphicsHealth();
      if (!root) {
        // No root (a failed or cleared load): detach the previous root and draw
        // the now-empty scene so no stale frame stays on the canvas.
        if (attached) {
          renderApplier?.clear();
          scene?.remove(attached);
          attached = null;
        }
        renderer.render(scene, camera);
        checkGraphicsHealth();
        return;
      }
      if (attached !== root) {
        if (attached) {
          renderApplier?.clear();
          scene?.remove(attached);
        }
        scene?.add(root);
        attached = root;
        frameRoot(root);
        renderDirty = true;
      } else if (headChanged && desiredView.kind === "face") {
        frameRoot(root);
      }
      if (renderDirty) applyRenderState();
      renderer.render(scene, camera);
      checkGraphicsHealth();
    },
    setRender(settings) {
      if (disposed) return;
      desiredRender = resolveRenderSettings(settings);
      renderDirty = true;
      if (renderer && attached) applyRenderState();
    },
    setView(view, _options) {
      if (disposed) return;
      const request = normalizeVrmViewRequest(view);
      if (!request) return;
      desiredView = request;
      if (attached) frameRoot(attached as VrmNodeLike);
    },
    onGraphicsMemoryError(handler) {
      graphicsErrorHandler = handler;
      if (contextLostNotified) {
        contextLostNotified = false;
        notifyGraphicsError(new Error("WebGL context lost"));
      }
    },
    onWarning(handler) {
      warningHandler = handler;
    },
    getCameraWorldPosition() {
      if (disposed || !camera) return null;
      const position = camera.position as
        | { x?: number; y?: number; z?: number }
        | undefined;
      if (
        !position ||
        typeof position.x !== "number" ||
        typeof position.y !== "number" ||
        typeof position.z !== "number" ||
        !Number.isFinite(position.x) ||
        !Number.isFinite(position.y) ||
        !Number.isFinite(position.z)
      ) {
        return null;
      }
      return [position.x, position.y, position.z];
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      graphicsErrorHandler = null;
      warningHandler = null;
      try {
        canvas.removeEventListener?.("webglcontextlost", onContextLost);
        canvas.removeEventListener?.("webglcontextrestored", onContextRestored);
      } catch {
        // canvas stub without listeners
      }
      renderApplier?.dispose();
      renderApplier = null;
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
      ambientLight = null;
      keyLight = null;
      fillLight = null;
      if (ownedCanvas) {
        removeOwnedCanvas(ownedCanvas);
        ownedCanvas = null;
      }
    },
  };
}
