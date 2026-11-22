/**
 * Resident manager: the R4 budget in code.
 *
 * R4 §6 established that "≤2 entries preloaded" cannot mean "two live
 * decoders": Android devices exist where `MediaCodecInfo` reports a maximum of
 * one concurrent decoder, and iOS pauses a non-visible `<video>` anyway. The
 * adopted budget is:
 *
 *   - **≤1 live decoder** — exactly one `SheetEntryPlayer` may be live.
 *   - **≤1 byte-preloaded entry** — fetched bytes plus a decoded poster, never a
 *     warm decoder.
 *   - **≤2 decoded stills** — cached poster images plus a live still.
 *
 * Eviction order is fixed: **posters → preload → never the live entry**. A
 * transition releases the live entry before asking for the next one, so the
 * decoder count is 0 at the hand-off and never exceeds 1 — including mid-fade.
 *
 * Every mutation funnels through `enforceBudget()`, and `stats()` /
 * `assertBudget()` expose the invariant so CI can assert it directly instead of
 * trusting a comment.
 */

import type { SheetEntry, SheetSource, SheetSourceKind } from "./manifest.js";
import { preferredSource } from "./manifest.js";
import type { SheetEntryPlayerLike, SheetLog } from "./player.js";

/** The R4 resident limits. */
export const SHEET_RESIDENT_LIMITS = {
  /** Live clip decoders. Never more than one. */
  liveDecoders: 1,
  /** Byte-preloaded entries (bytes + decoded poster). */
  preloadedEntries: 1,
  /** Decoded still images: poster cache + live still + preloaded poster. */
  decodedStills: 2,
} as const;

/** Limits shape (test overrides may lower them). */
export interface SheetResidentLimits {
  liveDecoders: number;
  preloadedEntries: number;
  decodedStills: number;
}

/** Thrown by `assertBudget()` when an invariant is broken (a bug, not a runtime state). */
export class ResidentBudgetError extends Error {
  constructor(
    message: string,
    readonly stats: ResidentStats,
    readonly limits: SheetResidentLimits,
  ) {
    super(message);
    this.name = "ResidentBudgetError";
  }
}

/** A decoded poster image. */
export interface DecodedPoster {
  key: string;
  url: string;
  /** `HTMLImageElement`, `ImageBitmap` or a test double. */
  image: unknown;
  width: number | null;
  height: number | null;
}

/** The single byte-preloaded entry. */
export interface PreloadedEntry {
  key: string;
  entry: SheetEntry;
  /** Preferred source (MP4-first), or `null` for a poster-only entry. */
  source: SheetSource | null;
  /** Fetched bytes, when the fetch succeeded. */
  bytes: ArrayBuffer | null;
  byteSize: number;
  poster: DecodedPoster | null;
  fetchedAt: number;
  complete: boolean;
}

/** Snapshot of the budget counters. */
export interface ResidentStats {
  liveKey: string | null;
  liveKind: SheetSourceKind | null;
  /** 1 for a live clip, 0 for a still / nothing. */
  liveDecoders: number;
  /** Highest `liveDecoders` observed since the last reset (must stay ≤1). */
  liveDecoderHighWater: number;
  preloadKey: string | null;
  preloadedEntries: number;
  preloadByteSize: number;
  posterKeys: string[];
  /** Poster cache + live still + preloaded poster. */
  decodedStills: number;
}

/** Constructor options. */
export interface SheetResidentOptions {
  /** Build the entry player; the adapter supplies the real surface factory. */
  createPlayer: (entry: SheetEntry) => SheetEntryPlayerLike | null;
  fetchBytes?: ((url: string) => Promise<ArrayBuffer | null>) | undefined;
  decodePoster?: ((url: string, key: string) => Promise<DecodedPoster | null>) | undefined;
  now?: (() => number) | undefined;
  limits?: Partial<SheetResidentLimits> | undefined;
  log?: SheetLog | undefined;
}

async function defaultFetchBytes(url: string): Promise<ArrayBuffer | null> {
  const fetchFn = (globalThis as { fetch?: typeof fetch }).fetch;
  if (typeof fetchFn !== "function") return null;
  const response = await fetchFn(url);
  if (!response.ok) throw new Error(`preload ${url} -> HTTP ${response.status}`);
  return await response.arrayBuffer();
}

async function defaultDecodePoster(url: string, key: string): Promise<DecodedPoster | null> {
  const ImageCtor = (globalThis as { Image?: new () => HTMLImageElement }).Image;
  if (typeof ImageCtor !== "function") return null;
  const image = new ImageCtor();
  image.src = url;
  if (typeof image.decode === "function") {
    await image.decode();
  } else {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error(`poster failed to load: ${url}`));
    });
  }
  return {
    key,
    url,
    image,
    width: image.naturalWidth > 0 ? image.naturalWidth : null,
    height: image.naturalHeight > 0 ? image.naturalHeight : null,
  };
}

