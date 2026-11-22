/**
 * `sheet` media player: one DOM media surface per entry plus the R4
 * poster-fade crossfade state machine.
 *
 * ## Why the crossfade looks the way it does
 *
 * R4 §5: a two-`<video>` CSS fade needs **two live decoders** and fails on
 * Android devices that expose exactly one (`MediaCodecInfo` max instances = 1).
 * The adopted technique is a *poster/frozen-frame* fade — the fade fades an
 * image, and playback starts **behind** it:
 *
 *   freeze A (pause, capture its last frame)
 *     -> release A's decoder
 *     -> show B's poster at opacity 0
 *     -> fade B's poster in over the frozen A frame (300/200/0 ms)
 *     -> create B's `<video>` and `play()`
 *     -> on B's first `requestVideoFrameCallback`, drop B's poster
 *
 * The decoder is created *after* the fade, so the budget never needs two
 * decoders — not even mid-transition. "Never start a decode at fade start" is
 * therefore structural, not a timing promise.
 *
 * A paused/frozen frame is only reliable in some engines, so `captureFrozen`
 * copies it to a 2D canvas once (`video.pause()` keeps the last frame, but the
 * element is destroyed immediately after the copy to free its decoder).
 *
 * ## Other pinned behaviours
 *
 *   - Every clip: `muted`, `playsInline`, `disableRemotePlayback`, `loop`.
 *   - Loop seams are tolerated, never hidden: the adapter never assigns
 *     `currentTime` (no seeks near the loop end).
 *   - `prefers-reduced-motion` resolves to a 0 ms budget (snap).
 *   - A missing key is resolved one step toward `neutral` by `manifest.ts`
 *     before the player is asked to show anything.
 *
 * Everything DOM-shaped goes through `SheetSurfaceFactory`, which is injectable:
 * CI runs with fakes and never touches a real decoder.
 */

import type {
  StageMountTarget,
  TransitionReason,
} from "../../adapter.js";
import { TRANSITION_BUDGET_RANGE } from "../../adapter.js";
import {
  sheetEntryKind,
  type SheetEntry,
  type SheetManifest,
  type SheetSource,
  type SheetSourceKind,
} from "./manifest.js";
import { createStackedAlphaRenderer, type StackedAlphaCanvasLike, type StackedAlphaRenderer } from "./stackedAlpha.js";

/** Public log sink (debug events such as the stance no-op). */
export type SheetLog = (message: string, detail?: unknown) => void;

// ---------------------------------------------------------------------------
// crossfade budget
// ---------------------------------------------------------------------------

/** Inputs that shorten or cancel the crossfade at the adapter boundary. */
export interface SheetCrossfadeContext {
  /** `prefers-reduced-motion: reduce` — snap (0 ms). */
  reducedMotion?: boolean;
  /** Phone/low-power heuristic — never exceed the R4 phone ceiling. */
  lowPower?: boolean;
}

/**
 * Resolve the crossfade budget handed to the player. An explicit 0 stays 0
 * (reduced motion); a low-power device is clamped into the R4 phone band,
 * never below the requested value's floor of 0.
 */
export function resolveSheetCrossfadeMs(
  requested: number,
  context: SheetCrossfadeContext = {},
): number {
  if (context.reducedMotion === true) return 0;
  const finite = Number.isFinite(requested) ? Math.round(requested) : 0;
  const ms = finite > 0 ? finite : 0;
  if (context.lowPower === true) {
    return Math.min(ms, TRANSITION_BUDGET_RANGE.phone.max);
  }
  return ms;
}

/**
 * Detect `prefers-reduced-motion: reduce` without assuming a DOM (`globalThis`
 * is the default scope; tests pass a fake).
 */
export function detectReducedMotion(scope?: {
  matchMedia?: (query: string) => { matches?: boolean };
} | null): boolean {
  const target =
    scope ??
    (globalThis as { matchMedia?: (query: string) => { matches?: boolean } });
  if (typeof target.matchMedia !== "function") return false;
  try {
    return target.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
  } catch {
    return false;
  }
}

