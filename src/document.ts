/**
 * The appearance-level document the stage receives (AvatarBundleSpec.md §10).
 *
 * No container key reaches the stage: the host fetches the resolved document
 * of the appearance route and mounts it. The document wraps the existing
 * resolved look document (`avatarManifestDTO` on the engine side) and adds the
 * outfit's form:
 *
 * ```json
 * {
 *   "appearance_id": "<id>", "set_id": "soulbits.draconia.default", "outfit_id": "default", "stance": "seated",
 *   "nsfw": false, "disabled": false,
 *   "look": { "library_item_id": "<id>", "name": "…", "variant": "rive", "manifest": { }, "provenance": { }, "assets": [ ] },
 *   "body": null, "garments": [ ], "garments_off": [ ], "state": null
 * }
 * ```
 *
 * The three forms (§3.7):
 *
 *   - **R** — `look` is one resolved look (a Rive rig, a whole VRM model or a
 *     sheet); `body` is null, `garments` empty, `state` null.
 *   - **S** — `look` is a `vrm` look holding several body meshes and `state`
 *     names the outfit's state inside `manifest.outfit_states`; `state` null
 *     means the adapter's default state.
 *   - **B** — `look` is null, `body` is the base body's resolved look,
 *     `garments` the resolved garment looks that are on and `garments_off` the
 *     resolved garment looks that are off, each in outfit order (both empty
 *     for the undressed outfit); `state` null.
 *
 * The Rive and sheet adapters ignore `body`, `garments`, `garments_off` and
 * `state`; a
 * document with `look` null and `body` set is refused by adapters that cannot
 * render it (`documentRenderRefusal`). This module is renderer-free: it only
 * imports types from `./adapter.js`.
 */

import type { AppearanceAsset, AppearanceManifest } from "./adapter.js";
import type { TextureQuality } from "./texture.js";

/**
 * One resolved look document — the engine's `avatarManifestDTO`
 * (`{library_item_id, name, variant, manifest, provenance, assets}`), reusing
 * the adapter-facing `AppearanceManifest` / `AppearanceAsset` shapes.
 *
 * `manifest` is the authored `manifest_json` (an object, or a JSON string as
 * `.sba` stores it); `assets` are the resolved assets with id-addressed URLs.
 */
export interface ResolvedLook extends Partial<AppearanceManifest> {
  /** Library item id of the look (the engine's `library_item_id`). */
  library_item_id: string;
  /** Display name of the look. */
  name?: string;
  description?: string;
  /** Variant discriminator (`rive`, `vrm`, `sheet`). */
  variant: string;
  /** Authored variant manifest (object or JSON string). */
  manifest?: unknown;
  /** Authored provenance (object or JSON string). */
  provenance?: unknown;
  poster_asset_id?: string | null;
  thumb_asset_id?: string | null;
  /** Resolved assets of the look, exactly as the engine emits them. */
  assets?: AppearanceAsset[];
  [key: string]: unknown;
}

/** Which of the three outfit forms a document describes (§3.7). */
export type AppearanceDocumentForm = "r" | "s" | "b";

/**
 * The appearance-level resolved document (§10).
 *
 * `set_id` and `outfit_id` are null only for an appearance row without an
 * outfit row (a development database that predates the format), which resolves
 * as form R from its `library_item_id`.
 */
