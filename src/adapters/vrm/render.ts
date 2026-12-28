/**
 * VRM material style + outline application (0.9.0), kept out of the core and
 * reached only through `runtime.ts`.
 *
 * Soft (`pbr`): the loaded materials are untouched; any toon/Basic-derived
 * material is removed and the original material reference is restored on every
 * mesh. A model whose file carries `VRMC_materials_mtoon` loads as
 * `MToonMaterial`; Soft builds a physically based `MeshStandardMaterial` from
 * its glTF core properties (colour, maps, normal map, alpha, side) so the Soft
 * look remains the PBR look (0.9.0).
 *
 * Toon (`toon`): each loaded material is converted to `@pixiv/three-vrm`'s
 * `MToonMaterial` (constructable by hand in 3.7.0 and the same shader three-vrm
 * uses for natively MToon files), keeping its colour map, normal map,
 * transparency mode, side and opacity. The original material stays with the
 * mesh so switching back restores it byte for byte.
 *
 * Anime (`anime`, 0.9.0): the model's own `MToonMaterial`s are cloned as
 * authored (lit/shade textures, rim, outline) and the user's controls are
 * layered on top: the ten shadow types are measured half-Lambert ramps (a
 * smoothstep edge around a boundary and span), shadow density blends shaded to
 * lit, shadow reach multiplies the authored shift, an
 * optional colour override replaces the shade colour factor, rim multiplies
 * the authored rim colour, and outline density/colour mode/width act on the
 * native MToon outline material three-vrm generates. A model that carries no
 * toon material falls back to Toon and warns once per model.
 *
 * Material kinds are told apart from the material and node names. The names
 * were read from the two Draconia VRMs and their garment GLBs:
 *
 *   - face:  `KK cf_m_face_00`
 *   - skin:  `KK cf_m_body` (Body, body_cover_mune, body_cover_top)
 *   - hair:  `KK cf_m_hair_*` (Hair Outfit 00 MalfoyDraco)
 *   - eyes and brows: `KK cf_m_mayuge_00`, `cf_m_eyeline_*`,
 *     `cf_m_sirome_00`, `cf_m_hitomi_*`, `cf_m_noseline_00`
 *   - cloth: `KK cf_m_top_*`, `cf_m_bot_*`, `cf_m_bra_*`, `cf_m_shorts_*`,
 *     `cf_m_socks_*`, `cf_m_shoes_*`, `KK acs_m_schandbag *`
 *   - other: `cf_m_tooth`, `cf_m_tang` (mouth/tongue)
 *
 * Eyes (eyelines, eye whites, iris, brows, nose line) are always lit with no
 * outline and no rim in the toon styles; the face has no outline.
 *
 * `THREE` and the `MToonMaterial` constructor are injected by `runtime.ts`, so
 * this module has only a type import from three and stays lazy.
 */

import type * as THREE from "three";
import {
  RENDER_SHADOW_TYPE_RULES,
  type ResolvedRenderSettings,
} from "../../render.js";
import {
  VrmOutlineManager,
  VRM_OUTLINE_FLAG,
  createHullMesh,
  outlinePixelWidth,
} from "./outline.js";

/** Material kinds of VRM meshes. */
export type VrmMaterialKind = "skin" | "face" | "hair" | "eyes" | "cloth" | "other";

/** Per-kind outline/shading rules. */
export interface VrmMaterialKindRule {
  kind: VrmMaterialKind;
  /** Draw the inverted-hull outline for this kind (opaque meshes only). */
  outline: boolean;
  /** Multiplier on `shading.depth` (thin alpha-cut parts get a lighter shadow). */
  shadeScale: number;
  /** Multiplier on `shading.rim`. */
  rimScale: number;
}

export const VRM_MATERIAL_RULES: Readonly<Record<VrmMaterialKind, VrmMaterialKindRule>> = {
  skin: { kind: "skin", outline: true, shadeScale: 0.85, rimScale: 0.7 },
  face: { kind: "face", outline: false, shadeScale: 0.8, rimScale: 0.7 },
  hair: { kind: "hair", outline: true, shadeScale: 0.9, rimScale: 1.0 },
  eyes: { kind: "eyes", outline: false, shadeScale: 0.25, rimScale: 0.0 },
  cloth: { kind: "cloth", outline: true, shadeScale: 1.0, rimScale: 0.8 },
  other: { kind: "other", outline: false, shadeScale: 0.4, rimScale: 0.3 },
};

/** Scale used to derive a Toon outline colour from a part's colour. */
export const TOON_OUTLINE_DERIVE_SCALE = 0.04;

function lower(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}

function includesAny(text: string, tokens: readonly string[]): boolean {
  if (text === "") return false;
  for (const token of tokens) {
    if (text.includes(token)) return true;
  }
  return false;
}

const EYE_TOKENS = [
  "mayuge",
  "eyeline",
  "eyelash",
  "lash",
  "sirome",
  "hitomi",
  "eye",
  "brow",
  "noseline",
] as const;

const CLOTH_TOKENS = [
  "cf_m_top",
  "cf_m_bot",
  "cf_m_bra",
  "cf_m_shorts",
  "cf_m_socks",
  "cf_m_shoes",
  "acs_m_",
  "top_deco",
  "top_inner",
  "top_d",
  "heteacher",
  "panties",
  "shorts",
  "socks",
  "shoes",
  "cloth",
  "dress",
  "shirt",
  "jacket",
  "skirt",
  "glove",
  "earring",
  "garment",
  "outfit_",
] as const;