/** Detect a phone / low-memory device from `navigator` (never throws). */
export function detectLowPowerDevice(
  navigatorLike: (Navigator & { deviceMemory?: number }) | null | undefined =
    typeof navigator === "undefined"
      ? null
      : (navigator as Navigator & { deviceMemory?: number }),
): boolean {
  if (!navigatorLike) return false;
  const memory = navigatorLike.deviceMemory;
  if (typeof memory === "number" && Number.isFinite(memory) && memory > 0 && memory <= 4) {
    return true;
  }
  const userAgent = navigatorLike.userAgent ?? "";
  return /android|iphone|ipad|ipod|mobile/i.test(userAgent);
}

// ---------------------------------------------------------------------------
// surface abstraction (real DOM in browsers, fakes in CI)
// ---------------------------------------------------------------------------

/**
 * The `<video>` members the player touches. Deliberately narrow so a fake needs
 * no media stack: CI stubs `requestVideoFrameCallback` and never decodes.
 */
export interface SheetVideoElement {
  src: string;
  muted: boolean;
  playsInline: boolean;
  disableRemotePlayback: boolean;
  loop: boolean;
  preload: string;
  poster: string;
  currentTime: number;
  /** Present on real elements; fakes may stub it. */
  videoWidth?: number;
  videoHeight?: number;
  readyState?: number;
  play(): Promise<void> | void;
  pause(): void;
  load?: () => void;
  requestVideoFrameCallback?: (callback: (now: number, metadata: unknown) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
  addEventListener?: (type: string, listener: () => void, options?: unknown) => void;
  removeEventListener?: (type: string, listener: () => void, options?: unknown) => void;
}

/** One rendered surface (poster, still, frozen frame or video). */
export interface SheetSurface {
  readonly element: unknown;
  setOpacity(value: number): void;
  remove(): void;
}

/** A playing video surface with the rVFC handoff hook. */
export interface SheetVideoSurface extends SheetSurface {
  readonly video: SheetVideoElement;
  readonly playing: boolean;
  play(): Promise<void>;
  pause(): void;
  /** Call `callback` once the first real frame reached the compositor. */
  onFirstFrame(callback: () => void): () => void;
}

/** Options for `createVideo`. */
export interface SheetCreateVideoOptions {
  /** Stacked-alpha H.264: colour top half, luma-as-alpha bottom half. */
  stacked: boolean;
  /** Poster attribute (a hint; the player also keeps a poster layer). */
  poster: string | null;
}

/** Everything the player needs from the DOM. Injected so CI uses fakes. */
export interface SheetSurfaceFactory {
  /** Create the layer container under the stage target (or `null` headless). */
  createContainer(target: StageMountTarget | null): unknown;
  createImage(url: string, role: "poster" | "still" | "frozen"): SheetSurface;
  /** `sources` are already MP4-first; create one element with `<source>` children. */
  createVideo(
    sources: readonly SheetSource[],
    options: SheetCreateVideoOptions,
  ): SheetVideoSurface;
  /** Copy the current video frame to a still surface (frozen A). `null` if impossible. */
  captureFrozen(source: SheetVideoSurface): SheetSurface | null;
  destroyContainer?(): void;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function nullSurface(): SheetSurface {
  return { element: null, setOpacity() {}, remove() {} };
}

// ---------------------------------------------------------------------------
// one entry's media surface
// ---------------------------------------------------------------------------

/** The resident-manager view of one live entry player. */
export interface SheetEntryPlayerLike {
  readonly key: string;
  readonly kind: SheetSourceKind;
  play(): Promise<void>;
  pause(): void;
  onFirstFrame(callback: () => void): () => void;
  setOpacity(value: number): void;
  /** Detach/freeze the current picture; the caller owns the returned surface. */
  freezeSurface(): SheetSurface | null;
  destroy(): void;
}

/**
 * One entry's live surface: an `<img>` for a still, a `<video>` (possibly a
 * stacked-alpha canvas) for a clip. Owned by the resident manager, which
 * guarantees at most one instance.
 */
export class SheetEntryPlayer implements SheetEntryPlayerLike {
  readonly key: string;
  readonly kind: SheetSourceKind;
  private surface: SheetSurface | SheetVideoSurface | null;
  private transferred = false;

  constructor(
    readonly entry: SheetEntry,
    private readonly surfaces: SheetSurfaceFactory,
    surface: SheetSurface | SheetVideoSurface,
    kind: SheetSourceKind,
  ) {
    this.key = entry.key;
    this.kind = kind;
    this.surface = surface;
  }