/**
 * Owns the live entry, the byte-preload and the poster cache. All mutations
 * call `enforceBudget()`, so the invariants hold at every observable point.
 */
export class SheetResidentManager {
  private readonly createPlayer: (entry: SheetEntry) => SheetEntryPlayerLike | null;
  private readonly fetchBytes: (url: string) => Promise<ArrayBuffer | null>;
  private readonly decodeImage: (url: string, key: string) => Promise<DecodedPoster | null>;
  private readonly now: () => number;
  private readonly log: SheetLog;
  private readonly limits: SheetResidentLimits;

  private entries = new Map<string, SheetEntry>();
  private live: SheetEntryPlayerLike | null = null;
  private preloadEntry: PreloadedEntry | null = null;
  private preloadToken = 0;
  /** Insertion order is the LRU order (oldest first). */
  private posters = new Map<string, DecodedPoster>();
  private decoderHighWater = 0;

  constructor(options: SheetResidentOptions) {
    this.createPlayer = options.createPlayer;
    this.fetchBytes = options.fetchBytes ?? defaultFetchBytes;
    this.decodeImage = options.decodePoster ?? defaultDecodePoster;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
    this.limits = {
      liveDecoders: options.limits?.liveDecoders ?? SHEET_RESIDENT_LIMITS.liveDecoders,
      preloadedEntries:
        options.limits?.preloadedEntries ?? SHEET_RESIDENT_LIMITS.preloadedEntries,
      decodedStills: options.limits?.decodedStills ?? SHEET_RESIDENT_LIMITS.decodedStills,
    };
  }

  /** Point the manager at a parsed manifest's entries. Does not release the live entry. */
  setManifest(entries: ReadonlyMap<string, SheetEntry>): void {
    this.entries = new Map(entries);
  }

  /** The entry currently known for `key`. */
  entry(key: string): SheetEntry | undefined {
    return this.entries.get(key);
  }

