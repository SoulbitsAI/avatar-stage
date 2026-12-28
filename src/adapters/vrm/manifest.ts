/**
 * `vrm` variant manifest: the model asset, form S outfit states, and the
 * garment declaration (armature signature, attach mode, `hides`).
 *
 * The authored shapes (stored in the library item's `manifest_json`, §3.8):
 *
 * ```json
 * // a look or body (form R / S)
 * {
 *   "armature": { "bones": ["Hips", "Spine", "…"], "height_m": 1.595, "scale": 1.0 },
 *   "outfit_states": {
 *     "default": { "show": ["Body"], "hide": ["Body_alt"] },
 *     "alt":     { "show": ["Body_alt"], "hide": ["Body"] }
 *   }
 * }
 *
 * // a garment (form B)
 * {
 *   "armature": { "bones": ["Hips", "Spine", "…"], "height_m": 1.595, "scale": 1.0 },
 *   "attach": "skinned",
 *   "hides": ["body_cover_mune", "body_cover_top", "bra_cover_top"]
 * }
 * ```
 *
 * The parser is tolerant like the Rive and sheet parsers: it accepts the
 * engine-resolved look document (`{library_item_id, name, variant, manifest,
 * assets}`), an `AppearanceManifest` wrapper, or the authored object itself;
 * `manifest` may be an object or a JSON string; unknown fields are preserved
 * on `raw`; malformed entries become structured issues rather than failures.
 *
 * The model asset is resolved from the resolved `assets` array: an authored
 * `source`/`url`/`asset_id` reference is substituted with the asset's `url`,
 * else the `model`-kind asset (or a `.vrm`/`.glb` URL) is used.
 *
 * The default state for form S (when the document's `state` is null, and the
 * fallback for an unknown state) is the `"default"` key of `outfit_states`
 * when it exists; when it does not, no state is applied and every node keeps
 * its authored visibility. There is no `defaultState`/`default_state` lookup
 * and no "first declared state" fallback.
 */

import type { AppearanceManifest } from "../../adapter.js";
import {
  documentForm,
  documentRenderRefusal,
  parseAppearanceDocument,
  type AppearanceDocument,
} from "../../document.js";
import {
  validateRenderSettings,
  type RenderSettings,
} from "../../render.js";
import type { VrmModelFormat } from "./runtime.js";

/** Variant id this adapter renders. */
export const VRM_VARIANT = "vrm";

/** One armature signature: the bones a model is skinned to, its height and scale. */
export interface ArmatureSignature {
  /** Bone (node) names; a garment's bones must exist on the body. */
  bones: string[];
  /** Rest-pose height in metres, when declared. */
  height_m?: number;
  /** Armature scale, when declared. */
  scale?: number;
}

/** One form S outfit state: the node names to show and hide. */
export interface OutfitState {
  /** Node names shown in this state. */
  show: string[];
  /** Node names hidden in this state. */
  hide: string[];
}

/** The resolved model asset of a look, body or garment. */
export interface VrmModelSource {
  /** URL to load the model from (id-addressed asset route). */
  url: string;
  /** MIME when the resolved asset carried one. */
  mime: string | null;
  /** The authored reference (asset id / content sha / URL) before substitution. */
  reference: string | null;
  /** `.vrm` (VRM look/body) or `.glb` (garment). */
  format: VrmModelFormat;
}

/** Structured issue codes (never thrown). */
export type VrmManifestIssueCode =
  | "not_an_object"
  | "missing_source"
  | "malformed_outfit_state"
  | "malformed_armature"
  | "malformed_hides"
  | "malformed_attach"
  | "malformed_render";

/** One structured parse/validation note. */
export interface VrmManifestIssue {
  code: VrmManifestIssueCode;
  severity: "error" | "warning";
  /** Manifest path, e.g. `outfit_states.plain.show` or `armature`. */
  path: string;
  /** Human-readable explanation. */
  message: string;
}

