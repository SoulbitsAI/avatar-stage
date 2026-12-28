/**
 * Texture quality, the memory budget and the notice (0.8.0), renderer-free.
 *
 * A VRM's textures are shrunk before they reach the graphics memory: by a
 * level the host chooses (`document.textureQuality`), or automatically from
 * the device budget (`navigator.deviceMemory`, or `textureBudgetBytes` for
 * checks). This module owns the pure parts:
 *
 *   - reading texture sizes from a `.vrm` / `.glb` file (PNG/JPEG/WebP
 *     headers, before anything decodes);
 *   - the estimate (width × height × 4 bytes, plus a third for mips);
 *   - the device budget formula and level choice;
 *   - the `texture_quality` notice shape and the shortage classification.
 *
 * No three.js import here: the core bundle stays renderer-free.
 */

/** The host-selected texture quality, or `auto` for the device budget. */
export type TextureQuality = "auto" | "high" | "medium" | "low";

/** All texture quality values, in preference order. */
export const TEXTURE_QUALITY_VALUES: readonly TextureQuality[] = [
  "auto",
  "high",
  "medium",
  "low",
] as const;

/** Default when `document.textureQuality` is absent (or invalid). */
export const DEFAULT_TEXTURE_QUALITY: TextureQuality = "auto";

/** Longest-edge caps in pixels for the three named levels. */
export const TEXTURE_QUALITY_CAPS = {
  high: 2048,
  medium: 1024,
  low: 512,
} as const;

/** The lowest cap the shortage step-down may reach. */
export const TEXTURE_QUALITY_FLOOR_CAP = 256;

/** Step-down caps, largest to smallest; the last is the floor. */
export const TEXTURE_QUALITY_CAP_STEPS: readonly number[] = [
  TEXTURE_QUALITY_CAPS.high,
  TEXTURE_QUALITY_CAPS.medium,
  TEXTURE_QUALITY_CAPS.low,
  TEXTURE_QUALITY_FLOOR_CAP,
] as const;

/** Bytes per MiB used by the budget formula (binary megabytes). */
export const TEXTURE_MIB = 1024 * 1024;
/** 128 MiB per GiB of reported device memory. */
export const TEXTURE_BUDGET_BYTES_PER_GIB = 128 * TEXTURE_MIB;
/** Budget floor: 256 MiB. */
export const TEXTURE_BUDGET_MIN_BYTES = 256 * TEXTURE_MIB;
/** Budget ceiling: 768 MiB. */
export const TEXTURE_BUDGET_MAX_BYTES = 768 * TEXTURE_MIB;
/** Budget when the device does not report memory: 384 MiB. */
export const TEXTURE_BUDGET_DEFAULT_BYTES = 384 * TEXTURE_MIB;

/** Why a `texture_quality` notice was emitted. */
export type TextureQualityReason = "level" | "auto" | "shortage";

/** The payload of the host-directed `texture_quality` event. */
export interface TextureQualityNotice {
  /** The requested/document quality (`auto` stays `auto`). */
  quality: TextureQuality;
  /** The actual longest-edge cap used, in pixels (2048/1024/512/256). */
  cap: number;
  /** How many model textures were shrunk by the cap. */
  shrunk: number;
  /** Estimated texture bytes at `cap` (width × height × 4 plus a third). */
  estimated_bytes: number;
  /** Why the cap was chosen: host level, auto budget, or shortage step-down. */
  reason: TextureQualityReason;
}

/** Stage -> host event emitted after a load when textures were shrunk. */
export interface TextureQualityEvent {
  type: "texture_quality";
  payload: TextureQualityNotice;
}

/** Host-directed events the stage may emit (0.8.0: texture_quality). */
export type StageHostEvent = TextureQualityEvent;

/** Sink for host-directed stage events. */
export type StageHostEventHandler = (event: StageHostEvent) => void;

/** Host event type names (exact wire/API names). */
export const STAGE_HOST_EVENT_TYPE = {
  TEXTURE_QUALITY: "texture_quality",
} as const;

