/**
 * The stage's own inverted-hull outline (0.7.0).
 *
 * On every eligible opaque mesh an extra back-face mesh shares the original
 * geometry, skeleton and morph influences; its vertex shader pushes the back
 * faces outward along the view-space normal by a constant number of canvas
 * pixels. Width 0 draws nothing. The original material is never touched, so
 * switching back to Soft only removes these children.
 *
 * `THREE` is passed in by `runtime.ts` (which owns the dynamic `import("three")`)
 * so this module stays out of the eager dependency graph; the type-only import
 * keeps it lazy.
 */

import type * as THREE from "three";

/** Canvas pixels of outline at `outline.width = 1`. */
export const OUTLINE_PIXELS_PER_WIDTH = 5;

/** Outline width in pixels for the table's 0..1 width. */
export function outlinePixelWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0;
  return Math.min(1, width) * OUTLINE_PIXELS_PER_WIDTH;
}

export interface VrmOutlineOptions {
  /** Outline colour, `#rrggbb`. */
  color: string;
  /** Canvas pixels (from `outlinePixelWidth`). */
  pixelWidth: number;
  /** 0..1 outline opacity; omitted is 1. */
  density?: number;
  /** Optional per-mesh colour resolver (0.9.0: model/part outline colour). */
  colorFor?: (mesh: THREE.Mesh) => string | undefined;
}

export interface VrmOutlineResolution {
  width: number;
  height: number;
}

interface OutlineEntry {
  mesh: THREE.Mesh;
}

/** Marks an outline mesh (skipped by material/outline traversals). */
export const VRM_OUTLINE_FLAG = "__vrmOutline";

/** The manager of outline meshes for one attached root. */
export class VrmOutlineManager {
  private readonly three: typeof import("three");
  private entries: OutlineEntry[] = [];
  private materials: THREE.MeshBasicMaterial[] = [];
  private resolutionUniform: { value: THREE.Vector2 } | null = null;
  private resolutionWidth = 1;
  private resolutionHeight = 1;

  constructor(three: typeof import("three")) {
    this.three = three;
  }

  /** Number of outline meshes currently attached (for diagnostics/tests). */
  get count(): number {
    return this.entries.length;
  }

  setResolution(width: number, height: number): void {
    const nextWidth = Number.isFinite(width) && width > 0 ? width : 1;
    const nextHeight = Number.isFinite(height) && height > 0 ? height : 1;
    this.resolutionWidth = nextWidth;
    this.resolutionHeight = nextHeight;
    const vector = this.resolutionUniform?.value;
    if (vector && typeof vector.set === "function") {
      vector.set(nextWidth, nextHeight);
    }
  }

