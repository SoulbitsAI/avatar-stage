/**
 * Form B garment attach, armature comparison, node visibility and `hides`
 * (D272, AvatarBundleSpec.md §10).
 *
 * Everything here works on the structural `VrmNodeLike` scene graph, so it is
 * testable with plain recording fakes and no GL context.
 *
 *   - **Armature comparison** — the body's signature and the garment's
 *     signature (the garment manifest's `armature`, or `fits_body.armature`
 *     when the host carries it): the garment's bones must exist on the body
 *     (the body is the superset), and the declared height and scale must be
 *     within tolerance. A mismatch is a warning, not a failure (R29): the
 *     garment still attaches.
 *   - **Attach** — every skinned mesh of the garment is re-bound to the body's
 *     skeleton: its skeleton's bones are replaced, in the garment's own joint
 *     order, with the body's bones of the same name (so the skin indices keep
 *     their meaning and the garment follows the body's animation). The garment
 *     root is added under the body root.
 *   - **`hides`** — a node named in a worn garment's `manifest.hides` is hidden
 *     wherever it sits in the scene (the body or another garment); a node that
 *     no worn garment names is shown; a name that matches no node is reported
 *     as missing (the adapter logs a warning).
 *   - **Form S states** — `show` and `hide` node lists; `hide` wins when a
 *     node appears in both.
 */

import type { ArmatureSignature, OutfitState } from "./manifest.js";
import type { VrmBoneLike, VrmNodeLike, VrmSkeletonLike } from "./runtime.js";

/** Height tolerance for the armature signature, in metres (2 cm). */
export const ARMATURE_HEIGHT_TOLERANCE_M = 0.02;
/** Scale tolerance for the armature signature (1%). */
export const ARMATURE_SCALE_TOLERANCE = 0.01;

/** Result of comparing a garment's armature with the body's. */
export interface ArmatureComparison {
  /** True when the garment fits the body's signature. */
  compatible: boolean;
  /** Human-readable mismatch reasons (empty when compatible). */
  reasons: string[];
}

/**
 * Compare a garment's armature signature with the body's.
 *
 *   - **bones** — every garment bone must exist on the body (the body's bones
 *     are the superset);
 *   - **height_m** — within `ARMATURE_HEIGHT_TOLERANCE_M` when both declare it;
 *   - **scale** — within `ARMATURE_SCALE_TOLERANCE` when both declare it.
 */