export interface AppearanceDocument {
  /** Appearance binding id (`character_appearances.id`). */
  appearance_id: string;
  /** Manifest set id (`avatar_sets.set_id`), or null for a pre-format row. */
  set_id: string | null;
  /** Manifest outfit id, or null for a pre-format row. */
  outfit_id: string | null;
  /** The stance the document was resolved for ("" for the default look). */
  stance: string;
  nsfw: boolean;
  disabled: boolean;
  /** The resolved look of forms R and S; null in form B. */
  look: ResolvedLook | null;
  /** The base body's resolved look in form B; null in forms R and S. */
  body: ResolvedLook | null;
  /** The resolved garment looks that are on in form B, in outfit order (empty for undressed). */
  garments: ResolvedLook[];
  /** The resolved garment looks that are off in form B, in outfit order (empty otherwise). */
  garments_off: ResolvedLook[];
  /** The outfit's state in form S; null means the adapter's default state. */
  state: string | null;
  /**
   * Texture quality for 3D (VRM) models (0.8.0): `"auto"` (default when
   * omitted), `"high"`, `"medium"` or `"low"`. Read at mount before textures
   * decode; changing it is a re-seed by the host. An unknown value falls back
   * to `"auto"` with a warning.
   */
  textureQuality?: TextureQuality;
  /**
   * Optional texture memory budget in bytes (0.8.0), replacing the device
   * budget. Meant for tests and the emulator (README); ignored when invalid.
   */
  textureBudgetBytes?: number;
  /** Forward compatibility for fields a newer engine adds. */
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Decode a JSON object string (a document may arrive as text); pass objects through. */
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

// ---------------------------------------------------------------------------
// guards
// ---------------------------------------------------------------------------

/**
 * Is `value` a resolved look document? Requires a non-empty `library_item_id`
 * and `variant`; `assets`, when present, must be an array. Unknown fields are
 * tolerated (forward compatibility).
 */
export function isResolvedLook(value: unknown): value is ResolvedLook {
  if (!isRecord(value)) return false;
  if (asNonEmptyString(value.library_item_id) === null) return false;
  if (asNonEmptyString(value.variant) === null) return false;
  if (value.assets !== undefined && value.assets !== null && !Array.isArray(value.assets)) {
    return false;
  }
  return true;
}

/**
 * Parse an appearance-level document. Tolerant of a JSON-string input and of
 * absent optional fields (`set_id`, `outfit_id`, `stance`, `nsfw`, `disabled`,
 * `garments`, `garments_off`, `state`), strict about the shape that makes it
 * renderable:
 *
 *   - `appearance_id` is a non-empty string;
 *   - `look` is a resolved look or null, `body` is a resolved look or null, and
 *     at least one of them is set;
 *   - `garments` and `garments_off` (when present) are arrays of resolved looks;
 *   - `state` (when present) is a string or null.
 *
 * Returns `null` for anything else (including today's resolved look document,
 * which has no `appearance_id`).
 */
export function parseAppearanceDocument(value: unknown): AppearanceDocument | null {
  const decoded = maybeJson(value);
  if (!isRecord(decoded)) return null;
  const appearanceId = asNonEmptyString(decoded.appearance_id);
  if (appearanceId === null) return null;

  let look: ResolvedLook | null = null;
  if (decoded.look !== undefined && decoded.look !== null) {
    if (!isResolvedLook(decoded.look)) return null;
    look = decoded.look;
  }
  let body: ResolvedLook | null = null;
  if (decoded.body !== undefined && decoded.body !== null) {
    if (!isResolvedLook(decoded.body)) return null;
    body = decoded.body;
  }
  if (look === null && body === null) return null;

  const garments: ResolvedLook[] = [];
  if (decoded.garments !== undefined && decoded.garments !== null) {
    if (!Array.isArray(decoded.garments)) return null;
    for (const garment of decoded.garments) {
      if (!isResolvedLook(garment)) return null;
      garments.push(garment);
    }
  }
  const garmentsOff: ResolvedLook[] = [];
  if (decoded.garments_off !== undefined && decoded.garments_off !== null) {
    if (!Array.isArray(decoded.garments_off)) return null;
    for (const garment of decoded.garments_off) {
      if (!isResolvedLook(garment)) return null;
      garmentsOff.push(garment);
    }
  }

  const stateRaw = decoded.state;
  if (stateRaw !== undefined && stateRaw !== null && typeof stateRaw !== "string") return null;
  const state = typeof stateRaw === "string" && stateRaw.trim() !== "" ? stateRaw : null;

  return {
    ...(decoded as Record<string, unknown>),
    appearance_id: appearanceId,
    set_id: typeof decoded.set_id === "string" ? decoded.set_id : null,
    outfit_id: typeof decoded.outfit_id === "string" ? decoded.outfit_id : null,
    stance: typeof decoded.stance === "string" ? decoded.stance : "",
    nsfw: decoded.nsfw === true,
    disabled: decoded.disabled === true,
    look,
    body,
    garments,
    garments_off: garmentsOff,
    state,
  } as AppearanceDocument;
}

/** Type guard for `parseAppearanceDocument`. */
export function isAppearanceDocument(value: unknown): value is AppearanceDocument {
  return parseAppearanceDocument(value) !== null;
}

// ---------------------------------------------------------------------------
// form + look helpers
// ---------------------------------------------------------------------------

/**
 * The document's form: `s` when a look carries a state, `r` when a look has no
 * state, `b` when `look` is null and `body` is set.
 */
export function documentForm(doc: AppearanceDocument): AppearanceDocumentForm {
  if (doc.look !== null) return doc.state !== null ? "s" : "r";
  return "b";
}

/** The resolved look the document mounts: `look` (forms R/S) or `body` (form B). */
export function documentLook(doc: AppearanceDocument): ResolvedLook | null {
  return doc.look ?? doc.body ?? null;
}

/**
 * The library item id of the mounted look (`look.library_item_id`, or
 * `body.library_item_id` in form B). This is what the host compares with the
 * mounted look to decide whether a stance change re-seeds the stage.
 */
export function documentLookId(doc: AppearanceDocument): string | null {
  const look = documentLook(doc);
  return look ? look.library_item_id : null;
}

function normalizeVariant(variant: string): string {
  return variant.trim().toLowerCase();
}

/**
 * Why an adapter of `variant` cannot render `doc`, or `null` when it can.
 *
 *   - A form B document (`look` null, `body` set) is VRM-only: the Rive and
 *     sheet adapters cannot attach garments, so they refuse it.
 *   - Otherwise the mounted look's `variant` must match the adapter's variant
 *     (an empty variant is tolerated — the adapter's own parser reports it).
 */
export function documentRenderRefusal(doc: AppearanceDocument, variant: string): string | null {
  const wanted = normalizeVariant(variant);
  const form = documentForm(doc);
  if (form === "b") {
    if (wanted !== "vrm") {
      return `document is form B (a body with garments); variant "${variant}" cannot render it`;
    }
    const bodyVariant = normalizeVariant(doc.body?.variant ?? "");
    if (bodyVariant !== "" && bodyVariant !== wanted) {
      return `body variant "${doc.body?.variant}" does not match "${variant}"`;
    }
    return null;
  }
  const lookVariant = normalizeVariant(doc.look?.variant ?? "");
  if (lookVariant !== "" && lookVariant !== wanted) {
    return `look variant "${doc.look?.variant}" does not match "${variant}"`;
  }
  return null;
}

/** Convenience: `documentRenderRefusal(doc, variant) === null`. */
export function canRenderDocument(doc: AppearanceDocument, variant: string): boolean {
  return documentRenderRefusal(doc, variant) === null;
}
