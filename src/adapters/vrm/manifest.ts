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

/** Head pose requested by one expression (parsed now, applied in a later slice). */
export interface VrmHeadSpec {
  pitch?: number;
  yaw?: number;
  roll?: number;
}

/**
 * One grade of a graded expression (0.12.0, D305): a face shown in full at
 * intensity `at`. Graded expressions blend neighbouring grades linearly.
 */
export interface VrmGradeSpec {
  /** Intensity from 0 to 1 at which this face is shown in full. */
  at: number;
  /** Optional VRM preset used as a base for this grade. */
  preset: string | null;
  /** Eye and brow morph weights (by the model's morph names). */
  morphs: Record<string, number>;
  /** Mouth morph weights (by the model's morph names). */
  mouth: Record<string, number>;
  /** This grade's face closes the eyes and obeys the closing-eyes rule. */
  closesEyes: boolean;
  /** Replacement eyes when the closed eyes are not allowed; null = fallback. */
  eyesOpen: Record<string, number> | null;
  /** Maximum seconds the eyes may stay closed per expression activation (default 5). */
  closedEyesMaxSeconds: number;
  /** When the closed eyes are allowed: while speaking (default) or always. */
  closedEyesWhile: "speaking" | "always";
}

/**
 * One manifest-composed expression (0.11.0, 7-4a; grades 0.12.0): the model's
 * own morphs in three groups (eyes, brows, mouth). `morphs` carries the eyes
 * and brows; the face channel classifies a morph name as eyes or brows.
 * `mouth` is the mouth group, which yields to an active viseme. An expression
 * uses either the single form (the fields below, no `grades`) or the graded
 * form (`grades` present, single-form fields absent/ignored).
 */
export interface VrmExpressionSpec {
  /** Optional VRM preset used as a base. */
  preset: string | null;
  /** Eye and brow morph weights (by the model's morph names). */
  morphs: Record<string, number>;
  /** Mouth morph weights (by the model's morph names). */
  mouth: Record<string, number>;
  /** `"additive"` (default) or `"none"`: suspends blinking while active. */
  blink: "additive" | "none";
  /** Parsed now; applied in the gaze/head slice. */
  head: VrmHeadSpec | null;
  /** Parsed now; applied in the gaze slice. */
  gaze: string | null;
  /** Scale all morph weights by the engine's intensity (default true single, false graded). */
  scaleWithIntensity: boolean;
  /** True when the expression carries raw eye/brow or mouth morph weights or grades. */
  composed: boolean;
  /** Grades when this is a graded expression; undefined for the single form. */
  grades?: VrmGradeSpec[];
}

/** One manifest viseme mapping (0.11.0): raw morphs, a preset, or both. */
export interface VrmVisemeSpec {
  preset: string | null;
  morphs: Record<string, number>;
}

/** Manifest blink block (0.11.0): raw morphs, interval (seconds) and duration (ms). */
export interface VrmBlinkSpec {
  /** Raw blink morph weights when `blink.morphs` was declared; null when absent. */
  morphs: Record<string, number> | null;
  /** Regular blink interval bounds in seconds, when declared. */
  interval: [number, number] | null;
  /** Whole blink curve duration in ms, when declared. */
  duration: number | null;
}

/**
 * The optional behaviour block of a look's `manifest_json` (0.15.0):
 * `behaviour` with `gaze`, `life` and `states`. Every field is nullable; the
 * rig applies its built-in defaults where a field is absent.
 */
export type VrmGazeMode = "life" | "user" | "none";

export interface VrmBehaviourGazeSpec {
  mode: VrmGazeMode | null;
  headShare: number | null;
  glanceEvery: [number, number] | null;
  glanceHold: [number, number] | null;
  saccadeEvery: [number, number] | null;
  saccadeDegrees: { yaw: number; pitch: number } | null;
}

export interface VrmBehaviourBreathSpec {
  enabled: boolean | null;
  rate: [number, number] | null;
  depth: number | null;
}

export interface VrmBehaviourListeningNodSpec {
  enabled: boolean | null;
  chance: number | null;
  minGap: number | null;
  double: number | null;
}

export interface VrmBehaviourBreathBeforeSpeakingSpec {
  enabled: boolean | null;
  chance: number | null;
  minGap: number | null;
}

