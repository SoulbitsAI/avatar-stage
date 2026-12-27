/**
 * `rive` variant manifest: artboard/state-machine names, state-machine input
 * mappings, viseme routing and trigger hooks.
 *
 * The authored shape (stored in the library item's `manifest_json`, authored in
 * the 1-3 import gate and the 4-2/5-2 editors) is:
 *
 * ```json
 * {
 *   "artboard": "Character",
 *   "stateMachine": "Main",
 *   "defaultState": "neutral",
 *   "mappings": {
 *     "neutral": { "input": "expr_neutral", "value": true },
 *     "joy":     { "input": "expr_joy",     "value": true },
 *     "anger":   { "input": "expression",   "value": 0.2 }
 *   },
 *   "visemes": { "aa": "mouth_aa", "MB": "mouth_MB" },
 *   "stances": { "bow": { "input": "is_bowing", "value": true } },
 *   "triggers": { "speaking": "on_speak", "listening": "on_listen" },
 *   "views": {
 *     "body": { "center": [0.5, 0.5], "scale": 1.0 },
 *     "face": { "center": [0.5, 0.17], "scale": 2.4 }
 *   }
 * }
 * ```
 *
 * `views` (0.2.0) is the shared view contract grammar (`docs/view-contract.md`):
 * normalised artboard focus point + magnification relative to the whole-artboard
 * fit. Missing declared presets fall back to the defaults `body`
 * `{[0.5,0.5], 1}` / `face` `{[0.5,0.22], 2}` (the latter derivable from
 * `anchors.face` / `anchors.head`); malformed entries become `malformed_view`
 * warnings. A manifest without `views` behaves exactly as in 0.1.3.
 *
 * ## Tolerance rules
 *
 * Like the sheet manifest, this parser accepts the engine-resolved document
 * (`{library_item_id, name, variant, manifest, assets}`) or the authored object,
 * looks for the variant document on the object itself, under `manifest` (object
 * *or* JSON string, as `.sba` stores it) and under `rive`, and never throws.
 * Unknown fields are preserved on `raw`; malformed entries are skipped with a
 * structured issue rather than failing the appearance.
 *
 * ## The `.riv` file
 *
 * The manifest never carries a URL the adapter can trust: an authored
 * `asset`/`asset_id`/`content_sha256` reference is substituted with the resolved
 * `assets` entry's `url` (an immutable `/api/avatar/assets/:id` route). Without
 * an authored reference, the first asset that looks like a Rive file (`.riv`
 * extension or `riv`/`model` kind) is used; an appearance with exactly one asset
 * uses that one.
 *
 * ## Defaults
 *
 * `defaultState` names the expression key the adapter holds when the stage has
 * no selection; it is `neutral` when omitted. Boolean mapping values default to
 * `true`, number values to `1`; trigger-typed inputs ignore the value and are
 * fired.
 */

import type { AppearanceManifest } from "../../adapter.js";
import type { AppearanceDocument } from "../../document.js";
import { matchAvailableKey, splitCompoundKey } from "../../keys.js";
import { normalizeViseme, type Viseme } from "../../viseme.js";
import {
  parseViewPresets,
  resolveViewPresets,
  type ViewPresets,
} from "../../view.js";

/** Variant id this adapter renders. */
export const RIVE_VARIANT = "rive";

/** Expression key held when the stage has no selection (decision #4). */
export const RIVE_DEFAULT_STATE = "neutral";

/** One expression/stance/viseme input mapping. */
export interface RiveInputMapping {
  /** State-machine input name. */
  input: string;
  /**
   * Value to write for boolean/number inputs. Booleans default to `true`,
   * numbers to `1`. Trigger-typed inputs ignore it (they are fired).
   */
  value?: boolean | number;
}

/** Optional state-machine triggers for the stage's activity flags. */
export interface RiveTriggerMap {
  /** Fired when `state.speaking.active` rises (speech starts). */
  speaking: string | null;
  /** Fired when `state.listening` rises. */
  listening: string | null;
  /** Fired when `state.thinking` rises. */
  thinking: string | null;
}

/** The resolved `.riv` source. */
export interface RiveSource {
  /** URL to fetch the file bytes from (id-addressed asset route). */
  url: string;
  /** MIME when the resolved asset carried one. */
  mime: string | null;
  /** The authored reference (asset id / content sha / URL) before substitution. */
  reference: string | null;
}

