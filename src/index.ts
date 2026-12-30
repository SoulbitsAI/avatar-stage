/**
 * `@soulbitsai/avatar-stage` — the framework-free avatar stage core shared by
 * the Wails webview (desktop) and the RN app's single WebView.
 *
 * Model:
 *
 *   engine events ──► bridge (v:1 envelopes, ≤60 Hz) ──► reducer (pure)
 *                                                        │
 *                                                        ▼
 *                                   adapter registry ──► variant adapter
 *
 * Nothing here touches host APIs: clock, scheduler, fetch and the adapter are
 * injected. Rendering libraries live in the adapters (phases 2-3/6/7).
 */

export {
  BRIDGE_ENVELOPE_VERSION,
  ENGINE_EVENT_TYPE,
  STAGE_EVENT_TYPES,
  STAGE_LOCAL_EVENT_TYPE,
  fromEngineEvent,
  isStageEvent,
  isStageEventType,
  parseSetBlinkPayload,
  parseSetGarmentsPayload,
  parseSetPoseProbePayload,
  parseSetRenderPayload,
  POSE_PROBE_LIMITS,
  type ActiveDyad,
  type AiExpressionUpdateEvent,
  type AppearancePreview,
  type AppearanceUpdateEvent,
  type AppearanceUpdatePayload,
  type AvatarPresenceRejectedEvent,
  type AvatarRegisterEvent,
  type AvatarRequestCapabilitiesEvent,
  type AvatarStateSnapshot,
  type CharacterAppearanceSync,
  type CharacterExpressionPayload,
  type EffectiveSet,
  type EffectiveSetEntry,
  type EngineEventType,
  type EntityUtteranceEditEvent,
  type EntityUtteranceEvent,
  type ExpressionSetEvent,
  type ExpressionSetPayload,
  type ExpressionSetRef,
  type HostPlaybackEvent,
  type HostVisemeEvent,
  type PoseProbeAngles,
  type PoseProbeIssue,
  type PresenceRejectedPayload,
  type PresenceSummary,
  type RegisterEntryPayload,
  type RegisterPayload,
  type RequestCapabilitiesPayload,
  type SetBlinkEvent,
  type SetBlinkPayload,
  type SetGarmentsEvent,
  type SetGarmentsPayload,
  type SetPoseProbeEvent,
  type SetPoseProbePayload,
  type SetRenderEvent,
  type SetRenderPayload,
  type SnapshotEvent,
  type StageEvent,
  type StageEventBase,
  type StageEventType,
  type StageLocalEventType,
  type SttSpeechEvent,
  type TopEmotionEntry,
  type TypingIndicatorEvent,
  type TypingIndicatorPayload,
  type UtterancePayload,
  type ViewChangeEvent,
  type ViewChangePayload,
} from "./events.js";

export {
  BLINK_CLOSE_MS,
  BLINK_DOUBLE_GAP_MAX_MS,
  BLINK_DOUBLE_GAP_MIN_MS,
  BLINK_DOUBLE_PROBABILITY,
  BLINK_DURATION_MS,
  BLINK_FIRST_MAX_MS,
  BLINK_FIRST_MIN_MS,
  BLINK_HOLD_MS,
  BLINK_INTERVAL_MAX_MS,
  BLINK_INTERVAL_MIN_MS,
  BLINK_OPEN_MS,
  BlinkScheduler,
  type BlinkEnableOptions,
  type BlinkSchedulerOptions,
  type BlinkUpdate,
  type BlinkUpdateOptions,
} from "./blink.js";

/**
 * Render settings (0.7.0): the RenderSettings table, its validator, defaults,
 * authored extraction and merge helpers. Renderer-free.
 */
export {
  DEFAULT_RENDER_SETTINGS,
  FRONT_RIGHT_LIGHT_POSITION,
  LIGHT_DIRECTION_ANGLES_DEG,
  LIGHT_ELEVATION_DEG,
  LIGHT_HEIGHT_MAX_DEG,
  LIGHT_HEIGHT_MIN_DEG,
  LIGHT_RADIUS,
  RENDER_DEFAULTS,
  RENDER_LIGHT_DIRECTIONS,
  RENDER_OUTLINE_COLOR_MODES,
  RENDER_OUTLINE_WIDTH_DEFAULTS,
  RENDER_SHADOW_MODES,
  RENDER_SHADOW_RADIUS,
  RENDER_SHADOW_STRENGTHS,
  RENDER_SHADOW_TYPE_RULES,
  RENDER_SHADOW_TYPES,
  RENDER_STYLE_DEFAULTS,
  RENDER_STYLES,
  RENDER_TONE_MODES,
  authoredRender,
  lightDirectionPosition,
  mergeRender,
  oppositeLightDirection,
  resolveRenderSettings,
  validateRenderSettings,
  type RenderIssue,
  type RenderLightDirection,
  type RenderLightSettings,
  type RenderOutlineColorMode,
  type RenderOutlineSettings,
  type RenderSettings,
  type RenderSettingsValidation,
  type RenderShadowMode,
  type RenderShadowType,
  type RenderShadowTypeRule,
  type RenderShadingSettings,
  type RenderStyle,
  type RenderToneMode,
  type RenderToneSettings,
  type ResolvedRenderLightSettings,
  type ResolvedRenderOutlineSettings,
  type ResolvedRenderSettings,
  type ResolvedRenderShadingSettings,
  type ResolvedRenderToneSettings,
} from "./render.js";