  play(): Promise<void> {
    const surface = this.videoSurface();
    if (!surface) return Promise.resolve();
    return surface.play();
  }

  pause(): void {
    const surface = this.videoSurface();
    if (surface) surface.pause();
  }

  onFirstFrame(callback: () => void): () => void {
    const surface = this.videoSurface();
    if (!surface) {
      callback();
      return () => {};
    }
    return surface.onFirstFrame(callback);
  }

  setOpacity(value: number): void {
    this.surface?.setOpacity(clamp01(value));
  }

  /**
   * Freeze the picture before the decoder is released: a still is handed over
   * as-is, a clip is paused and captured to a canvas/still surface.
   */
  freezeSurface(): SheetSurface | null {
    const surface = this.surface;
    if (!surface) return null;
    if (this.kind === "still") {
      this.surface = null;
      this.transferred = true;
      return surface;
    }
    const video = this.videoSurface();
    if (!video) return null;
    video.pause();
    return this.surfaces.captureFrozen(video);
  }

  destroy(): void {
    if (!this.transferred) this.surface?.remove();
    this.surface = null;
  }

  private videoSurface(): SheetVideoSurface | null {
    const surface = this.surface;
    if (!surface) return null;
    if (typeof (surface as SheetVideoSurface).onFirstFrame === "function") {
      return surface as SheetVideoSurface;
    }
    return null;
  }
}

/**
 * Build the entry player: a clip when the entry has one, otherwise a still
 * (falling back to the poster for poster-only entries).
 */
export function createSheetEntryPlayer(
  entry: SheetEntry,
  surfaces: SheetSurfaceFactory,
): SheetEntryPlayer | null {
  const kind = sheetEntryKind(entry);
  if (kind === "clip") {
    const clips = entry.sources.filter((source) => source.kind === "clip");
    if (clips.length === 0) return null;
    const surface = surfaces.createVideo(clips, {
      stacked: clips.some((source) => source.stacked),
      poster: entry.poster,
    });
    // Media sits *behind* the poster layer and is visible from the start; the
    // poster is the only surface that fades in.
    surface.setOpacity(1);
    return new SheetEntryPlayer(entry, surfaces, surface, "clip");
  }
  const still = entry.sources.find((source) => source.kind === "still")?.url ?? entry.poster;
  if (!still) return null;
  const surface = surfaces.createImage(still, "still");
  surface.setOpacity(1);
  return new SheetEntryPlayer(entry, surfaces, surface, "still");
}

// ---------------------------------------------------------------------------
// resident view (implemented by resident.ts; kept structural to avoid a cycle)
// ---------------------------------------------------------------------------

/** What the player needs from the resident manager. */
export interface SheetResidentLike {
  preload(key: string): Promise<unknown>;
  acquireLive(key: string, entry: SheetEntry): SheetEntryPlayerLike | null;
  releaseLive(): void;
}

// ---------------------------------------------------------------------------
// transition state machine
// ---------------------------------------------------------------------------

/** The R4 poster-fade sequence. */
export type SheetTransitionPhase = "idle" | "freeze" | "poster" | "fade" | "play" | "settled";

/** Observable state, for tests and the adapter's diagnostics. */
export interface SheetPlayerSnapshot {
  phase: SheetTransitionPhase;
  targetKey: string | null;
  previousKey: string | null;
  crossfadeMs: number;
  fadeElapsedMs: number;
  fadeProgress: number;
  /** True when the emitted key was not in the appearance subset. */
  fallback: boolean;
  posterVisible: boolean;
  /** Autoplay was refused; the poster stays as the visible frame. */
  playbackBlocked: boolean;
  liveKey: string | null;
  liveKind: SheetSourceKind | null;
  firstFrameCount: number;
  posterHandoffs: number;
  /** Set when the entry could not be created at all. */
  error: string | null;
}

/** Options the adapter passes per show. */
export interface SheetShowOptions {
  crossfadeMs: number;
  reason: TransitionReason;
  /** The emitted key was absent and `manifest.ts` stepped toward neutral. */
  fallback?: boolean;
}

/** Constructor options. */
export interface SheetPlayerOptions {
  surfaces: SheetSurfaceFactory;
  resident: SheetResidentLike;
  log?: SheetLog;
  onSnapshot?: (snapshot: SheetPlayerSnapshot) => void;
}

/**
 * The crossfade machine. One live entry at a time; the decoder is acquired only
 * after the fade finishes (see the module comment).
 */
export class SheetPlayer {
  private readonly surfaces: SheetSurfaceFactory;
  private readonly resident: SheetResidentLike;
  private readonly log: SheetLog;
  private readonly onSnapshot: ((snapshot: SheetPlayerSnapshot) => void) | undefined;

