/**
 * Render settings (0.7.0): the style, outline, toon shading, light rig and
 * tone mapping a host sends to the VRM adapter.
 *
 * Every field is optional. No `render`, `{}` or `null` means the built-in
 * defaults, which equal the 0.6.0 look exactly (Soft style, two lights) unless
 * the VRM adapter's model-derived built-in style applies (0.12.1, D309):
 * `resolveRenderSettings(settings, builtInStyle)` uses `builtInStyle` when
 * `style` is absent, and an authored `style` always wins.
 *
 * Two ways in:
 *
 *   - `document.render` carries the effective settings at mount;
 *   - the host action `setRender` carries `{ render: RenderSettings | null }`
 *     later (latest wins, no remount).
 *
 * The host merges an avatar's authored settings (`authoredRender(document)`)
 * with the user's choices using `mergeRender(base, overrides)` and sends the
 * result. This module is renderer-free: no three, no host APIs.
 */

import { parseAppearanceDocument } from "./document.js";

/** The three styles: Soft (`pbr`), Toon, and Anime (the file's own toon materials). */
export type RenderStyle = "pbr" | "toon" | "anime";

/** The ten shadow types: the game's seven looks and the mod's three deep-smooth variants. */
export type RenderShadowType =
  | "perfectSmooth"
  | "deepSharp"
  | "deepSmooth"
  | "boundary"
  | "slightSmooth"
  | "slightSharp"
  | "none"
  | "deepSmooth1"
  | "deepSmooth2"
  | "deepSmooth3";

/** How an outline takes its colour: the model/part (default) or `outline.color`. */
export type RenderOutlineColorMode = "model" | "fixed";

/** The key light's cast-shadow strength: off (no shadow map), soft, or strong. */
export type RenderShadowMode = "off" | "soft" | "strong";

/** The five light directions, left to right in 30 degree steps. */
export type RenderLightDirection = "left" | "frontLeft" | "front" | "frontRight" | "right";

/** The renderer tone-mapping modes. */
export type RenderToneMode = "none" | "neutral" | "agx" | "aces";

export const RENDER_STYLES: readonly RenderStyle[] = ["pbr", "toon", "anime"];
export const RENDER_SHADOW_TYPES: readonly RenderShadowType[] = [
  "perfectSmooth",
  "deepSharp",
  "deepSmooth",
  "boundary",
  "slightSmooth",
  "slightSharp",
  "none",
  "deepSmooth1",
  "deepSmooth2",
  "deepSmooth3",
];
export const RENDER_OUTLINE_COLOR_MODES: readonly RenderOutlineColorMode[] = [
  "model",
  "fixed",
];
export const RENDER_SHADOW_MODES: readonly RenderShadowMode[] = ["off", "soft", "strong"];
export const RENDER_LIGHT_DIRECTIONS: readonly RenderLightDirection[] = [
  "left",
  "frontLeft",
  "front",
  "frontRight",
  "right",
];
export const RENDER_TONE_MODES: readonly RenderToneMode[] = ["none", "neutral", "agx", "aces"];

/** Outline settings: width 0..1, colour, density 0..1 and colour mode. */
export interface RenderOutlineSettings {
  width?: number;
  color?: string;
  /** 0..1 outline opacity; 1 is the full outline. */
  density?: number;
  /** `"model"` uses the file/part line colour; `"fixed"` uses `outline.color`. */
  colorMode?: RenderOutlineColorMode;
}

/** Shading settings: Toon uses softness/depth/tint/rim; Anime uses type/density/reach/rim. */
export interface RenderShadingSettings {
  /** 0 is a crisp edge, 1 the softest gradient. */
  softness?: number;
  /** 0 is no shadow, 1 the full tinted shadow. */
  depth?: number;
  /** The `#rrggbb` colour the shadow leans to. */
  tint?: string;
  /** 0..1 rim light strength. */
  rim?: number;
  /** The game's shadow looks and the mod's three variants (Anime). */
  type?: RenderShadowType;
  /** 0..1 shadow density: 1 the shaded texture in full, 0 no shadow (Anime). */
  density?: number;
  /** 0..2 multiplier on the model's own shadow reach (Anime). */
  reach?: number;
  /** `#rrggbb` shadow colour override; absent keeps the model's own colour. */
  colorOverride?: string;
}