export interface VrmBehaviourBlinkSpec {
  speakingEvery: [number, number] | null;
  double: number | null;
}

export interface VrmBehaviourLifeSpec {
  idle: "life" | "sine" | null;
  breath: VrmBehaviourBreathSpec | null;
  micro: number | null;
  listeningNod: VrmBehaviourListeningNodSpec | null;
  breathBeforeSpeaking: VrmBehaviourBreathBeforeSpeakingSpec | null;
  blink: VrmBehaviourBlinkSpec | null;
}

export interface VrmStateBehaviourSpec {
  /** Gaze word: user, down, away, none (thinking also accepts its own pose). */
  gaze: string | null;
  /** Factor multiplying the state's glance interval bounds. */
  glance: number | null;
  /** Factor multiplying the state's blink interval bounds. */
  blink: number | null;
}

export interface VrmBehaviourSpec {
  gaze: VrmBehaviourGazeSpec;
  life: VrmBehaviourLifeSpec;
  states: {
    thinking: VrmStateBehaviourSpec;
    listening: VrmStateBehaviourSpec;
    speaking: VrmStateBehaviourSpec;
  };
}

/** Structured issue codes (never thrown). */
export type VrmManifestIssueCode =
  | "not_an_object"
  | "missing_source"
  | "malformed_outfit_state"
  | "malformed_armature"
  | "malformed_hides"
  | "malformed_attach"
  | "malformed_render"
  | "malformed_expressions"
  | "malformed_visemes"
  | "malformed_blink"
  | "malformed_behaviour"
  | "unknown_field"
  | "missing_morph";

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
  /** Authored expression grammar (`manifest.expressions`, 0.11.0). */
  expressions: Map<string, VrmExpressionSpec>;
  /** Authored viseme grammar (`manifest.visemes`, 0.11.0). */
  visemes: Map<string, VrmVisemeSpec>;
  /** Authored blink block (`manifest.blink`, 0.11.0), or null when absent. */
  blink: VrmBlinkSpec | null;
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
  "blink",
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

function noteIssue(
  issues: VrmManifestIssue[],
  code: VrmManifestIssueCode,
  path: string,
  message: string,
  severity: VrmManifestIssue["severity"] = "warning",
): void {
  issues.push({ code, severity, path, message });
}

function noteUnknownFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: VrmManifestIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    noteIssue(
      issues,
      "unknown_field",
      path === "" ? key : `${path}.${key}`,
      `unknown field "${key}" is ignored`,
    );
  }
}

function parseMorphWeights(
  value: unknown,
  path: string,
  code: VrmManifestIssueCode,
  issues: VrmManifestIssue[],
): Record<string, number> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    noteIssue(issues, code, path, `${path} is not an object; ignored`);
    return null;
  }
  const weights: Record<string, number> = {};
  for (const [rawName, rawWeight] of Object.entries(value)) {
    const name = rawName.trim();
    if (name === "") continue;
    if (
      typeof rawWeight !== "number" ||
      !Number.isFinite(rawWeight) ||
      rawWeight < 0
    ) {
      noteIssue(
        issues,
        code,
        `${path}.${name}`,
        `${path}.${name} must be a non-negative number; skipped`,
      );
      continue;
    }
    weights[name] = rawWeight;
  }
  return weights;
}

function parseStringField(
  value: unknown,
  path: string,
  code: VrmManifestIssueCode,
  issues: VrmManifestIssue[],
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim() === "") {
    noteIssue(issues, code, path, `${path} must be a non-empty string; ignored`);
    return null;
  }
  return value.trim();
}

const GRADE_FIELDS = [
  "at",
  "preset",
  "morphs",
  "mouth",
  "closesEyes",
  "eyesOpen",
  "closedEyesMaxSeconds",
  "closedEyesWhile",
] as const;

