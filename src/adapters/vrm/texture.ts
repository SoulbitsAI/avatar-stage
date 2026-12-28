/**
 * Texture decoding at a cap (0.8.0), kept out of the core and reached only
 * through `runtime.ts`.
 *
 * Three 0.188's `GLTFLoader` asks registered plugins for `loadTexture(index)`
 * before its built-in loader (`GLTFParser._invokeOne`). The plugin registered
 * here is that hook: it reads the glTF texture source's byte header (PNG IHDR,
 * JPEG SOF, WebP, GIF) without decoding, and for a texture above the cap
 * decodes it straight to the capped dimensions with `createImageBitmap(blob, {
 * resizeWidth, resizeHeight, resizeQuality: "high", ... })`. The full-size
 * bitmap is never created. Textures already under the cap are delegated to the
 * built-in loader unchanged, so a model under the cap loads exactly as before.
 */

import type * as THREE from "three";
import { cappedTextureSize, imageDimensions } from "../../texture.js";
import type { VrmNodeLike } from "./runtime.js";

/** Name of the GLTFLoader plugin that caps texture decoding. */
export const TEXTURE_CAP_PLUGIN_NAME = "AVATAR_STAGE_TEXTURE_CAP";

/** Minimal glTF parser surface used by the plugin. */
export interface GltfTextureParserLike {
  json: {
    images?: Array<{
      name?: unknown;
      mimeType?: unknown;
      uri?: unknown;
      bufferView?: unknown;
      extras?: unknown;
    }>;
    textures?: Array<{ name?: unknown; source?: unknown; sampler?: unknown }>;
    samplers?: Array<{
      magFilter?: unknown;
      minFilter?: unknown;
      wrapS?: unknown;
      wrapT?: unknown;
    }>;
  };
  options?: { path?: string };
  loadTexture(textureIndex: number): unknown;
  getDependency(type: string, index: number): unknown;
  associations?: { set?: (object: unknown, association: unknown) => void };
}

export interface TextureCapPluginOptions {
  /** Longest-edge cap in pixels (positive finite number). */
  cap: number;
}

interface TextureObjectLike {
  name: string;
  flipY: boolean;
  magFilter: unknown;
  minFilter: unknown;
  wrapS: unknown;
  wrapT: unknown;
  generateMipmaps: boolean;
  needsUpdate: boolean;
  userData: Record<string, unknown>;
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function decodeDataUri(uri: string): { bytes: Uint8Array; mimeType: string } | null {
  if (!uri.startsWith("data:")) return null;
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  const header = uri.slice(0, comma);
  const payload = uri.slice(comma + 1);
  const mime = header.slice(5).split(";")[0] || "image/png";
  if (header.toLowerCase().includes(";base64")) {
    try {
      const binary = atob(payload);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return { bytes, mimeType: mime };
    } catch {
      return null;
    }
  }
  try {
    return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), mimeType: mime };
  } catch {
    return null;
  }
}

