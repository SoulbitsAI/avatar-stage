import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { MToonMaterial } from "@pixiv/three-vrm";

import {
  VrmRenderApplier,
  buildToonParameters,
  type MToonMaterialConstructor,
} from "../../../src/adapters/vrm/render.js";
import {
  RENDER_SHADOW_TYPE_RULES,
  RENDER_SHADOW_TYPES,
  resolveRenderSettings,
} from "../../../src/render.js";

const Ctor = MToonMaterial as unknown as MToonMaterialConstructor;

function texture(hex: string): THREE.DataTexture {
  const value = parseInt(hex.slice(1), 16);
  const data = new Uint8Array([
    (value >> 16) & 255,
    (value >> 8) & 255,
    value & 255,
    255,
  ]);
  return new THREE.DataTexture(data, 1, 1);
}

interface MToonPair {
  material: MToonMaterial;
  outline: MToonMaterial;
  lit: THREE.DataTexture;
  shade: THREE.DataTexture;
  rim: THREE.Color;
}

function makeMToonPair(
  name: string,
  options: {
    color?: THREE.ColorRepresentation;
    shadeColor?: THREE.ColorRepresentation;
    shift?: number;
    toony?: number;
    rim?: THREE.ColorRepresentation;
    outlineFactor?: number;
    outlineColor?: THREE.ColorRepresentation;
  } = {},
): MToonPair {
  const lit = texture("#d0b090");
  const shade = texture("#5a4030");
  const material = new MToonMaterial({
    name,
    map: lit,
    shadeMultiplyTexture: shade,
    shadeColorFactor: new THREE.Color(options.shadeColor ?? "#ffffff"),
    shadingShiftFactor: options.shift ?? -0.4,
    shadingToonyFactor: options.toony ?? 0.7,
    parametricRimColorFactor: new THREE.Color(options.rim ?? "#ff8040"),
    outlineWidthMode: "screenCoordinates",
    outlineWidthFactor: options.outlineFactor ?? 0.002,
    outlineColorFactor: new THREE.Color(options.outlineColor ?? "#332211"),
  });
  material.color = new THREE.Color(options.color ?? "#ffffff");
  const outline = material.clone();
  outline.name = `${name} (Outline)`;
  outline.isOutline = true;
  outline.side = THREE.BackSide;
  const rim = (material.parametricRimColorFactor as THREE.Color).clone();
  return { material, outline, lit, shade, rim };
}

function makeHandModel() {
  const root = new THREE.Group();
  root.name = "HandMadeBody";

  const clothPair = makeMToonPair("KK cf_m_top_d 9230", {
    color: "#e0c0a0",
    shadeColor: "#ffffff",
    shift: -0.4,
    toony: 0.7,
    rim: "#ff8040",
  });
  const clothGeometry = new THREE.BoxGeometry();
  clothGeometry.addGroup(0, Infinity, 0);
  clothGeometry.addGroup(0, Infinity, 1);
  const cloth = new THREE.Mesh(clothGeometry, [clothPair.material, clothPair.outline]);
  cloth.name = "top";

  const facePair = makeMToonPair("KK cf_m_face_00", {
    color: "#f0d0b0",
    shift: -0.2,
    toony: 0.6,
  });
  const face = new THREE.Mesh(new THREE.BoxGeometry(), [facePair.material, facePair.outline]);
  face.name = "Body_face";

  const eyePair = makeMToonPair("KK cf_m_sirome_00", {
    color: "#7090c0",
    shift: -0.5,
    toony: 0.8,
    rim: "#ffffff",
  });
  const eyeMat = eyePair.material;
  eyeMat.map = makeMToonPair("dummy").lit;
  eyeMat.shadeMultiplyTexture = eyeMat.map;
  eyeMat.shadeColorFactor = new THREE.Color("#ffffff");
  const eye = new THREE.Mesh(new THREE.BoxGeometry(), [eyeMat, eyePair.outline]);
  eye.name = "Body_eye";

  root.add(cloth, face, eye);
  return { root, cloth, clothPair, face, facePair, eye, eyePair };
}