function parseGrades(
  raw: unknown,
  path: string,
  issues: VrmManifestIssue[],
): VrmGradeSpec[] {
  if (!Array.isArray(raw)) {
    noteIssue(issues, "malformed_expressions", path, `${path} is not an array; ignored`);
    return [];
  }
  if (raw.length < 1 || raw.length > 4) {
    noteIssue(
      issues,
      "malformed_expressions",
      path,
      `${path} must have one to four entries; got ${raw.length}`,
    );
  }
  const parsed: VrmGradeSpec[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    const itemPath = `${path}[${index}]`;
    if (!isRecord(item)) {
      noteIssue(issues, "malformed_expressions", itemPath, `${itemPath} is not an object; skipped`);
      continue;
    }
    noteUnknownFields(item, GRADE_FIELDS, itemPath, issues);

    const atRaw = item.at;
    if (
      typeof atRaw !== "number" ||
      !Number.isFinite(atRaw) ||
      atRaw < 0 ||
      atRaw > 1
    ) {
      noteIssue(
        issues,
        "malformed_expressions",
        `${itemPath}.at`,
        `${itemPath}.at must be a number from 0 to 1; grade skipped`,
      );
      continue;
    }

    const preset = parseStringField(
      item.preset,
      `${itemPath}.preset`,
      "malformed_expressions",
      issues,
    );
    const morphs =
      parseMorphWeights(item.morphs, `${itemPath}.morphs`, "malformed_expressions", issues) ?? {};
    const mouth =
      parseMorphWeights(item.mouth, `${itemPath}.mouth`, "malformed_expressions", issues) ?? {};

    let closesEyes = false;
    if (item.closesEyes !== undefined && item.closesEyes !== null) {
      if (typeof item.closesEyes === "boolean") {
        closesEyes = item.closesEyes;
      } else {
        noteIssue(
          issues,
          "malformed_expressions",
          `${itemPath}.closesEyes`,
          `${itemPath}.closesEyes must be a boolean; using false`,
        );
      }
    }

    let eyesOpen: Record<string, number> | null = null;
    if (item.eyesOpen !== undefined && item.eyesOpen !== null) {
      eyesOpen = parseMorphWeights(
        item.eyesOpen,
        `${itemPath}.eyesOpen`,
        "malformed_expressions",
        issues,
      );
    }

    let closedEyesMaxSeconds = 5;
    if (item.closedEyesMaxSeconds !== undefined && item.closedEyesMaxSeconds !== null) {
      if (
        typeof item.closedEyesMaxSeconds === "number" &&
        Number.isFinite(item.closedEyesMaxSeconds) &&
        item.closedEyesMaxSeconds >= 0
      ) {
        closedEyesMaxSeconds = item.closedEyesMaxSeconds;
      } else {
        noteIssue(
          issues,
          "malformed_expressions",
          `${itemPath}.closedEyesMaxSeconds`,
          `${itemPath}.closedEyesMaxSeconds must be a non-negative finite number; using 5`,
        );
      }
    }

    let closedEyesWhile: "speaking" | "always" = "speaking";
    if (item.closedEyesWhile !== undefined && item.closedEyesWhile !== null) {
      if (item.closedEyesWhile === "speaking" || item.closedEyesWhile === "always") {
        closedEyesWhile = item.closedEyesWhile;
      } else {
        noteIssue(
          issues,
          "malformed_expressions",
          `${itemPath}.closedEyesWhile`,
          `${itemPath}.closedEyesWhile must be "speaking" or "always"; using "speaking"`,
        );
      }
    }

    parsed.push({
      at: atRaw,
      preset,
      morphs,
      mouth,
      closesEyes,
      eyesOpen,
      closedEyesMaxSeconds,
      closedEyesWhile,
    });
  }

  for (let index = 1; index < parsed.length; index += 1) {
    if (parsed[index]!.at <= parsed[index - 1]!.at) {
      noteIssue(
        issues,
        "malformed_expressions",
        path,
        `${path} must be strictly ascending by at; sorted ascending`,
      );
      break;
    }
  }
  parsed.sort((a, b) => a.at - b.at);
  if (parsed.length > 0 && parsed[0]!.at !== 0) {
    noteIssue(
      issues,
      "malformed_expressions",
      `${path}[0].at`,
      `${path} must start at at = 0; got ${parsed[0]!.at}`,
    );
  }
  if (parsed.length > 0 && parsed[parsed.length - 1]!.at >= 1) {
    noteIssue(
      issues,
      "malformed_expressions",
      `${path}[${parsed.length - 1}].at`,
      `${path} must end below at = 1; got ${parsed[parsed.length - 1]!.at}`,
    );
  }
  return parsed;
}