/**
 * Classify one material by its material name and node name (the Anime card
 * naming rules observed in the Draconia VRMs and garment GLBs).
 */
export function classifyVrmMaterial(
  materialName?: string | null,
  nodeName?: string | null,
): VrmMaterialKind {
  const mat = lower(materialName);
  const node = lower(nodeName);

  if (mat.includes("cf_m_face") || mat.includes("face")) return "face";
  if (mat.includes("cf_m_body") || mat.includes("skin") || mat.includes("cf_m_bnip")) {
    return "skin";
  }
  if (mat.includes("hair")) return "hair";
  if (includesAny(mat, EYE_TOKENS)) return "eyes";
  if (includesAny(mat, CLOTH_TOKENS)) return "cloth";
  if (includesAny(mat, ["tooth", "tang", "tongue", "mouth"])) return "other";

  if (node.includes("hair")) return "hair";
  if (includesAny(node, EYE_TOKENS)) return "eyes";
  if (includesAny(node, CLOTH_TOKENS)) return "cloth";
  if (node.includes("face")) return "face";
  if (
    mat.includes("body") ||
    node === "body" ||
    node.startsWith("body_") ||
    node.startsWith("bodyroot") ||
    node.includes("body_cover")
  ) {
    return "skin";
  }
  return "other";
}

export type MToonMaterialConstructor = new (
  parameters?: Record<string, unknown>,
) => THREE.Material & Record<string, unknown>;

interface SourceMaterial {
  name?: string;
  visible?: boolean;
  color?: THREE.Color;
  map?: THREE.Texture | null;
  normalMap?: THREE.Texture | null;
  normalScale?: THREE.Vector2;
  emissive?: THREE.Color;
  emissiveIntensity?: number;
  emissiveMap?: THREE.Texture | null;
  transparent?: boolean;
  opacity?: number;
  alphaTest?: number;
  depthWrite?: boolean;
  depthTest?: boolean;
  side?: THREE.Side;
  blending?: THREE.Blending;
  vertexColors?: boolean;
  isMToonMaterial?: boolean;
  isOutline?: boolean;
  clone?: () => THREE.Material;
  shadeMultiplyTexture?: THREE.Texture | null;
  shadeColorFactor?: THREE.Color;
  shadingToonyFactor?: number;
  shadingShiftFactor?: number;
  parametricRimColorFactor?: THREE.Color;
  rimLightingMixFactor?: number;
  parametricRimFresnelPowerFactor?: number;
  parametricRimLiftFactor?: number;
  outlineWidthMode?: string;
  outlineWidthFactor?: number;
  outlineColorFactor?: THREE.Color;
  outlineLightingMixFactor?: number;
  uniforms?: Record<string, { value: unknown }>;
  fragmentShader?: string;
  needsUpdate?: boolean;
}

interface MToonMaterialLike extends SourceMaterial {
  shadeColorFactor?: THREE.Color;
  shadeMultiplyTexture?: THREE.Texture | null;
  shadingToonyFactor?: number;
  shadingShiftFactor?: number;
  giEqualizationFactor?: number;
  parametricRimColorFactor?: THREE.Color;
  rimLightingMixFactor?: number;
  parametricRimFresnelPowerFactor?: number;
  parametricRimLiftFactor?: number;
  outlineWidthMode?: string;
  outlineWidthFactor?: number;
  outlineColorFactor?: THREE.Color;
  outlineLightingMixFactor?: number;
}

function colorClone(value: unknown, THREE: typeof import("three")): THREE.Color | null {
  const source = value as { clone?: () => THREE.Color } | null | undefined;
  if (source && typeof source.clone === "function") {
    try {
      return source.clone();
    } catch {
      // fall through
    }
  }
  return typeof THREE.Color === "function" ? new THREE.Color(0xffffff) : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * `shading.softness` 0 (crisp) .. 1 (smooth) mapped to MToon's toony factor.
 * The exponent keeps the default 0.3 edge distinct while 1 stays fully smooth
 * and 0 approaches MToon's crispest legal factor (0.985, not 1.0: MToon's
 * linearstep divides by `1 - factor`).
 */
export function toonToonyFactor(softness: number): number {
  const soft = Math.min(1, Math.max(0, Number.isFinite(softness) ? softness : 0));
  // Cubic keeps the default 0.3 edge crisp with a slight soft edge, while 1
  // reaches MToon's full smooth gradient and 0 stays near 0.985 (not 1.0:
  // MToon's linearstep divides by `1 - factor`).
  return (1 - Math.pow(soft, 3)) * 0.985;
}

/**
 * MToon's `RE_IndirectDiffuse_MToon` uses the always-lit diffuse colour for
 * ambient, which washes out cel bands under the stage's 1.6 ambient light.
 * Route the ambient through the shade colour as well, so `shading.depth` and
 * `shading.tint` shape the whole shadow side; depth 0 makes shade == diffuse
 * and is identical to the stock material.
 */
const MTOON_AMBIENT_LIT =
  "reflectedLight.indirectDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );";
const MTOON_AMBIENT_SHADE =
  "reflectedLight.indirectDiffuse += irradiance * BRDF_Lambert( material.shadeColor );";