/** Light rig settings. */
export interface RenderLightSettings {
  direction?: RenderLightDirection;
  /** Key light elevation above the horizon, in degrees, 5..85. */
  height?: number;
  color?: string;
  /** 1 is today's 1.4 key intensity. */
  strength?: number;
  /** 1 is today's 1.6 ambient intensity. */
  ambient?: number;
  /** Key-light cast shadows: `"off"` (default), `"soft"` or `"strong"`. */
  shadows?: RenderShadowMode;
}

/** Tone mapping settings. */
export interface RenderToneSettings {
  /** Renderer exposure, 0.5..2. */
  exposure?: number;
  mode?: RenderToneMode;
}

/** The host-facing render settings: every field optional. */
export interface RenderSettings {
  style?: RenderStyle;
  outline?: RenderOutlineSettings;
  shading?: RenderShadingSettings;
  light?: RenderLightSettings;
  tone?: RenderToneSettings;
}

/** Resolved outline settings. */
export interface ResolvedRenderOutlineSettings {
  width: number;
  color: string;
  density: number;
  colorMode: RenderOutlineColorMode;
}

/** Resolved shading settings. */
export interface ResolvedRenderShadingSettings {
  softness: number;
  depth: number;
  tint: string;
  rim: number;
  type: RenderShadowType;
  density: number;
  reach: number;
  colorOverride: string | null;
}

/** Resolved light rig settings. */
export interface ResolvedRenderLightSettings {
  direction: RenderLightDirection;
  height: number;
  color: string;
  strength: number;
  ambient: number;
  shadows: RenderShadowMode;
}

/** Resolved tone mapping settings. */
export interface ResolvedRenderToneSettings {
  exposure: number;
  mode: RenderToneMode;
}

/** Every field resolved to a concrete value. */
export interface ResolvedRenderSettings {
  style: RenderStyle;
  outline: ResolvedRenderOutlineSettings;
  shading: ResolvedRenderShadingSettings;
  light: ResolvedRenderLightSettings;
  tone: ResolvedRenderToneSettings;
}

/** One validation warning: a field dropped because of type/range. */
export interface RenderIssue {
  /** Path such as `outline.width`. */
  path: string;
  /** Human-readable explanation. */
  message: string;
}

/** Result of validating raw render settings. */
export interface RenderSettingsValidation {
  /** The valid fields only; unknown keys are ignored. */
  settings: RenderSettings;
  /** One issue per dropped field. */
  issues: RenderIssue[];
}

/** The built-in values (non-style-dependent part of the table). */
export const RENDER_DEFAULTS = {
  style: "pbr",
  outline: { color: "#1f1a2e", density: 1, colorMode: "model" },
  shading: {
    softness: 0.3,
    depth: 0.5,
    tint: "#c08a9a",
    rim: 0.3,
    type: "perfectSmooth",
    density: 1,
    reach: 1,
    colorOverride: null,
  },
  light: {
    direction: "frontRight",
    height: 40,
    color: "#ffffff",
    strength: 1,
    ambient: 1,
    shadows: "off",
  },
  tone: { exposure: 1, mode: "none" },
} as const;

/**
 * Style-dependent built-in defaults (D294 for Toon, D300 for Anime).
 * Soft keeps the 0.8.0 look (`frontRight`, no shadows, no tone change); Toon's
 * picked defaults are the thin outline, crisp shadow edge and light from the
 * left; Anime's picked defaults (D300, proposal B) are `outline.width` 0.2,
 * `tone.mode` neutral, `light.shadows` strong and `shading.type` deepSmooth3,
 * with `light.height` left at the built-in 40 and everything else as before.
 */
export const RENDER_STYLE_DEFAULTS = {
  pbr: {
    outline: { width: 0 },
    shading: { softness: 0.3, type: "perfectSmooth" },
    light: { direction: "frontRight", height: 40, shadows: "off" },
    tone: { mode: "none" },
  },
  toon: {
    outline: { width: 0.25 },
    shading: { softness: 0, type: "perfectSmooth" },
    light: { direction: "left", height: 40, shadows: "off" },
    tone: { mode: "none" },
  },
  anime: {
    outline: { width: 0.2 },
    shading: { softness: 0.3, type: "deepSmooth3" },
    light: { direction: "frontRight", height: 40, shadows: "strong" },
    tone: { mode: "neutral" },
  },
} as const satisfies Readonly<
  Record<
    RenderStyle,
    {
      outline: { width: number };
      shading: { softness: number; type: RenderShadowType };
      light: {
        direction: RenderLightDirection;
        height: number;
        shadows: RenderShadowMode;
      };
      tone: { mode: RenderToneMode };
    }
  >