function parseExpressions(
  raw: unknown,
  issues: VrmManifestIssue[],
): Map<string, VrmExpressionSpec> {
  const map = new Map<string, VrmExpressionSpec>();
  if (raw === undefined || raw === null) return map;
  if (!isRecord(raw)) {
    noteIssue(issues, "malformed_expressions", "expressions", "expressions is not an object; ignored");
    return map;
  }
  const allowed = [
    "preset",
    "morphs",
    "mouth",
    "grades",
    "blink",
    "head",
    "gaze",
    "scaleWithIntensity",
  ] as const;
  for (const [rawKey, rawSpec] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (key === "") continue;
    const path = `expressions.${key}`;
    if (!isRecord(rawSpec)) {
      noteIssue(issues, "malformed_expressions", path, `${path} is not an object; skipped`);
      continue;
    }
    noteUnknownFields(rawSpec, allowed, path, issues);

    const hasOwn = (field: string): boolean =>
      Object.prototype.hasOwnProperty.call(rawSpec, field);
    const hasGrades = hasOwn("grades");
    const hasSingle =
      hasOwn("preset") || hasOwn("morphs") || hasOwn("mouth");
    if (hasGrades && hasSingle) {
      noteIssue(
        issues,
        "malformed_expressions",
        path,
        `${path} declares both the single form (preset/morphs/mouth) and grades; grades used`,
      );
    }

    let preset: string | null = null;
    let morphs: Record<string, number> = {};
    let mouth: Record<string, number> = {};
    let grades: VrmGradeSpec[] | undefined;
    if (hasGrades) {
      grades = parseGrades(rawSpec.grades, `${path}.grades`, issues);
    } else {
      preset = parseStringField(
        rawSpec.preset,
        `${path}.preset`,
        "malformed_expressions",
        issues,
      );
      morphs =
        parseMorphWeights(rawSpec.morphs, `${path}.morphs`, "malformed_expressions", issues) ?? {};
      mouth =
        parseMorphWeights(rawSpec.mouth, `${path}.mouth`, "malformed_expressions", issues) ?? {};
    }

    let blink: "additive" | "none" = "additive";
    if (rawSpec.blink !== undefined && rawSpec.blink !== null) {
      if (rawSpec.blink === "additive" || rawSpec.blink === "none") {
        blink = rawSpec.blink;
      } else {
        noteIssue(
          issues,
          "malformed_expressions",
          `${path}.blink`,
          `${path}.blink must be "additive" or "none"; using "additive"`,
        );
      }
    }

    let head: VrmHeadSpec | null = null;
    if (rawSpec.head !== undefined && rawSpec.head !== null) {
      if (!isRecord(rawSpec.head)) {
        noteIssue(
          issues,
          "malformed_expressions",
          `${path}.head`,
          `${path}.head is not an object; ignored`,
        );
      } else {
        noteUnknownFields(rawSpec.head, ["pitch", "yaw", "roll"], `${path}.head`, issues);
        const parsedHead: VrmHeadSpec = {};
        for (const axis of ["pitch", "yaw", "roll"] as const) {
          const value = rawSpec.head[axis];
          if (value === undefined || value === null) continue;
          if (typeof value !== "number" || !Number.isFinite(value)) {
            noteIssue(
              issues,
              "malformed_expressions",
              `${path}.head.${axis}`,
              `${path}.head.${axis} must be a finite number; ignored`,
            );
            continue;
          }
          parsedHead[axis] = value;
        }
        head = parsedHead;
      }
    }

    const gaze = parseStringField(rawSpec.gaze, `${path}.gaze`, "malformed_expressions", issues);

    let scaleWithIntensity = !hasGrades;
    if (rawSpec.scaleWithIntensity !== undefined && rawSpec.scaleWithIntensity !== null) {
      if (typeof rawSpec.scaleWithIntensity === "boolean") {
        scaleWithIntensity = rawSpec.scaleWithIntensity;
      } else {
        noteIssue(
          issues,
          "malformed_expressions",
          `${path}.scaleWithIntensity`,
          `${path}.scaleWithIntensity must be a boolean; using ${scaleWithIntensity}`,
        );
      }
    }

    const composed = hasGrades
      ? (grades?.length ?? 0) > 0
      : Object.keys(morphs).length > 0 || Object.keys(mouth).length > 0;
    const base: VrmExpressionSpec = {
      preset,
      morphs,
      mouth,
      blink,
      head,
      gaze,
      scaleWithIntensity,
      composed,
    };
    if (hasGrades) {
      base.grades = grades ?? [];
    }
    map.set(key, base);
  }
  return map;
}