const MTOON_DIRECT_MIX = "mix( material.shadeColor, material.diffuseColor, shading )";
const MTOON_SHADE_UNIFORM_DECL = "uniform vec3 shadeColorFactor;";
const MTOON_DENSITY_UNIFORM_DECL =
  "uniform vec3 shadeColorFactor;\nuniform float uShadingDensity;\nuniform float uShadowBoundary;\nuniform float uShadowSpan;";
const MTOON_SHADING_LINEARSTEP =
  "shading = linearstep( -1.0 + shadingToonyFactor, 1.0 - shadingToonyFactor, shading );";
const MTOON_SHADING_SMOOTHSTEP =
  "float vrmShadowU = shading * 0.5 + 0.5;\n  shading = smoothstep( uShadowBoundary - 0.5 * uShadowSpan, uShadowBoundary + 0.5 * uShadowSpan, vrmShadowU );";

function patchMToonAmbient(material: THREE.Material): void {
  const shader = material as unknown as {
    fragmentShader?: unknown;
    needsUpdate?: boolean;
  };
  if (typeof shader.fragmentShader !== "string") return;
  if (!shader.fragmentShader.includes(MTOON_AMBIENT_LIT)) return;
  shader.fragmentShader = shader.fragmentShader
    .split(MTOON_AMBIENT_LIT)
    .join(MTOON_AMBIENT_SHADE);
  material.needsUpdate = true;
}

/**
 * Anime density, ambient and measured shadow-edge patch: adds
 * `uShadingDensity` (1 = authored shade, 0 = no shadow), `uShadowBoundary`
 * and `uShadowSpan` (the measured ramp's smoothstep edge in half-Lambert u,
 * 0 shade to 1 lit), so density 0 is exactly the lit material and density 1
 * mixes the authored shade with the measured edge. The original loaded
 * material is never mutated; the patch is applied only to the clone.
 */
function patchAnimeMToon(
  material: MToonMaterialLike,
  density: number,
  boundary: number,
  span: number,
): void {
  if (typeof material.fragmentShader !== "string") return;
  let shader = material.fragmentShader;
  if (!shader.includes("uniform float uShadowSpan;")) {
    if (!shader.includes(MTOON_SHADE_UNIFORM_DECL)) return;
    shader = shader.replace(MTOON_SHADE_UNIFORM_DECL, MTOON_DENSITY_UNIFORM_DECL);
  }
  if (shader.includes(MTOON_AMBIENT_LIT)) {
    shader = shader.replace(
      MTOON_AMBIENT_LIT,
      "vec3 vrmAnimeAmbient = mix( material.diffuseColor, material.shadeColor, uShadingDensity );\n  reflectedLight.indirectDiffuse += irradiance * BRDF_Lambert( vrmAnimeAmbient );",
    );
  }
  if (shader.includes(MTOON_DIRECT_MIX)) {
    shader = shader.replace(
      MTOON_DIRECT_MIX,
      // Density 1 keeps the authored direct shading (and its cast-shadow
      // factor); density 0 is exactly lit. The inner endpoints were swapped
      // in 0.9.0, which cancelled the direct shade and hid cast shadows.
      "mix( mix( material.diffuseColor, material.shadeColor, uShadingDensity ), material.diffuseColor, shading )",
    );
  }
  if (shader.includes(MTOON_SHADING_LINEARSTEP)) {
    shader = shader.replace(MTOON_SHADING_LINEARSTEP, MTOON_SHADING_SMOOTHSTEP);
  }
  material.fragmentShader = shader;
  if (material.uniforms && typeof material.uniforms === "object") {
    material.uniforms.uShadingDensity = { value: density };
    material.uniforms.uShadowBoundary = { value: boundary };
    material.uniforms.uShadowSpan = { value: span };
  }
  material.needsUpdate = true;
}

/**
 * The MToon parameters for one original material (Toon style). Pure (no GL, no
 * mutation of `original`): the returned object can be passed to
 * `new MToonMaterial(...)`.
 */
