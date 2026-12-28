import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TEXTURE_CAP_PLUGIN_NAME,
  createTextureCapPlugin,
  type GltfTextureParserLike,
} from "../../../src/adapters/vrm/texture.js";

function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

class FakeTexture {
  image: unknown;
  name = "";
  flipY = true;
  magFilter: unknown;
  minFilter: unknown;
  wrapS: unknown;
  wrapT: unknown;
  generateMipmaps = true;
  needsUpdate = false;
  userData: Record<string, unknown> = {};

  constructor(image?: unknown) {
    this.image = image;
  }
}

function fakeThree() {
  return {
    Texture: FakeTexture,
    NearestFilter: 1003,
    LinearFilter: 1006,
    NearestMipmapNearestFilter: 1004,
    LinearMipmapNearestFilter: 1005,
    NearestMipmapLinearFilter: 1007,
    LinearMipmapLinearFilter: 1008,
    ClampToEdgeWrapping: 1001,
    MirroredRepeatWrapping: 1002,
    RepeatWrapping: 1000,
  } as unknown as typeof import("three");
}

function parserWith(image: {
  width: number;
  height: number;
  textureName?: string;
  imageName?: string;
}): {
  parser: GltfTextureParserLike;
  loadTexture: ReturnType<typeof vi.fn>;
  associationsSet: ReturnType<typeof vi.fn>;
  delegateTexture: object;
} {
  const bytes = pngHeader(image.width, image.height);
  const delegateTexture = { delegate: true };
  const loadTexture = vi.fn(() => Promise.resolve(delegateTexture));
  const associationsSet = vi.fn();
  const parser = {
    json: {
      images: [
        {
          name: image.imageName ?? "face_image",
          mimeType: "image/png",
          bufferView: 0,
        },
      ],
      textures: [
        {
          name: image.textureName ?? "face_tex",
          source: 0,
          sampler: 0,
        },
      ],
      samplers: [
        {
          magFilter: 9728,
          minFilter: 9987,
          wrapS: 33071,
          wrapT: 10497,
        },
      ],
    },
    options: {},
    loadTexture,
    getDependency: vi.fn(async (type: string, index: number) => {
      if (type === "bufferView" && index === 0) return bytes.buffer;
      return null;
    }),
    associations: { set: associationsSet },
  } as unknown as GltfTextureParserLike;
  return { parser, loadTexture, associationsSet, delegateTexture };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createTextureCapPlugin (GLTFLoader loadTexture hook, 0.8.0)", () => {
  it("decodes an oversized texture straight to the capped dimensions with createImageBitmap resize", async () => {
    const bitmap = { width: 1024, height: 512, close: vi.fn() };
    const createBitmap = vi.fn(async (_blob: Blob, _options?: ImageBitmapOptions) => bitmap);
    vi.stubGlobal("createImageBitmap", createBitmap);
    const { parser, loadTexture, associationsSet } = parserWith({ width: 4096, height: 2048 });
    const plugin = createTextureCapPlugin(fakeThree(), parser, { cap: 1024 });
    expect(plugin.name).toBe(TEXTURE_CAP_PLUGIN_NAME);

    const texture = await plugin.loadTexture(0) as unknown as FakeTexture;

    expect(loadTexture).not.toHaveBeenCalled();
    expect(createBitmap).toHaveBeenCalledTimes(1);
    const options = createBitmap.mock.calls[0]?.[1];
    expect(options).toMatchObject({
      resizeWidth: 1024,
      resizeHeight: 512,
      resizeQuality: "high",
      premultiplyAlpha: "none",
      colorSpaceConversion: "none",
    });
    expect(createBitmap.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
    expect(texture).toBeInstanceOf(FakeTexture);
    expect(texture.image).toBe(bitmap);
    expect(texture.name).toBe("face_tex");
    expect(texture.flipY).toBe(false);
    expect(texture.magFilter).toBe(1003);
    expect(texture.minFilter).toBe(1008);
    expect(texture.wrapS).toBe(1001);
    expect(texture.wrapT).toBe(1000);
    expect(texture.generateMipmaps).toBe(true);
    expect(texture.needsUpdate).toBe(true);
    expect(texture.userData.mimeType).toBe("image/png");
    expect(associationsSet).toHaveBeenCalledWith(texture, { textures: 0 });
  });

  it("delegates a texture already under the cap to GLTFLoader without decoding a bitmap", async () => {
    const createBitmap = vi.fn();
    vi.stubGlobal("createImageBitmap", createBitmap);
    const { parser, loadTexture, delegateTexture } = parserWith({ width: 512, height: 256 });
    const plugin = createTextureCapPlugin(fakeThree(), parser, { cap: 1024 });

    const texture = await plugin.loadTexture(0);

    expect(texture).toBe(delegateTexture);
    expect(loadTexture).toHaveBeenCalledWith(0);
    expect(createBitmap).not.toHaveBeenCalled();
  });

  it("returns null (letting GLTFLoader handle it) for KTX2 or a non-positive cap", async () => {
    const { parser } = parserWith({ width: 4096, height: 4096 });
    const ktx2Parser = {
      ...parser,
      json: {
        ...parser.json,
        images: [
          { name: "face", mimeType: "image/ktx2", bufferView: 0 },
        ],
      },
    } as unknown as GltfTextureParserLike;
    expect(createTextureCapPlugin(fakeThree(), ktx2Parser, { cap: 1024 }).loadTexture(0)).toBeNull();
    expect(createTextureCapPlugin(fakeThree(), parser, { cap: 0 }).loadTexture(0)).toBeNull();
  });
});