/** The parsed VRM manifest of one look, body or garment. */
export interface VrmManifest {
  /** Appearance binding id, when the document carried one. */
  id: string | null;
  /** Library item id, when the document carried one. */
  libraryItemId: string | null;
  /** Variant discriminator, when the document carried one. */
  variant: string | null;
  /** Form S states, keyed by state; insertion order is the authored order. */
  outfitStates: Map<string, OutfitState>;
  /**
   * State applied when the document's `state` is null (and the unknown-state
   * fallback): the `"default"` key of `outfit_states` when it exists, else
   * `null` (no state applied — every node keeps its authored visibility).
   */
  defaultState: string | null;
  /** The model asset, when one resolved. */
  source: VrmModelSource | null;
  /** The armature signature the look/body declares, when present. */
  armature: ArmatureSignature | null;
  /** Garment attach mode (`"skinned"`), when declared. */
  attach: string | null;
  /** Garment node names hidden while this garment is worn. */
  hides: string[];
  /**
   * Authored render settings (`manifest.render`, 0.7.0): the body's in form B,
   * the look's own in forms R/S. `null` when absent (or null); invalid fields
   * are dropped with `malformed_render` issues.
   */
  render: RenderSettings | null;
  /** Structured parse/validation notes (never thrown). */
  issues: VrmManifestIssue[];
  /** The untouched input document, for diagnostics/forward compatibility. */
  raw: unknown;
}

/** The parsed appearance for the VRM adapter: a document or a single look. */
export interface ParsedVrmAppearance {
  form: "r" | "s" | "b";
  /** The appearance binding id, when the document carried one. */
  appearanceId: string | null;
  stance: string;
  state: string | null;
  /** The look (forms R/S); null in form B. */
  look: VrmManifest | null;
  /** The base body (form B); null in forms R/S. */
  body: VrmManifest | null;
  /** The garments that are on (form B), in document order. */
  garments: VrmManifest[];
  /** The garments that are off (form B), in document order. */
  garmentsOff: VrmManifest[];
  issues: VrmManifestIssue[];
}