  private manifest: SheetManifest | null = null;
  private entryPlayer: SheetEntryPlayerLike | null = null;
  private poster: SheetSurface | null = null;
  private outgoing: SheetSurface | null = null;
  private cancelFirstFrame: (() => void) | null = null;

  private targetKey: string | null = null;
  private previousKey: string | null = null;
  private phase: SheetTransitionPhase = "idle";
  private fadeElapsed = 0;
  private fadeBudget = 0;
  private fallback = false;
  private playbackBlocked = false;
  private firstFrameCount = 0;
  private posterHandoffs = 0;
  private error: string | null = null;
  private mounted = false;

  constructor(options: SheetPlayerOptions) {
    this.surfaces = options.surfaces;
    this.resident = options.resident;
    this.log = options.log ?? (() => {});
    this.onSnapshot = options.onSnapshot;
  }

  /** Attach the DOM container under the stage target (idempotent). */
  mount(target: StageMountTarget | null): void {
    if (this.mounted) return;
    this.mounted = true;
    this.surfaces.createContainer(target);
    this.emit();
  }

  /** Swap the appearance: releases the live entry and every pending surface. */
  setManifest(manifest: SheetManifest): void {
    this.reset();
    this.manifest = manifest;
    for (const warning of manifest.warnings) this.log(warning);
    this.emit();
  }

  /**
   * Show `key`. Returns `false` for a same-key no-op or an empty manifest.
   * The R4 order is enforced inside: freeze, poster, fade, play, rVFC handoff.
   */
  show(key: string, options: SheetShowOptions): boolean {
    const entry = this.manifest?.entries.get(key);
    if (!entry) {
      this.error = `no entry for expression key "${key}"`;
      this.log(`sheet: ${this.error}`);
      this.emit();
      return false;
    }
    if (this.phase !== "idle" && key === this.targetKey) {
      // Expression change with the same key: no-op (plan step 5).
      return false;
    }

    this.previousKey = this.targetKey;
    this.targetKey = key;
    this.fallback = options.fallback === true;
    this.playbackBlocked = false;
    this.error = null;
    this.fadeElapsed = 0;
    this.fadeBudget = Math.max(0, Math.round(options.crossfadeMs));

    // 1. Freeze A. An interrupted fade promotes its poster to the outgoing
    //    frame instead of flashing the background.
    this.phase = "freeze";
    const oldPoster = this.poster;
    this.poster = null;
    if (!this.entryPlayer && oldPoster) {
      oldPoster.setOpacity(1);
      this.removeOutgoing();
      this.outgoing = oldPoster;
    } else {
      oldPoster?.remove();
    }
    this.detachCurrent();
    this.emit();

    // 2. Show B's poster.
    this.phase = "poster";
    this.createPoster(entry);
    this.emit();

    // Warm B's bytes + decoded poster behind the fade. This is a fetch, never a
    // decoder, so it cannot break the resident budget.
    void this.resident.preload(key).catch((cause: unknown) => {
      this.log("sheet: preload failed", cause);
    });

    // 3. Fade.
    if (this.fadeBudget <= 0) {
      this.setPosterOpacity(1);
      this.phase = "play";
      this.startTarget();
    } else {
      this.phase = "fade";
    }

    this.emit();
    return true;
  }

  /** Advance the fade by one host frame. Called from `StageAdapter.update`. */
  advance(dtMs: number): void {
    if (this.phase !== "fade") return;
    const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
    this.fadeElapsed += dt;
    const progress =
      this.fadeBudget <= 0 ? 1 : clamp01(this.fadeElapsed / this.fadeBudget);
    this.setPosterOpacity(progress);
    if (progress >= 1) {
      this.phase = "play";
      this.startTarget();
    }
    this.emit();
  }

  /** The player has no mouth channel: sheet clips carry their own animation. */
  setSpeaking(): void {
    // Intentionally empty. `update()` must not write the mouth either.
  }