/** The parsed rive manifest. */
export interface RiveManifest {
  /** Appearance binding id, when the document carried one. */
  id: string | null;
  /** Library item id, when the document carried one. */
  libraryItemId: string | null;
  /** Artboard name; `null` when the manifest did not name one. */
  artboard: string | null;
  /** State-machine name; `null` when the manifest did not name one. */
  stateMachine: string | null;
  /** Expression key -> input mapping, in authored order. */
  mappings: Map<string, RiveInputMapping>;
  /** Canonical viseme -> input mapping. */
  visemes: Map<Viseme, RiveInputMapping>;
  /** Stance key -> input mapping. */
  stances: Map<string, RiveInputMapping>;
  /** Activity triggers, each `null` when the manifest does not declare one. */
  triggers: RiveTriggerMap;
  /**
   * The blink trigger input declared under `triggers.blink` (0.6.0), or `null`.
   * When absent, the adapter still fires an input literally named `blink` on
   * the state machine when it is a trigger; a rig without it gets nothing.
   */
  blinkTrigger?: string | null;
  /**
   * Resolved view presets (`views` grammar, 0.2.0): always includes `body`
   * and `face` (defaults, or derived from `anchors`), overlaid with the
   * declared `views` entries.
   */
  views: ViewPresets;
  /** Expression key held when the stage has no selection (never empty). */
  defaultState: string;
  /** The `.riv` source, when one resolved. */
  source: RiveSource | null;
  /** Structured parse/validation notes (never thrown). */
  issues: RiveManifestIssue[];
  /** The untouched input document, for diagnostics/forward compatibility. */
  raw: unknown;
}

// ---------------------------------------------------------------------------
// validation issues
// ---------------------------------------------------------------------------

/** Structured issue codes the import gate and host editors can act on. */
export type RiveManifestIssueCode =
  | "not_an_object"
  | "missing_source"
  | "missing_artboard"
  | "missing_state_machine"
  | "no_mappings"
  | "malformed_mapping"
  | "duplicate_mapping"
  | "malformed_viseme"
  | "unknown_viseme"
  | "malformed_stance"
  | "malformed_trigger"
  | "malformed_view";

/** One structured issue. Missing artboard/SM names are warnings, not errors. */
export interface RiveManifestIssue {
  code: RiveManifestIssueCode;
  severity: "error" | "warning";
  /** Manifest path, e.g. `mappings.joy` or `artboard`. */
  path: string;
  /** Human-readable explanation (host editors show it verbatim). */
  message: string;
}