/** Options for `parseVrmManifest`. */
export interface ParseVrmManifestOptions {
  /** Format used when neither the URL extension nor the asset flags say. */
  formatHint?: VrmModelFormat;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Decode a JSON object string (the `.sba` stores `manifest_json` as text). */
function maybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (text === "" || text[0] !== "{") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Parse an armature signature; `null` when absent or malformed. */
export function parseArmatureSignature(value: unknown): ArmatureSignature | null {
  const decoded = maybeJson(value);
  if (!isRecord(decoded)) return null;
  if (!Array.isArray(decoded.bones)) return null;
  const bones: string[] = [];
  for (const bone of decoded.bones) {
    const name = asString(bone);
    if (name === null) return null;
    bones.push(name);
  }
  if (bones.length === 0) return null;
  const signature: ArmatureSignature = { bones };
  const height = asNonNegativeNumber(decoded.height_m);
  if (height !== undefined) signature.height_m = height;
  const scale = asNonNegativeNumber(decoded.scale);
  if (scale !== undefined) signature.scale = scale;
  return signature;
}

/** Read `fits_body.armature` from a resolved look document, when a host carries it. */
export function fitsBodyArmature(source: unknown): ArmatureSignature | null {
  const decoded = maybeJson(source);
  if (!isRecord(decoded)) return null;
  const fits = maybeJson(decoded.fits_body);
  if (!isRecord(fits)) return null;
  return parseArmatureSignature(fits.armature);
}

// ---------------------------------------------------------------------------
// asset resolution
// ---------------------------------------------------------------------------

interface AssetRecord {
  url: string;
  mime: string | null;
  kind: string | null;
  garment: boolean;
}

interface AssetIndex {
  byKey: Map<string, AssetRecord>;
  all: AssetRecord[];
}

function collectAssets(source: unknown): AssetIndex {
  const byKey = new Map<string, AssetRecord>();
  const all: AssetRecord[] = [];
  const list = isRecord(source) && Array.isArray(source.assets) ? source.assets : [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const url = asString(item.url);
    if (!url) continue;
    const flags = isRecord(item.flags) ? item.flags : {};
    const record: AssetRecord = {
      url,
      mime: asString(item.mime),
      kind: asString(item.kind),
      garment: flags.garment === true,
    };
    all.push(record);
    for (const key of [asString(item.id), asString(item.content_sha256)]) {
      if (key) byKey.set(key, record);
    }
  }
  return { byKey, all };
}

function formatOfUrl(url: string): VrmModelFormat | null {
  const path = url.toLowerCase().split(/[?#]/)[0] ?? "";
  if (path.endsWith(".vrm")) return "vrm";
  if (path.endsWith(".glb")) return "glb";
  return null;
}

function looksLikeModel(asset: AssetRecord): boolean {
  if ((asset.kind ?? "").toLowerCase() === "model") return true;
  if (formatOfUrl(asset.url) !== null) return true;
  return asset.garment;
}

function resolveSource(
  doc: Record<string, unknown>,
  assets: AssetIndex,
  formatHint: VrmModelFormat,
): VrmModelSource | null {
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

  const fromRecord = (record: AssetRecord, ref: string | null): VrmModelSource => ({
    url: record.url,
    mime: record.mime,
    reference: ref,
    format: formatOfUrl(record.url) ?? (record.garment ? "glb" : formatHint),
  });

  if (reference) {
    const asset = assets.byKey.get(reference);
    if (asset) return fromRecord(asset, reference);
    // An authored URL/path is used verbatim; an unresolved bare id is not.
    if (/^[a-z][a-z0-9+.-]*:/i.test(reference) || reference.startsWith("/") || reference.includes("/")) {
      return {
        url: reference,
        mime: asString(doc.mime),
        reference,
        format: formatOfUrl(reference) ?? formatHint,
      };
    }
  }

  const all = assets.all;
  const model = all.find(looksLikeModel);
  if (model) return fromRecord(model, reference);
  if (all.length === 1) {
    const only = all[0];
    const kind = (only?.kind ?? "").toLowerCase();
    if (only && !["poster", "thumb", "manifest", "still", "clip", "riv"].includes(kind)) {
      return fromRecord(only, reference);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// authored document discovery
// ---------------------------------------------------------------------------

const AUTHORED_KEYS = [
  "outfit_states",
  "outfitStates",
  "armature",
  "hides",
  "attach",
  "source",
  "expressions",
  "visemes",
  "stances",
  "idleMotions",
  "render",
] as const;

function findAuthoredDocument(source: unknown): { doc: Record<string, unknown>; found: boolean } {
  if (!isRecord(source)) return { doc: {}, found: false };
  if (AUTHORED_KEYS.some((key) => source[key] !== undefined)) return { doc: source, found: true };
  const nested = maybeJson(source.manifest);
  if (isRecord(nested)) return { doc: nested, found: true };
  return { doc: {}, found: false };
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

function collectOutfitStates(
  raw: unknown,
  issues: VrmManifestIssue[],
): Map<string, OutfitState> {
  const states = new Map<string, OutfitState>();
  if (raw === undefined || raw === null) return states;
  if (!isRecord(raw)) {
    issues.push({
      code: "malformed_outfit_state",
      severity: "warning",
      path: "outfit_states",
      message: "outfit_states is not an object; ignored",
    });
    return states;
  }
  for (const [key, value] of Object.entries(raw)) {
    const name = key.trim();
    if (name === "") continue;
    if (!isRecord(value)) {
      issues.push({
        code: "malformed_outfit_state",
        severity: "warning",
        path: `outfit_states.${name}`,
        message: `outfit_states.${name} is not an object; skipped`,
      });
      continue;
    }
    const readList = (field: "show" | "hide"): string[] => {
      const list = value[field];
      if (list === undefined || list === null) return [];
      if (!Array.isArray(list)) {
        issues.push({
          code: "malformed_outfit_state",
          severity: "warning",
          path: `outfit_states.${name}.${field}`,
          message: `outfit_states.${name}.${field} is not an array; ignored`,
        });
        return [];
      }
      const names: string[] = [];
      for (const item of list) {
        const node = asString(item);
        if (node === null) {
          issues.push({
            code: "malformed_outfit_state",
            severity: "warning",
            path: `outfit_states.${name}.${field}`,
            message: `outfit_states.${name}.${field} has a non-string node name; skipped`,
          });
          continue;
        }
        names.push(node);
      }
      return names;
    };
    states.set(name, { show: readList("show"), hide: readList("hide") });
  }
  return states;
}

function collectHides(raw: unknown, issues: VrmManifestIssue[]): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push({
      code: "malformed_hides",
      severity: "warning",
      path: "hides",
      message: "hides is not an array; ignored",
    });
    return [];
  }
  const names: string[] = [];
  for (const item of raw) {
    const name = asString(item);
    if (name === null) {
      issues.push({
        code: "malformed_hides",
        severity: "warning",
        path: "hides",
        message: "hides has a non-string node name; skipped",
      });
      continue;
    }
    names.push(name);
  }
  return names;
}

function collectRender(
  value: unknown,
  issues: VrmManifestIssue[],
): RenderSettings | null {
  if (value === undefined || value === null) return null;
  const decoded = maybeJson(value);
  if (!isRecord(decoded)) {
    issues.push({
      code: "malformed_render",
      severity: "warning",
      path: "render",
      message: "render is not an object; ignored",
    });
    return null;
  }
  const result = validateRenderSettings(decoded);
  for (const issue of result.issues) {
    issues.push({
      code: "malformed_render",
      severity: "warning",
      path: issue.path === "render" ? "render" : `render.${issue.path}`,
      message: issue.message,
    });
  }
  return result.settings;
}

/**
 * The form S default state: the `"default"` key of `outfit_states` when it
 * exists; otherwise `null` — no state applied, every node keeps its authored
 * visibility.
 */
function resolveDefaultState(states: Map<string, OutfitState>): string | null {
  return states.has("default") ? "default" : null;
}

/**
 * Parse any accepted VRM manifest document (a resolved look, an
 * `AppearanceManifest` wrapper, or the authored object). Never throws;
 * malformed entries are skipped and reported through `issues`.
 */
export function parseVrmManifest(
  source: unknown,
  options: ParseVrmManifestOptions = {},
): VrmManifest {
  const issues: VrmManifestIssue[] = [];
  const decoded = maybeJson(source);
  const raw = isRecord(decoded) ? decoded : {};
  const { doc } = findAuthoredDocument(decoded);
  if (!isRecord(decoded)) {
    issues.push({
      code: "not_an_object",
      severity: "error",
      path: "",
      message: "manifest is not an object; nothing to render",
    });
  }

  const assets = collectAssets(decoded);
  const formatHint = options.formatHint ?? "vrm";
  const resolvedSource = resolveSource(doc, assets, formatHint);
  if (!resolvedSource && isRecord(decoded)) {
    issues.push({
      code: "missing_source",
      severity: "error",
      path: "assets",
      message: "no model asset resolved; the appearance cannot render",
    });
  }

  const outfitStates = collectOutfitStates(doc.outfit_states ?? doc.outfitStates, issues);
  const defaultState = resolveDefaultState(outfitStates);

  let armature: ArmatureSignature | null = null;
  if (doc.armature !== undefined && doc.armature !== null) {
    armature = parseArmatureSignature(doc.armature);
    if (armature === null) {
      issues.push({
        code: "malformed_armature",
        severity: "warning",
        path: "armature",
        message: "armature needs a non-empty bones array; ignored",
      });
    }
  }

  let attach: string | null = null;
  if (doc.attach !== undefined && doc.attach !== null) {
    attach = asString(doc.attach);
    if (attach === null) {
      issues.push({
        code: "malformed_attach",
        severity: "warning",
        path: "attach",
        message: "attach is not a string; ignored",
      });
    }
  }

  const hides = collectHides(doc.hides, issues);
  const render = collectRender(doc.render, issues);

  return {
    id: asString(raw.id) ?? null,
    libraryItemId: asString(raw.library_item_id) ?? null,
    variant: asString(raw.variant) ?? null,
    outfitStates,
    defaultState,
    source: resolvedSource,
    armature,
    attach,
    hides,
    render,
    issues,
    raw: source,
  };
}

/**
 * Why the VRM adapter refuses `source`, or `null` when it accepts it: a
 * document whose mounted look is not `vrm` (including a form B document on a
 * non-VRM variant — though only the VRM adapter renders form B), or a legacy
 * look whose `variant` is another adapter's.
 */
export function vrmAppearanceRefusal(source: unknown): string | null {
  const document = parseAppearanceDocument(source);
  if (document) return documentRenderRefusal(document, VRM_VARIANT);
  const decoded = maybeJson(source);
  const record = isRecord(decoded) ? decoded : null;
  const variant = record && typeof record.variant === "string" ? record.variant.trim().toLowerCase() : "";
  if (variant !== "" && variant !== VRM_VARIANT) {
    return `variant "${variant}" is not "${VRM_VARIANT}"`;
  }
  return null;
}

/**
 * Parse an appearance-level document (or a legacy single look) for the VRM
 * adapter. Returns `null` when the input is refused (see
 * `vrmAppearanceRefusal`).
 */
export function parseVrmAppearance(source: unknown): ParsedVrmAppearance | null {
  if (vrmAppearanceRefusal(source) !== null) return null;
  const document: AppearanceDocument | null = parseAppearanceDocument(source);
  if (document) {
    const form = documentForm(document);
    if (form === "b") {
      const body = parseVrmManifest(document.body, { formatHint: "vrm" });
      const garments = document.garments.map((garment) =>
        parseVrmManifest(garment, { formatHint: "glb" }),
      );
      const garmentsOff = document.garments_off.map((garment) =>
        parseVrmManifest(garment, { formatHint: "glb" }),
      );
      return {
        form,
        appearanceId: document.appearance_id,
        stance: document.stance,
        state: null,
        look: null,
        body,
        garments,
        garmentsOff,
        issues: [
          ...body.issues,
          ...garments.flatMap((garment) => garment.issues),
          ...garmentsOff.flatMap((garment) => garment.issues),
        ],
      };
    }
    const look = parseVrmManifest(document.look, { formatHint: "vrm" });
    return {
      form,
      appearanceId: document.appearance_id,
      stance: document.stance,
      state: document.state,
      look,
      body: null,
      garments: [],
      garmentsOff: [],
      issues: [...look.issues],
    };
  }

  const decoded = maybeJson(source);
  const record = isRecord(decoded) ? decoded : null;
  const stateRaw = record?.state;
  const state = typeof stateRaw === "string" && stateRaw.trim() !== "" ? stateRaw : null;
  const look = parseVrmManifest(source, { formatHint: "vrm" });
  return {
    form: state !== null ? "s" : "r",
    appearanceId: null,
    stance: "",
    state,
    look,
    body: null,
    garments: [],
    garmentsOff: [],
    issues: [...look.issues],
  };
}

/** Convenience: parse a host `AppearanceManifest` (variant-owned fields included). */
export function parseVrmAppearanceManifest(manifest: AppearanceManifest): VrmManifest {
  return parseVrmManifest(manifest, { formatHint: "vrm" });
}