  /** Release every surface and the live decoder. Idempotent. */
  destroy(): void {
    this.reset();
    if (this.mounted) {
      this.surfaces.destroyContainer?.();
      this.mounted = false;
    }
    this.manifest = null;
    this.emit();
  }

  snapshot(): SheetPlayerSnapshot {
    return {
      phase: this.phase,
      targetKey: this.targetKey,
      previousKey: this.previousKey,
      crossfadeMs: this.fadeBudget,
      fadeElapsedMs: this.fadeElapsed,
      fadeProgress: this.fadeBudget <= 0 ? (this.phase === "fade" ? 0 : 1) : clamp01(this.fadeElapsed / this.fadeBudget),
      fallback: this.fallback,
      posterVisible: this.poster !== null,
      playbackBlocked: this.playbackBlocked,
      liveKey: this.entryPlayer?.key ?? null,
      liveKind: this.entryPlayer?.kind ?? null,
      firstFrameCount: this.firstFrameCount,
      posterHandoffs: this.posterHandoffs,
      error: this.error,
    };
  }

  /** Current target key (`null` before the first show). */
  get key(): string | null {
    return this.targetKey;
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private detachCurrent(): void {
    this.cancelFirstFrame?.();
    this.cancelFirstFrame = null;
    const current = this.entryPlayer;
    if (!current) return;
    const frozen = current.freezeSurface();
    current.destroy();
    this.entryPlayer = null;
    // Release the decoder *before* the next entry can acquire one.
    this.resident.releaseLive();
    if (frozen) {
      frozen.setOpacity(1);
      this.removeOutgoing();
      this.outgoing = frozen;
    }
  }

  private createPoster(entry: SheetEntry): void {
    const url = entry.poster;
    if (!url) {
      // A poster-less clip would fade to black; keep the frozen frame instead.
      this.log(`sheet: entry "${entry.key}" has no poster; fading from the frozen frame`);
      return;
    }
    const poster = this.surfaces.createImage(url, "poster");
    poster.setOpacity(0);
    this.poster = poster;
  }

  private startTarget(): void {
    const key = this.targetKey;
    const entry = key ? this.manifest?.entries.get(key) : undefined;
    if (!key || !entry) return;

    this.removeOutgoing();
    const player = this.resident.acquireLive(key, entry);
    if (!player) {
      this.error = `could not create media for entry "${key}"`;
      this.playbackBlocked = true;
      this.phase = "settled";
      this.log(`sheet: ${this.error}`);
      return;
    }
    this.entryPlayer = player;

    if (player.kind === "still") {
      // A still is its own first frame; no decoder, no rVFC wait.
      this.handoffPoster();
      return;
    }

    // Playback starts behind the (still visible) poster. On the first real
    // frame the poster is dropped — never before, so a slow first frame shows
    // the poster instead of a black rectangle.
    const cancel = player.onFirstFrame(() => {
      this.firstFrameCount += 1;
      this.handoffPoster();
    });
    this.cancelFirstFrame = cancel;

    try {
      const result = player.play();
      void result.catch((cause: unknown) => {
        // Autoplay refused (iOS Low Power Mode, RN WebView default). Keep the
        // poster: the stage must never depend on a playing video for its paint.
        this.playbackBlocked = true;
        this.phase = "settled";
        this.log("sheet: playback blocked; retaining poster", cause);
        this.emit();
      });
    } catch (cause) {
      this.playbackBlocked = true;
      this.phase = "settled";
      this.log("sheet: playback threw; retaining poster", cause);
    }
  }

  private handoffPoster(): void {
    this.cancelFirstFrame?.();
    this.cancelFirstFrame = null;
    if (this.poster) {
      this.poster.setOpacity(0);
      this.poster.remove();
      this.poster = null;
    }
    this.removeOutgoing();
    this.posterHandoffs += 1;
    this.phase = "settled";
    this.emit();
  }

  private removeOutgoing(): void {
    if (!this.outgoing) return;
    this.outgoing.remove();
    this.outgoing = null;
  }

  /** Read-through helper: keeps TS control-flow from freezing `this.poster` at `null`. */
  private setPosterOpacity(value: number): void {
    const poster = this.poster;
    poster?.setOpacity(value);
  }

  private reset(): void {
    this.cancelFirstFrame?.();
    this.cancelFirstFrame = null;
    if (this.entryPlayer) {
      this.entryPlayer.destroy();
      this.entryPlayer = null;
    }
    this.resident.releaseLive();
    this.poster?.remove();
    this.poster = null;
    this.removeOutgoing();
    this.targetKey = null;
    this.previousKey = null;
    this.phase = "idle";
    this.fadeElapsed = 0;
    this.fadeBudget = 0;
    this.fallback = false;
    this.playbackBlocked = false;
    this.error = null;
  }

  private emit(): void {
    this.onSnapshot?.(this.snapshot());
  }
}

// ---------------------------------------------------------------------------
// default DOM surface factory
// ---------------------------------------------------------------------------

/** Options for the DOM factory. */
export interface DomSheetSurfaceFactoryOptions {
  /** Document to create elements in; omitted -> `globalThis.document`. */
  document?: Document | null;
  /** Override `<video>` creation (tests inject a fake with stubbed rVFC). */
  createVideoElement?: (() => SheetVideoElement) | undefined;
  log?: SheetLog | undefined;
}

/** z-order inside the stage layer: media, frozen frame, poster. */
const Z_MEDIA = 1;
const Z_FROZEN = 2;
const Z_POSTER = 3;

function fillStyle(element: HTMLElement, zIndex: number): void {
  element.style.position = "absolute";
  element.style.inset = "0";
  element.style.width = "100%";
  element.style.height = "100%";
  element.style.objectFit = "cover";
  element.style.opacity = "0";
  element.style.zIndex = String(zIndex);
  element.style.pointerEvents = "none";
  element.style.transition = "none";
}

function domImageSurface(
  doc: Document,
  container: HTMLElement | null,
  url: string,
  role: string,
): SheetSurface {
  const image = doc.createElement("img");
  image.src = url;
  image.alt = "";
  image.decoding = "async";
  image.setAttribute("data-avatar-sheet-role", role);
  fillStyle(image, role === "poster" ? Z_POSTER : role === "frozen" ? Z_FROZEN : Z_MEDIA);
  // The poster fades in from 0; stills and frozen frames are visible media.
  image.style.opacity = role === "poster" ? "0" : "1";
  container?.appendChild(image);
  return {
    element: image,
    setOpacity(value: number): void {
      image.style.opacity = String(clamp01(value));
    },
    remove(): void {
      image.remove();
    },
  };
}

function headlessVideo(): SheetVideoElement {
  return {
    src: "",
    muted: true,
    playsInline: true,
    disableRemotePlayback: true,
    loop: true,
    preload: "auto",
    poster: "",
    currentTime: 0,
    play: () => Promise.resolve(),
    pause: () => {},
  };
}

function headlessVideoSurface(): SheetVideoSurface {
  let playing = false;
  return {
    element: null,
    video: headlessVideo(),
    get playing(): boolean {
      return playing;
    },
    setOpacity: () => {},
    remove: () => {},
    play: () => {
      playing = true;
      return Promise.resolve();
    },
    pause: () => {
      playing = false;
    },
    onFirstFrame: (callback: () => void) => {
      callback();
      return () => {};
    },
  };
}

class DomVideoSurface implements SheetVideoSurface {
  readonly element: HTMLElement;
  readonly video: SheetVideoElement;
  private playingFlag = false;
  private delivered = false;
  private frameCallbacks: Array<() => void> = [];
  private frameHandle: number | null = null;
  private drawHandle: number | null = null;
  private detachPlaying: (() => void) | null = null;
  private readonly renderer: StackedAlphaRenderer | null;