export function compareArmatures(
  body: ArmatureSignature,
  garment: ArmatureSignature,
): ArmatureComparison {
  const reasons: string[] = [];
  const bodyBones = new Set(body.bones);
  const missing = garment.bones.filter((bone) => !bodyBones.has(bone));
  if (missing.length > 0) {
    reasons.push(`bone(s) not on the body: ${missing.join(", ")}`);
  }
  if (
    typeof body.height_m === "number" &&
    typeof garment.height_m === "number" &&
    Math.abs(body.height_m - garment.height_m) > ARMATURE_HEIGHT_TOLERANCE_M + 1e-9
  ) {
    reasons.push(
      `height ${garment.height_m}m differs from the body's ${body.height_m}m by more than ${ARMATURE_HEIGHT_TOLERANCE_M}m`,
    );
  }
  if (
    typeof body.scale === "number" &&
    typeof garment.scale === "number" &&
    Math.abs(body.scale - garment.scale) > ARMATURE_SCALE_TOLERANCE + 1e-9
  ) {
    reasons.push(
      `scale ${garment.scale} differs from the body's ${body.scale} by more than ${ARMATURE_SCALE_TOLERANCE}`,
    );
  }
  return { compatible: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// scene-graph helpers
// ---------------------------------------------------------------------------

/** Visit `root` and every descendant (three's `traverse` when present, else `children`). */
export function walkNodes(root: VrmNodeLike, visit: (node: VrmNodeLike) => void): void {
  if (typeof root.traverse === "function") {
    root.traverse((node) => visit(node));
    return;
  }
  const seen = new Set<VrmNodeLike>();
  const stack: VrmNodeLike[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    visit(node);
    const children = node.children;
    if (Array.isArray(children)) {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (child) stack.push(child);
      }
    }
  }
}

/** Collect every node of the given roots by name (empty names skipped). */
function indexByName(roots: readonly VrmNodeLike[]): Map<string, VrmNodeLike[]> {
  const byName = new Map<string, VrmNodeLike[]>();
  const seen = new Set<VrmNodeLike>();
  for (const root of roots) {
    walkNodes(root, (node) => {
      if (seen.has(node)) return;
      seen.add(node);
      const name = typeof node.name === "string" ? node.name : "";
      if (name === "") return;
      const list = byName.get(name);
      if (list) list.push(node);
      else byName.set(name, [node]);
    });
  }
  return byName;
}

/** Every distinct non-empty skeleton found on `root`, in walk order (0.13.0). */
export function findSkeletons(root: VrmNodeLike): VrmSkeletonLike[] {
  const found: VrmSkeletonLike[] = [];
  const seen = new Set<VrmSkeletonLike>();
  walkNodes(root, (node) => {
    const skeleton = node.skeleton;
    if (!skeleton || !Array.isArray(skeleton.bones) || skeleton.bones.length === 0) return;
    if (seen.has(skeleton)) return;
    seen.add(skeleton);
    found.push(skeleton);
  });
  return found;
}

/**
 * The first skeleton found on `root` (a skinned mesh's skeleton), or null.
 * Given a bone name (0.13.0), the first skeleton under `root` that owns a
 * bone of that name — whichever of the body's skeletons it is — or null when
 * none owns it.
 */
export function findSkeleton(root: VrmNodeLike, boneName?: string): VrmSkeletonLike | null {
  const skeletons = findSkeletons(root);
  if (boneName === undefined) return skeletons[0] ?? null;
  for (const skeleton of skeletons) {
    if (
      skeleton.bones.some(
        (bone) => typeof bone.name === "string" && bone.name === boneName,
      )
    ) {
      return skeleton;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// form S visibility
// ---------------------------------------------------------------------------

/** Result of applying a visibility list. */
export interface VisibilityResult {
  /** Names that matched at least one node (deduplicated, in request order). */
  matched: string[];
  /** Names that matched no node (deduplicated, in request order). */
  missing: string[];
}

/**
 * Apply a form S outfit state to `root`: `show` names become visible, `hide`
 * names become hidden (`hide` wins when a node is in both lists). Nodes in
 * neither list keep their authored visibility. Names that match no node are
 * returned in `missing` (the adapter logs a warning).
 */
export function applyOutfitState(root: VrmNodeLike, state: OutfitState): VisibilityResult {
  const byName = indexByName([root]);
  const matched: string[] = [];
  const missing: string[] = [];
  const show = uniqueNames(state.show);
  const hide = uniqueNames(state.hide);

  for (const name of show) {
    const nodes = byName.get(name);
    if (!nodes) {
      missing.push(name);
      continue;
    }
    for (const node of nodes) node.visible = true;
    matched.push(name);
  }
  for (const name of hide) {
    const nodes = byName.get(name);
    if (!nodes) {
      missing.push(name);
      continue;
    }
    for (const node of nodes) node.visible = false;
    matched.push(name);
  }
  return { matched, missing };
}

// ---------------------------------------------------------------------------
// form B hides
// ---------------------------------------------------------------------------

/** Result of applying garment `hides`. */
export interface HidesResult {
  /** Names that matched at least one node and are now hidden. */
  hidden: string[];
  /** Names that matched no node. */
  missing: string[];
}

/**
 * Hide every node named in `hides` across `roots`, wherever it sits in the
 * scene (the body or another garment), and show every node no worn garment
 * names. Names that match no node are returned in `missing`.
 */
export function applyHides(roots: readonly VrmNodeLike[], hides: Iterable<string>): HidesResult {
  const names = uniqueNames(hides);
  const hiddenSet = new Set(names);
  const byName = indexByName(roots);
  const hidden: string[] = [];
  const missing: string[] = [];
  for (const name of names) {
    if (byName.has(name)) hidden.push(name);
    else missing.push(name);
  }
  const seen = new Set<VrmNodeLike>();
  for (const root of roots) {
    walkNodes(root, (node) => {
      if (seen.has(node)) return;
      seen.add(node);
      const name = typeof node.name === "string" ? node.name : "";
      node.visible = !(name !== "" && hiddenSet.has(name));
    });
  }
  return { hidden, missing };
}

/**
 * Show or hide a whole garment subtree. Off garments stay attached to the body
 * skeleton but every node in their subtree is hidden; turning a garment back on
 * re-evaluates visibility through `applyHides`.
 */
export function setGarmentVisible(garmentRoot: VrmNodeLike, visible: boolean): void {
  walkNodes(garmentRoot, (node) => {
    node.visible = visible;
  });
}

function uniqueNames(names: Iterable<string>): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of names) {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    list.push(name);
  }
  return list;
}

// ---------------------------------------------------------------------------
// garment attach
// ---------------------------------------------------------------------------

/** Result of attaching one garment to the body. */
export interface GarmentAttachResult {
  /** Skinned meshes found in the garment. */
  skinnedMeshes: number;
  /** Skinned meshes re-bound to the body's skeleton. */
  rebound: number;
  /** Garment bones with no same-named bone on the body (kept as-is). */
  missingBones: number;
  /** True when the garment root was added under the body root. */
  attached: boolean;
}

/**
 * Attach a garment to the body: re-bind every skinned mesh to the body's
 * skeleton(s) and add the garment root under the body root.
 *
 * The garment skeleton's `bones` array is replaced, in the garment's own joint
 * order, with the body's bones of the same name — the skin indices keep their
 * meaning and the garment follows the body's animation. `bodySkeleton` is one
 * skeleton or every skeleton of the body (0.13.0): bones are looked up by name
 * across all of them, so a bone owned by a second body skeleton is still the
 * body's own bone. A garment bone with no same-named body bone is kept as-is
 * (the armature comparison already warned).
 */
export function attachGarment(
  bodyRoot: VrmNodeLike,
  garmentRoot: VrmNodeLike,
  bodySkeleton: VrmSkeletonLike | readonly VrmSkeletonLike[] | null,
): GarmentAttachResult {
  let skinnedMeshes = 0;
  let rebound = 0;
  let missingBones = 0;

  const bodySkeletons: readonly VrmSkeletonLike[] =
    bodySkeleton === null
      ? []
      : Array.isArray(bodySkeleton)
        ? (bodySkeleton as readonly VrmSkeletonLike[])
        : [bodySkeleton as VrmSkeletonLike];
  const bodyBones = new Map<string, VrmBoneLike>();
  for (const bodySkeletonEntry of bodySkeletons) {
    for (const bone of bodySkeletonEntry.bones) {
      const name = typeof bone.name === "string" ? bone.name : "";
      if (name !== "" && !bodyBones.has(name)) bodyBones.set(name, bone);
    }
  }

  walkNodes(garmentRoot, (node) => {
    const skeleton = node.skeleton;
    const isSkinned = node.isSkinnedMesh === true || (skeleton !== undefined && skeleton !== null);
    if (!isSkinned) return;
    skinnedMeshes += 1;
    if (!skeleton || !Array.isArray(skeleton.bones) || bodySkeletons.length === 0) return;
    const mapped: VrmBoneLike[] = skeleton.bones.map((bone) => {
      const name = typeof bone.name === "string" ? bone.name : "";
      const match = name !== "" ? bodyBones.get(name) : undefined;
      if (match) return match;
      missingBones += 1;
      return bone;
    });
    try {
      skeleton.bones = mapped;
    } catch {
      // A frozen skeleton keeps its own bones; the mesh still attaches.
    }
    if (typeof node.bind === "function") {
      try {
        node.bind(skeleton, node.bindMatrix);
      } catch {
        // Binding is best-effort: the skeleton reference is already swapped.
      }
    }
    rebound += 1;
  });

  let attached = false;
  if (typeof bodyRoot.add === "function") {
    try {
      bodyRoot.add(garmentRoot);
      attached = true;
    } catch {
      attached = false;
    }
  }
  if (!attached) {
    if (!Array.isArray(bodyRoot.children)) bodyRoot.children = [];
    if (!bodyRoot.children.includes(garmentRoot)) bodyRoot.children.push(garmentRoot);
    garmentRoot.parent = bodyRoot;
    attached = true;
  }

  return { skinnedMeshes, rebound, missingBones, attached };
}

/** Detach a garment root from the body root (used when a garment is removed). */
export function detachGarment(bodyRoot: VrmNodeLike, garmentRoot: VrmNodeLike): boolean {
  const parent = garmentRoot.parent ?? null;
  if (parent && typeof parent.remove === "function") {
    try {
      parent.remove(garmentRoot);
      garmentRoot.parent = null;
      return true;
    } catch {
      // fall through to the children splice
    }
  }
  if (parent && Array.isArray(parent.children)) {
    const index = parent.children.indexOf(garmentRoot);
    if (index >= 0) parent.children.splice(index, 1);
    garmentRoot.parent = null;
    return true;
  }
  if (typeof bodyRoot.remove === "function") {
    try {
      bodyRoot.remove(garmentRoot);
      garmentRoot.parent = null;
      return true;
    } catch {
      // fall through to the children splice
    }
  }
  if (Array.isArray(bodyRoot.children)) {
    const index = bodyRoot.children.indexOf(garmentRoot);
    if (index >= 0) bodyRoot.children.splice(index, 1);
    garmentRoot.parent = null;
    return true;
  }
  return false;
}