>;

/** `outline.width` default depends on the style. */
export const RENDER_OUTLINE_WIDTH_DEFAULTS: Readonly<Record<RenderStyle, number>> = {
  pbr: RENDER_STYLE_DEFAULTS.pbr.outline.width,
  toon: RENDER_STYLE_DEFAULTS.toon.outline.width,
  anime: RENDER_STYLE_DEFAULTS.anime.outline.width,
};

/** Built-in defaults for soft shading depth/tint/rim stay shared. */

/**
 * Shadow looks measured from the game's 256-pixel half-Lambert ramps
 * (`u = dot * 0.5 + 0.5`: 0 is the shade end, 1 the lit end). A ramp's shape
 * is a smoothstep edge over a span around its 50 % boundary:
 *
 * - `boundary` is the measured 50 % crossing in u;
 * - `width` is the measured 10-90 % crossing width in u;
 * - `span` is the shader span, `width / 0.61` (a smoothstep's 10-90 % width
 *   is 0.61 of its span), clamped to 0.01..1;
 * - `boundary` is the exception: the game's ramp has a black line and a mid
 *   plateau that one edge cannot draw, so it keeps the 15-2 approximation (a
 *   crisp thin band at 0.5 with the per-material reach halved);
 * - `none` stays lit only (density forced to zero).
 *
 * The type sets the boundary and softness for every material; each material's
 * authored shift and `shading.reach` still shift its boundary.
 */
export interface RenderShadowTypeRule {
  /** 50 % crossing in half-Lambert u (0 shade, 1 lit). */
  boundary: number;
  /** Measured 10-90 % crossing width in u. */
  width: number;
  /** Smoothstep edge span in u: `width / 0.61`, clamped to 0.01..1. */
  span: number;
  /** No shadow at all (density forced to zero). */
  noShadow?: boolean;
  /** Multiplier on the per-material reach shift (the boundary approximation). */
  reachScale?: number;
}

/** Smoothstep's 10-90 % width as a fraction of its edge span. */
const SHADOW_WIDTH_PER_SPAN = 0.61;

function shadowSpan(width: number): number {
  return Math.min(1, Math.max(0.01, width / SHADOW_WIDTH_PER_SPAN));
}

function shadowRule(
  boundary: number,
  width: number,
  extra: { noShadow?: boolean; reachScale?: number } = {},
): RenderShadowTypeRule {
  return { boundary, width, span: shadowSpan(width), ...extra };
}

export const RENDER_SHADOW_TYPE_RULES: Readonly<Record<RenderShadowType, RenderShadowTypeRule>> = {
  perfectSmooth: shadowRule(0.505, 0.625),
  deepSharp: shadowRule(0.5, 0.004),
  deepSmooth: shadowRule(0.38, 0.534),
  // Approximation (15-2): the game's boundary ramp has a mid plateau and a
  // black line inside it; one edge cannot draw both.
  boundary: shadowRule(0.5, 0.012, { reachScale: 0.5 }),
  slightSmooth: shadowRule(0.253, 0.264),
  slightSharp: shadowRule(0.21, 0.02),
  none: shadowRule(0.5, 0, { noShadow: true, reachScale: 0 }),
  // The three variants of one shadow ramp: same boundary in the middle,
  // a short, a medium and a long soft edge.
  deepSmooth1: shadowRule(0.5, 0.104),
  deepSmooth2: shadowRule(0.501, 0.17),
  deepSmooth3: shadowRule(0.502, 0.432),
};

/** Cast-shadow strength per mode: 0 off, about 0.6 soft, 1 strong. */
export const RENDER_SHADOW_STRENGTHS: Readonly<Record<RenderShadowMode, number>> = {
  off: 0,
  soft: 0.6,
  strong: 1,
};