  constructor(
    element: HTMLElement,
    video: SheetVideoElement,
    renderer: StackedAlphaRenderer | null,
    private readonly log: SheetLog,
    private readonly extraElements: readonly HTMLElement[] = [],
  ) {
    this.element = element;
    this.video = video;
    this.renderer = renderer;
  }

  get playing(): boolean {
    return this.playingFlag;
  }

  play(): Promise<void> {
    this.playingFlag = true;
    if (this.renderer) this.armDraw();
    else this.armFirstFrame();
    let result: Promise<void> | void;
    try {
      result = this.video.play();
    } catch (cause) {
      this.playingFlag = false;
      this.log("sheet: video.play() threw", cause);
      throw cause;
    }
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).then(
        () => undefined,
        (cause: unknown) => {
          this.playingFlag = false;
          throw cause;
        },
      );
    }
    return Promise.resolve();
  }

  pause(): void {
    this.playingFlag = false;
    try {
      this.video.pause();
    } catch {
      // nothing to pause
    }
    this.cancelFrame();
    this.cancelDraw();
    this.detachPlaying?.();
    this.detachPlaying = null;
  }

  onFirstFrame(callback: () => void): () => void {
    if (this.delivered) {
      callback();
      return () => {};
    }
    this.frameCallbacks.push(callback);
    return () => {
      this.frameCallbacks = this.frameCallbacks.filter((item) => item !== callback);
    };
  }