/**
 * Texture quality, the memory budget and the notice (0.8.0), renderer-free:
 * the `TextureQuality` levels/caps, GLB texture size reader, estimate and
 * budget functions, level choice, notice shapes and shortage classification.
 */
export {
  DEFAULT_TEXTURE_QUALITY,
  STAGE_HOST_EVENT_TYPE,
  TEXTURE_BUDGET_BYTES_PER_GIB,
  TEXTURE_BUDGET_DEFAULT_BYTES,
  TEXTURE_BUDGET_MAX_BYTES,
  TEXTURE_BUDGET_MIN_BYTES,
  TEXTURE_MIB,
  TEXTURE_QUALITY_CAPS,
  TEXTURE_QUALITY_CAP_STEPS,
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
  textureErrorText,
  textureMemoryBytes,
  type StageHostEvent,
  type StageHostEventHandler,
  type TextureImageInfo,
  type TextureQuality,
  type TextureQualityEvent,
  type TextureQualityNotice,
  type TextureQualityParseResult,
  type TextureQualityPlan,
  type TextureQualityReason,
} from "./texture.js";

export {
  NEUTRAL_EXPRESSION_KEY,
  applySnapshot,
  createInitialState,
  parseKeyList,
  reduce,
  reduceAll,
  setViewCurrent,
  type AvatarStageState,
  type InitialStateOptions,
  type StageAppearanceState,
  type StageExpressionState,
  type StageSpeakingState,
  type StageState,
  type StageVocabulary,
  type StageWarning,
  type StageWarningCode,
} from "./reducer.js";

export {
  CANONICAL_VISEMES,
  VISEME_ALIASES,
  VRM1_FALLBACK_OF_VISEME,
  VRM1_PRESET_OF_VISEME,
  VRM1_VISEME_PRESETS,
  VisemeOrderError,
  compositeVisemesLast,
  createMouthWriteGuard,
  envelopeFromLevels,
  envelopeStep,
  isViseme,
  normalizeViseme,
  rmsAmplitude,
  toVrm1Preset,
  type EnvelopeOptions,
  type MouthCompositeHooks,
  type MouthFrame,
  type MouthWriteGuard,
  type RmsOptions,
  type Viseme,
  type Vrm1VisemePreset,
} from "./viseme.js";

/**
 * The shared lip-sync producer (phase 5-3): both hosts feed the same
 * RMS/band classifier instead of forking it. Inputs come from the host's audio
 * stack; the output is a canonical viseme.
 */
export {
  SILENCE_VISEME,
  VISEME_CLASSIFIER_TUNING,
  classifyViseme,
  createVisemeClassifier,
  type VisemeBands,
  type VisemeClassification,
  type VisemeClassifier,
  type VisemeClassifierTuning,
} from "./lipsync.js";

export {
  DuplicateAdapterError,
  STAGE_VARIANTS,
  TRANSITION_BUDGETS,
  TRANSITION_BUDGET_RANGE,
  getAdapterFactory,
  hasAdapter,
  listAdapterVariants,
  registerAdapter,
  resetAdapterRegistry,
  resolveTransitionMs,
  unregisterAdapter,
  type AdapterCreateOptions,
  type AppearanceAsset,
  type AppearanceManifest,
  type KnownStageVariant,
  type RegisterAdapterOptions,
  type StageAdapter,
  type StageAdapterFactory,
  type StageMountTarget,
  type TransitionBudgetName,
  type TransitionOptions,
  type TransitionReason,
} from "./adapter.js";

/**
 * The appearance-level document the stage receives (AvatarBundleSpec.md §10):
 * the three outfit forms (R, S, B), the resolved look shape it wraps and the
 * guards/helpers hosts and adapters share.
 */
export {
  canRenderDocument,
  documentForm,
  documentLook,
  documentLookId,
  documentRenderRefusal,
  isAppearanceDocument,
  isResolvedLook,
  parseAppearanceDocument,
  type AppearanceDocument,
  type AppearanceDocumentForm,
  type ResolvedLook,
} from "./document.js";

