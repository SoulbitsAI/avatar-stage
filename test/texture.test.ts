import { describe, expect, it } from "vitest";

import { parseAppearanceDocument } from "../src/document.js";
import {
  DEFAULT_TEXTURE_QUALITY,
  TEXTURE_BUDGET_DEFAULT_BYTES,
  TEXTURE_BUDGET_MAX_BYTES,
  TEXTURE_BUDGET_MIN_BYTES,
  TEXTURE_MIB,
  TEXTURE_QUALITY_CAPS,
  TEXTURE_QUALITY_FLOOR_CAP,
  TEXTURE_QUALITY_VALUES,
  buildTextureQualityNotice,
  cappedTextureSize,
  countShrunkTextures,
  deviceTextureBudgetBytes,
  estimateTextureBytes,
  imageDimensions,
  isGraphicsMemoryError,
  isTextureQuality,
  nextTextureCap,
  parseGlbTextureImages,
  parseTextureBudgetBytes,
  parseTextureQuality,
  planTextureQuality,
  pngDimensions,
  resolveTextureBudgetBytes,
  textureMemoryBytes,
  type TextureImageInfo,
} from "../src/texture.js";

function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function jpegBytes(width: number, height: number): Uint8Array {
  // SOI, APP0-ish empty segment, SOF0 (height, width), EOI.
  const bytes = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  return bytes;
}

function webpVp8xBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  const ascii = (text: string): number[] => [...text].map((ch) => ch.charCodeAt(0));
  bytes.set(ascii("RIFF"), 0);
  bytes.set(ascii("WEBP"), 8);
  bytes.set(ascii("VP8X"), 12);
  bytes.set([10, 0, 0, 0], 16);
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
}

interface SyntheticImage {
  name: string;
  width: number;
  height: number;
  referenced?: boolean;
}

function glbBytes(images: SyntheticImage[]): ArrayBuffer {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const jsonImages: unknown[] = [];
  const jsonTextures: unknown[] = [];
  const bufferViews: unknown[] = [];
  images.forEach((image, index) => {
    const bytes = pngBytes(image.width, image.height);
    jsonImages.push({ name: image.name, mimeType: "image/png", bufferView: index });
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    if (image.referenced !== false) jsonTextures.push({ source: index });
    chunks.push(bytes);
    offset += bytes.length;
  });
  const bin = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    bin.set(chunk, cursor);
    cursor += chunk.length;
  }
  const jsonBytes = new TextEncoder().encode(
    JSON.stringify({
      asset: { version: "2.0" },
      buffers: [{ byteLength: bin.length }],
      bufferViews,
      images: jsonImages,
      textures: jsonTextures,
      scenes: [{ nodes: [] }],
      scene: 0,
    }),
  );
  const jsonPadded = new Uint8Array(Math.ceil(jsonBytes.length / 4) * 4);
  jsonPadded.fill(0x20);
  jsonPadded.set(jsonBytes);
  const binPadded = new Uint8Array(Math.ceil(bin.length / 4) * 4);
  binPadded.set(bin);
  const total = 12 + 8 + jsonPadded.length + 8 + binPadded.length;
  const out = new ArrayBuffer(total);
  const view = new DataView(out);
  const bytes = new Uint8Array(out);
  bytes.set([0x67, 0x6c, 0x54, 0x46], 0);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  let pos = 12;
  view.setUint32(pos, jsonPadded.length, true);
  view.setUint32(pos + 4, 0x4e4f534a, true);
  bytes.set(jsonPadded, pos + 8);
  pos += 8 + jsonPadded.length;
  view.setUint32(pos, binPadded.length, true);
  view.setUint32(pos + 4, 0x004e4942, true);
  bytes.set(binPadded, pos + 8);
  return out;
}

const CLOTHES_TEXTURES: TextureImageInfo[] = [
  // The clothes-form clothes VRM distribution: 2×4096², 23×2048², 6×1024²,
  // 9×512², 1×256² (41 light textures, ~740 MB).
  ...Array.from({ length: 2 }, (_, i) => ({
    name: `big-${i}`,
    width: 4096,
    height: 4096,
  })),
  ...Array.from({ length: 23 }, (_, i) => ({
    name: `mid-${i}`,
    width: 2048,
    height: 2048,
  })),
  ...Array.from({ length: 6 }, (_, i) => ({
    name: `lower-${i}`,
    width: 1024,
    height: 1024,
  })),
  ...Array.from({ length: 9 }, (_, i) => ({
    name: `small-${i}`,
    width: 512,
    height: 512,
  })),
  { name: "tiny", width: 256, height: 256 },
];