  setOpacity(value: number): void {
    this.element.style.opacity = String(clamp01(value));
  }

  remove(): void {
    this.pause();
    this.renderer?.destroy();
    this.element.remove();
    for (const extra of this.extraElements) extra.remove();
  }

  private armFirstFrame(): void {
    if (this.delivered || this.frameHandle !== null) return;
    const rvfc = this.video.requestVideoFrameCallback;
    if (typeof rvfc === "function") {
      this.frameHandle = rvfc.call(this.video, () => {
        this.frameHandle = null;
        this.deliverFirstFrame();
      });
      return;
    }
    // Fallback for engines without rVFC: `playing` is the nearest signal that
    // frames are being presented. (The video element, not the display element:
    // a stacked-alpha canvas never fires media events.)
    const target = this.video;
    const onPlaying = (): void => {
      this.detachPlaying = null;
      this.deliverFirstFrame();
    };
    if (typeof target.addEventListener === "function") {
      target.addEventListener("playing", onPlaying, { once: true });
      this.detachPlaying = () => target.removeEventListener?.("playing", onPlaying);
    } else {
      this.deliverFirstFrame();
    }
  }

  private armDraw(): void {
    if (!this.renderer || !this.playingFlag) return;
    const rvfc = this.video.requestVideoFrameCallback;
    if (typeof rvfc !== "function") {
      this.renderer.draw();
      this.deliverFirstFrame();
      return;
    }
    this.drawHandle = rvfc.call(this.video, () => {
      this.drawHandle = null;
      try {
        this.renderer?.draw();
      } catch (cause) {
        this.log("sheet: stacked-alpha draw failed", cause);
      }
      this.deliverFirstFrame();
      if (this.playingFlag) this.armDraw();
    });
  }

  private deliverFirstFrame(): void {
    if (this.delivered) return;
    this.delivered = true;
    this.cancelFrame();
    const callbacks = this.frameCallbacks;
    this.frameCallbacks = [];
    for (const callback of callbacks) callback();
  }

  private cancelFrame(): void {
    if (this.frameHandle === null) return;
    this.video.cancelVideoFrameCallback?.(this.frameHandle);
    this.frameHandle = null;
  }

