/**
 * `sheet` variant manifest: expression key -> poster + media sources.
 *
 * The R4-adopted shape is:
 *
 * ```json
 * {
 *   "background_token": "studio",
 *   "entries": {
 *     "neutral": {
 *       "poster": "/api/avatar/assets/<id>/poster",
 *       "sources": [
 *         { "url": "/api/avatar/assets/<id>", "mime": "video/mp4", "kind": "clip" },
 *         { "url": "/api/avatar/assets/<id2>", "mime": "video/webm", "kind": "clip" }
 *       ]
 *     }
 *   }
 * }
 * ```
 *
 * ## Tolerance rules
 *
 * The engine's resolved manifest (`GET /api/avatar/library/:id/manifest`) wraps
 * the authored document: `{library_item_id, name, variant, manifest, assets}`.
 * The host may hand either the resolved document or the authored object to the
 * adapter, so this parser looks for `entries` on the object itself, under
 * `manifest` (object *or* JSON string, as `.sba` stores it), and under `sheet`.
 *
 * Asset URLs are opaque (`/api/avatar/assets/:id`, an id-addressed route — not a
 * content hash). Authored manifests may still refer to an asset by its engine id
 * or `content_sha256`; when the resolved `assets` array is present, such
 * references are substituted with the resolved `url` / `poster_url`. Nothing
 * else about a URL is interpreted.
 *
 * Unknown fields are preserved on `raw` and never rejected. A malformed entry is
 * skipped with a warning rather than failing the whole appearance.
 *
 * ## Source ordering
 *
 * Clip sources are ordered MP4 first and WebM second (WebM is a Chromium
 * enhancement, never the sole source), because `<video>` source selection is
 * first-supported-wins. Stills keep their authored order. This is exported so
 * the player can rely on a stable, documented order.
 */

import type { AppearanceManifest } from "../../adapter.js";
import type { AppearanceDocument } from "../../document.js";
import { matchAvailableKey, splitCompoundKey } from "../../keys.js";
import { resolveViewPresets, type ViewPresets } from "../../view.js";

/** Variant id this adapter renders. */
export const SHEET_VARIANT = "sheet";

/** The two R4 entry kinds. */
export const SHEET_SOURCE_KINDS = ["still", "clip"] as const;
export type SheetSourceKind = (typeof SHEET_SOURCE_KINDS)[number];

/** One playable source of an entry. */
export interface SheetSource {
  /** Opaque engine URL (id-addressed asset route) or an author-supplied URL. */
  url: string;
  /** MIME type; `""` when the manifest did not carry one (inferred kind only). */
  mime: string;
  kind: SheetSourceKind;
  /** Stacked-alpha H.264 (colour top half, luma-as-alpha bottom half). */
  stacked: boolean;
}

/** One expression-keyed entry. */
export interface SheetEntry {
  /** Expression key this entry answers (`neutral`, `joy`, …). */
  key: string;
  /** Poster URL; `null` when the manifest omitted it (the still itself is used). */
  poster: string | null;
  /** Sources in playback preference order (stills authored order, clips MP4-first). */
  sources: SheetSource[];
  /** Derived: `clip` when any source is a clip, otherwise `still`. */
  kind: SheetSourceKind;
}

