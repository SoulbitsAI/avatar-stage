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
  type SetBlinkPayload,
  type SetGarmentsPayload,
} from "../../events.js";
import type { AvatarStageState } from "../../reducer.js";
import type { Viseme } from "../../viseme.js";
import type { ViewApplyOptions, ViewApplyResult, ViewTarget } from "../../view.js";
import {
  applyHides,
  applyOutfitState,
  attachGarment,
  compareArmatures,
  detachGarment,
  findSkeleton,
  setGarmentVisible,
  walkNodes,
} from "./garment.js";
import {
  VRM_VARIANT,
  fitsBodyArmature,
  parseVrmAppearance,
  vrmAppearanceRefusal,
  type VrmManifest,
  type VrmManifestIssue,
  type VrmModelSource,
} from "./manifest.js";
import {
  VrmMotionRig,
  type VrmMotionDiagnostics,
  type VrmMotionOptions,
} from "./motion.js";
import {
  defaultVrmModelLoader,
  defaultVrmViewportFactory,
  loadVrmModel,
  type LoadedVrmModel,
  type VrmBytesFetch,
  type VrmLog,
  type VrmModelLoader,
  type VrmNodeLike,
  type VrmViewport,
  type VrmViewportFactory,
} from "./runtime.js";

/** Error codes `VrmAdapter` raises. */
export type VrmAdapterErrorCode =
  | "unsupported_document"
  | "missing_source"
  | "model_load_failed"
  | "garment_load_failed"
  | "mount_failed"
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
  /** Motion rig diagnostics (rest pose, active expression, blink). */
  motion: VrmMotionDiagnostics;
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
  const log = raw.log;
  if (typeof log === "function") options.log = log as VrmLog;
  const motionRaw = raw.motion;
  if (motionRaw && typeof motionRaw === "object" && !Array.isArray(motionRaw)) {
    const source = motionRaw as Record<string, unknown>;
    const motion: VrmMotionOptions = {};
    if (typeof source.idle === "boolean") motion.idle = source.idle;
    if (typeof source.random === "function") motion.random = source.random as () => number;
    if (motion.idle !== undefined || motion.random !== undefined) options.motion = motion;
  }
  return options;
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
  private readonly viewportFactory: VrmViewportFactory;
  private readonly motion: VrmMotionOptions;
  /** The stage's transition budget (ms): the crossfade used when no transition was requested. */
  private readonly transitionMs: number;
  /** The last crossfade budget passed to `transition()` (initially the stage budget). */
  private lastCrossfadeMs: number;
  /** Blink switch (0.6.0): default on; applied to every rig the adapter creates. */
  private blinkEnabled = true;

  private session: VrmSession | null = null;
  private viewport: VrmViewport | null = null;
  private mounted = false;
  private destroyed = false;
  private status: VrmAdapterStatus = "idle";
  private loadToken = 0;
  private modelLoads = 0;
  private issues: VrmManifestIssue[] = [];
  private readonly warnings: string[] = [];
  private readonly logged = new Set<string>();

  constructor(createOptions: AdapterCreateOptions, options: VrmAdapterOptions = {}) {
    this.log = options.log ?? defaultLog();
    const fetchBytes = options.fetchBytes;
    this.loadModel =
      options.loadModel ??
      (typeof fetchBytes === "function"
        ? (url, format) => loadVrmModel(url, format, { fetchBytes })
        : defaultVrmModelLoader);
    this.viewportFactory = options.createViewport ?? defaultVrmViewportFactory;
    this.motion = options.motion ?? {};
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
    this.render(0);
  }

  update(state: AvatarStageState, dtMs: number): void {
    if (this.destroyed) return;
    const dtSeconds = Math.max(0, dtMs) / 1000;
    const session = this.session;
    const vrm = session?.primary.vrm ?? null;
    const rig = session?.rig ?? null;
    if (rig) {
      // The stage only calls `transition()` when the state's pose changes. A
      // fresh rig (a new session) starts neutral, so bring it to the state's
      // expression key first; an empty key leaves the rig as it is.
      const key = state.expression.key;
      if (typeof key === "string" && key !== "" && key !== rig.getExpressionKey()) {
        try {
          rig.setExpression(key, this.lastCrossfadeMs);
        } catch (cause) {
          this.warn(`vrm: expression update failed: ${errorMessage(cause)}`);
        }
      }
      try {
        rig.update(dtMs);
      } catch (cause) {
        this.warn(`vrm: motion update failed: ${errorMessage(cause)}`);
      }
    }
    if (vrm && typeof vrm.update === "function") {
      try {
        vrm.update(dtSeconds);
      } catch (cause) {
        this.warn(`vrm: model update failed: ${errorMessage(cause)}`);
      }
    }
    this.render(dtSeconds);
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
    try {
      const target = this.resolveTarget(manifest);
      if (target.form === "b") {
        await this.loadFormB(target, token);
      } else {
        await this.loadLook(target, token);
      }
    } catch (error) {
      if (token === this.loadToken && !this.destroyed) {
        // Never leave a bare body or a stale outfit on screen after a failed load:
        // drop the session and draw the cleared scene so no stale frame stays.
        this.clearSession();
        this.status = "failed";
        this.render(0);
      }
      if (error instanceof VrmAdapterError) throw error;
      throw new VrmAdapterError("model_load_failed", errorMessage(error), { cause: error });
    }
  }

  /** Pose channel: blend the rig toward the state's expression key. */
  transition(state: AvatarStageState, options: TransitionOptions): void {
    if (this.destroyed) return;
    this.lastCrossfadeMs = options.crossfadeMs;
    const rig = this.session?.rig ?? null;
    if (!rig) return;
    rig.setExpression(state.expression.key, options.crossfadeMs);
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
   * The view transform belongs to the VRM renderer work (phase 7-1): the
   * adapter reports `unsupported` instead of throwing, like the sheet adapter.
   */
  setView(_view: ViewTarget, _options: ViewApplyOptions = {}): ViewApplyResult {
    if (this.destroyed) {
      return { ok: false, code: "destroyed", reason: "vrm adapter was destroyed" };
    }
    return {
      ok: false,
      code: "unsupported",
      reason: "the VRM view transform is part of the VRM renderer work (phase 7-1)",
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.status = "destroyed";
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
    this.render(0);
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
    this.render(0);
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
      },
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
    };
  }

  private async loadLook(target: VrmTarget, token: number): Promise<void> {
    const look = target.look;
    if (!look) {
      throw new VrmAdapterError("unsupported_document", "the document has no look");
    }
    this.recordIssues(look.issues);
    const source = look.source;
    if (!source) {
      throw new VrmAdapterError("missing_source", "the look has no model asset");
    }

    // Form S state switch on the already-loaded look: re-apply visibility
    // without reloading the model (6-2: switching outfits switches node
    // visibility without a remount of the model).
    const existing = this.session;
    if (
      existing &&
      (existing.form === "r" || existing.form === "s") &&
      existing.sourceUrl === source.url
    ) {
      restoreVisibility(existing.authoredVisibility);
      const hidden = this.applyLookVisibility(existing.root, look, target.state);
      existing.form = target.form;
      existing.appearanceId = target.appearanceId;
      existing.manifest = look;
      existing.state = target.state;
      existing.libraryItemId = look.libraryItemId;
      existing.hiddenNodes = hidden;
      this.status = "ready";
      this.render(0);
      return;
    }

    const model = await this.loadModelOrThrow(source, "model_load_failed", "look");
    if (this.destroyed || token !== this.loadToken) {
      safeDispose(model);
      return;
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
    this.status = "ready";
    this.render(0);
  }

  private async loadFormB(target: VrmTarget, token: number): Promise<void> {
    const body = target.body;
    if (!body) {
      throw new VrmAdapterError("unsupported_document", "the document has no body");
    }
    this.recordIssues(body.issues);
    const bodySource = body.source;
    if (!bodySource) {
      throw new VrmAdapterError("missing_source", "the body has no model asset");
    }

    const bodyModel = await this.loadModelOrThrow(bodySource, "model_load_failed", "body");
    if (this.destroyed || token !== this.loadToken) {
      safeDispose(bodyModel);
      return;
    }

    const bodySkeleton = findSkeleton(bodyModel.root);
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
    this.status = "ready";
    this.render(0);
  }

  private async loadModelOrThrow(
    source: VrmModelSource,
    code: "model_load_failed" | "garment_load_failed",
    what: string,
  ): Promise<LoadedVrmModel> {
    this.modelLoads += 1;
    try {
      const model = await this.loadModel(source.url, source.format);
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
  }

  private clearSession(): void {
    const session = this.session;
    if (!session) return;
    this.session = null;
    session.rig = null;
    for (const garment of session.garments) safeDispose(garment.model);
    safeDispose(session.primary);
  }

  /**
   * Create the motion rig when the primary model has a humanoid or an
   * expression manager; the loaded look's (or body's) channel maps feed it.
   * A plain glTF / garment has neither and gets no rig.
   */
  private createRig(model: LoadedVrmModel, manifest: VrmManifest | null): VrmMotionRig | null {
    const vrm = model.vrm ?? null;
    if (!vrm) return null;
    if (vrm.humanoid == null && vrm.expressionManager == null) return null;
    const maps = readChannelMaps(manifest?.raw);
    const rig = new VrmMotionRig(vrm, {
      idle: this.motion.idle,
      random: this.motion.random,
      expressionMap: maps.expressionMap,
      visemeMap: maps.visemeMap,
    });
    if (!this.blinkEnabled) rig.setBlinkEnabled(false);
    return rig;
  }

  private render(dtSeconds: number): void {
    if (!this.viewport) return;
    try {
      this.viewport.render(this.session?.root ?? null, dtSeconds);
    } catch (cause) {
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