/** One fixed PCF filter softness for the cast shadow map (in shadow-map texels). */
export const RENDER_SHADOW_RADIUS = 2;

/** Fully resolved defaults for Soft (today's look). */
export const DEFAULT_RENDER_SETTINGS: ResolvedRenderSettings = {
  style: "pbr",
  outline: {
    width: RENDER_OUTLINE_WIDTH_DEFAULTS.pbr,
    color: RENDER_DEFAULTS.outline.color,
    density: RENDER_DEFAULTS.outline.density,
    colorMode: RENDER_DEFAULTS.outline.colorMode,
  },
  shading: {
    softness: RENDER_DEFAULTS.shading.softness,
    depth: RENDER_DEFAULTS.shading.depth,
    tint: RENDER_DEFAULTS.shading.tint,
    rim: RENDER_DEFAULTS.shading.rim,
    type: RENDER_DEFAULTS.shading.type,
    density: RENDER_DEFAULTS.shading.density,
    reach: RENDER_DEFAULTS.shading.reach,
    colorOverride: RENDER_DEFAULTS.shading.colorOverride,
  },
  light: { ...RENDER_DEFAULTS.light },
  tone: { ...RENDER_DEFAULTS.tone },
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function readColor(value: unknown, path: string, issues: RenderIssue[]): string | undefined {
  if (typeof value !== "string") {
    issues.push({ path, message: "expected a #rrggbb string; dropped" });
    return undefined;
  }
  const text = value.trim();
  if (!HEX_COLOR.test(text)) {
    issues.push({ path, message: "expected a #rrggbb colour; dropped" });
    return undefined;
  }
  return text.toLowerCase();
}

function readRange(
  value: unknown,
  min: number,
  max: number,
  path: string,
  issues: RenderIssue[],
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issues.push({ path, message: `expected a number between ${min} and ${max}; dropped` });
    return undefined;
  }
  if (value < min || value > max) {
    issues.push({ path, message: `expected a number between ${min} and ${max}; dropped` });
    return undefined;
  }
  return value;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: RenderIssue[],
): T | undefined {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    issues.push({ path, message: `expected one of ${allowed.join(", ")}; dropped` });
    return undefined;
  }
  return value as T;
}

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------

/**
 * Validate raw render settings. Unknown keys are ignored; a field of the wrong
 * type or outside its range is dropped with one issue; every other valid field
 * still applies. Top-level `null` / `undefined` is the empty settings.
 */
