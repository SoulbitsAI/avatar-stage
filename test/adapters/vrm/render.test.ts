import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { MToonMaterial } from "@pixiv/three-vrm";

import {
  VrmRenderApplier,
  VRM_MATERIAL_RULES,
  buildToonParameters,
  classifyVrmMaterial,
  toonToonyFactor,
  type MToonMaterialConstructor,
} from "../../../src/adapters/vrm/render.js";
import {
  OUTLINE_PIXELS_PER_WIDTH,
  outlinePixelWidth,
} from "../../../src/adapters/vrm/outline.js";
import { resolveRenderSettings } from "../../../src/render.js";

function texture(): THREE.DataTexture {
  return new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
}

function makeMesh(
  material: THREE.Material,
  name: string,
  geometry: THREE.BufferGeometry = new THREE.BoxGeometry(),
): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  return mesh;
}

function renderRoot() {
  const root = new THREE.Group();
  root.name = "BodyRoot";

  const clothMaterial = new THREE.MeshStandardMaterial({ name: "dress" });
  const map = texture();
  clothMaterial.map = map;
  const normalMap = texture();
  clothMaterial.normalMap = normalMap;
  clothMaterial.color = new THREE.Color(0.9, 0.8, 0.7);
  clothMaterial.opacity = 1;
  clothMaterial.side = THREE.DoubleSide;
  const cloth = makeMesh(clothMaterial, "top");

  const faceMaterial = new THREE.MeshStandardMaterial({ name: "face" });
  const face = makeMesh(faceMaterial, "Body_face");

  const eyeWhiteMaterial = new THREE.MeshStandardMaterial({ name: "eye_white" });
  const eyeWhite = makeMesh(eyeWhiteMaterial, "Body_eye");

  const lashMaterial = new THREE.MeshStandardMaterial({
    name: "eye_line_upper",
    transparent: true,
    opacity: 0.65,
    depthWrite: false,
  });
  const lash = makeMesh(lashMaterial, "Body_lash");

  const alphaCutMaterial = new THREE.MeshStandardMaterial({
    name: "bottom",
    alphaTest: 0.5,
  });
  const alphaCut = makeMesh(alphaCutMaterial, "bottom_cut");

  const hairMaterial = new THREE.MeshStandardMaterial({ name: "hair_01" });
  const hairGeometry = new THREE.BoxGeometry();
  const skeleton = new THREE.Skeleton([new THREE.Bone()]);
  const skinnedHair = new THREE.SkinnedMesh(hairGeometry, hairMaterial);
  skinnedHair.name = "hair";
  skinnedHair.skeleton = skeleton;
  skinnedHair.bindMatrix.makeTranslation(0, 1, 0);
  skinnedHair.bindMatrixInverse.copy(skinnedHair.bindMatrix).invert();
  (skinnedHair as unknown as { morphTargetInfluences: number[] }).morphTargetInfluences = [0.25];

  const garment = new THREE.Group();
  garment.name = "GarmentRoot";
  garment.visible = false;
  const sockMaterial = new THREE.MeshStandardMaterial({ name: "socks" });
  const sock = makeMesh(sockMaterial, "sock");
  garment.add(sock);

  root.add(cloth, face, eyeWhite, lash, alphaCut, skinnedHair, garment);
  return {
    root,
    cloth,
    clothMaterial,
    map,
    normalMap,
    face,
    faceMaterial,
    eyeWhite,
    eyeWhiteMaterial,
    lash,
    lashMaterial,
    alphaCut,
    alphaCutMaterial,
    skinnedHair,
    skeleton,
    garment,
    sock,
    sockMaterial,
  };
}