function parseVisemes(
  raw: unknown,
  issues: VrmManifestIssue[],
): Map<string, VrmVisemeSpec> {
  const map = new Map<string, VrmVisemeSpec>();
  if (raw === undefined || raw === null) return map;
  if (!isRecord(raw)) {
    noteIssue(issues, "malformed_visemes", "visemes", "visemes is not an object; ignored");
    return map;
  }
  const allowed = ["morphs", "preset"] as const;
  for (const [rawKey, rawSpec] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (key === "") continue;
    const path = `visemes.${key}`;
    if (!isRecord(rawSpec)) {
      noteIssue(issues, "malformed_visemes", path, `${path} is not an object; skipped`);
      continue;
    }
    noteUnknownFields(rawSpec, allowed, path, issues);
    const preset = parseStringField(rawSpec.preset, `${path}.preset`, "malformed_visemes", issues);
    const morphs =
      parseMorphWeights(rawSpec.morphs, `${path}.morphs`, "malformed_visemes", issues) ?? {};
    map.set(key, { preset, morphs });
  }
  return map;
}

function parseBlink(raw: unknown, issues: VrmManifestIssue[]): VrmBlinkSpec | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) {
    noteIssue(issues, "malformed_blink", "blink", "blink is not an object; ignored");
    return null;
  }
  noteUnknownFields(raw, ["morphs", "interval", "duration"], "blink", issues);

  let morphs: Record<string, number> | null = null;
  if (raw.morphs !== undefined && raw.morphs !== null) {
    morphs = parseMorphWeights(raw.morphs, "blink.morphs", "malformed_blink", issues);
  }

  let interval: [number, number] | null = null;
  if (raw.interval !== undefined && raw.interval !== null) {
    if (
      Array.isArray(raw.interval) &&
      raw.interval.length === 2 &&
      typeof raw.interval[0] === "number" &&
      typeof raw.interval[1] === "number" &&
      Number.isFinite(raw.interval[0]) &&
      Number.isFinite(raw.interval[1]) &&
      raw.interval[0] >= 0 &&
      raw.interval[1] >= 0 &&
      raw.interval[0] <= raw.interval[1]
    ) {
      interval = [raw.interval[0], raw.interval[1]];
    } else {
      noteIssue(
        issues,
        "malformed_blink",
        "blink.interval",
        "blink.interval must be [min, max] in non-negative seconds with min <= max; ignored",
      );
    }
  }

  let duration: number | null = null;
  if (raw.duration !== undefined && raw.duration !== null) {
    if (
      typeof raw.duration === "number" &&
      Number.isFinite(raw.duration) &&
      raw.duration > 0
    ) {
      duration = raw.duration;
    } else {
      noteIssue(
        issues,
        "malformed_blink",
        "blink.duration",
        "blink.duration must be a positive number of milliseconds; ignored",
      );
    }
  }

  return { morphs, interval, duration };
}

// ---------------------------------------------------------------------------
// Behaviour block (0.15.0) — validated leniently, unknown fields warned once
// ---------------------------------------------------------------------------

function emptyBehaviour(): VrmBehaviourSpec {
  return {
    gaze: {
      mode: null,
      headShare: null,
      glanceEvery: null,
      glanceHold: null,
      saccadeEvery: null,
      saccadeDegrees: null,
    },
    life: {
      idle: null,
      breath: null,
      micro: null,
      listeningNod: null,
      breathBeforeSpeaking: null,
      blink: null,
    },
    states: {
      thinking: { gaze: null, glance: null, blink: null },
      listening: { gaze: null, glance: null, blink: null },
      speaking: { gaze: null, glance: null, blink: null },
    },
  };
}

function behaviourRange(
  value: unknown,
  path: string,
  issues: VrmManifestIssue[],
  minimum = 0,
): [number, number] | null {
  if (value === undefined || value === null) return null;
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    value[0] >= minimum &&
    value[1] >= value[0]
  ) {
    return [value[0], value[1]];
  }
  noteIssue(
    issues,
    "malformed_behaviour",
    path,
    `${path} must be [min, max] with min <= max; ignored`,
  );
  return null;
}