export function validateRenderSettings(value: unknown): RenderSettingsValidation {
  const issues: RenderIssue[] = [];
  const settings: RenderSettings = {};
  if (value === undefined || value === null) return { settings, issues };
  const raw = isRecord(value) ? value : null;
  if (!raw) {
    issues.push({ path: "render", message: "expected an object; dropped" });
    return { settings, issues };
  }

  if (raw.style !== undefined) {
    const style = readEnum(raw.style, RENDER_STYLES, "style", issues);
    if (style !== undefined) settings.style = style;
  }

  if (raw.outline !== undefined) {
    if (!isRecord(raw.outline)) {
      issues.push({ path: "outline", message: "expected an object; dropped" });
    } else {
      const outline: RenderOutlineSettings = {};
      if (raw.outline.width !== undefined) {
        const width = readRange(raw.outline.width, 0, 1, "outline.width", issues);
        if (width !== undefined) outline.width = width;
      }
      if (raw.outline.color !== undefined) {
        const color = readColor(raw.outline.color, "outline.color", issues);
        if (color !== undefined) outline.color = color;
      }
      if (raw.outline.density !== undefined) {
        const density = readRange(raw.outline.density, 0, 1, "outline.density", issues);
        if (density !== undefined) outline.density = density;
      }
      if (raw.outline.colorMode !== undefined) {
        const colorMode = readEnum(
          raw.outline.colorMode,
          RENDER_OUTLINE_COLOR_MODES,
          "outline.colorMode",
          issues,
        );
        if (colorMode !== undefined) outline.colorMode = colorMode;
      }
      if (Object.keys(outline).length > 0) settings.outline = outline;
    }
  }

  if (raw.shading !== undefined) {
    if (!isRecord(raw.shading)) {
      issues.push({ path: "shading", message: "expected an object; dropped" });
    } else {
      const shading: RenderShadingSettings = {};
      if (raw.shading.softness !== undefined) {
        const softness = readRange(raw.shading.softness, 0, 1, "shading.softness", issues);
        if (softness !== undefined) shading.softness = softness;
      }
      if (raw.shading.depth !== undefined) {
        const depth = readRange(raw.shading.depth, 0, 1, "shading.depth", issues);
        if (depth !== undefined) shading.depth = depth;
      }
      if (raw.shading.tint !== undefined) {
        const tint = readColor(raw.shading.tint, "shading.tint", issues);
        if (tint !== undefined) shading.tint = tint;
      }
      if (raw.shading.rim !== undefined) {
        const rim = readRange(raw.shading.rim, 0, 1, "shading.rim", issues);
        if (rim !== undefined) shading.rim = rim;
      }
      if (raw.shading.type !== undefined) {
        const type = readEnum(raw.shading.type, RENDER_SHADOW_TYPES, "shading.type", issues);
        if (type !== undefined) shading.type = type;
      }
      if (raw.shading.density !== undefined) {
        const density = readRange(raw.shading.density, 0, 1, "shading.density", issues);
        if (density !== undefined) shading.density = density;
      }
      if (raw.shading.reach !== undefined) {
        const reach = readRange(raw.shading.reach, 0, 2, "shading.reach", issues);
        if (reach !== undefined) shading.reach = reach;
      }
      if (raw.shading.colorOverride !== undefined) {
        const colorOverride = readColor(
          raw.shading.colorOverride,
          "shading.colorOverride",
          issues,
        );
        if (colorOverride !== undefined) shading.colorOverride = colorOverride;
      }
      if (Object.keys(shading).length > 0) settings.shading = shading;
    }
  }

  if (raw.light !== undefined) {
    if (!isRecord(raw.light)) {
      issues.push({ path: "light", message: "expected an object; dropped" });
    } else {
      const light: RenderLightSettings = {};
      if (raw.light.direction !== undefined) {
        const direction = readEnum(
          raw.light.direction,
          RENDER_LIGHT_DIRECTIONS,
          "light.direction",
          issues,
        );
        if (direction !== undefined) light.direction = direction;
      }
      if (raw.light.height !== undefined) {
        const height = readRange(raw.light.height, 5, 85, "light.height", issues);
        if (height !== undefined) light.height = height;
      }
      if (raw.light.color !== undefined) {
        const color = readColor(raw.light.color, "light.color", issues);
        if (color !== undefined) light.color = color;
      }
      if (raw.light.strength !== undefined) {
        const strength = readRange(raw.light.strength, 0, 2, "light.strength", issues);
        if (strength !== undefined) light.strength = strength;
      }
      if (raw.light.ambient !== undefined) {
        const ambient = readRange(raw.light.ambient, 0, 2, "light.ambient", issues);
        if (ambient !== undefined) light.ambient = ambient;
      }
      if (raw.light.shadows !== undefined) {
        const shadows = readEnum(
          raw.light.shadows,
          RENDER_SHADOW_MODES,
          "light.shadows",
          issues,
        );
        if (shadows !== undefined) light.shadows = shadows;
      }
      if (Object.keys(light).length > 0) settings.light = light;
    }
  }

  if (raw.tone !== undefined) {
    if (!isRecord(raw.tone)) {
      issues.push({ path: "tone", message: "expected an object; dropped" });
    } else {
      const tone: RenderToneSettings = {};
      if (raw.tone.exposure !== undefined) {
        const exposure = readRange(raw.tone.exposure, 0.5, 2, "tone.exposure", issues);
        if (exposure !== undefined) tone.exposure = exposure;
      }
      if (raw.tone.mode !== undefined) {
        const mode = readEnum(raw.tone.mode, RENDER_TONE_MODES, "tone.mode", issues);
        if (mode !== undefined) tone.mode = mode;
      }
      if (Object.keys(tone).length > 0) settings.tone = tone;
    }
  }

  return { settings, issues };
}

