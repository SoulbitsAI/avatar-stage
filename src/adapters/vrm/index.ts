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
  VRM_MAX_SPRING_STEP_SECONDS,
  VrmAdapter,
  VrmAdapterError,
  createVrmAdapter,
  registerVrmAdapter,
  type VrmAdapterDiagnostics,
  type VrmAdapterErrorCode,
  type VrmAdapterOptions,
  type VrmAdapterStatus,
  type VrmModelInspector,
  type VrmTextureQualityDiagnostics,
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
  findSkeletons,
  setGarmentVisible,
  walkNodes,
  type ArmatureComparison,
  type GarmentAttachResult,
  type HidesResult,
  type VisibilityResult,
} from "./garment.js";
export {
  POSE_PROBE_TIME_CONSTANT_MS,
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
  VrmFaceChannel,
  blendGradeWeights,
  classifyFaceMorph,
  type VrmFaceExpressionOptions,
  type VrmFaceGradeOptions,
  type VrmFaceGroup,
  type VrmFaceGroupWeights,
} from "./face.js";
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
  type VrmBlinkSpec,
  type VrmExpressionSpec,
  type VrmGradeSpec,
  type VrmHeadSpec,
  type VrmManifest,
  type VrmManifestIssue,
  type VrmManifestIssueCode,
  type VrmModelSource,
  type VrmVisemeSpec,
} from "./manifest.js";
export {
  OUTLINE_PIXELS_PER_WIDTH,
  TEXTURE_CAP_PLUGIN_NAME,
  TOON_OUTLINE_DERIVE_SCALE,
  VRM_MATERIAL_RULES,
  VRM_SHADOW_BIAS,
  VRM_SHADOW_MAP_SIZE,
  VRM_SHADOW_NORMAL_BIAS,
  VrmOutlineManager,
  VrmRenderApplier,
  VrmRuntimeLoadError,
  buildPbrParameters,
  buildToonParameters,
  classifyVrmMaterial,
  collectVrmTextures,
  createHullMesh,
  createTextureCapPlugin,
  defaultVrmModelLoader,
  defaultVrmViewportFactory,
  fitDirectionalShadowCamera,
  loadVrmModel,
  modelHasToonMaterials,
  outlinePixelWidth,
  toonToonyFactor,
  type DirectionalShadowCameraFit,
  type GltfTextureParserLike,
  type LoadedVrmModel,
  type MToonMaterialConstructor,
  type TextureCapPluginOptions,
  type VrmMaterialKind,
  type VrmMaterialKindRule,
  type VrmBoneLike,
  type VrmBoneNodeLike,
  type VrmBytesFetch,
  type VrmExpressionManagerLike,
  type VrmHumanoidLike,
  type VrmLike,
  type VrmLog,
  type VrmMaterialLike,
  type VrmModelFormat,
  type VrmModelLoadOptions,
  type VrmModelLoader,
  type VrmNodeLike,
  type VrmRenderApplierOptions,
  type VrmSkeletonLike,
  type VrmSpringBoneManagerLike,
  type VrmTextureSize,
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
