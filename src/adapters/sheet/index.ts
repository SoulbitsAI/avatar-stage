/**
 * `@soulbitsai/avatar-stage/adapters/sheet` — the first `StageAdapter`.
 *
 * Importing this entry point registers the `sheet` variant with the core
 * (`registerAdapter('sheet', …)`). It is a separate entry point on purpose:
 * hosts that only ship the Rive/VRM adapters never bundle this media code.
 *
 * ## Lifecycle
 *
 *   `loadAppearance(manifest)`  parse -> resident.setManifest -> player.setManifest
 *   `mount(target, state)`      container under the canvas -> show initial key (0 ms)
 *   `transition(state, opts)`   expression/stance change -> poster-fade
 *   `update(state, dt)`         advance the fade; defensive drift check
 *   `setSpeaking(...)`          no-op (sheet clips carry baked mouth animation)
 *
 * Stance keys are a documented no-op with a debug log (plan step 5): a sheet
 * appearance has no posture layer, so a stance change must not force a
 * transition.
 */

import {
  DuplicateAdapterError,
  hasAdapter,
  registerAdapter,
  type AdapterCreateOptions,
  type AppearanceManifest,
  type RegisterAdapterOptions,
  type StageAdapter,
  type StageMountTarget,
  type TransitionOptions,
} from "../../adapter.js";
import {
  NEUTRAL_KEY,
  parseSheetManifest,
  resolveEntryKey,
  SHEET_VARIANT,
  type SheetManifest,
} from "./manifest.js";
import { SheetResidentManager, type PreloadedEntry, type ResidentStats } from "./resident.js";
import {
  createDomSheetSurfaceFactory,
  createSheetEntryPlayer,
  detectLowPowerDevice,
  detectReducedMotion,
  resolveSheetCrossfadeMs,
  SheetPlayer,
  type SheetLog,
  type SheetPlayerSnapshot,
  type SheetSurfaceFactory,
} from "./player.js";
import type { SetRenderPayload } from "../../events.js";
import type { AvatarStageState } from "../../reducer.js";
import type { Viseme } from "../../viseme.js";
import type { ViewApplyOptions, ViewApplyResult, ViewTarget } from "../../view.js";

/** Variant-owned options hosts may pass through `createStage({adapterOptions})`. */
export interface SheetAdapterOptions {
  /** Document used to create media elements (defaults to `globalThis.document`). */
  document?: Document | null;
  /** Injected media surfaces (tests / non-DOM hosts). */
  surfaces?: SheetSurfaceFactory;
  /** Injected preload fetch (bytes only; never a decoder). */
  fetchBytes?: (url: string) => Promise<ArrayBuffer | null>;
  /** Injected poster decode. */
  decodePoster?: (url: string, key: string) => Promise<DecodedPosterLike | null>;
  /** Override `prefers-reduced-motion` detection. */
  reducedMotion?: boolean;
  /** Override the phone/low-power heuristic. */
  lowPower?: boolean;
  /** Debug sink. Defaults to `console.debug` when available, else silence. */
  log?: SheetLog;
}

/** Structural poster shape accepted by the adapter options. */
export interface DecodedPosterLike {
  key: string;
  url: string;
  image: unknown;
  width: number | null;
  height: number | null;
}

/** Diagnostics returned by `SheetAdapter.getDiagnostics()`. */
export interface SheetAdapterDiagnostics extends SheetPlayerSnapshot {
  resident: ResidentStats;
  manifestId: string | null;
  backgroundToken: string | null;
  reducedMotion: boolean;
  lowPower: boolean;
  stanceNoOps: number;
  parseWarnings: string[];
  defaultCrossfadeMs: number;
}

function defaultLog(): SheetLog {
  const consoleLike = (globalThis as { console?: Console }).console;
  if (consoleLike && typeof consoleLike.debug === "function") {
    return (message: string, detail?: unknown) => consoleLike.debug(message, detail);
  }
  return () => {};
}