function surfaceOf(mesh: THREE.Mesh): MToonMaterial {
  const material = mesh.material;
  const list = Array.isArray(material) ? material : [material];
  const surface = list.find((item) => !(item as MToonMaterial).isOutline);
  return (surface ?? list[0]) as MToonMaterial;
}

function densityUniform(material: MToonMaterial): unknown {
  return (material as unknown as { uniforms: Record<string, { value: unknown }> }).uniforms
    .uShadingDensity?.value;
}

function uniformValue(material: MToonMaterial, name: string): unknown {
  return (material as unknown as { uniforms: Record<string, { value: unknown }> }).uniforms[
    name
  ]?.value;
}

function outlineOf(mesh: THREE.Mesh): MToonMaterial | undefined {
  for (const child of mesh.children) {
    const material = (child as THREE.Mesh).material;
    const list = Array.isArray(material) ? material : [material];
    const outline = list.find((item) => (item as MToonMaterial).isOutline);
    if (outline) return outline as MToonMaterial;
  }
  return undefined;
}

function applyStyle(settings: Parameters<typeof resolveRenderSettings>[0], root: THREE.Object3D) {
  const warnings: string[] = [];
  const applier = new VrmRenderApplier(THREE, Ctor, { warn: (message) => warnings.push(message) });
  applier.apply(root, resolveRenderSettings(settings), { width: 900, height: 1200 });
  return { applier, warnings };
}