/**
 * Resolve validated/partial settings against the built-in defaults. Invalid
 * fields are dropped silently here (use `validateRenderSettings` for issues).
 *
 * 0.12.1 (D309): `builtInStyle` overrides the built-in style when the settings
 * do not author `style` (the VRM adapter passes the model-derived style:
 * `"anime"` when the loaded model has at least one toon material, else
 * `"pbr"`). An authored `style` always wins; the default stays Soft (`"pbr"`),
 * so direct callers keep the 0.10.0 behaviour.
 */
export function resolveRenderSettings(
  settings?: RenderSettings | null | unknown,
  builtInStyle: RenderStyle = RENDER_DEFAULTS.style,
): ResolvedRenderSettings {
  const cleaned = validateRenderSettings(settings).settings;
  const fallbackStyle = (RENDER_STYLES as readonly string[]).includes(builtInStyle)
    ? builtInStyle
    : RENDER_DEFAULTS.style;
  const style = cleaned.style ?? fallbackStyle;
  const styleDefaults = RENDER_STYLE_DEFAULTS[style];
  return {
    style,
    outline: {
      width: cleaned.outline?.width ?? RENDER_OUTLINE_WIDTH_DEFAULTS[style],
      color: cleaned.outline?.color ?? RENDER_DEFAULTS.outline.color,
      density: cleaned.outline?.density ?? RENDER_DEFAULTS.outline.density,
      colorMode: cleaned.outline?.colorMode ?? RENDER_DEFAULTS.outline.colorMode,
    },
    shading: {
      softness: cleaned.shading?.softness ?? styleDefaults.shading.softness,
      depth: cleaned.shading?.depth ?? RENDER_DEFAULTS.shading.depth,
      tint: cleaned.shading?.tint ?? RENDER_DEFAULTS.shading.tint,
      rim: cleaned.shading?.rim ?? RENDER_DEFAULTS.shading.rim,
      type: cleaned.shading?.type ?? styleDefaults.shading.type,
      density: cleaned.shading?.density ?? RENDER_DEFAULTS.shading.density,
      reach: cleaned.shading?.reach ?? RENDER_DEFAULTS.shading.reach,
      colorOverride: cleaned.shading?.colorOverride ?? RENDER_DEFAULTS.shading.colorOverride,
    },
    light: {
      direction: cleaned.light?.direction ?? styleDefaults.light.direction,
      height: cleaned.light?.height ?? styleDefaults.light.height,
      color: cleaned.light?.color ?? RENDER_DEFAULTS.light.color,
      strength: cleaned.light?.strength ?? RENDER_DEFAULTS.light.strength,
      ambient: cleaned.light?.ambient ?? RENDER_DEFAULTS.light.ambient,
      shadows: cleaned.light?.shadows ?? styleDefaults.light.shadows,
    },
    tone: {
      exposure: cleaned.tone?.exposure ?? RENDER_DEFAULTS.tone.exposure,
      mode: cleaned.tone?.mode ?? styleDefaults.tone.mode,
    },
  };
}

// ---------------------------------------------------------------------------
// merging + authored settings
// ---------------------------------------------------------------------------

function cloneSettings(settings: RenderSettings): RenderSettings {
  const out: RenderSettings = {};
  if (settings.style !== undefined) out.style = settings.style;
  if (settings.outline && Object.keys(settings.outline).length > 0) {
    out.outline = { ...settings.outline };
  }
  if (settings.shading && Object.keys(settings.shading).length > 0) {
    out.shading = { ...settings.shading };
  }
  if (settings.light && Object.keys(settings.light).length > 0) {
    out.light = { ...settings.light };
  }
  if (settings.tone && Object.keys(settings.tone).length > 0) {
    out.tone = { ...settings.tone };
  }
  return out;
}

/**
 * Deep-merge two render settings: every defined field of `overrides` replaces
 * the same field of `base`; nested objects merge field by field. Neither input
 * is mutated; `null`/`undefined` is the empty settings. Unknown/invalid fields
 * are dropped (use `validateRenderSettings` for warning details).
 */
export function mergeRender(
  base?: RenderSettings | null | unknown,
  overrides?: RenderSettings | null | unknown,
): RenderSettings {
  const a = validateRenderSettings(base).settings;
  const b = validateRenderSettings(overrides).settings;
  const out: RenderSettings = cloneSettings(a);
  if (b.style !== undefined) out.style = b.style;
  if (b.outline) out.outline = { ...(out.outline ?? {}), ...b.outline };
  if (b.shading) out.shading = { ...(out.shading ?? {}), ...b.shading };
  if (b.light) out.light = { ...(out.light ?? {}), ...b.light };
  if (b.tone) out.tone = { ...(out.tone ?? {}), ...b.tone };
  return out;
}