function behaviourBoolean(
  value: unknown,
  path: string,
  issues: VrmManifestIssue[],
): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value;
  noteIssue(issues, "malformed_behaviour", path, `${path} must be a boolean; ignored`);
  return null;
}

function behaviourNumber(
  value: unknown,
  path: string,
  issues: VrmManifestIssue[],
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= minimum &&
    value <= maximum
  ) {
    return value;
  }
  noteIssue(
    issues,
    "malformed_behaviour",
    path,
    `${path} must be a number in [${minimum}, ${maximum}]; ignored`,
  );
  return null;
}

function behaviourWord<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: VrmManifestIssue[],
): T | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  noteIssue(
    issues,
    "malformed_behaviour",
    path,
    `${path} must be one of ${allowed.join(", ")}; ignored`,
  );
  return null;
}

function parseBehaviourGaze(
  raw: unknown,
  issues: VrmManifestIssue[],
): VrmBehaviourGazeSpec {
  const spec: VrmBehaviourGazeSpec = {
    mode: null,
    headShare: null,
    glanceEvery: null,
    glanceHold: null,
    saccadeEvery: null,
    saccadeDegrees: null,
  };
  if (raw === undefined || raw === null) return spec;
  if (!isRecord(raw)) {
    noteIssue(issues, "malformed_behaviour", "behaviour.gaze", "behaviour.gaze is not an object; ignored");
    return spec;
  }
  noteUnknownFields(raw, ["mode", "headShare", "glance", "saccade"], "behaviour.gaze", issues);
  spec.mode = behaviourWord(raw.mode, ["life", "user", "none"] as const, "behaviour.gaze.mode", issues);
  spec.headShare = behaviourNumber(raw.headShare, "behaviour.gaze.headShare", issues, 0, 1);

  if (raw.glance !== undefined && raw.glance !== null) {
    if (!isRecord(raw.glance)) {
      noteIssue(issues, "malformed_behaviour", "behaviour.gaze.glance", "behaviour.gaze.glance is not an object; ignored");
    } else {
      noteUnknownFields(raw.glance, ["every", "hold"], "behaviour.gaze.glance", issues);
      spec.glanceEvery = behaviourRange(raw.glance.every, "behaviour.gaze.glance.every", issues, 0.01);
      spec.glanceHold = behaviourRange(raw.glance.hold, "behaviour.gaze.glance.hold", issues, 0);
    }
  }
  if (raw.saccade !== undefined && raw.saccade !== null) {
    if (!isRecord(raw.saccade)) {
      noteIssue(issues, "malformed_behaviour", "behaviour.gaze.saccade", "behaviour.gaze.saccade is not an object; ignored");
    } else {
      noteUnknownFields(raw.saccade, ["every", "degrees"], "behaviour.gaze.saccade", issues);
      spec.saccadeEvery = behaviourRange(raw.saccade.every, "behaviour.gaze.saccade.every", issues, 0.01);
      const degrees = raw.saccade.degrees;
      if (degrees !== undefined && degrees !== null) {
        if (typeof degrees === "number") {
          const value = behaviourNumber(degrees, "behaviour.gaze.saccade.degrees", issues, 0, 90);
          if (value !== null) spec.saccadeDegrees = { yaw: value, pitch: value };
        } else if (isRecord(degrees)) {
          noteUnknownFields(degrees, ["yaw", "pitch"], "behaviour.gaze.saccade.degrees", issues);
          const yaw = behaviourNumber(degrees.yaw, "behaviour.gaze.saccade.degrees.yaw", issues, 0, 90);
          const pitch = behaviourNumber(degrees.pitch, "behaviour.gaze.saccade.degrees.pitch", issues, 0, 90);
          if (yaw !== null || pitch !== null) {
            spec.saccadeDegrees = { yaw: yaw ?? 4.6, pitch: pitch ?? 2.9 };
          }
        } else {
          noteIssue(
            issues,
            "malformed_behaviour",
            "behaviour.gaze.saccade.degrees",
            "behaviour.gaze.saccade.degrees must be a number or { yaw, pitch }; ignored",
          );
        }
      }
    }
  }
  return spec;
}