  private cancelDraw(): void {
    if (this.drawHandle === null) return;
    this.video.cancelVideoFrameCallback?.(this.drawHandle);
    this.drawHandle = null;
  }
}

/**
 * The production factory: layers absolutely-positioned `<img>`/`<video>` (and a
 * stacked-alpha canvas) inside a container inserted **under** the stage canvas.
 */
export function createDomSheetSurfaceFactory(
  options: DomSheetSurfaceFactoryOptions = {},
): SheetSurfaceFactory {
  const doc =
    options.document ?? (typeof document === "undefined" ? null : document);
  const log = options.log ?? (() => {});
  let container: HTMLElement | null = null;

  const createVideoElement = (): SheetVideoElement =>
    options.createVideoElement
      ? options.createVideoElement()
      : doc
        ? (doc.createElement("video") as unknown as SheetVideoElement)
        : headlessVideo();

  const attach = (target: StageMountTarget | null): HTMLElement | null => {
    if (!doc) return null;
    const layer = doc.createElement("div");
    layer.setAttribute("data-avatar-sheet-layer", "");
    layer.style.position = "absolute";
    layer.style.inset = "0";
    layer.style.overflow = "hidden";
    layer.style.pointerEvents = "none";
    layer.style.zIndex = "0";

    const element =
      target && typeof (target as HTMLElement).appendChild === "function"
        ? (target as HTMLElement)
        : null;
    if (element) {
      const tag = element.tagName?.toLowerCase();
      if (tag === "canvas" && element.parentElement) {
        // Under the canvas: the canvas keeps painting above the media.
        element.parentElement.insertBefore(layer, element);
      } else {
        element.appendChild(layer);
      }
    }
    container = layer;
    return layer;
  };

  const createVideo = (
    sources: readonly SheetSource[],
    createOptions: SheetCreateVideoOptions,
  ): SheetVideoSurface => {
    if (!doc) return headlessVideoSurface();
    const video = createVideoElement();
    video.muted = true;
    video.playsInline = true;
    video.disableRemotePlayback = true;
    video.loop = true;
    video.preload = "auto";
    if (createOptions.poster) video.poster = createOptions.poster;

    const element = video as unknown as HTMLElement;
    if (typeof element.setAttribute === "function") {
      element.setAttribute("playsinline", "");
      element.setAttribute("webkit-playsinline", "");
      element.setAttribute("muted", "");
      element.setAttribute("loop", "");
      element.setAttribute("preload", "auto");
    }

    if (sources.length > 1) {
      // MP4 first, WebM enhancement second; the engine picks the first source
      // it can decode. No audio track exists by import contract.
      for (const source of sourcesOfPlayback(sources)) {
        const sourceElement = doc.createElement("source");
        sourceElement.src = source.url;
        if (source.mime) sourceElement.type = source.mime;
        element.appendChild(sourceElement);
      }
      video.load?.();
    } else {
      const only = sources[0];
      if (only) video.src = only.url;
    }

    fillStyle(element, Z_MEDIA);
    // Opaque path: the video is the visible media. Stacked path hides it below.
    element.style.opacity = "1";
    container?.appendChild(element);

    if (createOptions.stacked) {
      const canvas = doc.createElement("canvas");
      const renderer = createStackedAlphaRenderer({
        canvas: canvas as unknown as StackedAlphaCanvasLike,
        video,
        log,
      });
      if (renderer) {
        // The video stays in the DOM (iOS pauses offscreen/hidden video) but is
        // transparent; the canvas presents the shader output above it.
        element.style.opacity = "0";
        fillStyle(canvas, Z_MEDIA);
        canvas.style.opacity = "1";
        container?.appendChild(canvas);
        return new DomVideoSurface(canvas, video, renderer, log, [element]);
      }
      // No GL context: degrade to the opaque crop (R4 D1 grace path).
      log("sheet: stacked-alpha unavailable; falling back to opaque video");
    }

    return new DomVideoSurface(element, video, null, log);
  };

  return {
    createContainer: (target: StageMountTarget | null): unknown => attach(target),

    createImage(url: string, role: "poster" | "still" | "frozen"): SheetSurface {
      if (!doc) return nullSurface();
      return domImageSurface(doc, container, url, role);
    },

    createVideo,

    captureFrozen(source: SheetVideoSurface): SheetSurface | null {
      if (!doc) return null;
      const video = source.video as unknown as HTMLVideoElement;
      const width = Number(video.videoWidth ?? 0);
      const height = Number(video.videoHeight ?? 0);
      if (!(width > 0) || !(height > 0)) return null;
      const canvas = doc.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return null;
      try {
        context.drawImage(video, 0, 0, width, height);
      } catch (cause) {
        log("sheet: frozen-frame capture failed", cause);
        return null;
      }
      fillStyle(canvas, Z_FROZEN);
      canvas.style.opacity = "1";
      container?.appendChild(canvas);
      return {
        element: canvas,
        setOpacity(value: number): void {
          canvas.style.opacity = String(clamp01(value));
        },
        remove(): void {
          canvas.remove();
        },
      };
    },

    destroyContainer(): void {
      container?.remove();
      container = null;
    },
  };
}

function sourcesOfPlayback(sources: readonly SheetSource[]): readonly SheetSource[] {
  // `createVideo` receives clips already ordered by `manifest.ts`, but keep a
  // defensive MP4-first pass so a hand-built entry cannot invert the order.
  return [...sources].sort((a, b) => rankSource(a) - rankSource(b));
}

function rankSource(source: SheetSource): number {
  const mime = source.mime.toLowerCase();
  if (mime.includes("mp4")) return 0;
  if (mime.includes("webm")) return 2;
  return 1;
}
