/**
 * `@soulbitsai/avatar-stage/adapters/vrm` — the VRM 3D adapter.
 *
 * Importing this entry point registers the `vrm` variant with the core
 * (`registerAdapter("vrm", …)`). Like the Rive and sheet entries it is a
 * separate bundle on purpose: hosts that never render VRM never bundle this
 * code, and the adapter-scoped peer dependencies (`three`,
 * `@pixiv/three-vrm`) are only reached through the dynamic imports in
 * `runtime.ts` inside `mount()` / the first load.
 */

import { DuplicateAdapterError, hasAdapter, registerAdapter } from "../../adapter.js";
import { createVrmAdapter } from "./adapter.js";
import { VRM_VARIANT } from "./manifest.js";

export {
  VrmAdapter,
  VrmAdapterError,
  createVrmAdapter,
  registerVrmAdapter,
  type VrmAdapterDiagnostics,
  type VrmAdapterErrorCode,
  type VrmAdapterOptions,
  type VrmAdapterStatus,
} from "./adapter.js";
export {
  ARMATURE_HEIGHT_TOLERANCE_M,
  ARMATURE_SCALE_TOLERANCE,
  applyHides,
  applyOutfitState,
  attachGarment,
  compareArmatures,
  detachGarment,
  findSkeleton,
  setGarmentVisible,
  walkNodes,
  type ArmatureComparison,
  type GarmentAttachResult,
  type HidesResult,
  type VisibilityResult,
} from "./garment.js";
export {
  VRM_EMOTION_ALIASES,
  VRM_EMOTION_PRESETS,
  VRM_IDLE_MOTION,
  VRM_REST_POSE,
  VrmMotionRig,
  type VrmIdleMotionEntry,
  type VrmMotionDiagnostics,
  type VrmMotionOptions,
  type VrmRestPoseEntry,
  type VrmRotationAxis,
} from "./motion.js";
export {
  VRM_VARIANT,
  fitsBodyArmature,
  parseArmatureSignature,
  parseVrmAppearance,
  parseVrmAppearanceManifest,
  parseVrmManifest,
  vrmAppearanceRefusal,
  type ArmatureSignature,
  type OutfitState,
  type ParseVrmManifestOptions,
  type ParsedVrmAppearance,
  type VrmManifest,
  type VrmManifestIssue,
  type VrmManifestIssueCode,
  type VrmModelSource,
} from "./manifest.js";
export {
  VrmRuntimeLoadError,
  defaultVrmModelLoader,
  defaultVrmViewportFactory,
  loadVrmModel,
  type LoadedVrmModel,
  type VrmBoneLike,
  type VrmBoneNodeLike,
  type VrmBytesFetch,
  type VrmExpressionManagerLike,
  type VrmHumanoidLike,
  type VrmLike,
  type VrmLog,
  type VrmModelFormat,
  type VrmModelLoader,
  type VrmNodeLike,
  type VrmSkeletonLike,
  type VrmViewport,
  type VrmViewportFactory,
} from "./runtime.js";

// Side effect: importing `@soulbitsai/avatar-stage/adapters/vrm` makes the
// variant available to `createStage({variant: "vrm"})`.
if (!hasAdapter(VRM_VARIANT)) {
  registerAdapter(VRM_VARIANT, createVrmAdapter);
}

/** Re-exported for callers that only hold the entry point's type imports. */
export { DuplicateAdapterError };