function parseBehaviourLife(
  raw: unknown,
  issues: VrmManifestIssue[],
): VrmBehaviourLifeSpec {
  const spec: VrmBehaviourLifeSpec = {
    idle: null,
    breath: null,
    micro: null,
    listeningNod: null,
    breathBeforeSpeaking: null,
    blink: null,
  };
  if (raw === undefined || raw === null) return spec;
  if (!isRecord(raw)) {
    noteIssue(issues, "malformed_behaviour", "behaviour.life", "behaviour.life is not an object; ignored");
    return spec;
  }
  noteUnknownFields(
    raw,
    ["idle", "breath", "micro", "listeningNod", "breathBeforeSpeaking", "blink"],
    "behaviour.life",
    issues,
  );
  spec.idle = behaviourWord(raw.idle, ["life", "sine"] as const, "behaviour.life.idle", issues);

  if (raw.breath !== undefined && raw.breath !== null) {
    if (typeof raw.breath === "boolean") {
      spec.breath = { enabled: raw.breath, rate: null, depth: null };
    } else if (isRecord(raw.breath)) {
      noteUnknownFields(raw.breath, ["enabled", "rate", "depth"], "behaviour.life.breath", issues);
      spec.breath = {
        enabled: behaviourBoolean(raw.breath.enabled, "behaviour.life.breath.enabled", issues),
        rate: behaviourRange(raw.breath.rate, "behaviour.life.breath.rate", issues, 1),
        depth: behaviourNumber(raw.breath.depth, "behaviour.life.breath.depth", issues, 0, 5),
      };
    } else {
      noteIssue(issues, "malformed_behaviour", "behaviour.life.breath", "behaviour.life.breath is not an object; ignored");
    }
  }

  if (raw.micro !== undefined && raw.micro !== null) {
    if (typeof raw.micro === "boolean") {
      spec.micro = raw.micro ? null : 0;
    } else if (typeof raw.micro === "number") {
      spec.micro = behaviourNumber(raw.micro, "behaviour.life.micro", issues, 0, 5);
    } else if (isRecord(raw.micro)) {
      noteUnknownFields(raw.micro, ["scale"], "behaviour.life.micro", issues);
      spec.micro = behaviourNumber(raw.micro.scale, "behaviour.life.micro.scale", issues, 0, 5);
    } else {
      noteIssue(issues, "malformed_behaviour", "behaviour.life.micro", "behaviour.life.micro must be a number, boolean or object; ignored");
    }
  }

  if (raw.listeningNod !== undefined && raw.listeningNod !== null) {
    if (typeof raw.listeningNod === "boolean") {
      spec.listeningNod = { enabled: raw.listeningNod, chance: null, minGap: null, double: null };
    } else if (isRecord(raw.listeningNod)) {
      noteUnknownFields(
        raw.listeningNod,
        ["enabled", "chance", "minGap", "double"],
        "behaviour.life.listeningNod",
        issues,
      );
      spec.listeningNod = {
        enabled: behaviourBoolean(
          raw.listeningNod.enabled,
          "behaviour.life.listeningNod.enabled",
          issues,
        ),
        chance: behaviourNumber(raw.listeningNod.chance, "behaviour.life.listeningNod.chance", issues, 0, 1),
        minGap: behaviourNumber(raw.listeningNod.minGap, "behaviour.life.listeningNod.minGap", issues, 0, 3600),
        double: behaviourNumber(raw.listeningNod.double, "behaviour.life.listeningNod.double", issues, 0, 1),
      };
    } else {
      noteIssue(issues, "malformed_behaviour", "behaviour.life.listeningNod", "behaviour.life.listeningNod is not an object; ignored");
    }
  }

  if (raw.breathBeforeSpeaking !== undefined && raw.breathBeforeSpeaking !== null) {
    if (typeof raw.breathBeforeSpeaking === "boolean") {
      spec.breathBeforeSpeaking = { enabled: raw.breathBeforeSpeaking, chance: null, minGap: null };
    } else if (isRecord(raw.breathBeforeSpeaking)) {
      noteUnknownFields(
        raw.breathBeforeSpeaking,
        ["enabled", "chance", "minGap"],
        "behaviour.life.breathBeforeSpeaking",
        issues,
      );
      spec.breathBeforeSpeaking = {
        enabled: behaviourBoolean(
          raw.breathBeforeSpeaking.enabled,
          "behaviour.life.breathBeforeSpeaking.enabled",
          issues,
        ),
        chance: behaviourNumber(
          raw.breathBeforeSpeaking.chance,
          "behaviour.life.breathBeforeSpeaking.chance",
          issues,
          0,
          1,
        ),
        minGap: behaviourNumber(
          raw.breathBeforeSpeaking.minGap,
          "behaviour.life.breathBeforeSpeaking.minGap",
          issues,
          0,
          3600,
        ),
      };
    } else {
      noteIssue(issues, "malformed_behaviour", "behaviour.life.breathBeforeSpeaking", "behaviour.life.breathBeforeSpeaking is not an object; ignored");
    }
  }

  if (raw.blink !== undefined && raw.blink !== null) {
    if (!isRecord(raw.blink)) {
      noteIssue(issues, "malformed_behaviour", "behaviour.life.blink", "behaviour.life.blink is not an object; ignored");
    } else {
      noteUnknownFields(raw.blink, ["speakingEvery", "double"], "behaviour.life.blink", issues);
      spec.blink = {
        speakingEvery: behaviourRange(raw.blink.speakingEvery, "behaviour.life.blink.speakingEvery", issues, 0.05),
        double: behaviourNumber(raw.blink.double, "behaviour.life.blink.double", issues, 0, 1),
      };
    }
  }
  return spec;
}