function readBoolean(source: Record<string, unknown>, key: string): boolean | undefined {
  const value = source[key];
  return typeof value === "boolean" ? value : undefined;
}

function readSheetOptions(raw: Record<string, unknown> | undefined): SheetAdapterOptions {
  if (!raw) return {};
  const options: SheetAdapterOptions = {};
  const surfaces = raw.surfaces;
  if (surfaces && typeof surfaces === "object") {
    options.surfaces = surfaces as SheetSurfaceFactory;
  }
  const doc = raw.document;
  if (doc === null || (doc && typeof doc === "object")) {
    options.document = doc as Document | null;
  }
  const fetchBytes = raw.fetchBytes;
  if (typeof fetchBytes === "function") {
    options.fetchBytes = fetchBytes as (url: string) => Promise<ArrayBuffer | null>;
  }
  const decodePoster = raw.decodePoster;
  if (typeof decodePoster === "function") {
    options.decodePoster = decodePoster as (
      url: string,
      key: string,
    ) => Promise<DecodedPosterLike | null>;
  }
  const reducedMotion = readBoolean(raw, "reducedMotion");
  if (reducedMotion !== undefined) options.reducedMotion = reducedMotion;
  const lowPower = readBoolean(raw, "lowPower");
  if (lowPower !== undefined) options.lowPower = lowPower;
  const log = raw.log;
  if (typeof log === "function") options.log = log as SheetLog;
  return options;
}

/** The `sheet` adapter. Exported so tests can construct it without the registry. */
export class SheetAdapter implements StageAdapter {
  readonly variant = SHEET_VARIANT;

  private readonly surfaces: SheetSurfaceFactory;
  private readonly resident: SheetResidentManager;
  private readonly player: SheetPlayer;
  private readonly log: SheetLog;
  private readonly reducedMotion: boolean;
  private readonly lowPower: boolean;
  private readonly defaultCrossfadeMs: number;

  private manifest: SheetManifest | null = null;
  private lastState: AvatarStageState | null = null;
  private lastRequestedKey: string | null = null;
  private lastStance: string | null | undefined = undefined;
  private stanceNoOps = 0;
  private readonly loggedFallbacks = new Set<string>();
  private destroyed = false;

  constructor(createOptions: AdapterCreateOptions, options: SheetAdapterOptions = {}) {
    this.log = options.log ?? defaultLog();
    this.reducedMotion = options.reducedMotion ?? detectReducedMotion();
    this.lowPower = options.lowPower ?? detectLowPowerDevice();
    this.defaultCrossfadeMs = createOptions.transitionMs;

    this.surfaces =
      options.surfaces ??
      createDomSheetSurfaceFactory({
        document: options.document ?? (typeof document === "undefined" ? null : document),
        log: this.log,
      });

    this.resident = new SheetResidentManager({
      createPlayer: (entry) => createSheetEntryPlayer(entry, this.surfaces),
      fetchBytes: options.fetchBytes,
      decodePoster: options.decodePoster,
      now: createOptions.now,
      log: this.log,
    });

    this.player = new SheetPlayer({
      surfaces: this.surfaces,
      resident: this.resident,
      log: this.log,
    });
  }

  mount(target: StageMountTarget, state: AvatarStageState): void {
    this.assertAlive();
    this.lastState = state;
    this.player.mount(target);
    // The first frame is a snap: there is nothing to cross-fade from.
    this.showFor(state, 0, "initial");
  }

  update(state: AvatarStageState, dtMs: number): void {
    if (this.destroyed) return;
    this.noteStance(state);
    // The stage calls `transition()` when pose changed; this is the defensive
    // path for hosts that drive `update()` directly.
    if (this.lastRequestedKey !== null && state.expression.key !== this.lastRequestedKey) {
      this.showFor(state, this.defaultCrossfadeMs, "expression");
    }
    this.player.advance(dtMs);
    this.lastState = state;
  }