/** Result of `validateRiveManifest` (the import-time hook). */
export interface RiveManifestValidation {
  /** `false` only when an `error`-severity issue exists. */
  ok: boolean;
  issues: RiveManifestIssue[];
  /** The parsed manifest, even when invalid (tolerant parse). */
  manifest: RiveManifest;
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Decode a JSON object/array string (the `.sba` stores `manifest_json` as text). */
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

function asMappingValue(value: unknown): boolean | number | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

/**
 * Normalize an authored mapping value: a bare input name, or `{input, value}`.
 * Returns `null` for junk (which the caller reports).
 */
function normalizeMapping(raw: unknown): RiveInputMapping | null {
  if (typeof raw === "string") {
    const input = asString(raw);
    return input ? { input } : null;
  }
  if (!isRecord(raw)) return null;
  const input = asString(raw.input) ?? asString(raw.name) ?? asString(raw.key);
  if (!input) return null;
  const mapping: RiveInputMapping = { input };
  const value = asMappingValue(raw.value);
  if (value !== undefined) mapping.value = value;
  return mapping;
}

function collectMappings(
  raw: unknown,
  path: string,
  issues: RiveManifestIssue[],
): Map<string, RiveInputMapping> {
  const map = new Map<string, RiveInputMapping>();
  if (raw === undefined || raw === null) return map;
  if (!isRecord(raw)) {
    issues.push({
      code: "malformed_mapping",
      severity: "warning",
      path,
      message: `${path} is not an object; ignored`,
    });
    return map;
  }
  for (const [key, value] of Object.entries(raw)) {
    const name = key.trim();
    if (name === "") continue;
    const mapping = normalizeMapping(value);
    if (!mapping) {
      issues.push({
        code: "malformed_mapping",
        severity: "warning",
        path: `${path}.${name}`,
        message: `${path}.${name} has no usable \`input\`; skipped`,
      });
      continue;
    }
    if (map.has(name)) {
      issues.push({
        code: "duplicate_mapping",
        severity: "warning",
        path: `${path}.${name}`,
        message: `${path}.${name} is declared twice; the last one wins`,
      });
    }
    map.set(name, mapping);
  }
  return map;
}

function collectVisemes(
  raw: unknown,
  issues: RiveManifestIssue[],
): Map<Viseme, RiveInputMapping> {
  const map = new Map<Viseme, RiveInputMapping>();
  if (raw === undefined || raw === null) return map;
  if (!isRecord(raw)) {
    issues.push({
      code: "malformed_viseme",
      severity: "warning",
      path: "visemes",
      message: "visemes is not an object; ignored",
    });
    return map;
  }
  for (const [key, value] of Object.entries(raw)) {
    const viseme = normalizeViseme(key);
    if (!viseme) {
      issues.push({
        code: "unknown_viseme",
        severity: "warning",
        path: `visemes.${key}`,
        message: `visemes.${key} is not a canonical viseme; skipped`,
      });
      continue;
    }
    const mapping = normalizeMapping(value);
    if (!mapping) {
      issues.push({
        code: "malformed_viseme",
        severity: "warning",
        path: `visemes.${key}`,
        message: `visemes.${key} has no usable \`input\`; skipped`,
      });
      continue;
    }
    map.set(viseme, mapping);
  }
  return map;
}

function collectTriggers(
  raw: unknown,
  issues: RiveManifestIssue[],
): RiveTriggerMap {
  const triggers: RiveTriggerMap = { speaking: null, listening: null, thinking: null };
  if (raw === undefined || raw === null) return triggers;
  if (!isRecord(raw)) {
    issues.push({
      code: "malformed_trigger",
      severity: "warning",
      path: "triggers",
      message: "triggers is not an object; ignored",
    });
    return triggers;
  }
  const read = (names: readonly string[]): string | null => {
    for (const name of names) {
      const value = raw[name];
      if (value === undefined || value === null) continue;
      const mapping = normalizeMapping(value);
      if (!mapping) {
        issues.push({
          code: "malformed_trigger",
          severity: "warning",
          path: `triggers.${name}`,
          message: `triggers.${name} has no usable \`input\`; ignored`,
        });
        continue;
      }
      return mapping.input;
    }
    return null;
  };
  triggers.speaking = read(["speaking", "speakingStart", "speaking_start"]);
  triggers.listening = read(["listening", "listeningStart", "listening_start"]);
  triggers.thinking = read(["thinking", "thinkingStart", "thinking_start"]);
  return triggers;
}

function collectBlinkTrigger(raw: unknown, issues: RiveManifestIssue[]): string | null {
  if (!isRecord(raw)) return null;
  const value = raw.blink;
  if (value === undefined || value === null) return null;
  const mapping = normalizeMapping(value);
  if (!mapping) {
    issues.push({
      code: "malformed_trigger",
      severity: "warning",
      path: "triggers.blink",
      message: "triggers.blink has no usable `input`; ignored",
    });
    return null;
  }
  return mapping.input;
}

// ---------------------------------------------------------------------------
// asset resolution
// ---------------------------------------------------------------------------

interface AssetRecord {
  url: string;
  mime: string | null;
  kind: string | null;
}

interface AssetIndex {
  /** Authored reference (asset id / content sha) -> resolved record. */
  byKey: Map<string, AssetRecord>;
  /** Every resolved asset, in the engine's order (last-resort source picks). */
  all: AssetRecord[];
}

function collectAssets(source: unknown): AssetIndex {
  const byKey = new Map<string, AssetRecord>();
  const all: AssetRecord[] = [];
  // Resolved assets sit on the resolved look (`source.assets`) or, for an
  // appearance document (§10), on its mounted look (`source.look.assets`).
  const record = isRecord(source) ? source : null;
  const look = record ? maybeJson(record.look) : null;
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
    const record: AssetRecord = {
      url,
      mime: asString(item.mime),
      kind: asString(item.kind),
    };
    all.push(record);
    for (const key of [asString(item.id), asString(item.content_sha256)]) {
      if (key) byKey.set(key, record);
    }
  }
  return { byKey, all };
}