/** The parsed sheet manifest. */
export interface SheetManifest {
  /** Appearance binding id, when the document carried one. */
  id: string | null;
  /** Library item id, when the document carried one. */
  libraryItemId: string | null;
  /** Stage background token (`background: baked`). Opaque to the adapter. */
  backgroundToken: string | null;
  /** Entry lookup. Insertion order is the authored order. */
  entries: Map<string, SheetEntry>;
  /**
   * Resolved view presets (`views` grammar, 0.2.0): always includes `body`
   * and `face` defaults. Parsed for grammar consistency; the sheet adapter
   * itself reports `setView` as unsupported (no artboard space to anchor on).
   */
  views: ViewPresets;
  /** Human-readable parse notes (never thrown). */
  warnings: string[];
  /** The untouched input document for forward compatibility / diagnostics. */
  raw: unknown;
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Decode a JSON object/array string (the `.sba`stores `manifest_json` as text). */
function maybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (text === "" || (text[0] !== "{" && text[0] !== "[")) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

interface AssetRecord {
  url: string | null;
  poster: string | null;
  mime: string | null;
  kind: string | null;
  stacked: boolean | null;
}

/**
 * Index the resolved manifest's `assets` array by id and content sha so an
 * authored entry that names an asset id/sha still resolves to a URL.
 */
function collectAssets(source: unknown): Map<string, AssetRecord> {
  const index = new Map<string, AssetRecord>();
  const decoded = maybeJson(source);
  const record = isRecord(decoded) ? decoded : null;
  const look = record ? maybeJson(record.look) : null;
  // Resolved assets sit on the resolved look (`source.assets`) or, for an
  // appearance document (§10), on its mounted look (`source.look.assets`).
  const list = record
    ? Array.isArray(record.assets)
      ? record.assets
      : isRecord(look) && Array.isArray(look.assets)
        ? look.assets
        : []
    : [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const url = asString(item.url);
    if (!url) continue;
    const flags = isRecord(item.flags) ? item.flags : {};
    const record: AssetRecord = {
      url,
      poster: asString(item.poster_url),
      mime: asString(item.mime),
      kind: asString(item.kind),
      stacked: flags.stacked === true ? true : flags.stacked === false ? false : null,
    };
    for (const key of [asString(item.id), asString(item.content_sha256)]) {
      if (key) index.set(key, record);
    }
  }
  return index;
}

function normalizeKind(
  kind: unknown,
  mime: string | null,
  url: string | null,
): SheetSourceKind {
  const label = asString(kind)?.toLowerCase();
  if (label === "still" || label === "image" || label === "photo") return "still";
  if (label === "clip" || label === "video" || label === "animation") return "clip";
  if (mime) {
    const lower = mime.toLowerCase();
    if (lower.startsWith("image/")) return "still";
    if (lower.startsWith("video/")) return "clip";
  }
  const path = (url ?? "").toLowerCase().split(/[?#]/)[0] ?? "";
  if (/\.(png|webp|jpe?g|avif|gif)$/.test(path)) return "still";
  if (/\.(mp4|m4v|webm|mov)$/.test(path)) return "clip";
  return "still";
}

function normalizeSource(raw: unknown, assets: Map<string, AssetRecord>): SheetSource | null {
  if (typeof raw === "string") return normalizeSource({ url: raw }, assets);
  if (!isRecord(raw)) return null;

  const reference =
    asString(raw.asset_id) ?? asString(raw.asset) ?? asString(raw.url) ?? asString(raw.src) ?? null;
  if (!reference) return null;
  const asset = assets.get(reference);

  const url = asset?.url ?? asString(raw.url) ?? asString(raw.src) ?? reference;
  const mime =
    asString(raw.mime) ?? asString(raw.content_type) ?? asString(raw.type) ?? asset?.mime ?? null;
  const nestedFlags = isRecord(raw.flags) ? raw.flags : {};
  const stacked =
    raw.stacked === true ||
    nestedFlags.stacked === true ||
    asset?.stacked === true;
  const kind = normalizeKind(raw.kind ?? asset?.kind, mime, url);

  return { url, mime: mime ?? "", kind, stacked };
}

function sourceReference(raw: unknown): string | null {
  if (typeof raw === "string") return asString(raw);
  if (!isRecord(raw)) return null;
  return (
    asString(raw.asset_id) ??
    asString(raw.asset) ??
    asString(raw.url) ??
    asString(raw.src) ??
    null
  );
}

function resolvePoster(
  doc: Record<string, unknown>,
  sources: readonly SheetSource[],
  rawSources: readonly unknown[],
  assets: Map<string, AssetRecord>,
): string | null {
  const reference =
    asString(doc.poster) ?? asString(doc.poster_url) ?? asString(doc.preview) ?? null;
  if (reference) {
    const asset = assets.get(reference);
    return asset?.poster ?? asset?.url ?? reference;
  }
  // No authored poster: a resolved asset's derived poster is the next best
  // thing (checked against the *authored* reference, before URL substitution),
  // then a still source (a still *is* its own poster).
  for (const raw of rawSources) {
    const asset = assets.get(sourceReference(raw) ?? "");
    if (asset?.poster) return asset.poster;
  }
  for (const source of sources) {
    const asset = assets.get(source.url);
    if (asset?.poster) return asset.poster;
  }
  const still = sources.find((source) => source.kind === "still");
  if (still) return still.url;
  return null;
}

function normalizeEntry(
  key: string,
  raw: unknown,
  assets: Map<string, AssetRecord>,
  warnings: string[],
): SheetEntry | null {
  const doc = typeof raw === "string" ? maybeJson(raw) ?? { url: raw } : raw;
  if (!isRecord(doc)) {
    warnings.push(`entry "${key}" is not an object; skipped`);
    return null;
  }

  const rawSources = Array.isArray(doc.sources)
    ? doc.sources
    : Array.isArray(doc.media)
      ? doc.media
      : doc.url !== undefined || doc.src !== undefined || doc.asset !== undefined
        ? [doc]
        : [];

  const sources: SheetSource[] = [];
  for (const rawSource of rawSources) {
    const source = normalizeSource(rawSource, assets);
    if (source) sources.push(source);
    else warnings.push(`entry "${key}" has a malformed source; skipped`);
  }

  const ordered = orderSheetSources(sources);
  const poster = resolvePoster(doc, ordered, rawSources, assets);
  if (ordered.length === 0 && !poster) {
    warnings.push(`entry "${key}" has neither sources nor a poster; skipped`);
    return null;
  }

  return {
    key,
    poster,
    sources: ordered,
    kind: ordered.some((source) => source.kind === "clip") ? "clip" : "still",
  };
}

function collectEntries(
  entriesDoc: unknown,
  assets: Map<string, AssetRecord>,
  warnings: string[],
): SheetEntry[] {
  const entries: SheetEntry[] = [];
  if (Array.isArray(entriesDoc)) {
    for (const raw of entriesDoc) {
      if (!isRecord(raw)) {
        warnings.push("array entry is not an object; skipped");
        continue;
      }
      const key = asString(raw.key) ?? asString(raw.name);
      if (!key) {
        warnings.push("array entry has no key; skipped");
        continue;
      }
      const entry = normalizeEntry(key, raw, assets, warnings);
      if (entry) entries.push(entry);
    }
    return entries;
  }
  if (!isRecord(entriesDoc)) return entries;

  for (const [key, raw] of Object.entries(entriesDoc)) {
    if (key.trim() === "") continue;
    const entry = normalizeEntry(key.trim(), raw, assets, warnings);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Find the authored `entries` document wherever the host put it. */
function findEntriesDocument(source: unknown): { doc: unknown; backgroundToken: string | null } | null {
  if (!isRecord(source)) return null;

  const backgroundToken =
    asString(source.background_token) ?? asString(source.backgroundToken) ?? null;

  // 1. Authored document handed straight through.
  if (source.entries !== undefined) return { doc: source.entries, backgroundToken };

  // 2. Engine-resolved document: `manifest` may be an object or a JSON string.
  const nested = maybeJson(source.manifest);
  if (isRecord(nested)) {
    const nestedToken = asString(nested.background_token) ?? backgroundToken;
    if (nested.entries !== undefined) return { doc: nested.entries, backgroundToken: nestedToken };
  }

  // 3. Harness convenience: a `sheet` sub-object.
  const sheet = maybeJson(source.sheet);
  if (isRecord(sheet)) {
    const sheetToken = asString(sheet.background_token) ?? backgroundToken;
    if (sheet.entries !== undefined) return { doc: sheet.entries, backgroundToken: sheetToken };
  }

  // 4. Appearance document (§10): the mounted look is `look`, whose authored
  // manifest is `look.manifest` (object *or* JSON string).
  const look = maybeJson(source.look);
  if (isRecord(look)) {
    if (look.entries !== undefined) return { doc: look.entries, backgroundToken };
    const lookManifest = maybeJson(look.manifest);
    if (isRecord(lookManifest)) {
      const lookToken = asString(lookManifest.background_token) ?? backgroundToken;
      if (lookManifest.entries !== undefined) {
        return { doc: lookManifest.entries, backgroundToken: lookToken };
      }
    }
  }

  return null;
}

/** Locate the document that carries the shared `views` / `anchors` grammar. */
function findViewsDocument(source: unknown): Record<string, unknown> {
  const doc = maybeJson(source);
  if (!isRecord(doc)) return {};
  if (doc.views !== undefined || doc.anchors !== undefined) return doc;
  const nested = maybeJson(doc.manifest);
  if (isRecord(nested) && (nested.views !== undefined || nested.anchors !== undefined)) {
    return nested;
  }
  const sheet = maybeJson(doc.sheet);
  if (isRecord(sheet) && (sheet.views !== undefined || sheet.anchors !== undefined)) {
    return sheet;
  }
  // Appearance document (§10): the mounted look / its authored manifest.
  const look = maybeJson(doc.look);
  if (isRecord(look)) {
    if (look.views !== undefined || look.anchors !== undefined) return look;
    const lookManifest = maybeJson(look.manifest);
    if (
      isRecord(lookManifest) &&
      (lookManifest.views !== undefined || lookManifest.anchors !== undefined)
    ) {
      return lookManifest;
    }
  }
  return doc;
}

/**
 * Parse any accepted manifest document. Never throws; malformed entries are
 * skipped and reported through `warnings`.
 */
export function parseSheetManifest(source: unknown): SheetManifest {
  const warnings: string[] = [];
  const assets = collectAssets(source);
  const doc = maybeJson(source);
  const found = findEntriesDocument(doc);
  const entries = found ? collectEntries(found.doc, assets, warnings) : [];
  if (!found) warnings.push("manifest has no `entries`; the stage will render nothing");

  const seen = new Set<string>();
  const map = new Map<string, SheetEntry>();
  for (const entry of entries) {
    if (seen.has(entry.key)) {
      warnings.push(`duplicate entry "${entry.key}"; the last one wins`);
    }
    seen.add(entry.key);
    map.set(entry.key, entry);
  }

  const object = isRecord(doc) ? doc : {};
  const look = maybeJson(object.look);
  const viewsDoc = findViewsDocument(doc);
  return {
    id: asString(object.id) ?? asString(object.appearance_id) ?? null,
    libraryItemId:
      asString(object.library_item_id) ??
      (isRecord(look) ? asString(look.library_item_id) : null) ??
      null,
    backgroundToken: found?.backgroundToken ?? null,
    entries: map,
    views: resolveViewPresets(viewsDoc.views, viewsDoc.anchors),
    warnings,
    raw: source,
  };
}

/**
 * Convenience: parse a host `AppearanceManifest` or the appearance-level
 * document (variant-owned fields included).
 */
export function parseSheetAppearance(
  manifest: AppearanceManifest | AppearanceDocument,
): SheetManifest {
  return parseSheetManifest(manifest);
}

// ---------------------------------------------------------------------------
// source ordering + accessors
// ---------------------------------------------------------------------------

/** Lower rank = tried first by `<video>`. */
function sourceRank(source: SheetSource): number {
  const mime = source.mime.toLowerCase();
  if (mime.includes("mp4") || mime.includes("avc1")) return 0;
  if (mime.includes("webm") || mime.includes("vp9")) return 2;
  return 1;
}

/**
 * Stable-order sources for playback: stills keep authored order; clips are
 * MP4-first, everything else in the middle, WebM last. Never drops a source.
 */
export function orderSheetSources(sources: readonly SheetSource[]): SheetSource[] {
  const stills = sources.filter((source) => source.kind === "still");
  const clips = sources
    .filter((source) => source.kind === "clip")
    .map((source, index) => ({ source, index, rank: sourceRank(source) }))
    .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
    .map((item) => item.source);
  return [...stills, ...clips];
}

/** Sources of one kind, in playback preference order. */
export function sourcesOfKind(
  entry: SheetEntry,
  kind: SheetSourceKind,
): SheetSource[] {
  return entry.sources.filter((source) => source.kind === kind);
}

/** The source the player should prefer (first clip, else first still). */
export function preferredSource(entry: SheetEntry): SheetSource | null {
  return sourcesOfKind(entry, "clip")[0] ?? sourcesOfKind(entry, "still")[0] ?? null;
}

/** Effective entry kind (`clip` when any clip source exists). */
export function sheetEntryKind(entry: SheetEntry): SheetSourceKind {
  return sourcesOfKind(entry, "clip").length > 0 ? "clip" : "still";
}

// ---------------------------------------------------------------------------
// key resolution (decision #4 subset fallback)
// ---------------------------------------------------------------------------

/** Why an entry key was chosen. */
export type SheetKeyResolutionReason =
  | "exact"
  | "namespace"
  | "compound"
  | "neutral"
  | "first"
  | "empty";

/** Result of `resolveEntryKey`. */
export interface SheetKeyResolution {
  /** Entry key to render (`null` only when the manifest has no entries at all). */
  key: string | null;
  /** True when `requested` matched an entry exactly. */
  exact: boolean;
  /** True when the adapter had to step toward `neutral` (subset fallback). */
  fallback: boolean;
  reason: SheetKeyResolutionReason;
}

/**
 * Resolve an emitted expression key against the appearance's entry subset.
 *
 * Decision #4: a `neutral` entry is mandatory; if the emitted key is absent the
 * adapter resolves **one step toward neutral**:
 *
 *   1. exact key match;
 *   2. namespace-aware match (open question #13): `plugin:<id>:<key>` finds the
 *      authored bare `key`, and a bare key finds its namespaced spelling;
 *   3. for a compound key (`joy+trust`, `joy & trust`), the first component that
 *      matches (each component namespace-aware);
 *   4. `neutral`;
 *   5. the first entry in authored order (deterministic last resort).
 *
 * Returns `null` when the manifest is empty.
 */
export function resolveEntryKey(
  manifest: SheetManifest,
  requested: string,
): SheetKeyResolution | null {
  if (manifest.entries.size === 0) return null;
  const wanted = requested.trim();
  const match = matchAvailableKey(wanted, manifest.entries.keys());
  if (match) {
    return {
      key: match.key,
      exact: match.reason === "exact",
      fallback: false,
      reason: match.reason,
    };
  }

  const components = splitCompoundKey(wanted);
  if (components.length > 1) {
    for (const part of components) {
      const componentMatch = matchAvailableKey(part, manifest.entries.keys());
      if (componentMatch) {
        return {
          key: componentMatch.key,
          exact: false,
          fallback: true,
          reason: componentMatch.reason === "namespace" ? "namespace" : "compound",
        };
      }
    }
  }

  if (manifest.entries.has(NEUTRAL_KEY)) {
    return { key: NEUTRAL_KEY, exact: false, fallback: true, reason: "neutral" };
  }

  const first = manifest.entries.keys().next();
  return {
    key: first.done ? null : first.value,
    exact: false,
    fallback: true,
    reason: "first",
  };
}

/** The key every sheet appearance must carry (decision #4). */
export const NEUTRAL_KEY = "neutral";

/** All entry keys in authored order (diagnostics/tests). */
export function sheetEntryKeys(manifest: SheetManifest): string[] {
  return [...manifest.entries.keys()];
}