  /** The sheet has no mouth channel: clips carry their own baked animation. */
  setSpeaking(_viseme: Viseme | null, _amplitude: number): void {
    this.player.setSpeaking();
  }

  /**
   * Render settings (0.7.0) belong to the VRM renderer; a sheet look ignores
   * `render` and answers `setRender` without an error.
   */
  setRender(_action: SetRenderPayload): void {
    // no-op for 2D sheets
  }

  /**
   * Views are **explicitly unsupported** on the sheet adapter: its media are
   * HTML `<img>`/`<video>` layers positioned with `object-fit: cover` inside a
   * DOM container, so there is no artboard coordinate space to anchor a
   * normalised `center` on (the surface factory contracts carry no intrinsic
   * media size or crop rect), and CSS-upscaling raster clips would only
   * soften them. The stage still tracks/announces the view (state + telemetry)
   * for every adapter alike; the sheet just cannot render it.
   */
  setView(_view: ViewTarget, _options: ViewApplyOptions = {}): ViewApplyResult {
    return {
      ok: false,
      code: "unsupported",
      reason:
        "sheet surfaces are DOM <img>/<video> layers with object-fit: cover; no artboard coordinate space or intrinsic media geometry to anchor a view transform",
    };
  }

  loadAppearance(manifest: AppearanceManifest): void {
    if (this.destroyed) return;
    const parsed = parseSheetManifest(manifest);
    this.manifest = parsed;
    this.player.setManifest(parsed);
    this.resident.setManifest(parsed.entries);
    for (const warning of parsed.warnings) this.log(`sheet: ${warning}`);

    if (this.lastState) this.showFor(this.lastState, 0, "appearance");
    // The mandatory neutral entry is the lowest-cost thing to warm.
    void this.resident.preload(NEUTRAL_KEY).catch((cause: unknown) => {
      this.log("sheet: neutral preload failed", cause);
    });
  }

  transition(state: AvatarStageState, options: TransitionOptions): void {
    if (this.destroyed) return;
    this.noteStance(state);
    const crossfadeMs = resolveSheetCrossfadeMs(options.crossfadeMs, {
      reducedMotion: this.reducedMotion,
      lowPower: this.lowPower,
    });
    this.showFor(state, crossfadeMs, options.reason);
    this.lastState = state;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.player.destroy();
    this.resident.destroy();
    this.lastState = null;
    this.lastRequestedKey = null;
  }

  /** Warm one entry's bytes + poster ahead of time (host call). */
  preload(key: string): Promise<PreloadedEntry | null> {
    return this.resident.preload(key);
  }