/**
 * The shared view contract (0.2.0): manifest `views` presets, adapter
 * `setView` transform math, the pure auto-zoom selector, gesture helpers and
 * the WebView gesture controller.
 */
export {
  VIEW_BODY_NAME,
  VIEW_DEFAULTS,
  VIEW_FACE_NAME,
  VIEW_HOLD_MS,
  VIEW_SCALE_LIMITS,
  VIEW_TRANSITION_MS,
  clampViewPreset,
  cloneViewPreset,
  easeInOutCubic,
  fitContentSize,
  lerpViewPreset,
  panViewBy,
  parseViewPreset,
  parseViewPresets,
  pinchView,
  resolveViewPresets,
  resolveViewTarget,
  sampleViewTransition,
  screenToViewPoint,
  selectAutoView,
  startViewTransition,
  stepViewTransition,
  viewFitKind,
  viewFrameForAlign,
  viewPointToScreen,
  viewPresetsEqual,
  viewTransitionProgress,
  viewsEqual,
  type AutoZoomDecision,
  type AutoZoomInput,
  type AutoZoomOptions,
  type AutoZoomReason,
  type StageViewState,
  type ViewApplyErrorCode,
  type ViewApplyOptions,
  type ViewApplyResult,
  type ViewBox,
  type ViewFitKind,
  type ViewMetrics,
  type ViewPreset,
  type ViewPresetIssue,
  type ViewPresetParseResult,
  type ViewPresets,
  type ViewSource,
  type ViewTarget,
  type ViewTransition,
} from "./view.js";

export {
  attachViewGestures,
  type GesturePointerLike,
  type ViewGestureController,
  type ViewGestureElement,
  type ViewGestureOptions,
  type ViewGestureStage,
} from "./gestures.js";

/**
 * Plugin-key namespace resolution (open question #13): the shared exact-then-
 * namespace match both adapters and hosts use for `plugin:<id>:<key>` keys.
 */
export {
  COMPOUND_KEY_SPLIT,
  PLUGIN_KEY_PREFIX,
  bareKeyOf,
  matchAvailableKey,
  parsePluginKey,
  pluginNamespacedKey,
  splitCompoundKey,
  type AvailableKeyMatch,
  type AvailableKeyMatchReason,
  type PluginKeyParts,
} from "./keys.js";

export {
  BRIDGE_CHANNEL,
  BRIDGE_MESSAGE_TYPE,
  DEFAULT_BRIDGE_INTERVAL_MS,
  channelOf,
  createBridgeBatcher,
  createHostClock,
  decodeEnvelope,
  encodeEnvelope,
  hostClockHandshake,
  toWireState,
  type BridgeBatcher,
  type BridgeBatcherOptions,
  type BridgeBatcherStats,
  type BridgeChannel,
  type BridgeEnvelope,
  type BridgeEnvelopeType,
  type BridgeMessageType,
  type DecodeResult,
  type DropPolicy,
  type HostClock,
  type HostClockEnvelope,
  type HostClockOptions,
  type StageEventEnvelope,
  type StageReadyEnvelope,
  type StageStateEnvelope,
  type WireStageState,
} from "./bridge.js";

export {
  StageError,
  createStage,
  defaultFrameScheduler,
  type CreateStageOptions,
  type FrameScheduler,
  type Stage,
  type StageErrorCode,
  type StageFetchLike,
  type StageFetchResponse,
  type StageViewOptions,
} from "./stage.js";

/**
 * The mode contract (phase 3-1): view-mode resolution, the lazy lifecycle seam
 * and the reserved capability flags. Normative prose: `docs/mode-contract.md`;
 * shared conformance tables: `@soulbitsai/avatar-stage/testdata`.
 */
export {
  CAPABILITY_FLAGS,
  CAPABILITY_FLAG_IDS,
  DEFAULT_STAGE_MODE,
  MODE_SWITCHER_CONTEXTS,
  STAGE_MODES,
  STAGE_MODE_ENTRIES,
  STAGE_TRANSITION_ACTIONS,
  capabilityFlagsForMode,
  getCapabilityFlag,
  isCapabilityFlag,
  isStageMode,
  requiresStageInstance,
  resolveModeSwitcher,
  resolveStageMode,
  resolveStageModeDetailed,
  stageTransitionAction,
  type AvatarUserPreferences,
  type CapabilityFlag,
  type CapabilityFlagDefinition,
  type CapabilityFlagPhase,
  type ModeSwitcherContext,
  type ModeSwitcherInputs,
  type ModeSwitcherState,
  type StageHandle,
  type StageHost,
  type StageMode,
  type StageModeEntry,
  type StageModeInputs,
  type StageModeResolution,
  type StageModeResolutionReason,
  type StageTransitionAction,
  type StoredStageModePreference,
} from "./modes.js";