export function buildToonParameters(
  original: SourceMaterial,
  kind: VrmMaterialKind,
  settings: ResolvedRenderSettings,
  THREE: typeof import("three"),
): Record<string, unknown> {
  const rule = VRM_MATERIAL_RULES[kind];
  const alwaysLit = kind === "eyes";
  const baseColor =
    original.color && typeof original.color.clone === "function"
      ? original.color.clone()
      : new THREE.Color(0xffffff);
  const tintColor = settings.shading.colorOverride ?? settings.shading.tint;
  const tint =
    typeof THREE.Color === "function" ? new THREE.Color(tintColor) : baseColor.clone();
  const depth = Math.min(1, Math.max(0, settings.shading.depth * rule.shadeScale));
  // Eyes are always lit: shade == diffuse. For the other kinds depth 0 is
  // exactly no shadow (shade == diffuse), depth 1 is the full dark tinted
  // shadow: tint multiplied with a 0.55 darkening; intermediate depths lerp
  // the tint in and scale the darkening linearly.
  const shadeColor = alwaysLit
    ? baseColor.clone()
    : typeof THREE.Color === "function"
      ? new THREE.Color(0xffffff)
          .lerp(tint, depth)
          .multiplyScalar(1 - 0.55 * depth)
          .multiply(baseColor)
      : baseColor.clone();
  const rimStrength = alwaysLit
    ? 0
    : Math.min(1, Math.max(0, settings.shading.rim * rule.rimScale));
  const rimColor =
    typeof THREE.Color === "function"
      ? new THREE.Color(settings.light.color).multiplyScalar(rimStrength * 0.35)
      : undefined;
  const map = original.map ?? null;
  return {
    name: typeof original.name === "string" ? original.name : "",
    color: baseColor,
    map,
    normalMap: original.normalMap ?? null,
    normalScale:
      original.normalScale && typeof original.normalScale.clone === "function"
        ? original.normalScale.clone()
        : new THREE.Vector2(1, 1),
    emissive:
      original.emissive && typeof original.emissive.clone === "function"
        ? original.emissive.clone()
        : new THREE.Color(0x000000),
    emissiveIntensity:
      typeof original.emissiveIntensity === "number" ? original.emissiveIntensity : 1,
    emissiveMap: original.emissiveMap ?? null,
    shadeColorFactor: shadeColor,
    shadeMultiplyTexture: map,
    shadingShiftFactor: -0.35,
    shadingToonyFactor: toonToonyFactor(settings.shading.softness),
    giEqualizationFactor: 0.9,
    parametricRimColorFactor: rimColor,
    rimLightingMixFactor: 0,
    parametricRimFresnelPowerFactor: 4,
    parametricRimLiftFactor: 0,
    outlineWidthMode: "none",
    transparent: original.transparent === true,
    opacity: typeof original.opacity === "number" ? original.opacity : 1,
    alphaTest: typeof original.alphaTest === "number" ? original.alphaTest : 0,
    depthWrite: original.depthWrite !== false,
    depthTest: original.depthTest !== false,
    side: original.side ?? THREE.FrontSide,
    blending: original.blending ?? THREE.NormalBlending,
    vertexColors: original.vertexColors === true,
    ignoreVertexColor: original.vertexColors !== true,
    fog: false,
  };
}

/**
 * The glTF-core PBR parameters for an MToon material (Soft style on a file
 * that carries `VRMC_materials_mtoon`, 0.9.0). Pure: no mutation of original.
 */
export function buildPbrParameters(
  original: SourceMaterial,
  THREE: typeof import("three"),
): Record<string, unknown> {
  return {
    name: typeof original.name === "string" ? original.name : "",
    color:
      original.color && typeof original.color.clone === "function"
        ? original.color.clone()
        : new THREE.Color(0xffffff),
    map: original.map ?? null,
    normalMap: original.normalMap ?? null,
    normalScale:
      original.normalScale && typeof original.normalScale.clone === "function"
        ? original.normalScale.clone()
        : new THREE.Vector2(1, 1),
    emissive:
      original.emissive && typeof original.emissive.clone === "function"
        ? original.emissive.clone()
        : new THREE.Color(0x000000),
    emissiveIntensity:
      typeof original.emissiveIntensity === "number" ? original.emissiveIntensity : 1,
    emissiveMap: original.emissiveMap ?? null,
    roughness: 1,
    metalness: 0,
    transparent: original.transparent === true,
    opacity: typeof original.opacity === "number" ? original.opacity : 1,
    alphaTest: typeof original.alphaTest === "number" ? original.alphaTest : 0,
    depthWrite: original.depthWrite !== false,
    depthTest: original.depthTest !== false,
    side: original.side ?? THREE.FrontSide,
    blending: original.blending ?? THREE.NormalBlending,
    vertexColors: original.vertexColors === true,
    fog: false,
  };
}

function copyParamsOnto(
  target: MToonMaterialLike,
  original: SourceMaterial,
  kind: VrmMaterialKind,
  settings: ResolvedRenderSettings,
  THREE: typeof import("three"),
): void {
  const params = buildToonParameters(original, kind, settings, THREE);
  const assign = <K extends keyof MToonMaterialLike>(key: K, value: MToonMaterialLike[K]): void => {
    try {
      target[key] = value;
    } catch {
      // a readonly stub: skip
    }
  };
  assign("shadeColorFactor", params.shadeColorFactor as THREE.Color);
  assign("shadeMultiplyTexture", params.shadeMultiplyTexture as THREE.Texture | null);
  assign("shadingShiftFactor", params.shadingShiftFactor as number);
  assign("shadingToonyFactor", params.shadingToonyFactor as number);
  assign("giEqualizationFactor", params.giEqualizationFactor as number);
  assign("parametricRimColorFactor", params.parametricRimColorFactor as THREE.Color);
  assign("rimLightingMixFactor", params.rimLightingMixFactor as number);
  assign("parametricRimFresnelPowerFactor", params.parametricRimFresnelPowerFactor as number);
  assign("parametricRimLiftFactor", params.parametricRimLiftFactor as number);
  assign("outlineWidthMode", "none");
  target.needsUpdate = true;
}

export interface VrmRenderResolution {
  width: number;
  height: number;
}

interface MeshEntry {
  original: THREE.Material | THREE.Material[];
  derived: THREE.Material | THREE.Material[] | null;
  /** Original shadow flags, restored when the mesh leaves the applier. */
  originalCastShadow: boolean;
  originalReceiveShadow: boolean;
  /** Anime native MToon outline (a child mesh, never casts nor receives). */
  outlineMesh: THREE.Mesh | null;
  outlineMaterial: THREE.Material | null;
}