/** One texture source and its decoded dimensions, read from a model file. */
export interface TextureImageInfo {
  /** Texture name (the glTF texture name, else its source name, as three names the Texture). */
  name: string;
  /** Original width in pixels. */
  width: number;
  /** Original height in pixels. */
  height: number;
  /** glTF source index when parsed from a file. */
  imageIndex?: number;
  /** glTF texture index when parsed from a file. */
  textureIndex?: number;
  /** MIME type when known (from the glTF texture source or the header). */
  mimeType?: string;
}

/** A parsed texture-quality setting. */
export interface TextureQualityParseResult {
  /** Always a valid quality; `auto` on fallback. */
  quality: TextureQuality;
  /** False when the input was present but not one of the four values. */
  valid: boolean;
  /** Warning text when invalid, for the adapter/user. */
  warning: string | null;
}

/** The result of planning one model's texture decoding. */
export interface TextureQualityPlan {
  /** The requested quality (`auto` included). */
  quality: TextureQuality;
  /** Concrete cap in pixels for the chosen level. */
  cap: number;
  /** Number of textures whose longest edge exceeds `cap`. */
  shrunk: number;
  /** Estimated bytes at `cap`. */
  estimatedBytes: number;
  /** Estimated bytes at the original sizes. */
  originalEstimatedBytes: number;
  /** Why the cap was chosen initially (`level` or `auto`). */
  reason: "level" | "auto";
}

/** Is `value` one of the four texture quality values? */
export function isTextureQuality(value: unknown): value is TextureQuality {
  return typeof value === "string" && (TEXTURE_QUALITY_VALUES as readonly string[]).includes(value);
}

/**
 * Parse `document.textureQuality`. Absent / null is the default `auto` with no
 * warning; an unknown value falls back to `auto` with a warning.
 */
export function parseTextureQuality(value: unknown): TextureQualityParseResult {
  if (value === undefined || value === null) {
    return { quality: DEFAULT_TEXTURE_QUALITY, valid: true, warning: null };
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (isTextureQuality(normalized)) {
      return { quality: normalized, valid: true, warning: null };
    }
  }
  return {
    quality: DEFAULT_TEXTURE_QUALITY,
    valid: false,
    warning: `unknown textureQuality ${JSON.stringify(value)}; using "${DEFAULT_TEXTURE_QUALITY}"`,
  };
}

/**
 * Parse an explicit `document.textureBudgetBytes` override. Absent/null means
 * "use the device budget"; an invalid value yields a warning and `null`.
 */
export function parseTextureBudgetBytes(value: unknown): {
  budgetBytes: number | null;
  valid: boolean;
  warning: string | null;
} {
  if (value === undefined || value === null) {
    return { budgetBytes: null, valid: true, warning: null };
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return { budgetBytes: Math.max(1, Math.floor(value)), valid: true, warning: null };
  }
  return {
    budgetBytes: null,
    valid: false,
    warning: `invalid textureBudgetBytes ${JSON.stringify(value)}; using the device budget`,
  };
}

/**
 * The device budget in bytes: 128 MiB per GiB of `navigator.deviceMemory`,
 * clamped to 256..768 MiB, or 384 MiB when the device does not say.
 */
export function deviceTextureBudgetBytes(
  navigatorLike?: { deviceMemory?: unknown } | null,
): number {
  const nav =
    navigatorLike === undefined
      ? (globalThis as { navigator?: { deviceMemory?: unknown } }).navigator
      : navigatorLike;
  const memory = nav?.deviceMemory;
  if (typeof memory === "number" && Number.isFinite(memory) && memory > 0) {
    const raw = Math.round(memory * TEXTURE_BUDGET_BYTES_PER_GIB);
    return Math.min(TEXTURE_BUDGET_MAX_BYTES, Math.max(TEXTURE_BUDGET_MIN_BYTES, raw));
  }
  return TEXTURE_BUDGET_DEFAULT_BYTES;
}