function readLookRender(look: unknown): unknown {
  if (!isRecord(look)) return undefined;
  const manifest = maybeJson(look.manifest);
  if (isRecord(manifest) && manifest.render !== undefined) {
    return maybeJson(manifest.render);
  }
  return undefined;
}

/**
 * The authored render settings of an appearance document (or legacy resolved
 * look): `body.manifest.render` in form B, `look.manifest.render` in forms R/S.
 * A missing or invalid one yields `{}`; issues (if an array is passed) receive
 * the dropped-field warnings. `document.render` is the host's effective
 * settings, not authored, and is not read here.
 */
export function authoredRender(document: unknown, issues?: RenderIssue[]): RenderSettings {
  const decoded = maybeJson(document);
  let raw: unknown;
  const doc = parseAppearanceDocument(decoded);
  if (doc) {
    raw = readLookRender(doc.look ?? doc.body);
  } else if (isRecord(decoded)) {
    if (decoded.manifest !== undefined) {
      raw = readLookRender(decoded);
    } else if (decoded.render !== undefined) {
      // A bare authored manifest `{ render: ... }` is also accepted.
      raw = maybeJson(decoded.render);
    }
  }
  if (raw === undefined || raw === null) return {};
  const result = validateRenderSettings(raw);
  if (issues) issues.push(...result.issues);
  return result.settings;
}

// ---------------------------------------------------------------------------
// light direction vectors (math only, renderer-free)
// ---------------------------------------------------------------------------

/** Built-in elevation of every style's key light above the horizon, in degrees. */
export const LIGHT_ELEVATION_DEG = 40;
/** Valid `light.height` range in degrees above the horizon. */
export const LIGHT_HEIGHT_MIN_DEG = 5;
export const LIGHT_HEIGHT_MAX_DEG = 85;
/** Horizontal angle of each direction from front (+Z), positive to the right (+X). */
export const LIGHT_DIRECTION_ANGLES_DEG: Readonly<Record<RenderLightDirection, number>> = {
  left: -60,
  frontLeft: -30,
  front: 0,
  frontRight: 30,
  right: 60,
};
/** The key light radius: `|(1, 2, 2)|` = 3. */
export const LIGHT_RADIUS = 3;
/** `frontRight` is exactly today's `(1, 2, 2)` position. */
export const FRONT_RIGHT_LIGHT_POSITION = [1, 2, 2] as const;

/**
 * The key light position for a direction: radius 3 at the requested elevation
 * (default 40 degrees above the horizon) and the table's horizontal angle;
 * `frontRight` at the default elevation is exactly today's `(1, 2, 2)`.
 */
export function lightDirectionPosition(
  direction: RenderLightDirection,
  heightDegrees: number = LIGHT_ELEVATION_DEG,
): readonly [number, number, number] {
  const height = Number.isFinite(heightDegrees)
    ? heightDegrees
    : LIGHT_ELEVATION_DEG;
  if (direction === "frontRight" && height === LIGHT_ELEVATION_DEG) {
    return FRONT_RIGHT_LIGHT_POSITION;
  }
  const elevation = (height * Math.PI) / 180;
  const horizontal = (LIGHT_DIRECTION_ANGLES_DEG[direction] * Math.PI) / 180;
  const horizontalRadius = Math.cos(elevation) * LIGHT_RADIUS;
  return [
    horizontalRadius * Math.sin(horizontal),
    Math.sin(elevation) * LIGHT_RADIUS,
    horizontalRadius * Math.cos(horizontal),
  ];
}

/** The mirrored direction on the other side of the front (used for the fill). */
export function oppositeLightDirection(direction: RenderLightDirection): RenderLightDirection {
  switch (direction) {
    case "left":
      return "right";
    case "frontLeft":
      return "frontRight";
    case "front":
      return "front";
    case "frontRight":
      return "frontLeft";
    case "right":
      return "left";
  }
}