export interface VrmRenderApplierOptions {
  /** Warning sink (Anime fallback). Defaults to console.warn. */
  warn?: (message: string) => void;
}

function isMaterialArray(value: unknown): value is THREE.Material[] {
  return Array.isArray(value);
}

function isOutlineMaterial(material: unknown): boolean {
  const source = material as SourceMaterial | null | undefined;
  if (!source) return false;
  if (source.isOutline === true) return true;
  return typeof source.name === "string" && source.name.endsWith(" (Outline)");
}

interface MToonPair {
  surface: SourceMaterial;
  outline: SourceMaterial | null;
  array: boolean;
}

/**
 * Identify the surface/outline pair three-vrm's MToon loader creates when a
 * material has an outline. A mesh with a single material is a surface only.
 */
function splitMToonPair(original: THREE.Material | THREE.Material[]): MToonPair | null {
  if (!isMaterialArray(original)) {
    return { surface: original as unknown as SourceMaterial, outline: null, array: false };
  }
  if (original.length === 0) return null;
  const outlineIndex = original.findIndex((material) => isOutlineMaterial(material));
  if (outlineIndex >= 0) {
    const surfaceIndex = original.findIndex((_, index) => index !== outlineIndex);
    if (surfaceIndex >= 0) {
      return {
        surface: original[surfaceIndex] as unknown as SourceMaterial,
        outline: original[outlineIndex] as unknown as SourceMaterial,
        array: true,
      };
    }
  }
  return null;
}

function materialHasMToon(material: THREE.Material | THREE.Material[]): boolean {
  const list = isMaterialArray(material) ? material : [material];
  return list.some((item) => (item as SourceMaterial | null)?.isMToonMaterial === true);
}

function derivedOutlineColorHex(
  material: SourceMaterial | undefined,
  THREE: typeof import("three"),
): string | undefined {
  const partColor = material?.color;
  if (!partColor || typeof partColor.clone !== "function" || typeof THREE.Color !== "function") {
    return undefined;
  }
  try {
    const color = new THREE.Color(partColor).multiplyScalar(TOON_OUTLINE_DERIVE_SCALE);
    return `#${color.getHexString()}`;
  } catch {
    return undefined;
  }
}

/** Apply Soft/Toon/Anime materials and the outline to a live VRM root. */
export class VrmRenderApplier {
  private readonly three: typeof import("three");
  private readonly mtoonCtor: MToonMaterialConstructor | null;
  private readonly outline: VrmOutlineManager;
  private readonly warn: (message: string) => void;
  private readonly warnedRoots = new WeakSet<object>();
  private readonly entries = new Map<THREE.Mesh, MeshEntry>();
  private root: THREE.Object3D | null = null;

  constructor(
    three: typeof import("three"),
    mtoonCtor: MToonMaterialConstructor | null,
    options: VrmRenderApplierOptions = {},
  ) {
    this.three = three;
    this.mtoonCtor = mtoonCtor;
    this.outline = new VrmOutlineManager(three);
    const warn = options.warn;
    this.warn =
      typeof warn === "function"
        ? warn
        : (message: string) => {
            const consoleLike = (globalThis as { console?: Console }).console;
            if (consoleLike && typeof consoleLike.warn === "function") {
              consoleLike.warn(message);
            }
          };
  }

  /** Current number of attached outline meshes (diagnostics/tests). */
  get outlineCount(): number {
    return this.outline.count;
  }

  setResolution(width: number, height: number): void {
    this.outline.setResolution(width, height);
  }