  /**
   * Rebuild outlines under `root`: one child per eligible mesh. Clears any
   * previous outlines first; with `pixelWidth <= 0` or `density <= 0` only
   * clears. Meshes may resolve distinct model colours (0.9.0).
   */
  apply(
    root: THREE.Object3D | null,
    options: VrmOutlineOptions,
    eligible: (mesh: THREE.Mesh) => boolean,
  ): void {
    this.clear();
    if (!root || options.pixelWidth <= 0) return;
    const density = Number.isFinite(options.density)
      ? Math.min(1, Math.max(0, options.density as number))
      : 1;
    if (density <= 0) return;
    const three = this.three;
    if (typeof three.Mesh !== "function" || typeof three.MeshBasicMaterial !== "function") {
      return;
    }

    const meshes: THREE.Mesh[] = [];
    root.traverse?.((object: THREE.Object3D) => {
      const candidate = object as THREE.Mesh & { userData?: Record<string, unknown> };
      if (candidate.userData?.[VRM_OUTLINE_FLAG] === true) return;
      if (candidate.isMesh === true && eligible(candidate)) meshes.push(candidate);
    });
    if (meshes.length === 0) return;

    const widthUniform = { value: options.pixelWidth };
    const resolutionUniform = {
      value: new three.Vector2(this.resolutionWidth, this.resolutionHeight),
    };
    this.resolutionUniform = resolutionUniform;
    const byKey = new Map<string, THREE.MeshBasicMaterial>();
    const materialFor = (color: string): THREE.MeshBasicMaterial => {
      const key = `${color}|${density}`;
      const existing = byKey.get(key);
      if (existing) return existing;
      const material = new three.MeshBasicMaterial({
        color,
        side: three.BackSide,
        transparent: density < 1,
        opacity: density,
        depthWrite: density >= 1,
        fog: false,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      material.name = "vrm-outline";
      material.onBeforeCompile = (shader: { uniforms: Record<string, { value: unknown }>; vertexShader: string }) => {
        shader.uniforms.uOutlineWidthPx = widthUniform;
        shader.uniforms.uOutlineResolution = resolutionUniform;
        shader.vertexShader = shader.vertexShader
          .replace(
            "#include <common>",
            "#include <common>\nuniform float uOutlineWidthPx;\nuniform vec2 uOutlineResolution;",
          )
          // MeshBasic only computes `transformedNormal` when envmap or skinning
          // is active; force that block so static meshes get one too.
          .replace(
            "#if defined ( USE_ENVMAP ) || defined ( USE_SKINNING )",
            "#if 1",
          )
          .replace(
            "#include <project_vertex>",
            `#include <project_vertex>
	vec2 vrmOutlineNormal = transformedNormal.xy;
	float vrmOutlineLen = length( vrmOutlineNormal );
	if ( vrmOutlineLen > 0.00001 ) {
		vrmOutlineNormal /= vrmOutlineLen;
		gl_Position.xy += vrmOutlineNormal * uOutlineWidthPx * 2.0 / uOutlineResolution * gl_Position.w;
	}
	gl_Position.z += 0.0005 * gl_Position.w;`,
          );
      };
      material.customProgramCacheKey = () => "vrm-outline-px";
      byKey.set(key, material);
      this.materials.push(material);
      return material;
    };

    for (const mesh of meshes) {
      const resolved = options.colorFor?.(mesh);
      const color = typeof resolved === "string" && resolved !== "" ? resolved : options.color;
      const outlineMesh = this.createOutlineMesh(mesh, materialFor(color));
      if (!outlineMesh) continue;
      mesh.add(outlineMesh);
      this.entries.push({ mesh: outlineMesh });
    }
  }

  /** Remove every outline mesh and dispose its material (geometry is shared). */
  clear(): void {
    for (const entry of this.entries) {
      const parent = entry.mesh.parent;
      try {
        parent?.remove(entry.mesh);
      } catch {
        // teardown must never throw
      }
    }
    this.entries = [];
    for (const material of this.materials) {
      try {
        material.dispose();
      } catch {
        // teardown must never throw
      }
    }
    this.materials = [];
    this.resolutionUniform = null;
  }

  dispose(): void {
    this.clear();
  }

  private createOutlineMesh(
    mesh: THREE.Mesh,
    material: THREE.MeshBasicMaterial,
  ): THREE.Mesh | null {
    return createHullMesh(this.three, mesh, material);
  }
}

/**
 * Create an overlay mesh that shares `mesh`'s geometry, skeleton, bind matrix
 * and morph targets, marked as an outline so material/outline traversals skip
 * it. Outlines never cast or receive shadows.
 */
export function createHullMesh(
  three: typeof import("three"),
  mesh: THREE.Mesh,
  material: THREE.Material,
): THREE.Mesh | null {
  const geometry = mesh.geometry;
  if (!geometry) return null;
  let outline: THREE.Mesh;
  const skinned = mesh as THREE.SkinnedMesh;
  if (skinned.isSkinnedMesh === true && typeof three.SkinnedMesh === "function") {
    const created = new three.SkinnedMesh(geometry, material);
    created.skeleton = skinned.skeleton;
    if (created.bindMatrix && skinned.bindMatrix) created.bindMatrix.copy(skinned.bindMatrix);
    if (created.bindMatrixInverse && skinned.bindMatrixInverse) {
      created.bindMatrixInverse.copy(skinned.bindMatrixInverse);
    }
    if (skinned.bindMode !== undefined) created.bindMode = skinned.bindMode;
    if (skinned.morphTargetInfluences) {
      created.morphTargetInfluences = skinned.morphTargetInfluences;
    }
    if (skinned.morphTargetDictionary) {
      created.morphTargetDictionary = skinned.morphTargetDictionary;
    }
    outline = created;
  } else {
    outline = new three.Mesh(geometry, material);
  }
  outline.name = "";
  (outline.userData as Record<string, unknown>)[VRM_OUTLINE_FLAG] = true;
  if (typeof mesh.frustumCulled === "boolean") outline.frustumCulled = mesh.frustumCulled;
  outline.castShadow = false;
  outline.receiveShadow = false;
  return outline;
}