describe("texture quality — values, caps and budget", () => {
  it("defines auto/high/medium/low with caps 2048/1024/512 and a 256 px floor", () => {
    expect(TEXTURE_QUALITY_VALUES).toEqual(["auto", "high", "medium", "low"]);
    expect(DEFAULT_TEXTURE_QUALITY).toBe("auto");
    expect(TEXTURE_QUALITY_CAPS).toEqual({ high: 2048, medium: 1024, low: 512 });
    expect(TEXTURE_QUALITY_FLOOR_CAP).toBe(256);
    expect(isTextureQuality("low")).toBe(true);
    expect(isTextureQuality("LOW")).toBe(false);
    expect(isTextureQuality("ultra")).toBe(false);
  });

  it("parses textureQuality: absent is auto, known values pass, unknown warns and falls back to auto", () => {
    expect(parseTextureQuality(undefined)).toEqual({
      quality: "auto",
      valid: true,
      warning: null,
    });
    expect(parseTextureQuality(null)).toEqual({ quality: "auto", valid: true, warning: null });
    expect(parseTextureQuality("high")).toEqual({ quality: "high", valid: true, warning: null });
    expect(parseTextureQuality(" Medium ")).toEqual({
      quality: "medium",
      valid: true,
      warning: null,
    });
    const unknown = parseTextureQuality("ultra");
    expect(unknown.quality).toBe("auto");
    expect(unknown.valid).toBe(false);
    expect(unknown.warning).toContain("textureQuality");
    expect(unknown.warning).toContain('"auto"');
    expect(parseTextureQuality(12).quality).toBe("auto");
  });

  it("device budget: 128 MiB/GiB clamped 256..768 MiB, 384 MiB when unknown", () => {
    expect(TEXTURE_BUDGET_MIN_BYTES).toBe(256 * TEXTURE_MIB);
    expect(TEXTURE_BUDGET_MAX_BYTES).toBe(768 * TEXTURE_MIB);
    expect(TEXTURE_BUDGET_DEFAULT_BYTES).toBe(384 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({})).toBe(384 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: undefined })).toBe(384 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 0.5 })).toBe(256 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 1 })).toBe(256 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 2 })).toBe(256 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 3 })).toBe(384 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 4 })).toBe(512 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 6 })).toBe(768 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 8 })).toBe(768 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: 64 })).toBe(768 * TEXTURE_MIB);
    expect(deviceTextureBudgetBytes({ deviceMemory: Number.NaN })).toBe(384 * TEXTURE_MIB);
  });

  it("document textureBudgetBytes replaces the device budget; invalid values warn and fall back", () => {
    expect(parseTextureBudgetBytes(undefined)).toEqual({
      budgetBytes: null,
      valid: true,
      warning: null,
    });
    expect(parseTextureBudgetBytes(1234.9).budgetBytes).toBe(1234);
    expect(parseTextureBudgetBytes(0).valid).toBe(false);
    expect(parseTextureBudgetBytes(-5).budgetBytes).toBeNull();
    const resolved = resolveTextureBudgetBytes(1000, { deviceMemory: 8 });
    expect(resolved.budgetBytes).toBe(1000);
    expect(resolved.source).toBe("document");
    expect(resolved.warning).toBeNull();
    const invalid = resolveTextureBudgetBytes("small", { deviceMemory: 2 });
    expect(invalid.budgetBytes).toBe(256 * TEXTURE_MIB);
    expect(invalid.source).toBe("device");
    expect(invalid.warning).toContain("textureBudgetBytes");
    const fallback = resolveTextureBudgetBytes(undefined, {});
    expect(fallback.budgetBytes).toBe(384 * TEXTURE_MIB);
    expect(fallback.source).toBe("default");
  });
});