  /**
   * Apply resolved settings to `root`. Soft restores originals (or builds PBR
   * from MToon core properties); Toon converts every mesh (garments included
   * when attached under the root) and adds stage outlines; Anime uses the
   * file's MToon materials as authored and falls back to Toon if none exist.
   */
  apply(
    root: THREE.Object3D | null,
    settings: ResolvedRenderSettings,
    resolution: VrmRenderResolution,
  ): void {
    this.outline.setResolution(resolution.width, resolution.height);
    if (this.root !== root) {
      this.restoreAll();
      this.root = root;
    }
    if (!root) {
      this.outline.clear();
      return;
    }
    const meshes = this.collectMeshes(root);
    const meshSet = new Set(meshes);
    for (const [mesh, entry] of [...this.entries]) {
      if (!meshSet.has(mesh)) {
        this.restoreEntry(mesh, entry);
        this.entries.delete(mesh);
      }
    }
    for (const mesh of meshes) {
      if (!this.entries.has(mesh)) {
        this.entries.set(mesh, {
          original: mesh.material,
          derived: null,
          originalCastShadow: mesh.castShadow === true,
          originalReceiveShadow: mesh.receiveShadow === true,
          outlineMesh: null,
          outlineMaterial: null,
        });
      }
      // Cast shadows: hair, skin/body, face/garments and other surfaces cast;
      // eyes (thin alpha layers) do not. Every surface mesh receives, face
      // included. The outline meshes stay cast/receive false.
      const kind = this.meshKind(mesh);
      try {
        mesh.castShadow = kind !== "eyes";
        mesh.receiveShadow = true;
      } catch {
        // a stub mesh: nothing to flag
      }
    }

    if (settings.style === "pbr") {
      this.outline.clear();
      for (const mesh of meshes) {
        const entry = this.entries.get(mesh)!;
        this.clearEntryOutline(entry);
        const next = this.derivePbr(entry.original);
        this.assignDerived(mesh, entry, next);
      }
      return;
    }

    let effectiveStyle: "toon" | "anime" = settings.style;
    if (settings.style === "anime") {
      const hasMToon = meshes.some((mesh) => {
        const entry = this.entries.get(mesh);
        return entry ? materialHasMToon(entry.original) : false;
      });
      if (!hasMToon) {
        effectiveStyle = "toon";
        if (!this.warnedRoots.has(root)) {
          this.warnedRoots.add(root);
          this.warn(
            "vrm: Anime style needs toon materials in the model; falling back to Toon",
          );
        }
      }
    }

    for (const mesh of meshes) {
      const entry = this.entries.get(mesh)!;
      this.clearEntryOutline(entry);
      if (effectiveStyle === "anime") {
        const anime = this.deriveAnime(entry.original, mesh.name, settings);
        this.assignDerived(mesh, entry, anime.surface);
        if (anime.outline) this.attachEntryOutline(mesh, entry, anime.outline);
      } else {
        const next = this.deriveToon(entry.original, mesh.name, settings);
        this.assignDerived(mesh, entry, next);
      }
    }

    const pixelWidth = outlinePixelWidth(settings.outline.width);
    if (effectiveStyle === "toon" && pixelWidth > 0 && settings.outline.density > 0) {
      this.outline.apply(
        root,
        {
          color: settings.outline.color,
          pixelWidth,
          density: settings.outline.density,
          colorFor:
            settings.outline.colorMode === "model"
              ? (mesh) => {
                  const material = mesh.material;
                  if (isMaterialArray(material)) return undefined;
                  return derivedOutlineColorHex(
                    material as unknown as SourceMaterial,
                    this.three,
                  );
                }
              : undefined,
        },
        (mesh) => this.isOutlineEligible(mesh),
      );
    } else {
      this.outline.clear();
    }
  }

  /** Restore every mesh's original material and remove all outlines. */
  clear(): void {
    this.restoreAll();
    this.outline.clear();
    this.root = null;
  }

  dispose(): void {
    this.clear();
    this.outline.dispose();
  }

  private collectMeshes(root: THREE.Object3D): THREE.Mesh[] {
    const meshes: THREE.Mesh[] = [];
    root.traverse?.((object: THREE.Object3D) => {
      const candidate = object as THREE.Mesh & { userData?: Record<string, unknown> };
      if (candidate.userData?.[VRM_OUTLINE_FLAG] === true) return;
      if (candidate.isMesh === true) meshes.push(candidate);
    });
    return meshes;
  }

  private isOutlineEligible(mesh: THREE.Mesh): boolean {
    const material = mesh.material;
    if (!material || isMaterialArray(material)) return false;
    const source = material as SourceMaterial;
    if (source.transparent === true) return false;
    if (typeof source.opacity === "number" && source.opacity < 1) return false;
    if (typeof source.alphaTest === "number" && source.alphaTest > 0) return false;
    const kind = classifyVrmMaterial(source.name, mesh.name);
    return VRM_MATERIAL_RULES[kind].outline;
  }

  private meshKind(mesh: THREE.Mesh): VrmMaterialKind {
    const entry = this.entries.get(mesh);
    const material = entry ? entry.original : mesh.material;
    const list = isMaterialArray(material) ? material : [material];
    const surface = list.find((item) => !isOutlineMaterial(item)) ?? list[0];
    return classifyVrmMaterial((surface as SourceMaterial | undefined)?.name, mesh.name);
  }

  private clearEntryOutline(entry: MeshEntry): void {
    const outlineMesh = entry.outlineMesh;
    if (outlineMesh) {
      try {
        outlineMesh.parent?.remove(outlineMesh);
      } catch {
        // teardown must never throw
      }
    }
    if (entry.outlineMaterial && entry.outlineMaterial !== entry.original) {
      this.disposeMaterial(entry.outlineMaterial);
    }
    entry.outlineMesh = null;
    entry.outlineMaterial = null;
  }

  private attachEntryOutline(
    mesh: THREE.Mesh,
    entry: MeshEntry,
    material: THREE.Material,
  ): void {
    const overlay = createHullMesh(this.three, mesh, material);
    if (!overlay) {
      this.disposeMaterial(material);
      return;
    }
    try {
      mesh.add(overlay);
    } catch {
      this.disposeMaterial(material);
      return;
    }
    entry.outlineMesh = overlay;
    entry.outlineMaterial = material;
  }

  private assignDerived(
    mesh: THREE.Mesh,
    entry: MeshEntry,
    next: THREE.Material | THREE.Material[] | null,
  ): void {
    const resolved = next ?? entry.original;
    if (entry.derived && entry.derived !== entry.original && entry.derived !== resolved) {
      this.disposeMaterial(entry.derived);
    }
    if (resolved === entry.original) {
      entry.derived = null;
    } else {
      entry.derived = resolved;
    }
    try {
      mesh.material = resolved;
    } catch {
      // a stub mesh: nothing to assign
    }
  }

