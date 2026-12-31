/**
 * `@soulbitsai/avatar-stage/adapters/vrm` — the VRM `StageAdapter`, bundle-facing
 * parts (AvatarBundleSpec.md §10, phase 4-1).
 *
 * This phase makes the two VRM forms load and show; expressions, visemes,
 * stances, idle motion and the device-tier performance presets are the VRM
 * adapter's rendering work (phases 7-1 and 7-2).
 *
 * ## What it accepts
 *
 * `loadAppearance` takes the appearance-level document (§10) — a form R/S
 * document (`look` set, `state` null or a form S state key) or a form B
 * document (`look` null, `body` set, `garments` in order) — or, for
 * compatibility, today's resolved look document / `AppearanceManifest` of
 * variant `vrm`. A document whose mounted look is not `vrm` is refused
 * (`VrmAdapterError("unsupported_document")`).
 *
 * ## Forms
 *
 *   - **R / S** — load the `model` asset of `look`. A form S document (or a
 *     look whose manifest declares `outfit_states`) applies
 *     `manifest.outfit_states[state]` — the `show` and `hide` node lists — or
 *     the default state when `state` is null: the `"default"` key when it
 *     exists, else no state is applied and every node keeps its authored
 *     visibility. An unknown state logs a warning and falls back to the
 *     default state. Loading the same look again with
 *     another state re-applies visibility on the loaded model without
 *     reloading it.
 *   - **B** — load the `model` asset of `body`; for each garment document load
 *     its `.glb`, compare the armature signature (the garment's bones must
 *     exist on the body; height and scale within tolerance), then attach the
 *     garment's skinned meshes to the body's skeleton. A mismatch logs a
 *     warning and the garment still attaches. With no garments it is the
 *     undressed outfit. Then every node named in a worn garment's
 *     `manifest.hides` is hidden wherever it sits in the scene (the body or
 *     another garment); a node no worn garment names is shown; a name that
 *     matches no node logs a warning (D272). Removing a garment re-evaluates
 *     the hides, so a node only that garment named is shown again.
 *   - **A clothed outfit is never shown without its garments**: in form B with
 *     garments, if a garment fails to load the body is dropped too and the
 *     load fails — the bare body is never left on screen.
 *
 * ## Dependencies
 *
 * `three` and `@pixiv/three-vrm` are optional peer dependencies, reached only
 * through the dynamic imports in `runtime.ts`; the core stays renderer-free.
 * Tests inject a fake model loader and a fake viewport, so no GL context and
 * no three.js are needed in CI.
 */

import {
  DuplicateAdapterError,
  registerAdapter,
  type AdapterCreateOptions,
  type AppearanceManifest,
  type RegisterAdapterOptions,
  type StageAdapter,
  type StageMountTarget,
  type TransitionOptions,
} from "../../adapter.js";
import type { AppearanceDocument } from "../../document.js";
import {
  parseSetBlinkPayload,
  parseSetGarmentsPayload,
  parseSetPoseProbePayload,
  parseSetRenderPayload,
  type PoseProbeAngles,
  type PoseProbeIssue,
  type SetBlinkPayload,
  type SetGarmentsPayload,
  type SetPoseProbePayload,
  type SetRenderPayload,
} from "../../events.js";
import type { AvatarStageState, StageGazeState } from "../../reducer.js";
import {
  RENDER_DEFAULTS,
  resolveRenderSettings,
  validateRenderSettings,
  type RenderIssue,
  type RenderSettings,
  type RenderStyle,
  type ResolvedRenderSettings,
} from "../../render.js";
import {
  buildTextureQualityNotice,
  countShrunkTextures,
  estimateTextureBytes,
  isGraphicsMemoryError,
  nextTextureCap,
  parseGlbTextureImages,
  parseTextureQuality,
  planTextureQuality,
  resolveTextureBudgetBytes,
  textureErrorText,
  type StageHostEvent,
  type TextureImageInfo,
  type TextureQuality,
  type TextureQualityReason,
} from "../../texture.js";
import type { Viseme } from "../../viseme.js";
import {
  cloneViewPreset,
  resolveViewPresets,
  type ViewApplyOptions,
  type ViewApplyResult,
  type ViewPresets,
  type ViewTarget,
} from "../../view.js";
import { resolveVrmViewInput, type VrmViewRequest } from "./framing.js";
import {
  applyHides,
  applyOutfitState,
  attachGarment,
  compareArmatures,
  detachGarment,
  findSkeletons,
  setGarmentVisible,
  walkNodes,
} from "./garment.js";
import {
  VRM_VARIANT,
  fitsBodyArmature,
  parseVrmAppearance,
  parseVrmBehaviour,
  vrmAppearanceRefusal,
  type VrmBehaviourSpec,
  type VrmManifest,
  type VrmManifestIssue,
  type VrmModelSource,
} from "./manifest.js";
import {
  VrmMotionRig,
  type VrmLifeDiagnostics,
  type VrmMotionDiagnostics,
  type VrmMotionOptions,
} from "./motion.js";
import {
  defaultVrmModelLoader,
  defaultVrmViewportFactory,
  loadVrmModel,
  modelHasToonMaterials,
  VrmRuntimeLoadError,
  type LoadedVrmModel,
  type VrmBoneNodeLike,
  type VrmBytesFetch,
  type VrmLog,
  type VrmModelFormat,
  type VrmModelLoader,
  type VrmNodeLike,
  type VrmViewport,
  type VrmViewportFactory,
} from "./runtime.js";

/**
 * Longest delta (seconds) handed to `vrm.update` in one frame (0.13.0, 7-5).
 * A stall, a hidden tab or a slow frame advances the spring bones by at most
 * 50 ms; the motion rig still receives the frame's real delta.
 */
export const VRM_MAX_SPRING_STEP_SECONDS = 0.05;

/** Error codes `VrmAdapter` raises. */
export type VrmAdapterErrorCode =
  | "unsupported_document"
  | "missing_source"
  | "model_load_failed"
  | "garment_load_failed"
  | "mount_failed"
  | "texture_memory_exhausted"
  | "destroyed";

/** Typed adapter error (the stage surfaces `loadAppearance`/`mount` failures). */
export class VrmAdapterError extends Error {
  readonly code: VrmAdapterErrorCode;

  constructor(code: VrmAdapterErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions | undefined);
    this.name = "VrmAdapterError";
    this.code = code;
  }
}

/** Pre-scan of one model file's texture dimensions (tests / custom loaders). */
export type VrmModelInspector = (
  url: string,
  format: VrmModelFormat,
) => Promise<readonly TextureImageInfo[]>;

/** Texture-quality diagnostics reported by `getDiagnostics().textureQuality`. */
export interface VrmTextureQualityDiagnostics {
  /** The requested/document quality (`auto` stays `auto`). */
  quality: TextureQuality;
  /** The actual longest-edge cap used. */
  cap: number;
  /** Number of textures whose longest edge exceeds `cap`. */
  shrunk: number;
  /** Estimated bytes at `cap`. */
  estimatedBytes: number;
  /** Estimated bytes at the original dimensions. */
  originalEstimatedBytes: number;
  /** The resolved budget in bytes (document override or device formula). */
  budgetBytes: number;
  /** Why the cap was chosen (`level`, `auto`, or `shortage`). */
  reason: TextureQualityReason;
}

/** Variant-owned options hosts pass through `createStage({adapterOptions})`. */
export interface VrmAdapterOptions {
  /** Override the lazy three/three-vrm model loader (tests, or a host that preloads). */
  loadModel?: VrmModelLoader;
  /**
   * Authenticated bytes fetch for model URLs (the same shape as the Rive
   * adapter's `fetchBytes`). When given and `loadModel` is not, the default
   * loader fetches each model's bytes through it and parses them with
   * `parseAsync` instead of letting `GLTFLoader` request the URL (for asset
   * routes that need a token).
   */
  fetchBytes?: VrmBytesFetch;
  /**
   * Optional texture-size pre-scan for custom/injected model loaders (0.8.0).
   * The default loader pre-scans the `.vrm`/`.glb` bytes itself.
   */
  inspectModel?: VrmModelInspector;
  /** Host-directed stage events (0.8.0): `texture_quality` notices. */
  onEvent?: (event: StageHostEvent) => void;
  /** Async adapter error sink (0.8.0): `texture_memory_exhausted`. */
  onError?: (error: unknown) => void;
  /** Override the renderer shell (tests, or a host that renders the scene itself). */
  createViewport?: VrmViewportFactory;
  /** Debug/warning sink. Defaults to `console.warn` when available, else silence. */
  log?: VrmLog;
  /**
   * Motion rig options: idle layer on/off (default on) and the random source
   * used for blink scheduling (default `Math.random`).
   */
  motion?: VrmMotionOptions;
}