describe("VRM material kinds (generic English names)", () => {
  it("classifies each generic material word as its kind", () => {
    expect(classifyVrmMaterial("face", "Body")).toBe("face");
    expect(classifyVrmMaterial("face_light", "Body")).toBe("face");
    expect(classifyVrmMaterial("skin", "Body")).toBe("skin");
    expect(classifyVrmMaterial("hair", "Body")).toBe("hair");
    expect(classifyVrmMaterial("hair_01", "Body")).toBe("hair");
    for (const name of ["eye_white", "eyebrow", "eyelash", "nose_line"]) {
      expect(classifyVrmMaterial(name, "Body")).toBe("eyes");
    }
    for (const word of ["eye", "brow", "lash", "nose"]) {
      expect(classifyVrmMaterial(word, "Body")).toBe("eyes");
    }
    for (const word of [
      "cloth",
      "dress",
      "shirt",
      "jacket",
      "skirt",
      "bottom",
      "bra",
      "panties",
      "shorts",
      "socks",
      "shoes",
      "glove",
      "bag",
      "accessory",
      "garment",
      "outfit",
    ]) {
      expect(classifyVrmMaterial(word, "Body")).toBe("cloth");
    }
    for (const word of ["tooth", "teeth", "tongue", "mouth"]) {
      expect(classifyVrmMaterial(word, "Body")).toBe("other");
    }
  });

  it("gives a name matching nothing today's default kind", () => {
    expect(classifyVrmMaterial("mystery", "some_node")).toBe("other");
    expect(classifyVrmMaterial("", "")).toBe("other");
    expect(classifyVrmMaterial(undefined, undefined)).toBe("other");
  });

  it("uses node-name fallbacks when the material name is unknown", () => {
    expect(classifyVrmMaterial("mystery", "Hair_Front")).toBe("hair");
    expect(classifyVrmMaterial("mystery", "outfit_top_mesh")).toBe("cloth");
    expect(classifyVrmMaterial("mystery", "garment")).toBe("cloth");
    expect(classifyVrmMaterial("mystery", "body")).toBe("skin");
    expect(classifyVrmMaterial("mystery", "body_cover_chest")).toBe("skin");
    expect(classifyVrmMaterial("mystery", "body_cover_top")).toBe("skin");
    expect(classifyVrmMaterial("mystery", "face_mesh")).toBe("face");
  });

  it("gives thin alpha-cut kinds no outline and a lighter shadow", () => {
    expect(VRM_MATERIAL_RULES.eyes.outline).toBe(false);
    expect(VRM_MATERIAL_RULES.eyes.shadeScale).toBeLessThan(
      VRM_MATERIAL_RULES.cloth.shadeScale,
    );
    expect(VRM_MATERIAL_RULES.face.outline).toBe(false);
    expect(VRM_MATERIAL_RULES.cloth.outline).toBe(true);
    expect(VRM_MATERIAL_RULES.hair.outline).toBe(true);
    expect(VRM_MATERIAL_RULES.skin.outline).toBe(true);
  });
});