  /**
   * Preload one entry: fetch its preferred source bytes and decode its poster.
   * At most one preload exists; starting another evicts the previous one.
   * Never touches the live entry.
   */
  async preload(key: string): Promise<PreloadedEntry | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.preloadEntry?.key === key && this.preloadEntry.complete) {
      return this.preloadEntry;
    }

    this.dropPreload();
    const token = ++this.preloadToken;
    const target: PreloadedEntry = {
      key,
      entry,
      source: preferredSource(entry),
      bytes: null,
      byteSize: 0,
      poster: null,
      fetchedAt: this.now(),
      complete: false,
    };
    // Reserve the single slot immediately so the budget never sees 2 preloads.
    this.preloadEntry = target;
    this.enforceBudget();
    if (this.preloadEntry !== target) return null;

    if (target.source) {
      try {
        const bytes = await this.fetchBytes(target.source.url);
        if (token !== this.preloadToken || this.preloadEntry !== target) {
          return this.preloadEntry;
        }
        target.bytes = bytes;
        target.byteSize = bytes?.byteLength ?? 0;
      } catch (cause) {
        if (token !== this.preloadToken || this.preloadEntry !== target) {
          return this.preloadEntry;
        }
        this.log(`sheet: preload fetch failed for "${key}"`, cause);
      }
    }

    if (entry.poster) {
      try {
        const poster = await this.decodeImage(entry.poster, key);
        if (token !== this.preloadToken || this.preloadEntry !== target) {
          return this.preloadEntry;
        }
        target.poster = poster;
        this.enforceBudget();
      } catch (cause) {
        this.log(`sheet: poster decode failed for "${key}"`, cause);
      }
    }

    target.complete = true;
    this.enforceBudget();
    return this.preloadEntry === target ? target : this.preloadEntry;
  }

  /** Consume the preload for `key` (bytes are dropped; the poster may stay cached). */
  takePreload(key: string): PreloadedEntry | null {
    const current = this.preloadEntry;
    if (!current || current.key !== key) return null;
    this.preloadEntry = null;
    this.preloadToken += 1;
    if (current.poster) this.rememberPoster(current.poster);
    this.enforceBudget();
    return current;
  }

  /** The current preload, if any (diagnostics/tests). */
  getPreload(): PreloadedEntry | null {
    return this.preloadEntry;
  }

  /**
   * Make `key` the one live entry. Releases the previous entry's decoder first
   * (so two decoders never coexist), then creates the new media.
   */
  acquireLive(key: string, entry: SheetEntry): SheetEntryPlayerLike | null {
    if (this.live?.key === key) {
      this.takePreload(key);
      return this.live;
    }
    this.releaseLive();
    const player = this.createPlayer(entry);
    if (!player) {
      this.enforceBudget();
      return null;
    }
    this.live = player;
    if (player.kind === "clip") {
      this.decoderHighWater = Math.max(this.decoderHighWater, this.liveDecoderCount());
    }
    this.takePreload(key);
    this.enforceBudget();
    return player;
  }

  /** Release the live entry (if any) and its decoder. Idempotent. */
  releaseLive(): void {
    const current = this.live;
    this.live = null;
    current?.destroy();
  }

  /** Decode/cache a poster. The cache is LRU-ish (oldest insertion evicted first). */
  async poster(key: string): Promise<DecodedPoster | null> {
    const cached = this.posters.get(key);
    if (cached) {
      this.posters.delete(key);
      this.posters.set(key, cached);
      return cached;
    }
    const entry = this.entries.get(key);
    if (!entry?.poster) return null;
    try {
      const decoded = await this.decodeImage(entry.poster, key);
      if (!decoded) return null;
      this.rememberPoster(decoded);
      this.enforceBudget();
      return decoded;
    } catch (cause) {
      this.log(`sheet: poster decode failed for "${key}"`, cause);
      return null;
    }
  }

  /** Budget counters; safe to call at any time. */
  stats(): ResidentStats {
    return {
      liveKey: this.live?.key ?? null,
      liveKind: this.live?.kind ?? null,
      liveDecoders: this.liveDecoderCount(),
      liveDecoderHighWater: this.decoderHighWater,
      preloadKey: this.preloadEntry?.key ?? null,
      preloadedEntries: this.preloadEntry ? 1 : 0,
      preloadByteSize: this.preloadEntry?.byteSize ?? 0,
      posterKeys: [...this.posters.keys()],
      decodedStills: this.decodedStillCount(),
    };
  }

  /** Throw `ResidentBudgetError` if any R4 invariant is broken. */
  assertBudget(): void {
    const stats = this.stats();
    if (stats.liveDecoderHighWater > this.limits.liveDecoders) {
      throw new ResidentBudgetError(
        `sheet resident budget: decoder high-water mark was ${stats.liveDecoderHighWater} (max ${this.limits.liveDecoders})`,
        stats,
        this.limits,
      );
    }
    if (stats.liveDecoders > this.limits.liveDecoders) {
      throw new ResidentBudgetError(
        `sheet resident budget: ${stats.liveDecoders} live decoders (max ${this.limits.liveDecoders})`,
        stats,
        this.limits,
      );
    }
    if (stats.preloadedEntries > this.limits.preloadedEntries) {
      throw new ResidentBudgetError(
        `sheet resident budget: ${stats.preloadedEntries} preloaded entries (max ${this.limits.preloadedEntries})`,
        stats,
        this.limits,
      );
    }
    if (stats.decodedStills > this.limits.decodedStills) {
      throw new ResidentBudgetError(
        `sheet resident budget: ${stats.decodedStills} decoded stills (max ${this.limits.decodedStills})`,
        stats,
        this.limits,
      );
    }
  }

  /** Release everything (appearance swap / adapter destroy). */
  reset(): void {
    this.releaseLive();
    this.dropPreload();
    this.posters.clear();
    this.decoderHighWater = 0;
    this.entries.clear();
  }

  /** Alias for `reset()`, matching `StageAdapter.destroy` semantics. */
  destroy(): void {
    this.reset();
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private liveDecoderCount(): number {
    return this.live?.kind === "clip" ? 1 : 0;
  }

  private decodedStillCount(): number {
    const liveStill = this.live?.kind === "still" ? 1 : 0;
    const preloadPoster = this.preloadEntry?.poster ? 1 : 0;
    return this.posters.size + liveStill + preloadPoster;
  }

  private rememberPoster(poster: DecodedPoster): void {
    this.posters.delete(poster.key);
    this.posters.set(poster.key, poster);
    this.enforceBudget();
  }

  private dropPreload(): void {
    this.preloadEntry = null;
    this.preloadToken += 1;
  }

  /**
   * Eviction order (R4): posters first, then the preload, never the live entry.
   * Called after every mutation, so `stats()` is always within budget.
   */
  private enforceBudget(): void {
    // 1. Posters.
    while (
      this.decodedStillCount() > this.limits.decodedStills &&
      this.posters.size > 0
    ) {
      const oldest = this.posters.keys().next();
      if (oldest.done) break;
      this.posters.delete(oldest.value);
    }
    // 2. Preload (bytes) — never the live entry.
    if (this.preloadedEntriesCount() > this.limits.preloadedEntries) {
      const key = this.preloadEntry?.key ?? null;
      this.dropPreload();
      if (key) this.log(`sheet: evicted preload "${key}" to respect the resident budget`);
    }
    // A preload poster can still push decoded stills over; drop the preload.
    if (this.decodedStillCount() > this.limits.decodedStills && this.preloadEntry) {
      const key = this.preloadEntry.key;
      this.dropPreload();
      this.log(`sheet: evicted preload "${key}" (still budget)`);
    }
  }

  private preloadedEntriesCount(): number {
    return this.preloadEntry ? 1 : 0;
  }
}