/** Adapter lifecycle status reported by `getDiagnostics()`. */
export type VrmAdapterStatus = "idle" | "loading" | "ready" | "failed" | "destroyed";

/** Diagnostics for tests and host debug panels. */
export interface VrmAdapterDiagnostics {
  status: VrmAdapterStatus;
  mounted: boolean;
  destroyed: boolean;
  /** The loaded form (`r`, `s`, `b`), or null before the first load. */
  form: "r" | "s" | "b" | null;
  /** Library item id of the mounted look (the look, or the body in form B). */
  libraryItemId: string | null;
  /** Form S state applied (null for form R/B or a null state). */
  state: string | null;
  /** Garment library item ids attached (form B), on and off, in order. */
  garmentIds: string[];
  /** Garment library item ids currently on (visible) in form B, in order. */
  garmentsOn: string[];
  /** Garment library item ids currently off (attached but hidden) in form B, in order. */
  garmentsOff: string[];
  /** Node names hidden by the current form S state or garment `hides`. */
  hiddenNodes: string[];
  /** Warnings logged since construction (armature mismatch, unknown state, missing node). */
  warnings: string[];
  /** Model loads performed since construction (a reused form S look does not reload). */
  modelLoads: number;
  /** Structured manifest issues of the last load. */
  issues: VrmManifestIssue[];
  /** Motion rig diagnostics (rest pose, active expression, blink, pose probe). */
  motion: VrmMotionDiagnostics;
  /** Applied pose probe in degrees (0.14.0; all 0 when unset). */
  poseProbe: PoseProbeAngles;
  /** Current resolved render settings (0.7.0; built-in style follows the model since 0.12.1). */
  render: ResolvedRenderSettings;
  /**
   * Effective built-in style (0.12.1, D309): `"anime"` when the loaded model
   * has at least one toon material (`VRMC_materials_mtoon`), else `"pbr"`.
   * It applies whenever render settings do not author `style`; an authored
   * style from either tier still wins. `"pbr"` before a model is loaded.
   */
  builtInStyle: RenderStyle;
  /** Texture quality plan of the loaded model (0.8.0), or null before a load. */
  textureQuality: VrmTextureQualityDiagnostics | null;
}

interface VrmTarget {
  form: "r" | "s" | "b";
  /** Appearance binding id of the document (null for a legacy look). */
  appearanceId: string | null;
  stance: string;
  state: string | null;
  look: VrmManifest | null;
  body: VrmManifest | null;
  garments: VrmManifest[];
  garmentsOff: VrmManifest[];
  issues: VrmManifestIssue[];
  /** Raw `document.render` effective settings at mount (validated later). */
  renderRaw: unknown;
  /** Raw `document.textureQuality` (validated at load, 0.8.0). */
  textureQualityRaw: unknown;
  /** Raw `document.textureBudgetBytes` (validated at load, 0.8.0). */
  textureBudgetRaw: unknown;
}

interface TextureLoadContext {
  target: VrmTarget;
  requestedQuality: TextureQuality;
  budgetBytes: number;
  textures: TextureImageInfo[];
}

interface ModelSourceEntry {
  source: VrmModelSource;
  label: string;
  errorCode: "model_load_failed" | "garment_load_failed";
}

interface VrmGarmentSession {
  /** Stable id for `removeGarment`: the library item id, else the source URL. */
  id: string;
  libraryItemId: string | null;
  model: LoadedVrmModel;
  manifest: VrmManifest;
  /** On garments are visible (subject to `hides`); off garments stay attached and hidden. */
  on: boolean;
}

interface VrmSession {
  form: "r" | "s" | "b";
  /** Appearance binding id of the mounted document (null for a legacy look). */
  appearanceId: string | null;
  /** Root of the displayed model (the look/body root; garments are children in form B). */
  root: VrmNodeLike;
  primary: LoadedVrmModel;
  garments: VrmGarmentSession[];
  manifest: VrmManifest;
  sourceUrl: string | null;
  libraryItemId: string | null;
  state: string | null;
  hiddenNodes: string[];
  /** Authored visibility of the primary root's nodes (restored before a new state). */
  authoredVisibility: Map<VrmNodeLike, boolean>;
  /** The motion rig (null for a model with no humanoid and no expression manager). */
  rig: VrmMotionRig | null;
}

function defaultLog(): VrmLog {
  const consoleLike = (globalThis as { console?: Console }).console;
  if (consoleLike && typeof consoleLike.warn === "function") {
    return (message: string, detail?: unknown) => consoleLike.warn(message, detail);
  }
  return () => {};
}

function readVrmOptions(raw: Record<string, unknown> | undefined): VrmAdapterOptions {
  if (!raw) return {};
  const options: VrmAdapterOptions = {};
  const loadModel = raw.loadModel;
  if (typeof loadModel === "function") options.loadModel = loadModel as VrmModelLoader;
  const fetchBytes = raw.fetchBytes;
  if (typeof fetchBytes === "function") options.fetchBytes = fetchBytes as VrmBytesFetch;
  const createViewport = raw.createViewport;
  if (typeof createViewport === "function") {
    options.createViewport = createViewport as VrmViewportFactory;
  }
  const inspectModel = raw.inspectModel;
  if (typeof inspectModel === "function") {
    options.inspectModel = inspectModel as VrmModelInspector;
  }
  const onEvent = raw.onEvent;
  if (typeof onEvent === "function") {
    options.onEvent = onEvent as (event: StageHostEvent) => void;
  }
  const onError = raw.onError;
  if (typeof onError === "function") options.onError = onError as (error: unknown) => void;
  const log = raw.log;
  if (typeof log === "function") options.log = log as VrmLog;
  const motionRaw = raw.motion;
  if (motionRaw && typeof motionRaw === "object" && !Array.isArray(motionRaw)) {
    const source = motionRaw as Record<string, unknown>;
    const motion: VrmMotionOptions = {};
    if (
      typeof source.idle === "boolean" ||
      source.idle === "life" ||
      source.idle === "sine" ||
      source.idle === "none"
    ) {
      motion.idle = source.idle;
    }
    if (typeof source.random === "function") motion.random = source.random as () => number;
    if (typeof source.seed === "number" && Number.isFinite(source.seed)) motion.seed = source.seed;
    if (
      motion.idle !== undefined ||
      motion.random !== undefined ||
      motion.seed !== undefined
    ) {
      options.motion = motion;
    }
  }
  return options;
}

/** Read the raw `behaviour` block from a look's manifest_json (root or authored manifest). */
function readBehaviourRaw(source: unknown): unknown {
  const root = maybeRecord(source);
  if (!root) return undefined;
  const authored = maybeRecord(root.manifest);
  const layers = [root, authored];
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.behaviour !== undefined) return layer.behaviour;
    if (layer.behavior !== undefined) return layer.behavior;
  }
  return undefined;
}

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return maybeRecord(JSON.parse(value) as unknown);
    } catch {
      return null;
    }
  }
  return maybeRecord(value);
}

/** Pull authored `views` / `anchors` from whatever raw shape a look arrived in. */
function viewFieldsFromRaw(raw: unknown, depth = 0): { views?: unknown; anchors?: unknown } {
  if (depth > 4) return {};
  const record = parseRecord(raw);
  if (!record) return {};
  if (record.views !== undefined || record.anchors !== undefined) {
    return { views: record.views, anchors: record.anchors };
  }
  for (const key of ["manifest", "look", "body"]) {
    if (record[key] !== undefined) {
      const found = viewFieldsFromRaw(record[key], depth + 1);
      if (found.views !== undefined || found.anchors !== undefined) return found;
    }
  }
  return {};
}

function maybeRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "" || text[0] !== "{") return null;
    try {
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (key === "" || typeof rawValue !== "string") continue;
    const mapped = rawValue.trim();
    if (mapped === "") continue;
    out[key] = mapped;
  }
  return out;
}

/**
 * Read `expression_map` / `viseme_map` from the loaded look (or body): the
 * resolved look's top-level fields and the authored `manifest` object (object
 * or JSON string) are both accepted, top-level winning.
 */
function readChannelMaps(source: unknown): {
  expressionMap: Record<string, string>;
  visemeMap: Record<string, string>;
} {
  const expressionMap: Record<string, string> = {};
  const visemeMap: Record<string, string> = {};
  const root = maybeRecord(source);
  if (!root) return { expressionMap, visemeMap };
  const authored = maybeRecord(root.manifest);
  for (const layer of [authored, root]) {
    if (!layer) continue;
    Object.assign(expressionMap, asStringMap(layer.expression_map ?? layer.expressionMap));
    Object.assign(visemeMap, asStringMap(layer.viseme_map ?? layer.visemeMap));
  }
  return { expressionMap, visemeMap };
}