function mimeFromUri(uri: string | undefined): string {
  if (!uri) return "image/png";
  if (uri.startsWith("data:")) {
    const mime = uri.slice(5).split(/[;,]/)[0];
    return mime && mime.startsWith("image/") ? mime : "image/png";
  }
  const path = uri.toLowerCase().split(/[?#]/)[0] ?? "";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".ktx2")) return "image/ktx2";
  return "image/png";
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function mapFilter(
  three: typeof import("three"),
  value: unknown,
  fallback: number,
): number {
  const constants = three as unknown as Record<string, unknown>;
  const pick = (name: string, fallbackValue: number): number => {
    const constant = constants[name];
    return typeof constant === "number" ? constant : fallbackValue;
  };
  switch (value) {
    case 9728:
      return pick("NearestFilter", fallback);
    case 9729:
      return pick("LinearFilter", fallback);
    case 9984:
      return pick("NearestMipmapNearestFilter", fallback);
    case 9985:
      return pick("LinearMipmapNearestFilter", fallback);
    case 9986:
      return pick("NearestMipmapLinearFilter", fallback);
    case 9987:
      return pick("LinearMipmapLinearFilter", fallback);
    default:
      return fallback;
  }
}

function mapWrap(three: typeof import("three"), value: unknown, fallback: number): number {
  const constants = three as unknown as Record<string, unknown>;
  const pick = (name: string, fallbackValue: number): number => {
    const constant = constants[name];
    return typeof constant === "number" ? constant : fallbackValue;
  };
  switch (value) {
    case 33071:
      return pick("ClampToEdgeWrapping", fallback);
    case 33648:
      return pick("MirroredRepeatWrapping", fallback);
    case 10497:
      return pick("RepeatWrapping", fallback);
    default:
      return fallback;
  }
}

/**
 * Build the GLTFLoader plugin that decodes textures above `cap` straight to
 * the capped dimensions. `THREE` is the live module imported by `runtime.ts`.
 */
export function createTextureCapPlugin(
  three: typeof import("three"),
  parser: GltfTextureParserLike,
  options: TextureCapPluginOptions,
): { name: string; loadTexture(textureIndex: number): Promise<THREE.Texture> | null } {
  const cap =
    typeof options.cap === "number" && Number.isFinite(options.cap) && options.cap > 0
      ? Math.floor(options.cap)
      : 0;
  const bitmapCache = new Map<number, Promise<ImageBitmap>>();

  const loadBytes = async (
    sourceDef: NonNullable<GltfTextureParserLike["json"]["images"]>[number],
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> => {
    if (typeof sourceDef.bufferView === "number") {
      const bufferView = await parser.getDependency("bufferView", sourceDef.bufferView);
      const bytes = toUint8Array(bufferView);
      if (!bytes) return null;
      const mime =
        typeof sourceDef.mimeType === "string" && sourceDef.mimeType.trim() !== ""
          ? sourceDef.mimeType.trim()
          : mimeFromUri(typeof sourceDef.uri === "string" ? sourceDef.uri : undefined);
      return { bytes, mimeType: mime };
    }
    if (typeof sourceDef.uri === "string") {
      const data = decodeDataUri(sourceDef.uri);
      if (data) return data;
      if (/^data:/i.test(sourceDef.uri)) return null;
      if (typeof fetch !== "function") return null;
      let url = sourceDef.uri;
      const basePath = parser.options?.path;
      if (basePath && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("/")) {
        url = basePath + url;
      }
      try {
        const response = await fetch(url);
        if (!response.ok) return null;
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { bytes, mimeType: mimeFromUri(sourceDef.uri) };
      } catch {
        return null;
      }
    }
    return null;
  };

  const resizedBitmapFor = (
    sourceIndex: number,
    targetWidth: number,
    targetHeight: number,
    bytes: Uint8Array,
    mimeType: string,
  ): Promise<ImageBitmap> => {
    const cached = bitmapCache.get(sourceIndex);
    if (cached) return cached;
    const promise = (async () => {
      const blob = new Blob([new Uint8Array(bytes).buffer], { type: mimeType });
      const optionsForBitmap: ImageBitmapOptions = {
        resizeWidth: targetWidth,
        resizeHeight: targetHeight,
        resizeQuality: "high",
        premultiplyAlpha: "none",
        colorSpaceConversion: "none",
      };
      return await createImageBitmap(blob, optionsForBitmap);
    })();
    bitmapCache.set(sourceIndex, promise);
    promise.catch(() => {
      if (bitmapCache.get(sourceIndex) === promise) bitmapCache.delete(sourceIndex);
    });
    return promise;
  };

  return {
    name: TEXTURE_CAP_PLUGIN_NAME,

    loadTexture(textureIndex: number): Promise<THREE.Texture> | null {
      const json = parser.json;
      const textures = Array.isArray(json.textures) ? json.textures : [];
      const images = Array.isArray(json.images) ? json.images : [];
      const textureDef = textures[textureIndex];
      if (!textureDef) return null;
      const sourceIndex = numberOrUndefined(textureDef.source);
      if (sourceIndex === undefined || sourceIndex < 0) return null;
      const sourceDef = images[sourceIndex];
      if (!sourceDef) return null;
      const mimeType =
        typeof sourceDef.mimeType === "string" && sourceDef.mimeType.trim() !== ""
          ? sourceDef.mimeType.trim()
          : mimeFromUri(typeof sourceDef.uri === "string" ? sourceDef.uri : undefined);
      if (mimeType === "image/ktx2") return null;
      if (cap <= 0) return null;
      if (typeof createImageBitmap !== "function") return null;

      const delegate = (): Promise<THREE.Texture> => {
        // Delegate to GLTFLoader's own loader (cached source/texture handling).
        return Promise.resolve(parser.loadTexture(textureIndex) as Promise<THREE.Texture>);
      };

      return (async () => {
        const raw = await loadBytes(sourceDef);
        if (!raw) return delegate();
        const dims = imageDimensions(raw.bytes);
        if (!dims) return delegate();
        const target = cappedTextureSize(dims.width, dims.height, cap);
        if (target.width === dims.width && target.height === dims.height) {
          return delegate();
        }
        const bitmap = await resizedBitmapFor(
          sourceIndex,
          target.width,
          target.height,
          raw.bytes,
          raw.mimeType,
        );
        const texture = new three.Texture(bitmap as unknown as HTMLImageElement) as unknown as TextureObjectLike;
        texture.flipY = false;
        const textureName =
          typeof textureDef.name === "string" && textureDef.name.trim() !== ""
            ? textureDef.name
            : typeof sourceDef.name === "string" && sourceDef.name.trim() !== ""
              ? sourceDef.name
              : typeof sourceDef.uri === "string" && !sourceDef.uri.startsWith("data:image/")
                ? sourceDef.uri
                : "";
        texture.name = textureName;
        const sampler =
          numberOrUndefined(textureDef.sampler) !== undefined
            ? json.samplers?.[numberOrUndefined(textureDef.sampler) as number]
            : undefined;
        const constants = three as unknown as Record<string, unknown>;
        const numberConst = (name: string, fallback: number): number => {
          const constant = constants[name];
          return typeof constant === "number" ? constant : fallback;
        };
        const linearFilter = numberConst("LinearFilter", 1006);
        const linearMipmapLinearFilter = numberConst("LinearMipmapLinearFilter", 1008);
        const nearestFilter = numberConst("NearestFilter", 1003);
        const repeatWrapping = numberConst("RepeatWrapping", 1000);
        texture.magFilter = mapFilter(three, sampler?.magFilter, linearFilter);
        texture.minFilter = mapFilter(three, sampler?.minFilter, linearMipmapLinearFilter);
        texture.wrapS = mapWrap(three, sampler?.wrapS, repeatWrapping);
        texture.wrapT = mapWrap(three, sampler?.wrapT, repeatWrapping);
        texture.generateMipmaps =
          texture.minFilter !== nearestFilter && texture.minFilter !== linearFilter;
        if (sourceDef.extras && typeof sourceDef.extras === "object") {
          try {
            Object.assign(texture.userData, sourceDef.extras as Record<string, unknown>);
          } catch {
            // a restricted userData: extras skipped
          }
        }
        texture.userData.mimeType = mimeType;
        texture.needsUpdate = true;
        try {
          parser.associations?.set?.(texture, { textures: textureIndex });
        } catch {
          // associations are diagnostics-only
        }
        return texture as unknown as THREE.Texture;
      })();
    },
  };
}

/** One actual texture size after a model loaded (from the scene's materials). */
export interface VrmTextureSize {
  name: string;
  width: number;
  height: number;
}

/**
 * Collect the unique textures on a loaded scene root and their actual decoded
 * dimensions (for diagnostics and the scratch-page proof). Works on the
 * structural node graph and tolerates partial fakes.
 */
export function collectVrmTextures(root: VrmNodeLike | null | undefined): VrmTextureSize[] {
  if (!root) return [];
  const nodes = new Set<unknown>();
  const textures = new Set<unknown>();
  const result: VrmTextureSize[] = [];

  const visitNode = (node: unknown): void => {
    if (!node || typeof node !== "object" || nodes.has(node)) return;
    nodes.add(node);
    const record = node as {
      children?: unknown[];
      material?: unknown;
      isMesh?: boolean;
    };
    if (Array.isArray(record.children)) {
      for (const child of record.children) visitNode(child);
    }
    if (record.material === undefined || record.material === null) return;
    const materials = Array.isArray(record.material) ? record.material : [record.material];
    for (const material of materials) {
      if (!material || typeof material !== "object") continue;
      for (const value of Object.values(material as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue;
        const candidate = value as {
          isTexture?: boolean;
          name?: unknown;
          image?: { width?: unknown; height?: unknown; name?: unknown; naturalWidth?: unknown; naturalHeight?: unknown };
          source?: { data?: { width?: unknown; height?: unknown; name?: unknown; naturalWidth?: unknown; naturalHeight?: unknown } };
        };
        if (candidate.isTexture !== true) continue;
        if (textures.has(candidate)) continue;
        textures.add(candidate);
        const image = candidate.image ?? candidate.source?.data;
        if (!image) continue;
        const width =
          typeof image.width === "number" && image.width > 0
            ? image.width
            : typeof image.naturalWidth === "number" && image.naturalWidth > 0
              ? image.naturalWidth
              : 0;
        const height =
          typeof image.height === "number" && image.height > 0
            ? image.height
            : typeof image.naturalHeight === "number" && image.naturalHeight > 0
              ? image.naturalHeight
              : 0;
        if (width <= 0 || height <= 0) continue;
        const name =
          typeof candidate.name === "string" && candidate.name !== ""
            ? candidate.name
            : typeof image.name === "string"
              ? image.name
              : "";
        result.push({ name, width, height });
      }
    }
  };

  const traverse = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const record = node as { traverse?: (callback: (node: unknown) => void) => void };
    if (typeof record.traverse === "function") {
      record.traverse((child) => visitNode(child));
      return;
    }
    visitNode(node);
  };
  traverse(root);
  return result;
}