describe("Toon material parameters (MToonMaterial)", () => {
  it("maps softness 0..1 to MToon's toony factor monotonically", () => {
    expect(toonToonyFactor(0)).toBeCloseTo(0.985, 6);
    expect(toonToonyFactor(0.3)).toBeCloseTo((1 - 0.3 ** 3) * 0.985, 6);
    expect(toonToonyFactor(0.5)).toBeGreaterThan(toonToonyFactor(0.8));
    expect(toonToonyFactor(1)).toBe(0);
    expect(toonToonyFactor(-5)).toBeCloseTo(0.985, 6);
    expect(toonToonyFactor(5)).toBe(0);
  });

  it("keeps the colour map, normal map, transparency mode, side and base colour", () => {
    const map = texture();
    const normalMap = texture();
    const original = new THREE.MeshStandardMaterial({
      name: "dress",
      map,
      normalMap,
      normalScale: new THREE.Vector2(2, 3),
      transparent: true,
      opacity: 0.75,
      alphaTest: 0.25,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    original.color = new THREE.Color(0.2, 0.4, 0.6);
    const settings = resolveRenderSettings({ style: "toon" });
    const params = buildToonParameters(original, "cloth", settings, THREE);
    expect(params.name).toBe("dress");
    expect(params.map).toBe(map);
    expect(params.shadeMultiplyTexture).toBe(map);
    expect(params.normalMap).toBe(normalMap);
    expect((params.normalScale as THREE.Vector2).x).toBe(2);
    expect(params.transparent).toBe(true);
    expect(params.opacity).toBe(0.75);
    expect(params.alphaTest).toBe(0.25);
    expect(params.depthWrite).toBe(false);
    expect(params.side).toBe(THREE.DoubleSide);
    expect((params.color as THREE.Color).r).toBeCloseTo(0.2, 6);
    expect((params.color as THREE.Color).g).toBeCloseTo(0.4, 6);
    expect((params.color as THREE.Color).b).toBeCloseTo(0.6, 6);
    expect(params.outlineWidthMode).toBe("none");
    expect(params.shadingShiftFactor).toBeCloseTo(-0.35, 6);
    // D294: Toon's built-in softness default is 0 (a crisp shadow edge).
    expect(params.shadingToonyFactor).toBeCloseTo(toonToonyFactor(0), 6);

    const material = new MToonMaterial(params);
    expect(material.isMToonMaterial).toBe(true);
    expect(material.map).toBe(map);
    expect(material.shadeMultiplyTexture).toBe(map);
    expect(material.transparent).toBe(true);
    expect(material.opacity).toBe(0.75);
  });

  it("depth 0 is exactly no shadow; depth 1 is the full dark tinted shadow", () => {
    const original = new THREE.MeshStandardMaterial({ name: "dress" });
    original.color = new THREE.Color(1, 1, 1);
    const noShadow = buildToonParameters(
      original,
      "cloth",
      resolveRenderSettings({ style: "toon", shading: { depth: 0 } }),
      THREE,
    );
    expect((noShadow.shadeColorFactor as THREE.Color).r).toBeCloseTo(1, 6);
    expect((noShadow.shadeColorFactor as THREE.Color).g).toBeCloseTo(1, 6);
    expect((noShadow.shadeColorFactor as THREE.Color).b).toBeCloseTo(1, 6);

    const full = buildToonParameters(
      original,
      "cloth",
      resolveRenderSettings({ style: "toon", shading: { depth: 1, tint: "#ff0000" } }),
      THREE,
    );
    const shade = full.shadeColorFactor as THREE.Color;
    expect(shade.r).toBeGreaterThan(0);
    expect(shade.g).toBeCloseTo(0, 6);
    expect(shade.b).toBeCloseTo(0, 6);
    expect(shade.r).toBeLessThan(1);

    const softer = buildToonParameters(
      original,
      "cloth",
      resolveRenderSettings({ style: "toon", shading: { depth: 0.5, tint: "#ff0000" } }),
      THREE,
    );
    expect((softer.shadeColorFactor as THREE.Color).r).toBeGreaterThan(shade.r);
  });

  it("gives eyes a lighter shadow than cloth and rim 0 no rim colour", () => {
    const original = new THREE.MeshStandardMaterial({ name: "mystery" });
    const settings = resolveRenderSettings({ style: "toon" });
    const cloth = buildToonParameters(
      original,
      "cloth",
      settings,
      THREE,
    ).shadeColorFactor as THREE.Color;
    const eyes = buildToonParameters(
      original,
      "eyes",
      settings,
      THREE,
    ).shadeColorFactor as THREE.Color;
    expect(eyes.r).toBeGreaterThan(cloth.r);
    expect(eyes.g).toBeGreaterThan(cloth.g);

    const noRim = buildToonParameters(
      original,
      "cloth",
      resolveRenderSettings({ style: "toon", shading: { rim: 0 } }),
      THREE,
    ).parametricRimColorFactor as THREE.Color;
    expect(noRim.r).toBe(0);
    expect(noRim.g).toBe(0);
    expect(noRim.b).toBe(0);
    const withRim = buildToonParameters(
      original,
      "cloth",
      resolveRenderSettings({ style: "toon", shading: { rim: 1 } }),
      THREE,
    ).parametricRimColorFactor as THREE.Color;
    expect(withRim.r).toBeGreaterThan(0);
  });
});

describe("cast-shadow flags, outline and alpha cut-outs (0.10.0)", () => {
  const Ctor = MToonMaterial as unknown as MToonMaterialConstructor;

  it("makes hair, garments and body cast, and every surface receive including the face; eyes do not cast", () => {
    for (const settings of [
      resolveRenderSettings(null),
      resolveRenderSettings({ style: "toon" }),
      resolveRenderSettings({ style: "toon", outline: { width: 0.5 } }),
      resolveRenderSettings({ style: "anime" }),
    ]) {
      const scene = renderRoot();
      const applier = new VrmRenderApplier(THREE, Ctor);
      applier.apply(scene.root, settings, { width: 900, height: 1200 });
      for (const mesh of [scene.cloth, scene.face, scene.skinnedHair, scene.sock]) {
        expect(mesh.castShadow, `${settings.style}:${mesh.name}`).toBe(true);
        expect(mesh.receiveShadow, `${settings.style}:${mesh.name}`).toBe(true);
      }
      // Eyes (whites and lashes) never cast; they still sit in the receiving body.
      expect(scene.eyeWhite.castShadow).toBe(false);
      expect(scene.eyeWhite.receiveShadow).toBe(true);
      expect(scene.lash.castShadow).toBe(false);
      expect(scene.lash.receiveShadow).toBe(true);

      // Stage (Toon) outline meshes neither cast nor receive.
      for (const child of scene.cloth.children) {
        const outline = child as THREE.Mesh;
        expect(outline.castShadow).toBe(false);
        expect(outline.receiveShadow).toBe(false);
      }
      applier.dispose();
      // Restored original flags on dispose (were false before applying).
      expect(scene.cloth.castShadow).toBe(false);
      expect(scene.cloth.receiveShadow).toBe(false);
    }
  });

  it("keeps the Anime native MToon outline on a child mesh that neither casts nor receives", () => {
    const root = new THREE.Group();
    const map = texture();
    const surface = new MToonMaterial({
      name: "hair_01",
      map,
      shadeMultiplyTexture: map,
      outlineWidthMode: "screenCoordinates",
      outlineWidthFactor: 0.002,
    });
    const outline = surface.clone() as unknown as MToonMaterial;
    outline.name = "hair_01 (Outline)";
    (outline as unknown as { isOutline: boolean }).isOutline = true;
    outline.side = THREE.BackSide;
    const geometry = new THREE.BoxGeometry();
    geometry.addGroup(0, Infinity, 0);
    geometry.addGroup(0, Infinity, 1);
    const hair = new THREE.Mesh(geometry, [surface, outline]);
    hair.name = "Hair";
    root.add(hair);

    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(root, resolveRenderSettings({ style: "anime" }), {
      width: 900,
      height: 1200,
    });
    expect(hair.castShadow).toBe(true);
    expect(hair.receiveShadow).toBe(true);
    expect(Array.isArray(hair.material)).toBe(false);
    expect((hair.material as unknown as MToonMaterial).isOutline).toBe(false);
    const outlineChild = hair.children.find(
      (child) =>
        (child.userData as Record<string, unknown>).__vrmOutline === true,
    ) as THREE.Mesh | undefined;
    expect(outlineChild).toBeDefined();
    expect(outlineChild!.castShadow).toBe(false);
    expect(outlineChild!.receiveShadow).toBe(false);
    expect(((outlineChild!.material as unknown as MToonMaterial).isOutline)).toBe(true);
    // The outline stays a single full-primitive surface (geometry groups unused
    // by a non-array material).
    expect(outlineChild!.geometry).toBe(hair.geometry);

    applier.dispose();
    // Original material array is restored and the child removed.
    expect(hair.children).toHaveLength(0);
    expect(Array.isArray(hair.material)).toBe(true);
  });

  it("preserves map and alphaTest on the shadow-casting material so the depth pass cuts out hair cards", () => {
    const root = new THREE.Group();
    const map = texture();
    const original = new THREE.MeshStandardMaterial({
      name: "hair_02",
      map,
      alphaTest: 0.5,
      transparent: false,
    });
    const hair = makeMesh(original, "Hair card");
    root.add(hair);
    const applier = new VrmRenderApplier(THREE, Ctor);

    // Toon builds MToon with map + alphaTest kept (three's shadow pass builds a
    // depth material with map + alphaTest when both are present).
    applier.apply(root, resolveRenderSettings({ style: "toon" }), {
      width: 900,
      height: 1200,
    });
    const toonMaterial = hair.material as unknown as MToonMaterial;
    expect(toonMaterial.map).toBe(map);
    expect(toonMaterial.alphaTest).toBe(0.5);
    expect(hair.castShadow).toBe(true);

    // Anime clones the file's MToon material with map + alphaTest kept.
    const animeRoot = new THREE.Group();
    const animeOriginal = new MToonMaterial({
      name: "hair_02",
      map,
      alphaTest: 0.5,
    });
    const animeHair = makeMesh(animeOriginal as unknown as THREE.Material, "Hair card");
    animeRoot.add(animeHair);
    applier.apply(animeRoot, resolveRenderSettings({ style: "anime" }), {
      width: 900,
      height: 1200,
    });
    const animeMaterial = animeHair.material as unknown as MToonMaterial;
    expect(animeMaterial.map).toBe(map);
    expect(animeMaterial.alphaTest).toBe(0.5);
    expect(animeHair.castShadow).toBe(true);
    applier.dispose();
  });
});

describe("outline pixel width", () => {
  it("maps outline.width 0..1 to constant canvas pixels with 0 drawing nothing", () => {
    expect(OUTLINE_PIXELS_PER_WIDTH).toBe(5);
    expect(outlinePixelWidth(0)).toBe(0);
    expect(outlinePixelWidth(0.2)).toBeCloseTo(1, 6);
    expect(outlinePixelWidth(0.5)).toBeCloseTo(2.5, 6);
    expect(outlinePixelWidth(0.9)).toBeCloseTo(4.5, 6);
    expect(outlinePixelWidth(1)).toBe(5);
    expect(outlinePixelWidth(2)).toBe(5);
    expect(outlinePixelWidth(-1)).toBe(0);
    expect(outlinePixelWidth(Number.NaN)).toBe(0);
  });
});

describe("VrmRenderApplier", () => {
  const Ctor = MToonMaterial as unknown as MToonMaterialConstructor;

  it("Soft (pbr) leaves every material untouched and draws no outline", () => {
    const scene = renderRoot();
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(scene.root, resolveRenderSettings(null), { width: 900, height: 1200 });
    expect(scene.cloth.material).toBe(scene.clothMaterial);
    expect(scene.face.material).toBe(scene.faceMaterial);
    expect(scene.skinnedHair.material).toBe(scene.skinnedHair.material);
    expect(scene.sock.material).toBe(scene.sockMaterial);
    expect(scene.cloth.children).toHaveLength(0);
    expect(applier.outlineCount).toBe(0);
  });

  it("Toon converts every mesh (including garments) and keeps originals untouched", () => {
    const scene = renderRoot();
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(
      scene.root,
      resolveRenderSettings({ style: "toon", outline: { width: 0.5 } }),
      { width: 900, height: 1200 },
    );

    const clothToon = scene.cloth.material as unknown as MToonMaterial;
    expect(clothToon).not.toBe(scene.clothMaterial);
    expect(clothToon.isMToonMaterial).toBe(true);
    expect(clothToon.map).toBe(scene.map);
    expect(clothToon.normalMap).toBe(scene.normalMap);
    expect(clothToon.fragmentShader).toContain("BRDF_Lambert( material.shadeColor )");
    expect(clothToon.fragmentShader).not.toContain(
      "reflectedLight.indirectDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );",
    );
    // Original material is untouched.
    expect(scene.clothMaterial.map).toBe(scene.map);
    expect(scene.clothMaterial.normalMap).toBe(scene.normalMap);
    expect(scene.clothMaterial.name).toBe("dress");

    const lashToon = scene.lash.material as unknown as MToonMaterial;
    expect(lashToon.isMToonMaterial).toBe(true);
    expect(lashToon.transparent).toBe(true);
    expect(lashToon.opacity).toBeCloseTo(0.65, 6);
    expect(lashToon.depthWrite).toBe(false);

    // Hidden garment meshes (worn but hidden by hides) get the style too.
    expect((scene.sock.material as unknown as MToonMaterial).isMToonMaterial).toBe(true);
    expect(scene.garment.visible).toBe(false);

    // Outlines: cloth + hair + sock (hidden but styled) only; no face, eye,
    // transparent lash or alpha-cut bottom.
    expect(applier.outlineCount).toBe(3);
    expect(scene.cloth.children).toHaveLength(1);
    expect(scene.face.children).toHaveLength(0);
    expect(scene.eyeWhite.children).toHaveLength(0);
    expect(scene.lash.children).toHaveLength(0);
    expect(scene.alphaCut.children).toHaveLength(0);
    expect(scene.skinnedHair.children).toHaveLength(1);
    expect(scene.sock.children).toHaveLength(1);

    const outline = scene.cloth.children[0] as THREE.Mesh;
    expect(outline.userData.__vrmOutline).toBe(true);
    expect(outline.geometry).toBe(scene.cloth.geometry);
    expect((outline.material as THREE.Material).side).toBe(THREE.BackSide);
    expect((outline.material as THREE.MeshBasicMaterial).color.getHexString()).toBe("35322f");
    // Shared geometry: removing the outline must not dispose the mesh geometry.
    let geometryDisposed = false;
    scene.cloth.geometry.addEventListener("dispose", () => {
      geometryDisposed = true;
    });

    const skinnedOutline = scene.skinnedHair.children[0] as THREE.SkinnedMesh;
    expect(skinnedOutline.isSkinnedMesh).toBe(true);
    expect(skinnedOutline.geometry).toBe(scene.skinnedHair.geometry);
    expect(skinnedOutline.skeleton).toBe(scene.skinnedHair.skeleton);
    expect(skinnedOutline.bindMatrix.equals(scene.skinnedHair.bindMatrix)).toBe(true);
    expect(skinnedOutline.morphTargetInfluences).toBe(scene.skinnedHair.morphTargetInfluences);

    applier.dispose();
    expect(scene.cloth.children).toHaveLength(0);
    expect(scene.skinnedHair.children).toHaveLength(0);
    expect(geometryDisposed).toBe(false);
  });

  it("injects the constant-pixel outline shader and updates its resolution uniform", () => {
    const scene = renderRoot();
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(
      scene.root,
      resolveRenderSettings({ style: "toon", outline: { width: 0.5 } }),
      { width: 900, height: 1200 },
    );
    const outline = scene.cloth.children[0] as THREE.Mesh;
    const material = outline.material as THREE.MeshBasicMaterial;
    const shader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: THREE.ShaderLib.basic.vertexShader,
    };
    material.onBeforeCompile(
      shader as unknown as THREE.WebGLProgramParametersWithUniforms,
      undefined as never,
    );
    expect(shader.uniforms.uOutlineWidthPx?.value).toBeCloseTo(2.5, 6);
    const resolution = shader.uniforms.uOutlineResolution?.value as THREE.Vector2;
    expect(resolution.x).toBe(900);
    expect(resolution.y).toBe(1200);
    expect(shader.vertexShader).toContain("uOutlineWidthPx");
    expect(shader.vertexShader).toContain("uOutlineResolution");
    expect(shader.vertexShader).toContain("transformedNormal.xy");
    expect(shader.vertexShader).toContain("gl_Position.w");
    expect(shader.vertexShader).toContain("gl_Position.z += 0.0005 * gl_Position.w;");
    expect(shader.vertexShader).toContain("#if 1");
    expect(shader.vertexShader).not.toContain(
      "#if defined ( USE_ENVMAP ) || defined ( USE_SKINNING )",
    );

    applier.setResolution(1800, 2400);
    expect(resolution.x).toBe(1800);
    expect(resolution.y).toBe(2400);
    applier.dispose();
  });

  it("Toon without outline draws nothing; setRender toggles outlines without doubling them", () => {
    const scene = renderRoot();
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(scene.root, resolveRenderSettings({ style: "toon", outline: { width: 0 } }), {
      width: 900,
      height: 1200,
    });
    expect((scene.cloth.material as unknown as MToonMaterial).isMToonMaterial).toBe(true);
    expect(applier.outlineCount).toBe(0);
    expect(scene.cloth.children).toHaveLength(0);

    applier.apply(scene.root, resolveRenderSettings({ style: "toon", outline: { width: 0.5 } }), {
      width: 900,
      height: 1200,
    });
    expect(applier.outlineCount).toBe(3);
    const toonBefore = scene.cloth.material;
    applier.apply(scene.root, resolveRenderSettings({ style: "toon", outline: { width: 0.5 } }), {
      width: 900,
      height: 1200,
    });
    expect(applier.outlineCount).toBe(3);
    expect(scene.cloth.children).toHaveLength(1);
    expect(scene.cloth.material).not.toBe(toonBefore);
    applier.dispose();
  });

  it("switching back to Soft restores the exact original material and disposes the toon one", () => {
    const scene = renderRoot();
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(scene.root, resolveRenderSettings({ style: "toon" }), {
      width: 900,
      height: 1200,
    });
    const toonMaterial = scene.cloth.material as THREE.Material;
    const toonDispose = vi.spyOn(toonMaterial, "dispose");
    const outlineMaterials = scene.cloth.children.map(
      (child) => (child as THREE.Mesh).material as THREE.Material,
    );

    applier.apply(scene.root, resolveRenderSettings(null), { width: 900, height: 1200 });
    expect(scene.cloth.material).toBe(scene.clothMaterial);
    expect(scene.face.material).toBe(scene.faceMaterial);
    expect(scene.skinnedHair.material).toBe(scene.skinnedHair.material);
    expect(scene.sock.material).toBe(scene.sockMaterial);
    expect(toonDispose).toHaveBeenCalledTimes(1);
    expect(scene.cloth.children).toHaveLength(0);
    expect(scene.face.children).toHaveLength(0);
    expect(applier.outlineCount).toBe(0);
    for (const material of outlineMaterials) {
      expect(material.dispose).toBeTypeOf("function");
    }
    applier.dispose();
  });

  it("clones an original MToon material for Toon and builds the PBR material from its core properties on Soft", () => {
    const scene = renderRoot();
    const map = texture();
    const originalMToon = new MToonMaterial({
      name: "dress",
      map,
      shadeColorFactor: new THREE.Color(0.2, 0.1, 0.1),
      shadingToonyFactor: 0.5,
    });
    originalMToon.color = new THREE.Color(0.3, 0.5, 0.7);
    scene.cloth.material = originalMToon;
    (scene as { clothMaterial: THREE.Material }).clothMaterial = originalMToon;

    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(scene.root, resolveRenderSettings({ style: "toon" }), {
      width: 900,
      height: 1200,
    });
    expect(scene.cloth.material).not.toBe(originalMToon);
    expect((scene.cloth.material as MToonMaterial).isMToonMaterial).toBe(true);
    expect(originalMToon.shadingToonyFactor).toBe(0.5);
    expect(originalMToon.fragmentShader).toContain(
      "reflectedLight.indirectDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );",
    );
    expect((scene.cloth.material as MToonMaterial).fragmentShader).toContain(
      "BRDF_Lambert( material.shadeColor )",
    );

    // Soft on a file carrying MToon builds a MeshStandardMaterial from the
    // glTF core properties instead of showing the toon shader.
    applier.apply(scene.root, resolveRenderSettings(null), { width: 900, height: 1200 });
    const pbr = scene.cloth.material as THREE.MeshStandardMaterial;
    expect(pbr).not.toBe(originalMToon);
    expect(pbr.isMeshStandardMaterial).toBe(true);
    expect(pbr.map).toBe(map);
    expect(pbr.color.r).toBeCloseTo(0.3, 6);
    expect(pbr.color.g).toBeCloseTo(0.5, 6);
    expect(pbr.color.b).toBeCloseTo(0.7, 6);
    expect(pbr.roughness).toBe(1);
    expect(pbr.metalness).toBe(0);
    expect(originalMToon.fragmentShader).toContain(
      "reflectedLight.indirectDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );",
    );

    applier.dispose();
    expect(scene.cloth.material).toBe(originalMToon);
  });

  it("drops a removed mesh's toon material and outline when the root changes", () => {
    const scene = renderRoot();
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(scene.root, resolveRenderSettings({ style: "toon" }), {
      width: 900,
      height: 1200,
    });
    const nextRoot = new THREE.Group();
    const nextMaterial = new THREE.MeshStandardMaterial({ name: "bottom" });
    const nextMesh = makeMesh(nextMaterial, "bottom");
    nextRoot.add(nextMesh);
    applier.apply(nextRoot, resolveRenderSettings({ style: "toon" }), {
      width: 900,
      height: 1200,
    });
    expect(scene.cloth.material).toBe(scene.clothMaterial);
    expect(scene.cloth.children).toHaveLength(0);
    expect((nextMesh.material as unknown as MToonMaterial).isMToonMaterial).toBe(true);
    expect(nextMesh.children).toHaveLength(1);
    expect(applier.outlineCount).toBe(1);
    applier.dispose();
  });
});


describe("Toon outline colour mode and density (0.9.0)", () => {
  const Ctor = MToonMaterial as unknown as MToonMaterialConstructor;

  it("defaults to model colour derived from each part's colour, not a single fixed colour", () => {
    const root = new THREE.Group();
    const red = new THREE.MeshStandardMaterial({ name: "dress" });
    red.color = new THREE.Color(0.8, 0.1, 0.1);
    const blue = new THREE.MeshStandardMaterial({ name: "bottom" });
    blue.color = new THREE.Color(0.1, 0.1, 0.8);
    const redMesh = makeMesh(red, "red_top");
    const blueMesh = makeMesh(blue, "blue_bottom");
    root.add(redMesh, blueMesh);
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(root, resolveRenderSettings({ style: "toon" }), { width: 900, height: 1200 });
    expect(applier.outlineCount).toBe(2);
    const redOutline = (redMesh.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial;
    const blueOutline = (blueMesh.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial;
    expect(redOutline.color.r).toBeGreaterThan(redOutline.color.b);
    expect(blueOutline.color.b).toBeGreaterThan(blueOutline.color.r);
    expect(redOutline.color.getHexString()).not.toBe("1f1a2e");
    expect(blueOutline.color.getHexString()).not.toBe("1f1a2e");
    applier.dispose();
  });

  it("fixed colour uses outline.color and density sets the outline opacity", () => {
    const scene = renderRoot();
    const applier = new VrmRenderApplier(THREE, Ctor);
    applier.apply(
      scene.root,
      resolveRenderSettings({
        style: "toon",
        outline: { width: 0.5, color: "#112233", colorMode: "fixed", density: 0.5 },
      }),
      { width: 900, height: 1200 },
    );
    expect(applier.outlineCount).toBe(3);
    const outline = scene.cloth.children[0] as THREE.Mesh;
    const material = outline.material as THREE.MeshBasicMaterial;
    expect(material.color.getHexString()).toBe("112233");
    expect(material.opacity).toBeCloseTo(0.5, 6);
    expect(material.transparent).toBe(true);
    expect(material.depthWrite).toBe(false);

    applier.apply(
      scene.root,
      resolveRenderSettings({ style: "toon", outline: { width: 0.5, density: 0 } }),
      { width: 900, height: 1200 },
    );
    expect(applier.outlineCount).toBe(0);
    expect(scene.cloth.children).toHaveLength(0);
    applier.dispose();
  });
});