function snapshotVisibility(root: VrmNodeLike): Map<VrmNodeLike, boolean> {
  const map = new Map<VrmNodeLike, boolean>();
  walkNodes(root, (node) => {
    map.set(node, node.visible !== false);
  });
  return map;
}

function restoreVisibility(map: Map<VrmNodeLike, boolean>): void {
  for (const [node, visible] of map) node.visible = visible;
}

function safeDispose(model: LoadedVrmModel | null | undefined): void {
  if (!model) return;
  try {
    model.dispose?.();
  } catch {
    // Teardown must never throw.
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The `vrm` adapter. Exported so tests can construct it without the registry. */
export class VrmAdapter implements StageAdapter {
  readonly variant = VRM_VARIANT;

  private readonly log: VrmLog;
  private readonly loadModel: VrmModelLoader;
  private readonly usingDefaultLoader: boolean;
  private readonly fetchBytes: VrmBytesFetch | undefined;
  private readonly inspectModel: VrmModelInspector | undefined;
  private readonly emitHostEvent: (event: StageHostEvent) => void;
  private readonly reportAdapterError: (error: unknown) => void;
  private readonly viewportFactory: VrmViewportFactory;
  private readonly motion: VrmMotionOptions;
  private readonly now: () => number;
  /** The stage's transition budget (ms): the crossfade used when no transition was requested. */
  private readonly transitionMs: number;
  /** The last crossfade budget passed to `transition()` (initially the stage budget). */
  private lastCrossfadeMs: number;
  /** Blink switch (0.6.0): default on; applied to every rig the adapter creates. */
  private blinkEnabled = true;
  /** Current resolved render settings (0.7.0). */
  private renderSettings: ResolvedRenderSettings = resolveRenderSettings(null);
  /** The last document/setRender input, kept so a model change can re-resolve. */
  private renderInput: RenderSettings | null = null;
  /** Model-derived built-in style (0.12.1, D309): anime with toon materials, else pbr. */
  private builtInStyle: RenderStyle = RENDER_DEFAULTS.style;
  /** Current camera view request (D295, 0.9.0); kept across garment/stance changes. */
  private viewRequest: VrmViewRequest = { kind: "body" };

  private session: VrmSession | null = null;
  private viewport: VrmViewport | null = null;
  /** Last stance applied to the session (0.13.0): a change resets the springs. */
  private lastStance = "";
  private mounted = false;
  private destroyed = false;
  private status: VrmAdapterStatus = "idle";
  private loadToken = 0;
  private modelLoads = 0;
  private issues: VrmManifestIssue[] = [];
  private readonly warnings: string[] = [];
  private readonly logged = new Set<string>();
  /** Texture quality context of the mounted/last load (0.8.0). */
  private textureContext: TextureLoadContext | null = null;
  /** Actual cap of the currently ready model (longest edge, px). */
  private textureCap: number | null = null;
  /** Why the current cap was chosen (level / auto / shortage). */
  private textureReason: TextureQualityReason | null = null;
  private retryingTextureShortage = false;

  constructor(createOptions: AdapterCreateOptions, options: VrmAdapterOptions = {}) {
    this.log = options.log ?? defaultLog();
    const fetchBytes = options.fetchBytes;
    this.fetchBytes = fetchBytes;
    this.usingDefaultLoader = options.loadModel === undefined;
    this.loadModel =
      options.loadModel ??
      (typeof fetchBytes === "function"
        ? (url, format, loadOptions) => loadVrmModel(url, format, { ...loadOptions, fetchBytes })
        : defaultVrmModelLoader);
    this.inspectModel = options.inspectModel;
    this.emitHostEvent = options.onEvent ?? createOptions.emitEvent ?? (() => {});
    this.reportAdapterError = options.onError ?? createOptions.reportError ?? (() => {});
    this.viewportFactory = options.createViewport ?? defaultVrmViewportFactory;
    this.motion = options.motion ?? {};
    this.now =
      typeof createOptions.now === "function" ? createOptions.now : () => Date.now();
    const budget = createOptions.transitionMs;
    this.transitionMs =
      typeof budget === "number" && Number.isFinite(budget) && budget >= 0 ? budget : 0;
    this.lastCrossfadeMs = this.transitionMs;
  }

  // -------------------------------------------------------------------------
  // StageAdapter
  // -------------------------------------------------------------------------

  async mount(target: StageMountTarget, _state: AvatarStageState): Promise<void> {
    this.assertAlive();
    let viewport: VrmViewport | null;
    try {
      viewport = this.viewportFactory(target);
    } catch (cause) {
      this.viewport = null;
      this.mounted = false;
      throw new VrmAdapterError("mount_failed", "the VRM renderer failed to initialize", {
        cause,
      });
    }
    if (!viewport) {
      // A blank stage must never reach ready: without a WebGL2 canvas there is
      // nothing to draw.
      this.viewport = null;
      this.mounted = false;
      throw new VrmAdapterError(
        "mount_failed",
        "no WebGL2 canvas: the VRM renderer needs a WebGL2 canvas on the mount target, or a container element it can append a canvas to",
      );
    }
    this.viewport = viewport;
    this.mounted = true;
    this.bindViewport(viewport);
    this.pushRender();
    this.pushView(0);
    // The model is shown again (0.13.0): its springs start from rest, not
    // from wherever they were when the model was last hidden.
    this.resetSpringBones();
    this.draw(0);
  }

  update(state: AvatarStageState, dtMs: number): void {
    if (this.destroyed) return;
    const dtSeconds = Math.max(0, dtMs) / 1000;
    if (this.syncStance(state.stance)) this.resetSpringManager();
    const session = this.session;
    const vrm = session?.primary.vrm ?? null;
    const rig = session?.rig ?? null;
    if (rig) {
      rig.setSpeakingActive(state.speaking.active === true);
      // The stage only calls `transition()` when the state's pose changes. A
      // fresh rig (a new session) starts neutral, so bring it to the state's
      // expression key and intensity first; an empty key leaves the rig as it is.
      const key = state.expression.key;
      const intensity = state.expression.intensity;
      if (
        typeof key === "string" &&
        key !== "" &&
        (key !== rig.getExpressionKey() ||
          (typeof intensity === "number" && intensity !== rig.getExpressionIntensity()))
      ) {
        try {
          rig.setExpression(key, this.lastCrossfadeMs, intensity);
        } catch (cause) {
          this.warn(`vrm: expression update failed: ${errorMessage(cause)}`);
        }
      }
      // The viewer's eyes in every view: the viewport exposes the camera's
      // world position (0.15.0); the speaking return is timed by `until` when
      // a duration exists.
      let viewer: readonly [number, number, number] | null = null;
      let viewerError: string | null = null;
      try {
        viewer = this.viewport?.getCameraWorldPosition?.() ?? null;
      } catch (cause) {
        viewer = null;
        viewerError = errorMessage(cause);
        this.warn(`vrm: camera world position failed: ${viewerError}`);
      }
      rig.setViewerPosition(viewer, viewerError);
      let speakingUntil: number | null = null;
      if (
        state.speaking.active === true &&
        typeof state.speaking.until === "number" &&
        Number.isFinite(state.speaking.until)
      ) {
        const remainingSeconds = Math.max(0, (state.speaking.until - this.now()) / 1000);
        speakingUntil = rig.getElapsedSeconds() + remainingSeconds;
      }
      try {
        rig.update(dtMs, {
          speaking: state.speaking.active === true,
          listening: state.listening === true,
          thinking: state.thinking === true,
          speakingUntil,
        });
      } catch (cause) {
        this.warn(`vrm: motion update failed: ${errorMessage(cause)}`);
      }
    }
    if (vrm && typeof vrm.update === "function") {
      // The motion rig keeps the real delta above; the springs get at most
      // 50 ms per frame so a stall cannot hand them a leap (0.13.0).
      const springDtSeconds = Number.isFinite(dtSeconds)
        ? Math.min(VRM_MAX_SPRING_STEP_SECONDS, dtSeconds)
        : 0;
      try {
        vrm.update(springDtSeconds);
      } catch (cause) {
        this.warn(`vrm: model update failed: ${errorMessage(cause)}`);
      }
    }
    if (rig) {
      // The VRM expression manager clears and reapplies its bound morphs in
      // `vrm.update`; raw face-channel morphs go on after it.
      try {
        rig.applyFace();
      } catch (cause) {
        this.warn(`vrm: face update failed: ${errorMessage(cause)}`);
      }
    }
    this.draw(dtSeconds);
  }

  /** Mouth (viseme) channel: applied by the rig; never writes an emotion preset. */
  setSpeaking(viseme: Viseme | null, amplitude: number): void {
    if (this.destroyed) return;
    const rig = this.session?.rig ?? null;
    if (!rig) return;
    rig.setSpeaking(viseme, amplitude);
  }

  async loadAppearance(manifest: AppearanceManifest | AppearanceDocument): Promise<void> {
    if (this.destroyed) return;
    const token = ++this.loadToken;
    this.status = "loading";
    this.retryingTextureShortage = false;
    try {
      const target = this.resolveTarget(manifest);
      if (this.tryReuseLook(target)) return;
      const prepared = await this.prepareTextureLoad(target);
      if (this.destroyed || token !== this.loadToken) return;
      const context: TextureLoadContext = {
        target,
        requestedQuality: prepared.quality,
        budgetBytes: prepared.budgetBytes,
        textures: prepared.textures,
      };
      this.textureContext = context;
      const plan = planTextureQuality(context.textures, {
        quality: context.requestedQuality,
        budgetBytes: context.budgetBytes,
      });
      await this.loadTargetWithRetries(
        target,
        token,
        context,
        plan.cap,
        plan.reason,
        prepared.buffers,
      );
    } catch (error) {
      if (token === this.loadToken && !this.destroyed) {
        // Never leave a bare body or a stale outfit on screen after a failed load:
        // drop the session and draw the cleared scene so no stale frame stays.
        this.clearSession();
        this.status = "failed";
        this.draw(0);
      }
      if (error instanceof VrmAdapterError) throw error;
      throw new VrmAdapterError("model_load_failed", errorMessage(error), { cause: error });
    }
  }

  /** Pose channel: blend the rig toward the state's expression key and intensity. */
  transition(state: AvatarStageState, options: TransitionOptions): void {
    if (this.destroyed) return;
    this.lastCrossfadeMs = options.crossfadeMs;
    // A stance change is a pose jump: reset the springs once, in the frame the
    // new stance is applied (0.13.0). update() sees the same stance afterwards.
    if (this.syncStance(state.stance)) this.resetSpringManager();
    const rig = this.session?.rig ?? null;
    if (!rig) return;
    rig.setSpeakingActive(state.speaking.active === true);
    rig.setExpression(
      state.expression.key,
      options.crossfadeMs,
      state.expression.intensity,
    );
  }

  /**
   * Return the model's spring bones to their rest state (0.13.0, 7-5). A
   * no-op when the model carries no spring bone manager or the seam has no
   * `reset`; the explicit hook a teleport will call later.
   */
  resetSpringBones(): void {
    if (this.destroyed) return;
    this.resetSpringManager();
  }

  /** Record the applied stance; true when it changed since the last frame. */
  private syncStance(stance: string | null): boolean {
    const next = typeof stance === "string" ? stance : "";
    if (next === this.lastStance) return false;
    this.lastStance = next;
    return true;
  }

  /** Call the spring manager's reset through the seam; no-op when absent. */
  private resetSpringManager(): void {
    const manager = this.session?.primary.vrm?.springBoneManager;
    if (!manager || typeof manager.reset !== "function") return;
    try {
      manager.reset();
    } catch (cause) {
      this.warn(`vrm: spring reset failed: ${errorMessage(cause)}`);
    }
  }

  /**
   * Blink switch (0.6.0): turns the shared blink scheduler on or off. Off stops
   * the scheduler at once and leaves the face as it is (no blink weight).
   * Expression, visemes, stance and idle are untouched.
   */
  setBlink(action: SetBlinkPayload): void {
    if (this.destroyed) return;
    const parsed = parseSetBlinkPayload(action);
    if (!parsed) return;
    this.blinkEnabled = parsed.enabled;
    this.session?.rig?.setBlinkEnabled(parsed.enabled);
  }

  /**
   * Apply render settings without a remount (0.7.0): `{ render }` latest wins,
   * `null` (like `{}`) returns to the built-in Soft look. Invalid fields are
   * dropped with a warning and the rest applies; garments and the live root
   * receive the style immediately.
   */
  setRender(action: SetRenderPayload): void {
    if (this.destroyed) return;
    const issues: RenderIssue[] = [];
    const parsed = parseSetRenderPayload(action, issues);
    if (!parsed) return;
    for (const issue of issues) {
      this.warn(`vrm: render ${issue.path}: ${issue.message}`);
    }
    this.renderInput = parsed.render;
    this.recomputeRender();
    this.pushRender();
    this.draw(0);
  }

  /**
   * The pose probe (0.14.0, a test aid for the emulator run): additive head and
   * hips rotations in degrees, smoothed by the motion rig. A new look creates
   * a new session whose rig starts at zero. Invalid fields are dropped with a
   * warning; the rest applies.
   */
  setPoseProbe(action: SetPoseProbePayload): void {
    if (this.destroyed) return;
    const issues: PoseProbeIssue[] = [];
    const parsed = parseSetPoseProbePayload(action, issues);
    if (!parsed) return;
    for (const issue of issues) {
      this.warn(`vrm: pose probe ${issue.path}: ${issue.message}`);
    }
    this.session?.rig?.setPoseProbe(parsed);
  }

  /** The applied pose probe in degrees (0.14.0; all 0 before a model loads). */
  getPoseProbe(): PoseProbeAngles {
    return this.session?.rig?.getPoseProbe() ?? {
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      hipsYaw: 0,
    };
  }

  /** The applied gaze (0.15.0), for the stage's snapshot. */
  getGaze(): StageGazeState {
    const report = this.session?.rig?.getGazeReport();
    if (!report) return { kind: "none", yaw: 0, pitch: 0, headShare: 0 };
    return {
      kind: report.kind,
      yaw: report.yaw,
      pitch: report.pitch,
      headShare: report.headShare,
    };
  }

  /** The life layer's idle mode (0.15.0), for the stage's snapshot. */
  getLife(): VrmLifeDiagnostics {
    return this.session?.rig?.getLifeReport() ?? { idle: "none" };
  }

  /**
   * The effective built-in style of the loaded model (0.12.1, D309): `"anime"`
   * when the appearance has at least one toon material, else `"pbr"`.
   */
  getBuiltInStyle(): RenderStyle {
    return this.builtInStyle;
  }

  /**
   * Answer the core view selection (D295, 0.9.0): `face` frames the head and
   * shoulders (head ~60 % of the view height, upper part, centred); `body`,
   * `null` or an empty name restore today's full-model 10 %-margin framing;
   * other named manifest views use their geometry when it validates. An
   * unknown or malformed view changes nothing and warns once (the deduped log
   * keeps repeated identical unknowns to one warning).
   */
  setView(
    view: ViewTarget | null,
    options: ViewApplyOptions = {},
  ): ViewApplyResult {
    if (this.destroyed) {
      return { ok: false, code: "destroyed", reason: "vrm adapter was destroyed" };
    }
    const resolution = resolveVrmViewInput(view, this.sessionViewPresets());
    if (!resolution.ok) {
      this.warn(resolution.message);
      return { ok: false, code: resolution.code, reason: resolution.reason };
    }
    this.viewRequest = resolution.request;
    const durationMs =
      typeof options.durationMs === "number" && Number.isFinite(options.durationMs)
        ? Math.max(0, options.durationMs)
        : 0;
    this.pushView(durationMs);
    this.draw(0);
    return { ok: true, view: cloneViewPreset(resolution.view), applied: true };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.status = "destroyed";
    this.retryingTextureShortage = false;
    this.textureContext = null;
    this.clearSession();
    try {
      this.viewport?.dispose();
    } catch {
      // Teardown must never throw.
    }
    this.viewport = null;
    this.mounted = false;
  }

  // -------------------------------------------------------------------------
  // bundle-facing API
  // -------------------------------------------------------------------------

  /**
   * Remove one worn garment from the current form B scene: detach its root,
   * dispose its model and re-evaluate the `hides` across the remaining scene
   * (a node only the removed garment named is shown again). Returns whether a
   * garment was removed.
   */
  removeGarment(garmentId: string): boolean {
    const session = this.session;
    if (!session || session.form !== "b") return false;
    const index = session.garments.findIndex(
      (garment) => garment.id === garmentId || garment.libraryItemId === garmentId,
    );
    if (index < 0) return false;
    const [removed] = session.garments.splice(index, 1);
    if (removed) {
      detachGarment(session.root, removed.model.root);
      safeDispose(removed.model);
    }
    this.applyGarmentHides(session);
    this.draw(0);
    return true;
  }

  /**
   * Switch garments of the mounted form B outfit without a remount (0.5.0):
   * a loaded garment becomes visible when its id is in `garments` and hidden
   * otherwise, the hidden nodes are recomputed from the on garments' `hides`
   * alone, and the off garments' own meshes are hidden (the off garments stay
   * attached to the body skeleton). Unknown ids and an action for a different
   * appearance are ignored with a warning; forms R and S are a no-op.
   * Expression, visemes, blink and idle motion are never touched.
   */
  setGarments(action: SetGarmentsPayload): void {
    if (this.destroyed) return;
    const session = this.session;
    if (!session || session.form !== "b") return;
    const parsed = parseSetGarmentsPayload(action);
    if (!parsed) return;
    if (session.appearanceId !== null && parsed.appearance_id !== session.appearanceId) {
      this.warn(
        `vrm: setGarments for appearance "${parsed.appearance_id}" ignored; the mounted appearance is "${session.appearanceId}"`,
      );
      return;
    }

    const onIds = new Set(parsed.garments);
    const unknown: string[] = [];
    for (const id of [...parsed.garments, ...parsed.garments_off]) {
      const known = session.garments.some(
        (garment) => garment.libraryItemId === id || garment.id === id,
      );
      if (!known && !unknown.includes(id)) unknown.push(id);
    }
    for (const id of unknown) {
      this.warn(`vrm: setGarments ignores unknown garment "${id}"`);
    }

    for (const garment of session.garments) {
      garment.on =
        (garment.libraryItemId !== null && onIds.has(garment.libraryItemId)) ||
        onIds.has(garment.id);
    }
    this.applyGarmentHides(session);
    this.draw(0);
  }

  /** The root node of the currently loaded model (null before the first load). */
  getSceneRoot(): VrmNodeLike | null {
    return this.session?.root ?? null;
  }

  /** Diagnostics for tests and host debug panels. */
  getDiagnostics(): VrmAdapterDiagnostics {
    return {
      status: this.status,
      mounted: this.mounted,
      destroyed: this.destroyed,
      form: this.session?.form ?? null,
      libraryItemId: this.session?.libraryItemId ?? null,
      state: this.session?.state ?? null,
      garmentIds: this.session ? this.session.garments.map((garment) => garment.id) : [],
      garmentsOn: this.session
        ? this.session.garments.filter((garment) => garment.on).map((garment) => garment.id)
        : [],
      garmentsOff: this.session
        ? this.session.garments.filter((garment) => !garment.on).map((garment) => garment.id)
        : [],
      hiddenNodes: this.session ? [...this.session.hiddenNodes] : [],
      warnings: [...this.warnings],
      modelLoads: this.modelLoads,
      issues: [...this.issues],
      motion: this.session?.rig?.getDiagnostics() ?? {
        restPose: false,
        expression: "neutral",
        blink: false,
        poseProbe: { headYaw: 0, headPitch: 0, headRoll: 0, hipsYaw: 0 },
        gaze: {
          kind: "none",
          yaw: 0,
          pitch: 0,
          headShare: 0,
          camera: "unavailable",
          cameraError: null,
        },
        life: { idle: "none" },
        state: { listening: false, thinking: false, speaking: false },
      },
      poseProbe: this.getPoseProbe(),
      render: {
        ...this.renderSettings,
        outline: { ...this.renderSettings.outline },
        shading: { ...this.renderSettings.shading },
        light: { ...this.renderSettings.light },
        tone: { ...this.renderSettings.tone },
      },
      builtInStyle: this.builtInStyle,
      textureQuality: this.textureDiagnostics(),
    };
  }

  // -------------------------------------------------------------------------
  // loading
  // -------------------------------------------------------------------------

  private resolveTarget(input: unknown): VrmTarget {
    const refusal = vrmAppearanceRefusal(input);
    if (refusal !== null) {
      throw new VrmAdapterError("unsupported_document", refusal);
    }
    const parsed = parseVrmAppearance(input);
    if (!parsed) {
      throw new VrmAdapterError("unsupported_document", "the document is not a VRM appearance");
    }
    const raw = maybeRecord(input);
    return {
      form: parsed.form,
      appearanceId: parsed.appearanceId,
      stance: parsed.stance,
      state: parsed.state,
      look: parsed.look,
      body: parsed.body,
      garments: parsed.garments,
      garmentsOff: parsed.garmentsOff,
      issues: parsed.issues,
      renderRaw: raw?.render,
      textureQualityRaw: raw?.textureQuality,
      textureBudgetRaw: raw?.textureBudgetBytes,
    };
  }

  /** Form S state switch on an already-loaded look: no model reload (6-2). */
  private tryReuseLook(target: VrmTarget): boolean {
    if (target.form === "b") return false;
    const look = target.look;
    const source = look?.source;
    const existing = this.session;
    if (
      !look ||
      !source ||
      !existing ||
      (existing.form !== "r" && existing.form !== "s") ||
      existing.sourceUrl !== source.url
    ) {
      return false;
    }
    this.recordIssues(look.issues);
    restoreVisibility(existing.authoredVisibility);
    const hidden = this.applyLookVisibility(existing.root, look, target.state);
    existing.form = target.form;
    existing.appearanceId = target.appearanceId;
    existing.manifest = look;
    existing.state = target.state;
    existing.libraryItemId = look.libraryItemId;
    existing.hiddenNodes = hidden;
    if (existing.rig) this.appendMissingMorphIssues(existing.rig, look);
    this.evaluateBuiltInStyle([existing.primary, ...existing.garments.map((garment) => garment.model)]);
    this.setDocumentRender(target.renderRaw);
    this.status = "ready";
    this.pushRender();
    this.draw(0);
    return true;
  }

  /**
   * Read the model's texture sizes before any decode and resolve the quality
   * and budget. The default loader fetches each model file once here and
   * passes the bytes to parsing; an injected loader may supply `inspectModel`.
   */
  private async prepareTextureLoad(target: VrmTarget): Promise<{
    quality: TextureQuality;
    budgetBytes: number;
    textures: TextureImageInfo[];
    buffers: Map<string, ArrayBuffer> | null;
  }> {
    const parsedQuality = parseTextureQuality(target.textureQualityRaw);
    if (parsedQuality.warning) this.warn(`vrm: ${parsedQuality.warning}`);
    const budget = resolveTextureBudgetBytes(target.textureBudgetRaw);
    if (budget.warning) this.warn(`vrm: ${budget.warning}`);

    const sources = this.modelSourcesForTarget(target);
    const textures: TextureImageInfo[] = [];
    let buffers: Map<string, ArrayBuffer> | null = null;
    if (this.usingDefaultLoader) {
      buffers = await this.prefetchModelBuffers(sources);
      for (const entry of sources) {
        const buffer = buffers.get(entry.source.url);
        if (buffer) textures.push(...parseGlbTextureImages(buffer));
      }
    } else if (this.inspectModel) {
      for (const entry of sources) {
        try {
          const found = await this.inspectModel(entry.source.url, entry.source.format);
          if (!Array.isArray(found)) continue;
          for (const item of found) {
            if (
              !item ||
              typeof item.width !== "number" ||
              typeof item.height !== "number" ||
              !Number.isFinite(item.width) ||
              !Number.isFinite(item.height) ||
              item.width <= 0 ||
              item.height <= 0
            ) {
              continue;
            }
            textures.push({
              ...item,
              name: typeof item.name === "string" ? item.name : "",
            });
          }
        } catch (cause) {
          this.warn(
            `vrm: texture inspection failed for ${entry.source.url}: ${errorMessage(cause)}`,
          );
        }
      }
    }
    return {
      quality: parsedQuality.quality,
      budgetBytes: budget.budgetBytes,
      textures,
      buffers,
    };
  }

  private modelSourcesForTarget(target: VrmTarget): ModelSourceEntry[] {
    const entries: ModelSourceEntry[] = [];
    if (target.form === "b") {
      const bodySource = target.body?.source;
      if (bodySource) {
        entries.push({ source: bodySource, label: "body", errorCode: "model_load_failed" });
      }
      for (const garment of [...target.garments, ...target.garmentsOff]) {
        const source = garment.source;
        if (!source) continue;
        entries.push({
          source,
          label: `garment ${garment.libraryItemId ?? source.url}`,
          errorCode: "garment_load_failed",
        });
      }
      return entries;
    }
    const source = target.look?.source;
    if (source) entries.push({ source, label: "look", errorCode: "model_load_failed" });
    return entries;
  }

  private async prefetchModelBuffers(
    sources: readonly ModelSourceEntry[],
  ): Promise<Map<string, ArrayBuffer>> {
    const buffers = new Map<string, ArrayBuffer>();
    for (const entry of sources) {
      if (buffers.has(entry.source.url)) continue;
      try {
        buffers.set(entry.source.url, await this.fetchModelBuffer(entry.source.url));
      } catch (cause) {
        throw new VrmAdapterError(
          entry.errorCode,
          `failed to load the ${entry.label} model: ${entry.source.url}`,
          { cause },
        );
      }
    }
    return buffers;
  }

  private async fetchModelBuffer(url: string): Promise<ArrayBuffer> {
    const fetchBytes = this.fetchBytes;
    if (typeof fetchBytes === "function") {
      let response: Response;
      try {
        response = await fetchBytes(url);
      } catch (cause) {
        throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
      }
      if (!response || response.ok !== true) {
        throw new VrmRuntimeLoadError(
          `failed to load the model: ${url} (status ${response?.status ?? "unknown"})`,
        );
      }
      try {
        return await response.arrayBuffer();
      } catch (cause) {
        throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
      }
    }
    const fetchFn = (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof fetchFn !== "function") {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`);
    }
    let response: Response;
    try {
      response = await fetchFn(url);
    } catch (cause) {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
    }
    if (!response || response.ok !== true) {
      throw new VrmRuntimeLoadError(
        `failed to load the model: ${url} (status ${response?.status ?? "unknown"})`,
      );
    }
    try {
      return await response.arrayBuffer();
    } catch (cause) {
      throw new VrmRuntimeLoadError(`failed to load the model: ${url}`, { cause });
    }
  }

  private async loadTargetWithRetries(
    target: VrmTarget,
    token: number,
    context: TextureLoadContext,
    initialCap: number,
    initialReason: TextureQualityReason,
    initialBuffers: Map<string, ArrayBuffer> | null,
  ): Promise<void> {
    let cap = initialCap;
    let reason: TextureQualityReason = initialReason;
    let buffers = initialBuffers;
    while (true) {
      try {
        if (this.usingDefaultLoader && !buffers) {
          buffers = await this.prefetchModelBuffers(this.modelSourcesForTarget(target));
        }
        const loaded = await this.loadTargetAtCap(target, token, cap, buffers);
        if (!loaded || this.destroyed || token !== this.loadToken) {
          buffers?.clear();
          return;
        }
        this.status = "ready";
        this.textureCap = cap;
        this.textureReason = reason;
        this.pushRender();
        this.draw(0, true);
        this.emitTextureNotice(context, cap, reason);
        buffers?.clear();
        return;
      } catch (error) {
        if (this.destroyed || token !== this.loadToken) throw error;
        if (isGraphicsMemoryError(error)) {
          const next = nextTextureCap(cap);
          if (next === null) {
            const memoryError = new VrmAdapterError(
              "texture_memory_exhausted",
              `texture memory exhausted at the ${cap}px floor: ${textureErrorText(error)}`,
              { cause: error },
            );
            this.warn(`vrm: texture memory exhausted at ${cap}px`);
            this.notifyAdapterError(memoryError);
            throw memoryError;
          }
          this.warn(`vrm: texture memory shortage at ${cap}px; stepping down to ${next}px`);
          reason = "shortage";
          cap = next;
          buffers?.clear();
          buffers = null;
          this.clearSession();
          try {
            this.viewport?.render(null, 0);
          } catch {
            // the old context may be gone; the retry will draw anew
          }
          continue;
        }
        throw error;
      }
    }
  }

  private async loadTargetAtCap(
    target: VrmTarget,
    token: number,
    cap: number,
    buffers: Map<string, ArrayBuffer> | null,
  ): Promise<boolean> {
    if (target.form === "b") return this.loadFormBAtCap(target, token, cap, buffers);
    return this.loadLookAtCap(target, token, cap, buffers);
  }

  private async loadLookAtCap(
    target: VrmTarget,
    token: number,
    cap: number,
    buffers: Map<string, ArrayBuffer> | null,
  ): Promise<boolean> {
    const look = target.look;
    if (!look) {
      throw new VrmAdapterError("unsupported_document", "the document has no look");
    }
    this.recordIssues(look.issues);
    const source = look.source;
    if (!source) {
      throw new VrmAdapterError("missing_source", "the look has no model asset");
    }
    const model = await this.loadModelOrThrow(
      source,
      "model_load_failed",
      "look",
      cap,
      buffers?.get(source.url),
    );
    if (this.destroyed || token !== this.loadToken) {
      safeDispose(model);
      return false;
    }
    const authoredVisibility = snapshotVisibility(model.root);
    const hidden = this.applyLookVisibility(model.root, look, target.state);
    this.replaceSession({
      form: target.form,
      appearanceId: target.appearanceId,
      root: model.root,
      primary: model,
      garments: [],
      manifest: look,
      sourceUrl: source.url,
      libraryItemId: look.libraryItemId,
      state: target.state,
      hiddenNodes: hidden,
      authoredVisibility,
      rig: null,
    });
    this.lastStance = target.stance;
    this.evaluateBuiltInStyle([model]);
    this.setDocumentRender(target.renderRaw);
    return true;
  }

  private async loadFormBAtCap(
    target: VrmTarget,
    token: number,
    cap: number,
    buffers: Map<string, ArrayBuffer> | null,
  ): Promise<boolean> {
    const body = target.body;
    if (!body) {
      throw new VrmAdapterError("unsupported_document", "the document has no body");
    }
    this.recordIssues(body.issues);
    const bodySource = body.source;
    if (!bodySource) {
      throw new VrmAdapterError("missing_source", "the body has no model asset");
    }

    const bodyModel = await this.loadModelOrThrow(
      bodySource,
      "model_load_failed",
      "body",
      cap,
      buffers?.get(bodySource.url),
    );
    if (this.destroyed || token !== this.loadToken) {
      safeDispose(bodyModel);
      return false;
    }

    // Every skeleton of the body (0.13.0): garment bones are shared by name
    // across all of them, so a simulated bone on any body skeleton carries
    // the garment that names it.
    const bodySkeletons = findSkeletons(bodyModel.root);
    const bodySkeleton = bodySkeletons.length > 0 ? bodySkeletons : null;
    const bodyArmature = body.armature ?? fitsBodyArmature(body.raw);
    const loadedGarments: VrmGarmentSession[] = [];
    // Every garment of the outfit is loaded and attached at mount — the on
    // garments visible, the off garments hidden — so a later switch never
    // reloads the body.
    const plannedGarments: Array<{ manifest: VrmManifest; on: boolean }> = [
      ...target.garments.map((manifest) => ({ manifest, on: true })),
      ...target.garmentsOff.map((manifest) => ({ manifest, on: false })),
    ];
    try {
      for (const planned of plannedGarments) {
        const garment = planned.manifest;
        this.recordIssues(garment.issues);
        const garmentSource = garment.source;
        const label = garment.libraryItemId ?? garmentSource?.url ?? "garment";
        if (!garmentSource) {
          throw new VrmAdapterError("missing_source", `garment ${label} has no model asset`);
        }
        const garmentModel = await this.loadModelOrThrow(
          garmentSource,
          "garment_load_failed",
          `garment ${label}`,
          cap,
          buffers?.get(garmentSource.url),
        );
        if (this.destroyed || token !== this.loadToken) {
          safeDispose(garmentModel);
          throw new VrmAdapterError("destroyed", "vrm adapter was destroyed");
        }

        // Armature comparison: a mismatch is a warning, not a failure (R29).
        const garmentArmature = garment.armature ?? fitsBodyArmature(garment.raw);
        if (bodyArmature && garmentArmature) {
          const comparison = compareArmatures(bodyArmature, garmentArmature);
          if (!comparison.compatible) {
            this.warn(
              `vrm: garment ${label} armature mismatch (${comparison.reasons.join("; ")}); attaching anyway`,
            );
          }
        } else {
          this.warn(
            `vrm: garment ${label} armature signature missing; attaching without comparison`,
          );
        }

        const attach = attachGarment(bodyModel.root, garmentModel.root, bodySkeleton);
        if (!bodySkeleton) {
          this.warn(`vrm: the body has no skeleton; garment ${label} attached without skinning`);
        } else if (attach.missingBones > 0) {
          this.warn(
            `vrm: garment ${label} has ${attach.missingBones} bone(s) not on the body; kept as-is`,
          );
        }
        loadedGarments.push({
          id: garment.libraryItemId ?? garmentSource.url,
          libraryItemId: garment.libraryItemId,
          model: garmentModel,
          manifest: garment,
          on: planned.on,
        });
      }
    } catch (error) {
      // A clothed outfit is never shown without its garments: drop the body too.
      for (const garment of loadedGarments) safeDispose(garment.model);
      safeDispose(bodyModel);
      throw error;
    }

    const session: VrmSession = {
      form: "b",
      appearanceId: target.appearanceId,
      root: bodyModel.root,
      primary: bodyModel,
      garments: loadedGarments,
      manifest: body,
      sourceUrl: bodySource.url,
      libraryItemId: body.libraryItemId,
      state: null,
      hiddenNodes: [],
      authoredVisibility: snapshotVisibility(bodyModel.root),
      rig: null,
    };
    this.applyGarmentHides(session);
    this.replaceSession(session);
    this.lastStance = target.stance;
    this.evaluateBuiltInStyle([
      bodyModel,
      ...loadedGarments.map((garment) => garment.model),
    ]);
    this.setDocumentRender(target.renderRaw);
    return true;
  }

  private async loadModelOrThrow(
    source: VrmModelSource,
    code: "model_load_failed" | "garment_load_failed",
    what: string,
    textureCap: number,
    buffer?: ArrayBuffer,
  ): Promise<LoadedVrmModel> {
    this.modelLoads += 1;
    try {
      const model = await this.loadModel(source.url, source.format, {
        textureCap,
        ...(buffer !== undefined ? { buffer } : {}),
      });
      if (!model || !model.root) {
        throw new Error("the loader returned no model root");
      }
      return model;
    } catch (cause) {
      throw new VrmAdapterError(code, `failed to load the ${what} model: ${source.url}`, {
        cause,
      });
    }
  }

  private emitTextureNotice(
    context: TextureLoadContext,
    cap: number,
    reason: TextureQualityReason,
  ): void {
    const notice = buildTextureQualityNotice(
      context.textures,
      context.requestedQuality,
      cap,
      reason,
    );
    if (notice.shrunk > 0 || reason === "shortage") {
      try {
        this.emitHostEvent({ type: "texture_quality", payload: notice });
      } catch {
        // a host callback must not fail the load
      }
    }
  }

  private notifyAdapterError(error: unknown): void {
    try {
      this.reportAdapterError(error);
    } catch {
      // a host callback must not throw into the adapter
    }
  }

  private textureDiagnostics(): VrmTextureQualityDiagnostics | null {
    const context = this.textureContext;
    const cap = this.textureCap;
    if (!context || cap === null) return null;
    return {
      quality: context.requestedQuality,
      cap,
      shrunk: countShrunkTextures(context.textures, cap),
      estimatedBytes: estimateTextureBytes(context.textures, cap),
      originalEstimatedBytes: estimateTextureBytes(context.textures),
      budgetBytes: context.budgetBytes,
      reason: this.textureReason ?? "auto",
    };
  }

  private bindViewport(viewport: VrmViewport): void {
    try {
      viewport.onGraphicsMemoryError?.((error) => this.handleGraphicsMemoryShortage(error));
    } catch {
      // a host-provided viewport without the hook: only sync draw errors apply
    }
    try {
      viewport.onWarning?.((message) => this.warn(message));
    } catch {
      // a host-provided viewport without the hook: warnings stay adapter-local
    }
  }

  /**
   * Step down one texture level and reload when drawing reports a lost context
   * or graphics out-of-memory. At the 256 px floor it stops and reports
   * `texture_memory_exhausted`.
   */
  private handleGraphicsMemoryShortage(cause: unknown): void {
    if (this.destroyed || this.retryingTextureShortage) return;
    if (this.status !== "ready" || !this.session) return;
    const context = this.textureContext;
    const currentCap = this.textureCap;
    if (!context || currentCap === null) return;
    const next = nextTextureCap(currentCap);
    if (next === null) {
      this.failTextureMemory(currentCap, cause);
      return;
    }
    this.retryingTextureShortage = true;
    void this.retryAtLowerCap(context, currentCap, next).finally(() => {
      this.retryingTextureShortage = false;
    });
  }

  private async retryAtLowerCap(
    context: TextureLoadContext,
    previousCap: number,
    startCap: number,
  ): Promise<void> {
    const target = context.target;
    const token = ++this.loadToken;
    this.status = "loading";
    this.clearSession();
    try {
      this.viewport?.render(null, 0);
    } catch {
      // the lost context may reject the empty draw
    }
    this.warn(
      `vrm: graphics memory shortage at ${previousCap}px; stepping down to ${startCap}px`,
    );
    let cap = startCap;
    let buffers: Map<string, ArrayBuffer> | null = null;
    while (true) {
      if (this.destroyed || token !== this.loadToken) return;
      try {
        if (this.usingDefaultLoader && !buffers) {
          buffers = await this.prefetchModelBuffers(this.modelSourcesForTarget(target));
        }
        const loaded = await this.loadTargetAtCap(target, token, cap, buffers);
        if (!loaded || this.destroyed || token !== this.loadToken) {
          buffers?.clear();
          return;
        }
        this.status = "ready";
        this.textureCap = cap;
        this.textureReason = "shortage";
        this.pushRender();
        this.draw(0, true);
        this.emitTextureNotice(context, cap, "shortage");
        buffers?.clear();
        return;
      } catch (error) {
        if (this.destroyed || token !== this.loadToken) return;
        if (isGraphicsMemoryError(error)) {
          const next = nextTextureCap(cap);
          if (next === null) {
            this.failTextureMemory(cap, error);
            return;
          }
          this.warn(`vrm: texture memory shortage at ${cap}px; stepping down to ${next}px`);
          cap = next;
          buffers?.clear();
          buffers = null;
          this.clearSession();
          try {
            this.viewport?.render(null, 0);
          } catch {
            // context still lost; the next attempt will draw anew
          }
          continue;
        }
        const failure =
          error instanceof VrmAdapterError
            ? error
            : new VrmAdapterError("model_load_failed", errorMessage(error), { cause: error });
        this.clearSession();
        this.status = "failed";
        try {
          this.viewport?.render(null, 0);
        } catch {
          // ignore
        }
        this.warn(`vrm: texture reload failed: ${failure.message}`);
        this.notifyAdapterError(failure);
        return;
      }
    }
  }

  private failTextureMemory(cap: number, cause: unknown): void {
    const error = new VrmAdapterError(
      "texture_memory_exhausted",
      `texture memory exhausted at the ${cap}px floor: ${textureErrorText(cause)}`,
      { cause },
    );
    this.status = "failed";
    this.clearSession();
    this.textureCap = cap;
    try {
      this.viewport?.render(null, 0);
    } catch {
      // context is gone; nothing to draw
    }
    this.warn(`vrm: texture memory exhausted at ${cap}px`);
    this.notifyAdapterError(error);
  }

  // -------------------------------------------------------------------------
  // visibility
  // -------------------------------------------------------------------------

  private applyLookVisibility(
    root: VrmNodeLike,
    manifest: VrmManifest,
    state: string | null,
  ): string[] {
    if (manifest.outfitStates.size === 0) {
      if (state !== null) {
        this.warn(`vrm: state "${state}" requested but the look declares no outfit_states`);
      }
      return [];
    }
    let key = state;
    if (key === null) {
      // Default state: the `"default"` key when declared; without it, no state
      // is applied and every node keeps its authored visibility.
      key = manifest.defaultState;
    } else if (!manifest.outfitStates.has(key)) {
      key = manifest.defaultState;
      this.warn(
        key !== null
          ? `vrm: unknown outfit state "${state}"; using the default state "${key}"`
          : `vrm: unknown outfit state "${state}"; no default state declared, leaving authored visibility`,
      );
    }
    if (key === null) return [];
    const entry = manifest.outfitStates.get(key);
    if (!entry) return [];
    const result = applyOutfitState(root, entry);
    for (const name of result.missing) {
      this.warn(`vrm: outfit state "${key}" names node "${name}" which is not in the model`);
    }
    return entry.hide.filter((name) => result.matched.includes(name));
  }

  private applyGarmentHides(session: VrmSession): void {
    const hides = new Set<string>();
    for (const garment of session.garments) {
      if (!garment.on) continue;
      for (const name of garment.manifest.hides) hides.add(name);
    }
    const roots: VrmNodeLike[] = [session.root];
    for (const garment of session.garments) roots.push(garment.model.root);
    const result = applyHides(roots, hides);
    for (const name of result.missing) {
      this.warn(`vrm: garment hides names node "${name}" which is not in the scene`);
    }
    // Off garments stay attached and skinned but every node in their subtree
    // is hidden (their own meshes included); `applyHides` alone would show
    // them because no on garment names them.
    for (const garment of session.garments) {
      if (!garment.on) setGarmentVisible(garment.model.root, false);
    }
    session.hiddenNodes = result.hidden;
  }

  // -------------------------------------------------------------------------
  // session lifecycle
  // -------------------------------------------------------------------------

  private replaceSession(next: VrmSession): void {
    this.clearSession();
    next.rig = this.createRig(next.primary, next.manifest);
    this.session = next;
    if (next.rig) this.appendMissingMorphIssues(next.rig, next.manifest);
  }

  private clearSession(): void {
    const session = this.session;
    if (!session) return;
    this.session = null;
    session.rig = null;
    for (const garment of session.garments) safeDispose(garment.model);
    safeDispose(session.primary);
    this.builtInStyle = RENDER_DEFAULTS.style;
    this.recomputeRender();
  }

  /**
   * Decide the built-in style from the loaded models (0.12.1, D309): `"anime"`
   * when at least one carries a toon material (`VRMC_materials_mtoon`), else
   * `"pbr"`. The current render input is re-resolved so an absent `style`
   * follows the model while an authored one stays.
   */
  private evaluateBuiltInStyle(models: readonly LoadedVrmModel[]): void {
    const next: RenderStyle = models.some((model) => modelHasToonMaterials(model.root))
      ? "anime"
      : "pbr";
    this.builtInStyle = next;
    this.recomputeRender();
  }

  /** Resolve the last render input against the current model-derived built-in style. */
  private recomputeRender(): void {
    this.renderSettings = resolveRenderSettings(this.renderInput, this.builtInStyle);
  }

  /**
   * Create the motion rig when the primary model has a humanoid or an
   * expression manager; the loaded look's (or body's) channel maps feed it.
   * A plain glTF / garment has neither and gets no rig.
   */
  private createRig(model: LoadedVrmModel, manifest: VrmManifest | null): VrmMotionRig | null {
    const vrm = model.vrm ?? null;
    if (!vrm) return null;
    const hasFaceGrammar =
      (manifest?.expressions.size ?? 0) > 0 ||
      (manifest?.visemes.size ?? 0) > 0 ||
      manifest?.blink != null;
    if (vrm.humanoid == null && vrm.expressionManager == null && !hasFaceGrammar) return null;
    const maps = readChannelMaps(manifest?.raw);
    const behaviourIssues: VrmManifestIssue[] = [];
    const behaviourRaw = readBehaviourRaw(manifest?.raw);
    const behaviour: VrmBehaviourSpec = parseVrmBehaviour(behaviourRaw, behaviourIssues);
    for (const issue of behaviourIssues) {
      this.issues = [...this.issues, issue];
      this.log(`vrm: ${issue.severity} (${issue.code}): ${issue.message}`);
    }
    const rig = new VrmMotionRig(vrm, {
      idle: this.motion.idle,
      random: this.motion.random,
      seed: this.motion.seed,
      expressionMap: maps.expressionMap,
      visemeMap: maps.visemeMap,
      expressions: manifest?.expressions,
      visemes: manifest?.visemes,
      blink: manifest?.blink ?? null,
      behaviour,
      root: model.root,
    });
    if (!this.blinkEnabled) rig.setBlinkEnabled(false);
    return rig;
  }

  /** The first manifest location referencing a morph name (for missing-morph issues). */
  private morphReferencePath(manifest: VrmManifest | null, morph: string): string {
    if (!manifest) return "morphs";
    for (const [key, spec] of manifest.expressions) {
      if (Object.prototype.hasOwnProperty.call(spec.morphs, morph)) {
        return `expressions.${key}.morphs.${morph}`;
      }
      if (Object.prototype.hasOwnProperty.call(spec.mouth, morph)) {
        return `expressions.${key}.mouth.${morph}`;
      }
    }
    for (const [key, spec] of manifest.visemes) {
      if (Object.prototype.hasOwnProperty.call(spec.morphs, morph)) {
        return `visemes.${key}.morphs.${morph}`;
      }
    }
    if (manifest.blink?.morphs && Object.prototype.hasOwnProperty.call(manifest.blink.morphs, morph)) {
      return `blink.morphs.${morph}`;
    }
    return "morphs";
  }

  /** Append one structured issue per raw morph name the loaded model lacks. */
  private appendMissingMorphIssues(rig: VrmMotionRig, manifest: VrmManifest | null): void {
    const missing = rig.getMissingMorphNames();
    if (missing.length === 0) return;
    const issues: VrmManifestIssue[] = missing.map((morph) => ({
      code: "missing_morph",
      severity: "warning",
      path: this.morphReferencePath(manifest, morph),
      message: `morph "${morph}" is not on the model; skipped`,
    }));
    this.issues = [...this.issues, ...issues];
    for (const issue of issues) {
      this.log(`vrm: ${issue.severity} (${issue.code}): ${issue.message}`);
    }
  }

  /**
   * Validate and remember `document.render` at mount (0.7.0). Absent/null is
   * the built-in default, which follows the model since 0.12.1 (Anime for a
   * toon model, else Soft); an authored `style` always wins. Invalid fields are
   * dropped with a warning and the rest applies.
   */
  private setDocumentRender(raw: unknown): void {
    if (raw === undefined || raw === null) {
      this.renderInput = null;
      this.recomputeRender();
      return;
    }
    const result = validateRenderSettings(raw);
    for (const issue of result.issues) {
      this.warn(`vrm: render ${issue.path}: ${issue.message}`);
    }
    this.renderInput = result.settings;
    this.recomputeRender();
  }

  /** Hand the current resolved render settings to the viewport (if it takes them). */
  private pushRender(): void {
    if (!this.viewport) return;
    try {
      this.viewport.setRender?.(this.renderSettings);
    } catch (cause) {
      this.warn(`vrm: render settings failed: ${errorMessage(cause)}`);
    }
  }

  /** Hand the current view request to the viewport (if it takes one). */
  private pushView(durationMs: number): void {
    if (!this.viewport) return;
    try {
      this.viewport.setView?.(this.viewRequest, { durationMs });
    } catch (cause) {
      this.warn(`vrm: view failed: ${errorMessage(cause)}`);
    }
  }

  /** The loaded VRM's head bone (normalized first, then raw, then a `head` node). */
  private headBoneForSession(): VrmBoneNodeLike | null {
    const session = this.session;
    if (!session) return null;
    const humanoid = session.primary.vrm?.humanoid;
    if (humanoid) {
      try {
        const normalized = humanoid.getNormalizedBoneNode?.("head");
        if (normalized) return normalized;
        const raw = humanoid.getRawBoneNode?.("head");
        if (raw) return raw;
      } catch {
        // a partial humanoid: fall through to the node-name fallback
      }
    }
    let found: VrmNodeLike | null = null;
    walkNodes(session.root, (node) => {
      if (found) return;
      if (typeof node.name === "string" && node.name.toLowerCase() === "head") {
        found = node;
      }
    });
    return (found as unknown as VrmBoneNodeLike | null) ?? null;
  }

  /** Resolve manifest-declared views for direct `setView` names (D295). */
  private sessionViewPresets(): ViewPresets {
    const raw = this.session?.manifest.raw;
    if (raw === undefined || raw === null) return resolveViewPresets();
    const fields = viewFieldsFromRaw(raw);
    return resolveViewPresets(fields.views, fields.anchors);
  }

  private draw(dtSeconds: number, throwOnMemory = false): void {
    if (!this.viewport) return;
    try {
      this.viewport.render(
        this.session?.root ?? null,
        dtSeconds,
        this.headBoneForSession(),
      );
    } catch (cause) {
      if (isGraphicsMemoryError(cause)) {
        if (throwOnMemory) throw cause;
        this.handleGraphicsMemoryShortage(cause);
        return;
      }
      this.warn(`vrm: render failed: ${errorMessage(cause)}`);
    }
  }

  private recordIssues(issues: readonly VrmManifestIssue[]): void {
    this.issues = [...issues];
    for (const issue of issues) {
      this.log(`vrm: ${issue.severity} (${issue.code}): ${issue.message}`);
    }
  }

  private warn(message: string): void {
    if (this.logged.has(message)) return;
    this.logged.add(message);
    this.warnings.push(message);
    this.log(message);
  }

  private assertAlive(): void {
    if (this.destroyed) throw new VrmAdapterError("destroyed", "vrm adapter was destroyed");
  }
}

/** Factory registered with the core (`StageAdapterFactory`). */
export function createVrmAdapter(createOptions: AdapterCreateOptions): VrmAdapter {
  return new VrmAdapter(createOptions, readVrmOptions(createOptions.options));
}

/**
 * Register (or re-register) the `vrm` variant. The import side effect in
 * `index.ts` registers once; hosts/tests that reset the registry can call this
 * explicitly.
 */
export function registerVrmAdapter(options: RegisterAdapterOptions = {}): void {
  try {
    registerAdapter(VRM_VARIANT, createVrmAdapter, options);
  } catch (error) {
    if (error instanceof DuplicateAdapterError && options.override !== true) {
      // Already registered by the module side effect: that is the intended state.
      return;
    }
    throw error;
  }
}
