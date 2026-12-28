import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MToonMaterial, VRMLoaderPlugin } from "@pixiv/three-vrm";

/**
 * Minimal plain garment GLB (no VRMC_vrm) carrying one material with
 * VRMC_materials_mtoon, 0.9.0. Proves three-vrm 3.7.0's MToon material loader
 * applies the extension to a garment GLB when the stage registers
 * VRMLoaderPlugin; the alternative (extras conversion) is unnecessary.
 */
function garmentGlbWithMToon(): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const json = {
    asset: { version: "2.0" },
    extensionsUsed: ["VRMC_materials_mtoon"],
    materials: [
      {
        name: "garment cloth",
        pbrMetallicRoughness: {
          baseColorFactor: [1, 0.8, 0.6, 1],
          metallicFactor: 0,
          roughnessFactor: 1,
        },
        extensions: {
          VRMC_materials_mtoon: {
            specVersion: "1.0",
            transparentWithZWrite: false,
            shadeColorFactor: [0.7, 0.6, 0.5, 1],
            shadingShiftFactor: -0.35,
            shadingToonyFactor: 0.9,
            giEqualizationFactor: 0.9,
            parametricRimColorFactor: [0.5, 0.25, 0.125, 1],
            rimLightingMixFactor: 0,
            parametricRimFresnelPowerFactor: 5,
            parametricRimLiftFactor: 0,
            outlineWidthMode: "none",
            outlineWidthFactor: 0,
            outlineColorFactor: [0, 0, 0, 1],
            outlineLightingMixFactor: 1,
          },
        },
      },
    ],
    buffers: [{ byteLength: positions.byteLength }],
    bufferViews: [
      {
        buffer: 0,
        byteOffset: 0,
        byteLength: positions.byteLength,
        target: 34962,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (encoded.length % 4)) % 4;
  const jsonLength = encoded.length + jsonPad;
  const jsonChunk = new Uint8Array(8 + jsonLength);
  const jsonView = new DataView(jsonChunk.buffer);
  jsonView.setUint32(0, jsonLength, true);
  jsonView.setUint32(4, 0x4e4f534a, true);
  jsonChunk.fill(0x20, 8);
  jsonChunk.set(encoded, 8);

  const binLength = positions.byteLength;
  const binChunk = new Uint8Array(8 + binLength);
  const binView = new DataView(binChunk.buffer);
  binView.setUint32(0, binLength, true);
  binView.setUint32(4, 0x004e4942, true);
  binChunk.set(new Uint8Array(positions.buffer), 8);

  const total = 12 + jsonChunk.length + binChunk.length;
  const out = new ArrayBuffer(total);
  const bytes = new Uint8Array(out);
  bytes.set([0x67, 0x6c, 0x54, 0x46], 0); // glTF
  const view = new DataView(out);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  bytes.set(jsonChunk, 12);
  bytes.set(binChunk, 12 + jsonChunk.length);
  return out;
}

async function parseWithPlugin(register: boolean) {
  const loader = new GLTFLoader();
  if (register) loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.parseAsync(garmentGlbWithMToon(), "");
  let material: THREE.Material | null = null;
  gltf.scene.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (mesh.isMesh && mesh.material) {
      material = Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material;
    }
  });
  return { gltf, material: material as THREE.Material | null };
}

describe("garment GLB VRMC_materials_mtoon (0.9.0)", () => {
  it("three-vrm applies the extension to a plain GLB when VRMLoaderPlugin is registered", async () => {
    const withoutPlugin = await parseWithPlugin(false);
    expect(withoutPlugin.material).not.toBeNull();
    expect((withoutPlugin.material as THREE.Material & { isMToonMaterial?: boolean }).isMToonMaterial).not.toBe(true);

    const withPlugin = await parseWithPlugin(true);
    const material = withPlugin.material as MToonMaterial | null;
    expect(material).not.toBeNull();
    expect(material!.isMToonMaterial).toBe(true);
    expect(material!.shadingShiftFactor).toBeCloseTo(-0.35, 6);
    expect(material!.shadingToonyFactor).toBeCloseTo(0.9, 6);
    expect(material!.shadeColorFactor.getHexString()).toBe(
      new THREE.Color(0.7, 0.6, 0.5).getHexString(),
    );
    expect(material!.parametricRimColorFactor.r).toBeCloseTo(
      new THREE.Color(0.5, 0.25, 0.125).r,
      6,
    );
    // It stays a plain glTF scene: no VRM instance is created for a garment.
    expect((withPlugin.gltf.userData as { vrm?: unknown }).vrm).toBeUndefined();
  });
});