  private derivePbr(
    original: THREE.Material | THREE.Material[],
  ): THREE.Material | THREE.Material[] {
    const pair = splitMToonPair(original);
    if (pair) {
      const surface = pair.surface;
      if (surface.isMToonMaterial === true) {
        const material = this.makePbr(surface);
        return material ?? original;
      }
      if (pair.array) return original;
    }
    if (isMaterialArray(original)) {
      let changed = false;
      const mapped = original.map((material) => {
        const source = material as unknown as SourceMaterial;
        if (source.isMToonMaterial === true) {
          const pbr = this.makePbr(source);
          if (pbr) {
            changed = true;
            return pbr;
          }
        }
        return material;
      });
      return changed ? mapped : original;
    }
    const source = original as unknown as SourceMaterial;
    if (source.isMToonMaterial === true) {
      const material = this.makePbr(source);
      return material ?? original;
    }
    return original;
  }

  private makePbr(source: SourceMaterial): THREE.Material | null {
    const Ctor = this.three.MeshStandardMaterial;
    if (typeof Ctor !== "function") return null;
    const params = buildPbrParameters(source, this.three);
    return new Ctor(params as never) as THREE.Material;
  }

  private deriveToon(
    original: THREE.Material | THREE.Material[],
    nodeName: string | undefined,
    settings: ResolvedRenderSettings,
  ): THREE.Material | THREE.Material[] | null {
    const pair = splitMToonPair(original);
    if (pair && pair.array) {
      // A three-vrm MToon surface+outline pair: Toon owns the outline, so only
      // the surface is converted and the file's native outline is ignored.
      return this.convertOne(pair.surface as unknown as THREE.Material, nodeName, settings);
    }
    if (isMaterialArray(original)) {
      return original.map((material) => this.convertOne(material, nodeName, settings));
    }
    return this.convertOne(original, nodeName, settings);
  }

  private deriveAnime(
    original: THREE.Material | THREE.Material[],
    nodeName: string | undefined,
    settings: ResolvedRenderSettings,
  ): { surface: THREE.Material | THREE.Material[]; outline: THREE.Material | null } {
    const list = isMaterialArray(original) ? original : [original];
    const hasMToonSurface = list.some(
      (item) =>
        !isOutlineMaterial(item) &&
        (item as unknown as SourceMaterial).isMToonMaterial === true,
    );
    if (!isMaterialArray(original) && !isOutlineMaterial(original)) {
      const source = original as unknown as SourceMaterial;
      return {
        surface:
          source.isMToonMaterial === true
            ? this.convertMToonAnime(source, nodeName, settings)
            : this.convertOne(original, nodeName, settings),
        outline: null,
      };
    }
    const surfaces: THREE.Material[] = [];
    let outlineSource: SourceMaterial | null = null;
    let surfaceName: string | undefined;
    for (const item of list) {
      const source = item as unknown as SourceMaterial;
      if (isOutlineMaterial(item)) {
        if (outlineSource === null) outlineSource = source;
        continue;
      }
      if (surfaceName === undefined && typeof source.name === "string") {
        surfaceName = source.name;
      }
      surfaces.push(
        source.isMToonMaterial === true
          ? (this.convertMToonAnime(source, nodeName, settings) as unknown as THREE.Material)
          : this.convertOne(item, nodeName, settings),
      );
    }
    if (surfaces.length === 0) {
      const first = list[0]!;
      return { surface: this.convertOne(first, nodeName, settings), outline: null };
    }
    let outline: THREE.Material | null = null;
    if (hasMToonSurface && outlineSource && typeof outlineSource.clone === "function") {
      const outlineClone = outlineSource.clone() as unknown as MToonMaterialLike;
      this.applyAnimeOutline(
        outlineClone,
        outlineSource,
        surfaceName,
        nodeName,
        settings,
      );
      outline = outlineClone as unknown as THREE.Material;
    }
    return {
      surface: surfaces.length === 1 ? surfaces[0]! : (surfaces as THREE.Material[]),
      outline,
    };
  }

  private convertOne(
    original: THREE.Material,
    nodeName: string | undefined,
    settings: ResolvedRenderSettings,
  ): THREE.Material {
    const source = original as unknown as SourceMaterial;
    const kind = classifyVrmMaterial(source.name, nodeName);
    if (source.isMToonMaterial === true && typeof source.clone === "function") {
      const cloned = source.clone() as unknown as MToonMaterialLike;
      copyParamsOnto(cloned, source, kind, settings, this.three);
      const material = cloned as unknown as THREE.Material;
      patchMToonAmbient(material);
      return material;
    }
    if (!this.mtoonCtor) return original;
    const params = buildToonParameters(source, kind, settings, this.three);
    const material = new this.mtoonCtor(params) as THREE.Material;
    patchMToonAmbient(material);
    return material;
  }