describe("Anime style on a hand-made MToon model (0.9.0)", () => {
  it("without render keeps exactly the 0.8.0 Soft look", () => {
    const root = new THREE.Group();
    const original = new THREE.MeshStandardMaterial({ name: "KK cf_m_top_d 9230" });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), original);
    mesh.name = "top";
    root.add(mesh);
    const settings = resolveRenderSettings(undefined);
    expect(settings).toMatchObject({
      style: "pbr",
      outline: { width: 0, color: "#1f1a2e", density: 1, colorMode: "model" },
      shading: { softness: 0.3, depth: 0.5, tint: "#c08a9a", rim: 0.3 },
      light: { direction: "frontRight", color: "#ffffff", strength: 1, ambient: 1 },
      tone: { exposure: 1, mode: "none" },
    });
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(root, settings, { width: 900, height: 1200 });
    expect(mesh.material).toBe(original);
    expect(mesh.children).toHaveLength(0);
    expect(applier.outlineCount).toBe(0);
    applier.dispose();
  });

  it("uses the file's toon materials with their shade texture and authored values", () => {
    const { root, cloth, clothPair } = makeHandModel();
    const { applier, warnings } = applyStyle({ style: "anime" }, root);

    expect(warnings).toEqual([]);
    expect(cloth.material).not.toBe(clothPair.material);
    const surface = surfaceOf(cloth);
    expect(surface).not.toBe(clothPair.material);
    expect(surface.isMToonMaterial).toBe(true);
    expect(surface.map).toBe(clothPair.lit);
    expect(surface.shadeMultiplyTexture).toBe(clothPair.shade);
    expect(surface.color.getHexString()).toBe(
      new THREE.Color("#e0c0a0").getHexString(),
    );
    // The loaded material is untouched.
    expect(clothPair.material.map).toBe(clothPair.lit);
    expect(clothPair.material.shadeMultiplyTexture).toBe(clothPair.shade);
    expect(clothPair.material.shadingToonyFactor).toBe(0.7);
    expect(clothPair.material.shadingShiftFactor).toBe(-0.4);
    expect(clothPair.material.fragmentShader).not.toContain("uShadingDensity");

    // Default shadow type deepSmooth3 (D300) sets its measured boundary/span
    // and keeps the authored shift; density 1 is the authored shade in full.
    const rule = RENDER_SHADOW_TYPE_RULES.deepSmooth3;
    expect(uniformValue(surface, "uShadowBoundary")).toBeCloseTo(rule.boundary, 6);
    expect(uniformValue(surface, "uShadowSpan")).toBeCloseTo(rule.span, 6);
    expect(surface.shadingShiftFactor).toBeCloseTo(-0.4, 6);
    expect(densityUniform(surface)).toBe(1);
    expect(surface.fragmentShader).toContain("uShadingDensity");

    // Native MToon outline from the file is preserved and no stage outline is
    // added on top.
    const outline = outlineOf(cloth)!;
    expect(outline).toBeDefined();
    expect(outline.isOutline).toBe(true);
    // Default outline.width 0.2 (D300): 0.4 of the authored 0.002 width.
    expect(outline.outlineWidthFactor).toBeCloseTo(0.0008, 8);
    expect(outline.outlineColorFactor.getHexString()).toBe(
      new THREE.Color("#332211").getHexString(),
    );
    expect(outline.opacity).toBe(1);
    expect(outline.visible).toBe(true);
    expect(applier.outlineCount).toBe(0);

    applier.dispose();
  });

  it("maps each of the ten shadow types to the measured boundary, span and smoothstep edge", () => {
    for (const type of RENDER_SHADOW_TYPES) {
      const { root, cloth } = makeHandModel();
      const { applier } = applyStyle(
        { style: "anime", shading: { type } },
        root,
      );
      const surface = surfaceOf(cloth);
      const rule = RENDER_SHADOW_TYPE_RULES[type];
      expect(uniformValue(surface, "uShadowBoundary"), type).toBeCloseTo(rule.boundary, 6);
      expect(uniformValue(surface, "uShadowSpan"), type).toBeCloseTo(rule.span, 6);
      expect(surface.shadingShiftFactor, type).toBeCloseTo(
        -0.4 * (rule.reachScale ?? 1),
        6,
      );
      expect(densityUniform(surface), type).toBe(rule.noShadow ? 0 : 1);
      expect(surface.fragmentShader, type).toContain("smoothstep( uShadowBoundary - 0.5 * uShadowSpan, uShadowBoundary + 0.5 * uShadowSpan, vrmShadowU )");
      expect(surface.fragmentShader, type).not.toContain(
        "linearstep( -1.0 + shadingToonyFactor, 1.0 - shadingToonyFactor, shading )",
      );
      applier.dispose();
    }
  });

  it("sets boundary and softness for every material while reach shifts each material's boundary", () => {
    const scene = makeHandModel();
    const { applier } = applyStyle(
      { style: "anime", shading: { type: "deepSmooth3", reach: 2 } },
      scene.root,
    );
    const cloth = surfaceOf(scene.cloth);
    const face = surfaceOf(scene.face);
    const rule = RENDER_SHADOW_TYPE_RULES.deepSmooth3;
    for (const material of [cloth, face]) {
      expect(uniformValue(material, "uShadowBoundary")).toBeCloseTo(rule.boundary, 6);
      expect(uniformValue(material, "uShadowSpan")).toBeCloseTo(rule.span, 6);
    }
    // The type is the same for every material; reach shifts each material's
    // own authored boundary (cloth -0.4, face -0.2).
    expect(cloth.shadingShiftFactor).toBeCloseTo(-0.4 * 2, 6);
    expect(face.shadingShiftFactor).toBeCloseTo(-0.2 * 2, 6);
    // The effective half-Lambert boundary is rule.boundary - shift / 2.
    expect(rule.boundary - cloth.shadingShiftFactor / 2).toBeCloseTo(0.902, 6);
    expect(rule.boundary - face.shadingShiftFactor / 2).toBeCloseTo(0.702, 6);

    // boundary keeps its approximation: same 0.5 boundary and half reach.
    applier.apply(
      scene.root,
      resolveRenderSettings({ style: "anime", shading: { type: "boundary", reach: 2 } }),
      { width: 900, height: 1200 },
    );
    const boundaryCloth = surfaceOf(scene.cloth);
    expect(uniformValue(boundaryCloth, "uShadowBoundary")).toBeCloseTo(0.5, 6);
    expect(boundaryCloth.shadingShiftFactor).toBeCloseTo(-0.4 * 2 * 0.5, 6);
    expect(RENDER_SHADOW_TYPE_RULES.boundary.span).toBeCloseTo(0.012 / 0.61, 6);
    applier.dispose();
  });

  it("acts with shadow density, reach, colour override and rim light", () => {
    const scene = makeHandModel();
    const { applier } = applyStyle(
      {
        style: "anime",
        shading: {
          type: "deepSharp",
          density: 0.4,
          reach: 1.5,
          colorOverride: "#ffccaa",
          rim: 0.5,
        },
      },
      scene.root,
    );
    const surface = surfaceOf(scene.cloth);
    expect(uniformValue(surface, "uShadowBoundary")).toBeCloseTo(
      RENDER_SHADOW_TYPE_RULES.deepSharp.boundary,
      6,
    );
    expect(uniformValue(surface, "uShadowSpan")).toBeCloseTo(
      RENDER_SHADOW_TYPE_RULES.deepSharp.span,
      6,
    );
    expect(surface.shadingShiftFactor).toBeCloseTo(-0.4 * 1.5, 6);
    expect(densityUniform(surface)).toBeCloseTo(0.4, 6);
    expect(surface.fragmentShader).toContain(
      "mix( material.diffuseColor, material.shadeColor, uShadingDensity )",
    );
    expect(surface.fragmentShader).toContain("vrmAnimeAmbient");
    expect(surface.shadeColorFactor.getHexString()).toBe(
      new THREE.Color("#ffccaa").getHexString(),
    );
    const rim = surface.parametricRimColorFactor as THREE.Color;
    expect(rim.r).toBeCloseTo(scene.clothPair.rim.r * 0.5, 6);
    expect(rim.g).toBeCloseTo(scene.clothPair.rim.g * 0.5, 6);
    expect(rim.b).toBeCloseTo(scene.clothPair.rim.b * 0.5, 6);

    // Rim 0 removes the rim; density 0 is no shadow; reach scales the shift.
    applier.apply(
      scene.root,
      resolveRenderSettings({
        style: "anime",
        shading: { density: 0, reach: 0, rim: 0, type: "none" },
      }),
      { width: 900, height: 1200 },
    );
    const off = surfaceOf(scene.cloth);
    expect(off.shadingShiftFactor).toBeCloseTo(0, 6);
    expect(densityUniform(off)).toBe(0);
    expect((off.parametricRimColorFactor as THREE.Color).r).toBe(0);
    applier.dispose();
  });

  it("acts with outline width, density and colour mode on the native MToon outline", () => {
    const scene = makeHandModel();
    const { applier } = applyStyle(
      {
        style: "anime",
        outline: { width: 0.25, density: 0.5, colorMode: "fixed", color: "#123456" },
      },
      scene.root,
    );
    let outline = outlineOf(scene.cloth)!;
    expect(outline.outlineWidthFactor).toBeCloseTo(0.001, 8);
    expect(outline.opacity).toBeCloseTo(0.5, 6);
    expect(outline.transparent).toBe(true);
    expect(outline.depthWrite).toBe(false);
    expect(outline.outlineColorFactor.getHexString()).toBe("123456");
    expect(outline.visible).toBe(true);

    // Width 0 hides the native outline; model mode keeps the file's colour.
    applier.apply(
      scene.root,
      resolveRenderSettings({
        style: "anime",
        outline: { width: 0, density: 1, colorMode: "model" },
      }),
      { width: 900, height: 1200 },
    );
    outline = outlineOf(scene.cloth)!;
    expect(outline.visible).toBe(false);
    expect(outline.outlineWidthFactor).toBe(0);

    applier.apply(
      scene.root,
      resolveRenderSettings({
        style: "anime",
        outline: { width: 0.5, density: 1, colorMode: "model" },
      }),
      { width: 900, height: 1200 },
    );
    outline = outlineOf(scene.cloth)!;
    expect(outline.visible).toBe(true);
    expect(outline.outlineWidthFactor).toBeCloseTo(0.002, 8);
    expect(outline.outlineColorFactor.getHexString()).toBe(
      new THREE.Color("#332211").getHexString(),
    );
    expect(outline.opacity).toBe(1);
    applier.dispose();
  });

  it("keeps eyes always lit with no rim and no outline, and the face without outline", () => {
    const scene = makeHandModel();
    const { applier } = applyStyle({ style: "anime" }, scene.root);
    const eye = surfaceOf(scene.eye);
    expect(eye.shadeColorFactor.r).toBeCloseTo(eye.color.r, 6);
    expect(eye.shadeColorFactor.g).toBeCloseTo(eye.color.g, 6);
    expect(eye.shadeColorFactor.b).toBeCloseTo(eye.color.b, 6);
    expect(eye.shadeMultiplyTexture).toBe(eye.map);
    expect((eye.parametricRimColorFactor as THREE.Color).r).toBe(0);
    expect(outlineOf(scene.eye)?.visible).toBe(false);
    expect(outlineOf(scene.face)?.visible).toBe(false);
    expect(outlineOf(scene.cloth)?.visible).toBe(true);
    applier.dispose();

    // Toon also makes eyes always lit with no rim.
    const original = new THREE.MeshStandardMaterial({ name: "KK cf_m_sirome_00" });
    original.color = new THREE.Color(0.4, 0.6, 0.8);
    const params = buildToonParameters(
      original,
      "eyes",
      resolveRenderSettings({ style: "toon" }),
      THREE,
    );
    const shade = params.shadeColorFactor as THREE.Color;
    expect(shade.r).toBeCloseTo(0.4, 6);
    expect(shade.g).toBeCloseTo(0.6, 6);
    expect(shade.b).toBeCloseTo(0.8, 6);
    expect((params.parametricRimColorFactor as THREE.Color).r).toBe(0);
    expect(params.outlineWidthMode).toBe("none");
  });

  it("falls back to Toon and warns once per model when the file carries no toon materials", () => {
    const makeStandardRoot = () => {
      const root = new THREE.Group();
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(),
        new THREE.MeshStandardMaterial({ name: "KK cf_m_top_d 9230" }),
      );
      mesh.name = "top";
      root.add(mesh);
      return { root, mesh };
    };
    const first = makeStandardRoot();
    const warn = vi.fn();
    const applier = new VrmRenderApplier(THREE, Ctor, { warn });
    applier.apply(first.root, resolveRenderSettings({ style: "anime" }), {
      width: 900,
      height: 1200,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/Anime style needs toon materials/);
    expect((first.mesh.material as unknown as MToonMaterial).isMToonMaterial).toBe(true);
    expect(applier.outlineCount).toBe(1);

    // Re-applying the same model does not warn again.
    applier.apply(first.root, resolveRenderSettings({ style: "anime" }), {
      width: 900,
      height: 1200,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    // A new model without toon materials warns once for that model.
    const second = makeStandardRoot();
    applier.apply(second.root, resolveRenderSettings({ style: "anime" }), {
      width: 900,
      height: 1200,
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect((second.mesh.material as unknown as MToonMaterial).isMToonMaterial).toBe(true);
    applier.dispose();
  });

  it("builds a single PBR material from MToon core properties on Soft", () => {
    const scene = makeHandModel();
    const { applier } = applyStyle(null, scene.root);
    const surface = scene.cloth.material as unknown as THREE.MeshStandardMaterial;
    expect(Array.isArray(scene.cloth.material)).toBe(false);
    expect(surface.isMeshStandardMaterial).toBe(true);
    expect(surface.map).toBe(scene.clothPair.lit);
    expect(surface.color.getHexString()).toBe(
      new THREE.Color("#e0c0a0").getHexString(),
    );
    expect(surface.roughness).toBe(1);
    expect(surface.metalness).toBe(0);
    expect(scene.clothPair.material.isMToonMaterial).toBe(true);
    expect(scene.clothPair.material.fragmentShader).not.toContain("uShadingDensity");
    applier.dispose();
    expect(scene.cloth.material).toEqual([
      expect.objectContaining({ isOutline: false }),
      expect.objectContaining({ isOutline: true }),
    ]);
  });
});