const GAZE_WORDS = ["user", "down", "away", "none", "thinking"] as const;

function parseStateBehaviour(
  raw: unknown,
  path: string,
  issues: VrmManifestIssue[],
): VrmStateBehaviourSpec {
  const spec: VrmStateBehaviourSpec = { gaze: null, glance: null, blink: null };
  if (raw === undefined || raw === null) return spec;
  if (!isRecord(raw)) {
    noteIssue(issues, "malformed_behaviour", path, `${path} is not an object; ignored`);
    return spec;
  }
  noteUnknownFields(raw, ["gaze", "glance", "blink"], path, issues);
  spec.gaze = behaviourWord(raw.gaze, GAZE_WORDS, `${path}.gaze`, issues);
  spec.glance = behaviourNumber(raw.glance, `${path}.glance`, issues, 0, 100);
  spec.blink = behaviourNumber(raw.blink, `${path}.blink`, issues, 0, 100);
  return spec;
}

/**
 * Parse the optional `behaviour` block of a look's `manifest_json` leniently:
 * wrong types become `malformed_behaviour` issues and are ignored; unknown
 * fields are warned once; valid parts are kept. The adapter also accepts the
 * US spelling `behavior` at the manifest root. Never throws.
 */
export function parseVrmBehaviour(
  raw: unknown,
  issues: VrmManifestIssue[] = [],
): VrmBehaviourSpec {
  const decoded = maybeJson(raw);
  if (decoded === undefined || decoded === null) return emptyBehaviour();
  if (!isRecord(decoded)) {
    noteIssue(
      issues,
      "malformed_behaviour",
      "behaviour",
      "behaviour is not an object; ignored",
    );
    return emptyBehaviour();
  }
  noteUnknownFields(decoded, ["gaze", "life", "states"], "behaviour", issues);
  const spec = emptyBehaviour();
  spec.gaze = parseBehaviourGaze(decoded.gaze, issues);
  spec.life = parseBehaviourLife(decoded.life, issues);
  if (decoded.states !== undefined && decoded.states !== null) {
    if (!isRecord(decoded.states)) {
      noteIssue(issues, "malformed_behaviour", "behaviour.states", "behaviour.states is not an object; ignored");
    } else {
      noteUnknownFields(decoded.states, ["thinking", "listening", "speaking"], "behaviour.states", issues);
      spec.states = {
        thinking: parseStateBehaviour(decoded.states.thinking, "behaviour.states.thinking", issues),
        listening: parseStateBehaviour(decoded.states.listening, "behaviour.states.listening", issues),
        speaking: parseStateBehaviour(decoded.states.speaking, "behaviour.states.speaking", issues),
      };
    }
  }
  return spec;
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
  const expressions = parseExpressions(doc.expressions, issues);
  const visemes = parseVisemes(doc.visemes, issues);
  const blink = parseBlink(doc.blink, issues);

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
    expressions,
    visemes,
    blink,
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