  private convertMToonAnime(
    original: SourceMaterial,
    nodeName: string | undefined,
    settings: ResolvedRenderSettings,
  ): THREE.Material {
    if (typeof original.clone !== "function") return original as unknown as THREE.Material;
    const cloned = original.clone() as unknown as MToonMaterialLike;
    const kind = classifyVrmMaterial(original.name, nodeName);
    const rule = RENDER_SHADOW_TYPE_RULES[settings.shading.type];

    // Shadow type / reach / colour override (Anime controls). The type sets
    // the measured boundary and smoothstep span for every material; the
    // material's authored shift and reach still shift its boundary (0.5 u per
    // MToon shift unit). `boundary` keeps the 15-2 approximation and halves
    // the shift.
    const authoredShift =
      typeof original.shadingShiftFactor === "number" &&
      Number.isFinite(original.shadingShiftFactor)
        ? original.shadingShiftFactor
        : typeof cloned.shadingShiftFactor === "number" &&
            Number.isFinite(cloned.shadingShiftFactor)
          ? cloned.shadingShiftFactor
          : 0;
    const reach =
      typeof settings.shading.reach === "number" && Number.isFinite(settings.shading.reach)
        ? settings.shading.reach
        : 1;
    cloned.shadingShiftFactor = authoredShift * reach * (rule.reachScale ?? 1);

    if (kind === "eyes") {
      // Eyes are always lit, no rim, no outline: shade colour equals the lit
      // colour over the same map.
      const lit = colorClone(cloned.color ?? original.color, this.three);
      cloned.shadeColorFactor = lit ?? undefined;
      cloned.shadeMultiplyTexture =
        cloned.map ?? original.map ?? cloned.shadeMultiplyTexture ?? null;
      cloned.parametricRimColorFactor =
        typeof this.three.Color === "function"
          ? new this.three.Color(0, 0, 0)
          : undefined;
      cloned.needsUpdate = true;
      return cloned as unknown as THREE.Material;
    }

    if (typeof settings.shading.colorOverride === "string") {
      if (typeof this.three.Color === "function") {
        cloned.shadeColorFactor = new this.three.Color(settings.shading.colorOverride);
      }
    }

    const rimScale = clamp01(settings.shading.rim);
    const baseRim = original.parametricRimColorFactor;
    if (baseRim && typeof baseRim.clone === "function") {
      cloned.parametricRimColorFactor = baseRim.clone().multiplyScalar(rimScale);
    } else if (typeof this.three.Color === "function") {
      cloned.parametricRimColorFactor = new this.three.Color(0, 0, 0);
    }

    const effectiveDensity = rule.noShadow ? 0 : clamp01(settings.shading.density);
    patchAnimeMToon(cloned, effectiveDensity, rule.boundary, rule.span);
    cloned.needsUpdate = true;
    return cloned as unknown as THREE.Material;
  }

  private applyAnimeOutline(
    outlineClone: MToonMaterialLike,
    outlineSource: SourceMaterial,
    surfaceName: string | undefined,
    nodeName: string | undefined,
    settings: ResolvedRenderSettings,
  ): void {
    const kind = classifyVrmMaterial(surfaceName, nodeName);
    const allowOutline = VRM_MATERIAL_RULES[kind].outline;
    if (!allowOutline) {
      outlineClone.visible = false;
      outlineClone.opacity = 0;
      outlineClone.outlineWidthFactor = 0;
      outlineClone.needsUpdate = true;
      return;
    }

    // 0.5 preserves the authored outline width and is the scaling reference;
    // Anime's D300 default 0.2 scales it to 40%; 0 hides.
    const width = settings.outline.width;
    if (!Number.isFinite(width) || width <= 0) {
      outlineClone.visible = false;
      outlineClone.opacity = 0;
      outlineClone.outlineWidthFactor = 0;
      outlineClone.needsUpdate = true;
      return;
    }
    const neutral = 0.5;
    const authoredWidth =
      typeof outlineSource.outlineWidthFactor === "number" &&
      Number.isFinite(outlineSource.outlineWidthFactor)
        ? outlineSource.outlineWidthFactor
        : typeof outlineClone.outlineWidthFactor === "number"
          ? outlineClone.outlineWidthFactor
          : 0;
    const widthFactor = authoredWidth * (width / neutral);
    outlineClone.outlineWidthFactor = widthFactor;
    if (authoredWidth <= 0 || !Number.isFinite(widthFactor) || widthFactor <= 0) {
      outlineClone.visible = false;
    }

    const density = clamp01(settings.outline.density);
    const baseOpacity =
      typeof outlineSource.opacity === "number" && Number.isFinite(outlineSource.opacity)
        ? outlineSource.opacity
        : 1;
    outlineClone.opacity = baseOpacity * density;
    if (density < 1) {
      outlineClone.transparent = true;
      outlineClone.depthWrite = false;
    }
    if (density <= 0) {
      outlineClone.visible = false;
    }

    if (settings.outline.colorMode === "fixed" && typeof this.three.Color === "function") {
      outlineClone.outlineColorFactor = new this.three.Color(settings.outline.color);
    }
    outlineClone.needsUpdate = true;
  }

  private restoreAll(): void {
    for (const [mesh, entry] of this.entries) {
      this.restoreEntry(mesh, entry);
    }
    this.entries.clear();
  }

  private restoreEntry(mesh: THREE.Mesh, entry: MeshEntry): void {
    this.clearEntryOutline(entry);
    try {
      mesh.material = entry.original;
    } catch {
      // a stub mesh: nothing to restore
    }
    try {
      mesh.castShadow = entry.originalCastShadow;
      mesh.receiveShadow = entry.originalReceiveShadow;
    } catch {
      // a stub mesh: nothing to restore
    }
    if (entry.derived && entry.derived !== entry.original) {
      this.disposeMaterial(entry.derived);
    }
    entry.derived = null;
  }

  private disposeMaterial(material: THREE.Material | THREE.Material[]): void {
    const list = isMaterialArray(material) ? material : [material];
    for (const item of list) {
      try {
        item?.dispose?.();
      } catch {
        // disposal must never throw
      }
    }
  }
}