  /** Budget + transition state, for tests and host diagnostics. */
  getDiagnostics(): SheetAdapterDiagnostics {
    return {
      ...this.player.snapshot(),
      resident: this.resident.stats(),
      manifestId: this.manifest?.id ?? null,
      backgroundToken: this.manifest?.backgroundToken ?? null,
      reducedMotion: this.reducedMotion,
      lowPower: this.lowPower,
      stanceNoOps: this.stanceNoOps,
      parseWarnings: [...(this.manifest?.warnings ?? [])],
      defaultCrossfadeMs: this.defaultCrossfadeMs,
    };
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private showFor(
    state: AvatarStageState,
    crossfadeMs: number,
    reason: TransitionOptions["reason"],
  ): void {
    if (!this.manifest) return;
    const requested = state.expression.key.trim() === "" ? NEUTRAL_KEY : state.expression.key;
    const resolved = resolveEntryKey(this.manifest, requested);
    if (!resolved || !resolved.key) {
      this.log("sheet: appearance has no usable entries");
      return;
    }
    this.lastRequestedKey = requested;
    if (resolved.fallback) {
      const detail = `${requested} -> ${resolved.key} (${resolved.reason})`;
      if (!this.loggedFallbacks.has(detail)) {
        this.loggedFallbacks.add(detail);
        this.log(`sheet: expression key not in appearance subset; ${detail}`);
      }
    } else if (resolved.reason === "namespace") {
      const detail = `${requested} -> ${resolved.key}`;
      if (!this.loggedFallbacks.has(detail)) {
        this.loggedFallbacks.add(detail);
        this.log(`sheet: resolved plugin-namespaced key; ${detail}`);
      }
    }
    this.player.show(resolved.key, {
      crossfadeMs,
      reason,
      fallback: resolved.fallback,
    });
  }

  /** Stance keys ride as posture-agnostic: log once per change, never transition. */
  private noteStance(state: AvatarStageState): void {
    if (state.stance === this.lastStance) return;
    this.lastStance = state.stance;
    if (state.stance !== null) {
      this.stanceNoOps += 1;
      this.log("sheet: stance keys are a no-op for this adapter", state.stance);
    }
  }

  private assertAlive(): void {
    if (this.destroyed) throw new Error("sheet adapter was destroyed");
  }
}

/** Factory registered with the core (`StageAdapterFactory`). */
export function createSheetAdapter(createOptions: AdapterCreateOptions): SheetAdapter {
  return new SheetAdapter(createOptions, readSheetOptions(createOptions.options));
}

/**
 * Register (or re-register) the `sheet` variant. The import side effect below
 * registers once; hosts/tests that reset the registry can call this explicitly.
 */
export function registerSheetAdapter(options: RegisterAdapterOptions = {}): void {
  try {
    registerAdapter(SHEET_VARIANT, createSheetAdapter, options);
  } catch (error) {
    if (error instanceof DuplicateAdapterError && options.override !== true) {
      // Already registered by the module side effect: that is the intended state.
      return;
    }
    throw error;
  }
}

// Side effect: importing `@soulbitsai/avatar-stage/adapters/sheet` makes the
// variant available to `createStage({variant: "sheet"})`.
if (!hasAdapter(SHEET_VARIANT)) {
  registerAdapter(SHEET_VARIANT, createSheetAdapter);
}

export {
  NEUTRAL_KEY,
  SHEET_VARIANT,
  orderSheetSources,
  parseSheetAppearance,
  parseSheetManifest,
  preferredSource,
  resolveEntryKey,
  sheetEntryKeys,
  sheetEntryKind,
  sourcesOfKind,
  type SheetEntry,
  type SheetKeyResolution,
  type SheetKeyResolutionReason,
  type SheetManifest,
  type SheetSource,
  type SheetSourceKind,
} from "./manifest.js";
export {
  ResidentBudgetError,
  SHEET_RESIDENT_LIMITS,
  SheetResidentManager,
  type DecodedPoster,
  type PreloadedEntry,
  type ResidentStats,
  type SheetResidentLimits,
} from "./resident.js";
export {
  SheetEntryPlayer,
  SheetPlayer,
  createDomSheetSurfaceFactory,
  createSheetEntryPlayer,
  detectLowPowerDevice,
  detectReducedMotion,
  resolveSheetCrossfadeMs,
  type DomSheetSurfaceFactoryOptions,
  type SheetCreateVideoOptions,
  type SheetCrossfadeContext,
  type SheetEntryPlayerLike,
  type SheetLog,
  type SheetPlayerSnapshot,
  type SheetResidentLike,
  type SheetShowOptions,
  type SheetSurface,
  type SheetSurfaceFactory,
  type SheetTransitionPhase,
  type SheetVideoElement,
  type SheetVideoSurface,
} from "./player.js";
export {
  STACKED_ALPHA_FRAGMENT_SHADER,
  STACKED_ALPHA_VERTEX_SHADER,
  createStackedAlphaRenderer,
  stackedContentHeight,
  type StackedAlphaCanvasLike,
  type StackedAlphaRenderer,
  type StackedAlphaRendererOptions,
  type StackedAlphaVideoLike,
} from "./stackedAlpha.js";