describe("texture sizes from the file", () => {
  it("reads PNG IHDR, JPEG SOF, WebP VP8X dimensions without decoding", () => {
    expect(pngDimensions(pngBytes(4096, 2048))).toEqual({ width: 4096, height: 2048 });
    expect(pngDimensions(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(imageDimensions(pngBytes(512, 256))).toEqual({ width: 512, height: 256 });
    expect(imageDimensions(jpegBytes(2048, 1024))).toEqual({ width: 2048, height: 1024 });
    expect(imageDimensions(webpVp8xBytes(1024, 512))).toEqual({ width: 1024, height: 512 });
  });

  it("reads names and dimensions from a GLB's embedded PNGs, ignoring unreferenced images", () => {
    const glb = glbBytes([
      { name: "face_light", width: 4096, height: 4096 },
      { name: "body_light", width: 2048, height: 1024 },
      { name: "unused", width: 512, height: 512, referenced: false },
    ]);
    expect(parseGlbTextureImages(glb)).toEqual([
      {
        name: "face_light",
        width: 4096,
        height: 4096,
        imageIndex: 0,
        textureIndex: 0,
        mimeType: "image/png",
      },
      {
        name: "body_light",
        width: 2048,
        height: 1024,
        imageIndex: 1,
        textureIndex: 1,
        mimeType: "image/png",
      },
    ]);
    expect(parseGlbTextureImages(new ArrayBuffer(8))).toEqual([]);
    expect(parseGlbTextureImages(new Uint8Array(0).buffer)).toEqual([]);
  });

  it("caps the longest edge, preserving aspect ratio, and leaves smaller textures alone", () => {
    expect(cappedTextureSize(4096, 4096, 1024)).toEqual({ width: 1024, height: 1024 });
    expect(cappedTextureSize(4096, 2048, 1024)).toEqual({ width: 1024, height: 512 });
    expect(cappedTextureSize(2048, 1024, 2048)).toEqual({ width: 2048, height: 1024 });
    expect(cappedTextureSize(512, 512, 1024)).toEqual({ width: 512, height: 512 });
    expect(cappedTextureSize(4096, 4096, null)).toEqual({ width: 4096, height: 4096 });
  });

  it("estimates width × height × 4 bytes plus a third for mips, at the cap when given", () => {
    const one = 1024 * 1024 * 4;
    expect(textureMemoryBytes(1024, 1024)).toBe(Math.ceil((one * 4) / 3));
    expect(textureMemoryBytes(4096, 4096, 1024)).toBe(Math.ceil((one * 4) / 3));
    expect(textureMemoryBytes(4096, 2048, 1024)).toBe(
      Math.ceil((512 * 1024 * 4 * 4) / 3),
    );
    const textures: TextureImageInfo[] = [
      { name: "a", width: 4096, height: 4096 },
      { name: "b", width: 512, height: 256 },
    ];
    expect(estimateTextureBytes(textures)).toBe(
      textureMemoryBytes(4096, 4096) + textureMemoryBytes(512, 256),
    );
    expect(estimateTextureBytes(textures, 1024)).toBe(
      textureMemoryBytes(1024, 1024) + textureMemoryBytes(512, 256),
    );
    expect(countShrunkTextures(textures, 1024)).toBe(1);
    expect(countShrunkTextures(textures, 512)).toBe(1);
    expect(countShrunkTextures(textures, 2048)).toBe(1);
  });
});

describe("auto budget and levels (clothes-form distribution)", () => {
  it("original estimate matches the study (~740 MB at 4096/2048 mix)", () => {
    const total = estimateTextureBytes(CLOTHES_TEXTURES);
    expect(total).toBeGreaterThan(735_000_000);
    expect(total).toBeLessThan(745_000_000);
    expect(estimateTextureBytes(CLOTHES_TEXTURES, 1024)).toBeGreaterThan(185_000_000);
    expect(estimateTextureBytes(CLOTHES_TEXTURES, 1024)).toBeLessThan(188_000_000);
    expect(estimateTextureBytes(CLOTHES_TEXTURES, 512)).toBeGreaterThan(55_000_000);
    expect(estimateTextureBytes(CLOTHES_TEXTURES, 512)).toBeLessThan(58_000_000);
  });

  it("picks the highest level fitting the device budget: medium at 2 and 4 GiB, high at 8 GiB", () => {
    const autoAt = (deviceMemory: number) => {
      const budget = deviceTextureBudgetBytes({ deviceMemory });
      return planTextureQuality(CLOTHES_TEXTURES, { quality: "auto", budgetBytes: budget });
    };
    const at2 = autoAt(2);
    expect(at2.cap).toBe(1024);
    expect(at2.reason).toBe("auto");
    expect(at2.estimatedBytes).toBe(estimateTextureBytes(CLOTHES_TEXTURES, 1024));
    expect(at2.estimatedBytes).toBeLessThanOrEqual(256 * TEXTURE_MIB);
    expect(at2.shrunk).toBe(25); // 2×4096 + 23×2048 > 1024 (the 1024² ones are under the cap)

    const at4 = autoAt(4);
    expect(at4.cap).toBe(1024);
    expect(at4.estimatedBytes).toBeLessThanOrEqual(512 * TEXTURE_MIB);

    const at8 = autoAt(8);
    expect(at8.cap).toBe(2048);
    expect(at8.estimatedBytes).toBe(estimateTextureBytes(CLOTHES_TEXTURES, 2048));
    expect(at8.estimatedBytes).toBeLessThanOrEqual(768 * TEXTURE_MIB);
    expect(at8.shrunk).toBe(2); // only the two 4096² textures
  });

  it("explicit levels pick their cap with reason level; auto with no fit falls back to low", () => {
    const high = planTextureQuality(CLOTHES_TEXTURES, { quality: "high" });
    expect(high).toMatchObject({ quality: "high", cap: 2048, reason: "level", shrunk: 2 });
    const medium = planTextureQuality(CLOTHES_TEXTURES, { quality: "medium" });
    expect(medium).toMatchObject({ quality: "medium", cap: 1024, reason: "level", shrunk: 25 });
    const low = planTextureQuality(CLOTHES_TEXTURES, { quality: "low" });
    expect(low).toMatchObject({ quality: "low", cap: 512, reason: "level", shrunk: 31 });
    const tinyBudget = planTextureQuality(CLOTHES_TEXTURES, {
      quality: "auto",
      budgetBytes: 1,
    });
    expect(tinyBudget).toMatchObject({ quality: "auto", cap: 512, reason: "auto", shrunk: 31 });
    expect(
      planTextureQuality([], { quality: "auto", budgetBytes: 1 }),
    ).toMatchObject({ cap: 2048, shrunk: 0, estimatedBytes: 0, reason: "auto" });
  });

  it("builds the exact notice payload and steps down to the 256 px floor", () => {
    const notice = buildTextureQualityNotice(CLOTHES_TEXTURES, "auto", 1024, "auto");
    expect(notice).toEqual({
      quality: "auto",
      cap: 1024,
      shrunk: 25,
      estimated_bytes: estimateTextureBytes(CLOTHES_TEXTURES, 1024),
      reason: "auto",
    });
    expect(Object.keys(notice)).toEqual([
      "quality",
      "cap",
      "shrunk",
      "estimated_bytes",
      "reason",
    ]);
    expect(nextTextureCap(2048)).toBe(1024);
    expect(nextTextureCap(1024)).toBe(512);
    expect(nextTextureCap(512)).toBe(256);
    expect(nextTextureCap(256)).toBeNull();
  });
});

describe("document texture quality fields", () => {
  it("textureQuality is optional and preserved on the appearance document", () => {
    const look = {
      library_item_id: "look-1",
      variant: "vrm",
      manifest: {},
      assets: [{ id: "model", kind: "model", url: "/model.vrm" }],
    };
    const base = {
      appearance_id: "appearance-1",
      look,
    };
    const parsed = parseAppearanceDocument(base);
    expect(parsed).not.toBeNull();
    expect(parsed?.textureQuality).toBeUndefined();
    expect(parsed?.textureBudgetBytes).toBeUndefined();
    const withFields = parseAppearanceDocument({
      ...base,
      textureQuality: "low",
      textureBudgetBytes: 1024,
    });
    expect(withFields?.textureQuality).toBe("low");
    expect(withFields?.textureBudgetBytes).toBe(1024);
    // Unknown values remain readable for the adapter to warn and fall back.
    const unknown = parseAppearanceDocument({ ...base, textureQuality: "ultra" });
    expect(unknown).not.toBeNull();
    expect(unknown?.textureQuality).toBe("ultra");
  });
});

describe("graphics memory error classification", () => {
  it("recognises context loss and out-of-memory errors, including wrapped causes", () => {
    expect(isGraphicsMemoryError(new Error("WebGL context lost"))).toBe(true);
    expect(isGraphicsMemoryError(new Error("WebGL OUT_OF_MEMORY"))).toBe(true);
    expect(isGraphicsMemoryError(new Error("createImageBitmap: out of memory"))).toBe(true);
    expect(isGraphicsMemoryError(new Error("GPU allocation failed"))).toBe(true);
    expect(isGraphicsMemoryError({ name: "OutOfMemoryError", message: "boom" })).toBe(true);
    const wrapped = new Error("failed to load", {
      cause: Object.assign(new Error("wrap"), { cause: new Error("context lost") }),
    });
    expect(isGraphicsMemoryError(wrapped)).toBe(true);
    expect(isGraphicsMemoryError({ code: 0x0505 })).toBe(true);
    expect(isGraphicsMemoryError({ code: 0x9242 })).toBe(true);
    expect(isGraphicsMemoryError({ code: "CONTEXT_LOST_WEBGL" })).toBe(true);
    expect(isGraphicsMemoryError(new Error("404 not found"))).toBe(false);
    expect(isGraphicsMemoryError(new Error("corrupt glb"))).toBe(false);
    expect(isGraphicsMemoryError(undefined)).toBe(false);
  });
});