function looksLikeRive(asset: AssetRecord): boolean {
  const path = asset.url.toLowerCase().split(/[?#]/)[0] ?? "";
  if (path.endsWith(".riv")) return true;
  const kind = (asset.kind ?? "").toLowerCase();
  return kind === "riv" || kind === "rive" || kind === "model";
}

function resolveSource(
  doc: Record<string, unknown>,
  assets: AssetIndex,
): RiveSource | null {
  const authored = doc.source;
  const reference =
    (typeof authored === "string" ? asString(authored) : null) ??
    (isRecord(authored)
      ? asString(authored.asset_id) ?? asString(authored.asset) ?? asString(authored.url)
      : null) ??
    asString(doc.file) ??
    asString(doc.url) ??
    asString(doc.src) ??
    asString(doc.asset) ??
    asString(doc.asset_id) ??
    null;

  if (reference) {
    const asset = assets.byKey.get(reference);
    if (asset) return { url: asset.url, mime: asset.mime, reference };
    // An authored URL is used verbatim; an authored id we cannot resolve is not.
    if (/^[a-z][a-z0-9+.-]*:/i.test(reference) || reference.startsWith("/")) {
      return { url: reference, mime: asString(doc.mime), reference };
    }
    // Fall through: an unresolved author reference (e.g. a bare asset id) is
    // useless on the web, so the resolved assets array is the last resort.
  }

  const all = assets.all;
  const rive = all.find(looksLikeRive);
  if (rive) return { url: rive.url, mime: rive.mime, reference };
  if (all.length === 1) {
    const only = all[0];
    const kind = (only?.kind ?? "").toLowerCase();
    // A lone poster/thumb/manifest is not a rig: never try to decode it.
    if (only && !["poster", "thumb", "manifest", "still", "clip"].includes(kind)) {
      return { url: only.url, mime: only.mime, reference };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// document discovery
// ---------------------------------------------------------------------------

interface RiveDocument {
  doc: Record<string, unknown>;
  found: boolean;
}

function findRiveDocument(source: unknown): RiveDocument {
  if (!isRecord(source)) return { doc: {}, found: false };

  const looksAuthored = (value: Record<string, unknown>): boolean =>
    value.mappings !== undefined ||
    value.artboard !== undefined ||
    value.artboard_name !== undefined ||
    value.stateMachine !== undefined ||
    value.state_machine !== undefined ||
    value.visemes !== undefined ||
    value.stances !== undefined;

  // 1. Authored document handed straight through.
  if (looksAuthored(source)) return { doc: source, found: true };

  // 2. Engine-resolved document: `manifest` may be an object or a JSON string.
  const nested = maybeJson(source.manifest);
  if (isRecord(nested) && looksAuthored(nested)) return { doc: nested, found: true };

  // 3. Harness convenience: a `rive` sub-object.
  const rive = maybeJson(source.rive);
  if (isRecord(rive) && looksAuthored(rive)) return { doc: rive, found: true };

  // 4. Appearance document (§10): the mounted look is `look`, whose authored
  // manifest is `look.manifest` (object *or* JSON string).
  const look = maybeJson(source.look);
  if (isRecord(look)) {
    if (looksAuthored(look)) return { doc: look, found: true };
    const lookManifest = maybeJson(look.manifest);
    if (isRecord(lookManifest) && looksAuthored(lookManifest)) {
      return { doc: lookManifest, found: true };
    }
    if (isRecord(lookManifest)) return { doc: lookManifest, found: true };
  }

  // 5. A document with none of the known fields is still "found" when it is an
  // object: the caller reports the missing pieces (instead of silently empty).
  if (isRecord(nested)) return { doc: nested, found: true };
  if (isRecord(rive)) return { doc: rive, found: true };
  return { doc: {}, found: false };
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

/**
 * Parse any accepted rive manifest document. Never throws; malformed entries are
 * skipped and reported through `issues`.
 */
export function parseRiveManifest(source: unknown): RiveManifest {
  const issues: RiveManifestIssue[] = [];
  const decoded = maybeJson(source);
  const raw = isRecord(decoded) ? decoded : {};
  const { doc, found } = findRiveDocument(decoded);
  if (!found) {
    issues.push({
      code: "not_an_object",
      severity: "error",
      path: "",
      message: "manifest is not an object; nothing to render",
    });
  }

  const assets = collectAssets(decoded);
  const mappings = collectMappings(doc.mappings ?? doc.inputs, "mappings", issues);
  const visemes = collectVisemes(doc.visemes ?? doc.viseme_map, issues);
  const stances = collectMappings(doc.stances ?? doc.stance_mappings, "stances", issues);
  const triggers = collectTriggers(doc.triggers, issues);
  const blinkTrigger = collectBlinkTrigger(doc.triggers, issues);

  // View presets (`views`, 0.2.0): tolerant parse + structured issues; a
  // manifest without `views` gets the documented defaults (0.1.3 behaviour).
  const viewParse = parseViewPresets(doc.views);
  for (const viewIssue of viewParse.issues) {
    issues.push({
      code: "malformed_view",
      severity: "warning",
      path: viewIssue.name === "" ? "views" : `views.${viewIssue.name}`,
      message: viewIssue.message,
    });
  }
  const views = resolveViewPresets(doc.views, doc.anchors);

  const artboard =
    asString(doc.artboard) ?? asString(doc.artboard_name) ?? asString(doc.artboardName);
  const stateMachine =
    asString(doc.stateMachine) ??
    asString(doc.state_machine) ??
    asString(doc.stateMachineName) ??
    asString(doc.state_machine_name);
  const defaultStateRaw = doc.defaultState ?? doc.default_state;
  const defaultState =
    (typeof defaultStateRaw === "string" ? asString(defaultStateRaw) : null) ??
    (isRecord(defaultStateRaw) ? asString(defaultStateRaw.expression) : null) ??
    RIVE_DEFAULT_STATE;

  const resolvedSource = resolveSource(doc, assets);

  if (found) {
    if (!artboard) {
      issues.push({
        code: "missing_artboard",
        severity: "warning",
        path: "artboard",
        message: "no artboard named; the runtime uses the file's first artboard",
      });
    }
    if (!stateMachine) {
      issues.push({
        code: "missing_state_machine",
        severity: "warning",
        path: "stateMachine",
        message: "no state machine named; the runtime uses the artboard's first state machine",
      });
    }
    if (!resolvedSource) {
      issues.push({
        code: "missing_source",
        severity: "error",
        path: "assets",
        message: "no `.riv` source resolved; the appearance cannot render",
      });
    }
    if (mappings.size === 0) {
      issues.push({
        code: "no_mappings",
        severity: "warning",
        path: "mappings",
        message: "no expression mappings; every expression resolves to the default state",
      });
    }
  }

  const look = maybeJson(raw.look);
  return {
    id: asString(raw.id) ?? asString(raw.appearance_id) ?? null,
    libraryItemId:
      asString(raw.library_item_id) ??
      (isRecord(look) ? asString(look.library_item_id) : null) ??
      null,
    artboard,
    stateMachine,
    mappings,
    visemes,
    stances,
    triggers,
    blinkTrigger,
    views,
    defaultState,
    source: resolvedSource,
    issues,
    raw: source,
  };
}

/**
 * Parse + validate for the import gate / host editors. Missing artboard and
 * state-machine names are **warnings** (the runtime degrades to the file's first
 * one), so an authored manifest can pass the gate before the `.riv` is attached;
 * a missing source is an **error**.
 */
export function validateRiveManifest(source: unknown): RiveManifestValidation {
  const manifest = parseRiveManifest(source);
  return {
    ok: manifest.issues.every((issue) => issue.severity !== "error"),
    issues: manifest.issues,
    manifest,
  };
}

/**
 * Convenience: parse a host `AppearanceManifest` or the appearance-level
 * document (variant-owned fields included).
 */
export function parseRiveAppearance(
  manifest: AppearanceManifest | AppearanceDocument,
): RiveManifest {
  return parseRiveManifest(manifest);
}

// ---------------------------------------------------------------------------
// mapping resolution (decision #4 subset fallback + open question #13)
// ---------------------------------------------------------------------------

/** Why a mapping was chosen. */
export type RiveMappingResolutionReason =
  | "exact"
  | "namespace"
  | "compound"
  | "neutral"
  | "default"
  | "none";

/** Result of `resolveExpressionMapping` / `resolveStanceMapping`. */
export interface RiveMappingResolution {
  /** Manifest key the mapping was found under (`null` when nothing matched). */
  key: string | null;
  /** The mapping to apply (`null` = no state-machine write). */
  mapping: RiveInputMapping | null;
  /** The key the stage asked for (trimmed; empty when it had no selection). */
  requested: string;
  /** True when `requested` matched a manifest key exactly. */
  exact: boolean;
  /** True when the adapter had to step toward the default state. */
  fallback: boolean;
  reason: RiveMappingResolutionReason;
}

function resolveFromMap(
  map: Map<string, RiveInputMapping>,
  wanted: string,
): { key: string; mapping: RiveInputMapping; exact: boolean; reason: "exact" | "namespace" } | null {
  const match = matchAvailableKey(wanted, map.keys());
  if (!match) return null;
  const mapping = map.get(match.key);
  if (!mapping) return null;
  return {
    key: match.key,
    mapping,
    exact: match.reason === "exact",
    reason: match.reason,
  };
}

function resolveCompound(
  map: Map<string, RiveInputMapping>,
  wanted: string,
): { key: string; mapping: RiveInputMapping; reason: "namespace" | "compound" } | null {
  const components = splitCompoundKey(wanted);
  if (components.length < 2) return null;
  for (const part of components) {
    const hit = resolveFromMap(map, part);
    if (hit) {
      return {
        key: hit.key,
        mapping: hit.mapping,
        reason: hit.reason === "namespace" ? "namespace" : "compound",
      };
    }
  }
  return null;
}

/**
 * Resolve an emitted expression key against the manifest's expression mappings.
 *
 *   1. exact match;
 *   2. namespace-aware match (`plugin:<id>:<key>` ↔ bare key);
 *   3. first matching component of a compound key;
 *   4. the `neutral` mapping (decision #4's one-step rule);
 *   5. the manifest's `defaultState` mapping;
 *   6. no mapping — the adapter logs a debug no-op and leaves the state machine
 *      where it is.
 */
export function resolveExpressionMapping(
  manifest: RiveManifest,
  requested: string,
): RiveMappingResolution {
  const wanted = typeof requested === "string" ? requested.trim() : "";

  if (wanted === "") {
    return resolveDefaultMapping(manifest, "");
  }

  const direct = resolveFromMap(manifest.mappings, wanted);
  if (direct) {
    return {
      key: direct.key,
      mapping: direct.mapping,
      requested: wanted,
      exact: direct.exact,
      fallback: false,
      reason: direct.reason,
    };
  }

  const compound = resolveCompound(manifest.mappings, wanted);
  if (compound) {
    return {
      key: compound.key,
      mapping: compound.mapping,
      requested: wanted,
      exact: false,
      fallback: true,
      reason: compound.reason,
    };
  }

  return resolveDefaultMapping(manifest, wanted);
}

function resolveDefaultMapping(manifest: RiveManifest, requested: string): RiveMappingResolution {
  const neutral = manifest.mappings.get(RIVE_DEFAULT_STATE);
  if (neutral) {
    return {
      key: RIVE_DEFAULT_STATE,
      mapping: neutral,
      requested,
      exact: false,
      fallback: requested !== "",
      reason: "neutral",
    };
  }
  if (manifest.defaultState !== RIVE_DEFAULT_STATE) {
    const fallback = resolveFromMap(manifest.mappings, manifest.defaultState);
    if (fallback) {
      return {
        key: fallback.key,
        mapping: fallback.mapping,
        requested,
        exact: false,
        fallback: requested !== "",
        reason: "default",
      };
    }
  }
  return {
    key: null,
    mapping: null,
    requested,
    exact: false,
    fallback: requested !== "",
    reason: "none",
  };
}

/**
 * Resolve a stance key. Stances have no neutral fallback (a stance is optional
 * by definition): only an exact / namespace / compound match applies, anything
 * else clears the stance.
 */
export function resolveStanceMapping(
  manifest: RiveManifest,
  stance: string | null | undefined,
): RiveMappingResolution {
  const wanted = typeof stance === "string" ? stance.trim() : "";
  if (wanted === "") {
    return {
      key: null,
      mapping: null,
      requested: "",
      exact: false,
      fallback: false,
      reason: "none",
    };
  }
  const direct = resolveFromMap(manifest.stances, wanted);
  if (direct) {
    return {
      key: direct.key,
      mapping: direct.mapping,
      requested: wanted,
      exact: direct.exact,
      fallback: false,
      reason: direct.reason,
    };
  }
  const compound = resolveCompound(manifest.stances, wanted);
  if (compound) {
    return {
      key: compound.key,
      mapping: compound.mapping,
      requested: wanted,
      exact: false,
      fallback: true,
      reason: compound.reason,
    };
  }
  return {
    key: null,
    mapping: null,
    requested: wanted,
    exact: false,
    fallback: true,
    reason: "none",
  };
}

/** All mapped expression keys in authored order (diagnostics/tests). */
export function riveExpressionKeys(manifest: RiveManifest): string[] {
  return [...manifest.mappings.keys()];
}