/** Resolve the budget for one load: document override, else the device formula. */
export function resolveTextureBudgetBytes(
  documentBudget?: unknown,
  navigatorLike?: { deviceMemory?: unknown } | null,
): { budgetBytes: number; source: "document" | "device" | "default"; warning: string | null } {
  const parsed = parseTextureBudgetBytes(documentBudget);
  if (parsed.budgetBytes !== null) {
    return { budgetBytes: parsed.budgetBytes, source: "document", warning: null };
  }
  const budget = deviceTextureBudgetBytes(navigatorLike);
  const nav =
    navigatorLike === undefined
      ? (globalThis as { navigator?: { deviceMemory?: unknown } }).navigator
      : navigatorLike;
  const hasDevice =
    typeof nav?.deviceMemory === "number" &&
    Number.isFinite(nav.deviceMemory) &&
    nav.deviceMemory > 0;
  return {
    budgetBytes: budget,
    source: hasDevice ? "device" : "default",
    warning: parsed.warning,
  };
}

// ---------------------------------------------------------------------------
// Texture dimensions (headers only; no decode)
// ---------------------------------------------------------------------------

function toBytes(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000) +
    (((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0))
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)
  );
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  );
}

/** PNG dimensions from the IHDR header (bytes 16..23). */
export function pngDimensions(input: ArrayBuffer | ArrayBufferView): { width: number; height: number } | null {
  const bytes = toBytes(input);
  if (!isPng(bytes)) return null;
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = bytes[offset + 1] ?? 0;
    offset += 2;
    while (marker === 0xff) {
      marker = bytes[offset] ?? 0;
      offset += 1;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return null;
    const length = readU16BE(bytes, offset);
    if (length < 2 || offset + length > bytes.length) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= bytes.length) {
      const height = readU16BE(bytes, offset + 3);
      const width = readU16BE(bytes, offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += length;
  }
  return null;
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 30 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  if (chunk === "VP8X") {
    const width = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
    const height = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 " && bytes.length >= 30) {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = (bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8);
    const height = (bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8);
    const w = width & 0x3fff;
    const h = height & 0x3fff;
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  if (chunk === "VP8L" && bytes.length >= 25) {
    if (bytes[20] !== 0x2f) return null;
    const bits = readU32LE(bytes, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function gifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 10 ||
    bytes[0] !== 0x47 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x38
  ) {
    return null;
  }
  const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
  const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Read dimensions from PNG, JPEG, WebP or GIF bytes (no decode). */
export function imageDimensions(
  input: ArrayBuffer | ArrayBufferView,
): { width: number; height: number } | null {
  const bytes = toBytes(input);
  return (
    pngDimensions(bytes) ??
    jpegDimensions(bytes) ??
    webpDimensions(bytes) ??
    gifDimensions(bytes)
  );
}

function mimeFromBytes(bytes: Uint8Array): string {
  if (isPng(bytes)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return "image/png";
}

function decodeBase64(text: string): Uint8Array | null {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function dataUriBytes(uri: string): { bytes: Uint8Array; mimeType: string } | null {
  if (!uri.startsWith("data:")) return null;
  const comma = uri.indexOf(",");
  if (comma < 0) return null;
  const header = uri.slice(0, comma);
  const payload = uri.slice(comma + 1);
  const mime = header.slice(5).split(";")[0] || "image/png";
  if (header.toLowerCase().includes(";base64")) {
    const bytes = decodeBase64(payload);
    return bytes ? { bytes, mimeType: mime } : null;
  }
  try {
    return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), mimeType: mime };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// GLB / VRM texture sizes
// ---------------------------------------------------------------------------

interface GlbJsonShape {
  images?: Array<{
    name?: unknown;
    mimeType?: unknown;
    bufferView?: unknown;
    uri?: unknown;
  }>;
  textures?: Array<{ name?: unknown; source?: unknown }>;
  bufferViews?: Array<{ buffer?: unknown; byteOffset?: unknown; byteLength?: unknown }>;
  buffers?: Array<{ uri?: unknown }>;
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Read the texture names and original dimensions from a `.vrm` / `.glb`
 * ArrayBuffer using the glTF JSON chunk and the texture headers (PNG IHDR,
 * JPEG SOF, WebP/GIF), without decoding any texture.
 *
 * Returns one entry per referenced texture source, named as three's
 * `GLTFLoader` names its `Texture`: texture name, else source name, else
 * `texture_<index>`. Unparseable files and unreferenced sources yield `[]`.
 */
export function parseGlbTextureImages(input: ArrayBuffer | ArrayBufferView): TextureImageInfo[] {
  const bytes = toBytes(input);
  if (
    bytes.length < 20 ||
    bytes[0] !== 0x67 ||
    bytes[1] !== 0x6c ||
    bytes[2] !== 0x54 ||
    bytes[3] !== 0x46
  ) {
    return [];
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== 2) return [];
  const totalLength = Math.min(bytes.length, view.getUint32(8, true));
  let offset = 12;
  let json: GlbJsonShape | null = null;
  let bin: Uint8Array | null = null;
  while (offset + 8 <= totalLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLength > bytes.length) return [];
    const chunk = bytes.subarray(offset, offset + chunkLength);
    offset += chunkLength;
    if (chunkType === 0x4e4f534a && json === null) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(chunk)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          json = parsed as GlbJsonShape;
        } else {
          return [];
        }
      } catch {
        return [];
      }
    } else if (chunkType === 0x004e4942 && bin === null) {
      bin = chunk;
    }
  }
  if (!json) return [];
  const images = Array.isArray(json.images) ? json.images : [];
  if (images.length === 0) return [];
  const textures = Array.isArray(json.textures) ? json.textures : [];
  const bufferViews = Array.isArray(json.bufferViews) ? json.bufferViews : [];

  const imageBytes = (imageIndex: number): { bytes: Uint8Array; mimeType: string } | null => {
    const image = images[imageIndex];
    if (!image) return null;
    const bvIndex = asNonNegativeInt(image.bufferView);
    if (bvIndex !== null) {
      const bv = bufferViews[bvIndex];
      if (!bv || !bin) return null;
      if (bv.buffer !== undefined && bv.buffer !== 0) return null;
      const byteOffset = asNonNegativeInt(bv.byteOffset) ?? 0;
      const byteLength = asNonNegativeInt(bv.byteLength) ?? 0;
      if (byteLength <= 0 || byteOffset + byteLength > bin.length) return null;
      const data = bin.subarray(byteOffset, byteOffset + byteLength);
      return {
        bytes: data,
        mimeType:
          typeof image.mimeType === "string" && image.mimeType.trim() !== ""
            ? image.mimeType.trim()
            : mimeFromBytes(data),
      };
    }
    if (typeof image.uri === "string") {
      return dataUriBytes(image.uri);
    }
    return null;
  };

  const referenced = new Map<number, { name: string; textureIndex: number }>();
  if (textures.length > 0) {
    for (let textureIndex = 0; textureIndex < textures.length; textureIndex += 1) {
      const texture = textures[textureIndex];
      const sourceIndex = asNonNegativeInt(texture?.source);
      if (sourceIndex === null || !images[sourceIndex] || referenced.has(sourceIndex)) continue;
      const image = images[sourceIndex];
      const textureName =
        typeof texture?.name === "string" && texture.name.trim() !== ""
          ? texture.name
          : typeof image.name === "string" && image.name.trim() !== ""
            ? image.name
            : `texture_${sourceIndex}`;
      referenced.set(sourceIndex, { name: textureName, textureIndex });
    }
  }

  const info: TextureImageInfo[] = [];
  for (let imageIndex = 0; imageIndex < images.length; imageIndex += 1) {
    const ref = referenced.get(imageIndex);
    if (textures.length > 0 && !ref) continue;
    const image = images[imageIndex];
    if (!image) continue;
    const raw = imageBytes(imageIndex);
    if (!raw) continue;
    const dims = imageDimensions(raw.bytes);
    if (!dims) continue;
    const name =
      ref?.name ??
      (typeof image.name === "string" && image.name.trim() !== ""
        ? image.name
        : `texture_${imageIndex}`);
    const entry: TextureImageInfo = {
      name,
      width: dims.width,
      height: dims.height,
      imageIndex,
      mimeType:
        typeof image.mimeType === "string" && image.mimeType.trim() !== ""
          ? image.mimeType.trim()
          : raw.mimeType,
    };
    if (ref) entry.textureIndex = ref.textureIndex;
    info.push(entry);
  }
  return info;
}

// ---------------------------------------------------------------------------
// Estimate, cap and level choice
// ---------------------------------------------------------------------------

/** Dimensions after capping the longest edge; under the cap stays unchanged. */
export function cappedTextureSize(
  width: number,
  height: number,
  cap: number | null | undefined,
): { width: number; height: number } {
  if (
    typeof cap !== "number" ||
    !Number.isFinite(cap) ||
    cap <= 0 ||
    width <= 0 ||
    height <= 0
  ) {
    return { width, height };
  }
  const capPixels = Math.max(1, Math.floor(cap));
  const longest = Math.max(width, height);
  if (longest <= capPixels) return { width, height };
  const scale = capPixels / longest;
  return {
    width: Math.max(1, Math.min(capPixels, Math.round(width * scale))),
    height: Math.max(1, Math.min(capPixels, Math.round(height * scale))),
  };
}

/**
 * Estimated decoded bytes of one texture at `cap`: width × height × 4 bytes
 * (RGBA8), plus a third for mipmaps, rounded up. A texture already under the
 * cap is measured at its own size.
 */
export function textureMemoryBytes(
  width: number,
  height: number,
  cap?: number | null,
): number {
  const size = cappedTextureSize(width, height, cap);
  const base = size.width * size.height * 4;
  return Math.ceil((base * 4) / 3);
}

/** Estimated total bytes over every texture, optionally at a cap. */
export function estimateTextureBytes(
  textures: readonly TextureImageInfo[],
  cap?: number | null,
): number {
  let total = 0;
  for (const texture of textures) {
    if (texture.width <= 0 || texture.height <= 0) continue;
    total += textureMemoryBytes(texture.width, texture.height, cap);
  }
  return total;
}

/** How many textures have a longest edge above `cap`. */
export function countShrunkTextures(
  textures: readonly TextureImageInfo[],
  cap: number,
): number {
  let count = 0;
  for (const texture of textures) {
    if (Math.max(texture.width, texture.height) > cap) count += 1;
  }
  return count;
}

/**
 * Plan the decode for one model: pick a level (`auto`: the highest named level
 * whose capped estimate fits the budget; if none fits, `low`), and report the
 * cap, shrunk count and estimate.
 */
export function planTextureQuality(
  textures: readonly TextureImageInfo[],
  options: { quality?: TextureQuality; budgetBytes?: number } = {},
): TextureQualityPlan {
  const quality = options.quality ?? DEFAULT_TEXTURE_QUALITY;
  const originalEstimatedBytes = estimateTextureBytes(textures);
  let cap: number;
  let reason: "level" | "auto";
  if (quality === "auto") {
    const budget =
      typeof options.budgetBytes === "number" &&
      Number.isFinite(options.budgetBytes) &&
      options.budgetBytes > 0
        ? options.budgetBytes
        : TEXTURE_BUDGET_DEFAULT_BYTES;
    let chosen: number | null = null;
    for (const candidate of [
      TEXTURE_QUALITY_CAPS.high,
      TEXTURE_QUALITY_CAPS.medium,
      TEXTURE_QUALITY_CAPS.low,
    ]) {
      if (estimateTextureBytes(textures, candidate) <= budget) {
        chosen = candidate;
        break;
      }
    }
    // No named level fits: start at the lowest level; the runtime shortage
    // path may step further down to the 256 px floor if the graphics memory
    // still runs out.
    cap = chosen ?? TEXTURE_QUALITY_CAPS.low;
    reason = "auto";
  } else {
    cap = TEXTURE_QUALITY_CAPS[quality];
    reason = "level";
  }
  return {
    quality,
    cap,
    shrunk: countShrunkTextures(textures, cap),
    estimatedBytes: estimateTextureBytes(textures, cap),
    originalEstimatedBytes,
    reason,
  };
}

/** The next lower cap in the step-down chain, or null at the 256 px floor. */
export function nextTextureCap(cap: number): number | null {
  for (const candidate of TEXTURE_QUALITY_CAP_STEPS) {
    if (candidate < cap) return candidate;
  }
  return null;
}

/** Build the `texture_quality` notice payload for a successful load at `cap`. */
export function buildTextureQualityNotice(
  textures: readonly TextureImageInfo[],
  quality: TextureQuality,
  cap: number,
  reason: TextureQualityReason,
): TextureQualityNotice {
  return {
    quality,
    cap,
    shrunk: countShrunkTextures(textures, cap),
    estimated_bytes: estimateTextureBytes(textures, cap),
    reason,
  };
}

// ---------------------------------------------------------------------------
// Graphics-memory shortage classification
// ---------------------------------------------------------------------------

const MEMORY_ERROR_PATTERNS: readonly RegExp[] = [
  /out[\s_-]*of[\s_-]*memory/i,
  /memory[\s_-]*exhaust/i,
  /\boom\b/i,
  /insufficient\s+(?:graphics|gpu|video|texture|device|system)\s+memory/i,
  /(?:graphics|gpu|video|texture|device)\s+memory\s+(?:is\s+)?(?:low|full|exhausted|insufficient)/i,
  /allocation\s+failed/i,
  /failed\s+to\s+allocate/i,
  /could\s+not\s+allocate/i,
  /context[\s_-]*lost/i,
  /webglcontextlost/i,
  /CONTEXT_LOST_WEBGL/i,
  /WEBGL_lose_context/i,
  /OutOfMemoryError/i,
  /tex(?:Image)?2D/i,
];

function errorTexts(error: unknown, depth = 0): string[] {
  if (depth > 6 || error === undefined || error === null) return [];
  const texts: string[] = [];
  if (typeof error === "string") {
    texts.push(error);
    return texts;
  }
  if (typeof error === "object") {
    const record = error as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      cause?: unknown;
      error?: unknown;
    };
    if (typeof record.name === "string") texts.push(record.name);
    if (typeof record.message === "string") texts.push(record.message);
    if (typeof record.code === "string") texts.push(record.code);
    if (typeof record.code === "number") {
      if (record.code === 0x0505 || record.code === 0x9242) texts.push("OUT_OF_MEMORY");
    }
    if (record.cause !== undefined) texts.push(...errorTexts(record.cause, depth + 1));
    if (record.error !== undefined && record.error !== error) {
      texts.push(...errorTexts(record.error, depth + 1));
    }
  }
  return texts;
}

/**
 * Whether an error means the graphics memory ran out or the WebGL context was
 * lost (including a wrapped cause, e.g. a decode/model-load failure). Used to
 * decide whether to step down a texture level and reload.
 */
export function isGraphicsMemoryError(error: unknown): boolean {
  const texts = errorTexts(error);
  if (texts.length === 0) return false;
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : "";
  if (name === "OutOfMemoryError") return true;
  for (const text of texts) {
    for (const pattern of MEMORY_ERROR_PATTERNS) {
      if (pattern.test(text)) return true;
    }
  }
  return false;
}

/** A text form of an error for logs/messages. */
export function textureErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  const texts = errorTexts(error);
  return texts.length > 0 ? texts.join(": ") : String(error);
}
