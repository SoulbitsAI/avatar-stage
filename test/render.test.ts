import { describe, expect, it } from "vitest";

import {
  DEFAULT_RENDER_SETTINGS,
  FRONT_RIGHT_LIGHT_POSITION,
  RENDER_DEFAULTS,
  RENDER_OUTLINE_COLOR_MODES,
  RENDER_OUTLINE_WIDTH_DEFAULTS,
  RENDER_SHADOW_MODES,
  RENDER_SHADOW_RADIUS,
  RENDER_SHADOW_STRENGTHS,
  RENDER_SHADOW_TYPE_RULES,
  RENDER_SHADOW_TYPES,
  RENDER_STYLE_DEFAULTS,
  RENDER_STYLES,
  authoredRender,
  lightDirectionPosition,
  mergeRender,
  oppositeLightDirection,
  resolveRenderSettings,
  validateRenderSettings,
  type RenderSettings,
} from "../src/render.js";
import { bodyDocument, lookDocument } from "./adapters/vrm/fakes.js";

function lookWithManifest(manifest: unknown) {
  return {
    library_item_id: "look",
    name: "Look",
    variant: "vrm",
    manifest,
    provenance: {},
    assets: [
      {
        id: "look-model",
        kind: "model",
        mime: "model/gltf-binary",
        url: "/api/avatar/assets/look-model",
      },
    ],
  };
}

describe("RenderSettings defaults (0.7.0)", () => {
  it("resolves absent, {}, null and undefined to the Soft defaults (today's look)", () => {
    expect(resolveRenderSettings(undefined)).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(resolveRenderSettings(null)).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(resolveRenderSettings({})).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(DEFAULT_RENDER_SETTINGS).toEqual({
      style: "pbr",
      outline: { width: 0, color: "#1f1a2e", density: 1, colorMode: "model" },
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
    });
    expect(RENDER_DEFAULTS.style).toBe("pbr");
    expect(RENDER_OUTLINE_WIDTH_DEFAULTS).toEqual({ pbr: 0, toon: 0.25, anime: 0.2 });
    expect(RENDER_STYLE_DEFAULTS.pbr).toEqual({
      outline: { width: 0 },
      shading: { softness: 0.3, type: "perfectSmooth" },
      light: { direction: "frontRight", height: 40, shadows: "off" },
      tone: { mode: "none" },
    });
    expect(RENDER_STYLE_DEFAULTS.toon).toEqual({
      outline: { width: 0.25 },
      shading: { softness: 0, type: "perfectSmooth" },
      light: { direction: "left", height: 40, shadows: "off" },
      tone: { mode: "none" },
    });
    expect(RENDER_STYLE_DEFAULTS.anime).toEqual({
      outline: { width: 0.2 },
      shading: { softness: 0.3, type: "deepSmooth3" },
      light: { direction: "frontRight", height: 40, shadows: "strong" },
      tone: { mode: "neutral" },
    });
    expect(RENDER_STYLES).toEqual(["pbr", "toon", "anime"]);
  });

  it("resolves Toon without settings to the owner's D294 defaults while Soft keeps 0.8.0", () => {
    expect(resolveRenderSettings({ style: "toon" })).toEqual({
      style: "toon",
      outline: { width: 0.25, color: "#1f1a2e", density: 1, colorMode: "model" },
      shading: {
        softness: 0,
        depth: 0.5,
        tint: "#c08a9a",
        rim: 0.3,
        type: "perfectSmooth",
        density: 1,
        reach: 1,
        colorOverride: null,
      },
      light: {
        direction: "left",
        height: 40,
        color: "#ffffff",
        strength: 1,
        ambient: 1,
        shadows: "off",
      },
      tone: { exposure: 1, mode: "none" },
    });
    // Soft without settings is still exactly the pre-D294 scene.
    expect(resolveRenderSettings({ style: "pbr" })).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(resolveRenderSettings({})).toEqual(DEFAULT_RENDER_SETTINGS);
    // Anime's D300 defaults are proposal B (full table test below).
    expect(resolveRenderSettings({ style: "anime" })).toMatchObject({
      style: "anime",
      outline: { width: 0.2, color: "#1f1a2e", density: 1, colorMode: "model" },
      shading: { softness: 0.3, depth: 0.5, tint: "#c08a9a", rim: 0.3, type: "deepSmooth3" },
      light: {
        direction: "frontRight",
        height: 40,
        color: "#ffffff",
        strength: 1,
        ambient: 1,
        shadows: "strong",
      },
      tone: { exposure: 1, mode: "neutral" },
    });
  });

  it("resolves the documented defaults table for each style (D300: Anime is proposal B)", () => {
    const table = {
      pbr: {
        style: "pbr",
        outline: { width: 0, color: "#1f1a2e", density: 1, colorMode: "model" },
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
      },
      toon: {
        style: "toon",
        outline: { width: 0.25, color: "#1f1a2e", density: 1, colorMode: "model" },
        shading: {
          softness: 0,
          depth: 0.5,
          tint: "#c08a9a",
          rim: 0.3,
          type: "perfectSmooth",
          density: 1,
          reach: 1,
          colorOverride: null,
        },
        light: {
          direction: "left",
          height: 40,
          color: "#ffffff",
          strength: 1,
          ambient: 1,
          shadows: "off",
        },
        tone: { exposure: 1, mode: "none" },
      },
      anime: {
        style: "anime",
        outline: { width: 0.2, color: "#1f1a2e", density: 1, colorMode: "model" },
        shading: {
          softness: 0.3,
          depth: 0.5,
          tint: "#c08a9a",
          rim: 0.3,
          type: "deepSmooth3",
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
          shadows: "strong",
        },
        tone: { exposure: 1, mode: "neutral" },
      },
    };
    for (const style of RENDER_STYLES) {
      expect(resolveRenderSettings({ style })).toEqual(table[style]);
    }
    // The Soft baseline is still exactly the old look.
    expect(table.pbr).toEqual(DEFAULT_RENDER_SETTINGS);
  });

  it("gives Toon its 0.25 outline default unless outline.width is explicit", () => {
    expect(resolveRenderSettings({ style: "toon" })).toMatchObject({
      style: "toon",
      outline: { width: 0.25, color: "#1f1a2e" },
    });
    expect(resolveRenderSettings({ style: "toon", outline: { width: 0 } })).toMatchObject({
      style: "toon",
      outline: { width: 0 },
    });
    expect(resolveRenderSettings({ outline: { width: 0.7 } })).toMatchObject({
      style: "pbr",
      outline: { width: 0.7 },
    });
  });

  it("fills every nested default while keeping supplied fields", () => {
    const resolved = resolveRenderSettings({
      style: "toon",
      shading: { depth: 0.8 },
      light: { direction: "left", ambient: 1.5 },
      tone: { mode: "aces", exposure: 1.25 },
    });
    expect(resolved).toEqual({
      style: "toon",
      outline: { width: 0.25, color: "#1f1a2e", density: 1, colorMode: "model" },
      shading: {
        softness: 0,
        depth: 0.8,
        tint: "#c08a9a",
        rim: 0.3,
        type: "perfectSmooth",
        density: 1,
        reach: 1,
        colorOverride: null,
      },
      light: {
        direction: "left",
        height: 40,
        color: "#ffffff",
        strength: 1,
        ambient: 1.5,
        shadows: "off",
      },
      tone: { exposure: 1.25, mode: "aces" },
    });
  });
});

describe("validateRenderSettings", () => {
  it("accepts every field and normalizes hex colours to lower case", () => {
    const raw = {
      style: "toon",
      outline: { width: 0.25, color: "#AABBCC" },
      shading: { softness: 0, depth: 1, tint: "#C08A9A", rim: 0.4 },
      light: { direction: "frontLeft", height: 55, color: "#FFEEDD", strength: 0, ambient: 2 },
      tone: { exposure: 0.5, mode: "neutral" },
      unknown_field: { ignored: true },
    };
    const result = validateRenderSettings(raw);
    expect(result.issues).toEqual([]);
    expect(result.settings).toEqual({
      style: "toon",
      outline: { width: 0.25, color: "#aabbcc" },
      shading: { softness: 0, depth: 1, tint: "#c08a9a", rim: 0.4 },
      light: { direction: "frontLeft", height: 55, color: "#ffeedd", strength: 0, ambient: 2 },
      tone: { exposure: 0.5, mode: "neutral" },
    });
  });

  it("accepts the boundary values of every range and every enum option", () => {
    expect(
      validateRenderSettings({
        outline: { width: 0 },
        light: { direction: "front", height: 5, strength: 0, ambient: 0 },
        tone: { exposure: 0.5, mode: "agx" },
      }).issues,
    ).toEqual([]);
    expect(
      validateRenderSettings({
        outline: { width: 1 },
        light: { direction: "right", height: 85, strength: 2, ambient: 2 },
        tone: { exposure: 2, mode: "aces" },
      }).issues,
    ).toEqual([]);
    for (const direction of ["left", "frontLeft", "front", "frontRight", "right"]) {
      expect(validateRenderSettings({ light: { direction } }).issues).toEqual([]);
    }
    for (const mode of ["none", "neutral", "agx", "aces"]) {
      expect(validateRenderSettings({ tone: { mode } }).issues).toEqual([]);
    }
    expect(validateRenderSettings({ light: { height: 5 } }).issues).toEqual([]);
    expect(validateRenderSettings({ light: { height: 85 } }).issues).toEqual([]);
  });

  it("validates light.height as a 5..85 number and drops non-numbers, NaN and out-of-range values", () => {
    for (const height of [4, 86, -1, 0, Number.NaN, Infinity, "60", null]) {
      const result = validateRenderSettings({ light: { height }, style: "anime" });
      expect(result.settings).toEqual({ style: "anime" });
      expect(result.issues).toEqual([
        { path: "light.height", message: "expected a number between 5 and 85; dropped" },
      ]);
    }
  });

  it("keeps light.height 40 as the built-in for every style and merges an explicit height", () => {
    expect(resolveRenderSettings({ style: "pbr" }).light).toEqual({
      direction: "frontRight",
      height: 40,
      color: "#ffffff",
      strength: 1,
      ambient: 1,
      shadows: "off",
    });
    expect(resolveRenderSettings({ style: "toon" }).light).toEqual({
      direction: "left",
      height: 40,
      color: "#ffffff",
      strength: 1,
      ambient: 1,
      shadows: "off",
    });
    expect(resolveRenderSettings({ style: "anime" }).light).toEqual({
      direction: "frontRight",
      height: 40,
      color: "#ffffff",
      strength: 1,
      ambient: 1,
      shadows: "strong",
    });
    expect(resolveRenderSettings({ style: "anime", light: { height: 60 } }).light.height).toBe(60);
    expect(mergeRender({ style: "toon" }, { light: { height: 55 } })).toEqual({
      style: "toon",
      light: { height: 55 },
    });
  });

  it("drops a field of the wrong type or outside its range with an issue and keeps the rest", () => {
    const result = validateRenderSettings({
      style: "toon",
      outline: { width: 1.2, color: "red" },
      shading: { softness: "soft", depth: -0.1, tint: "#12345", rim: Number.NaN },
      light: { direction: "up", height: 100, color: "#fff", strength: 3, ambient: -1 },
      tone: { exposure: 0.2, mode: "film" },
    });
    expect(result.settings).toEqual({ style: "toon" });
    expect(result.issues.map((issue) => issue.path)).toEqual([
      "outline.width",
      "outline.color",
      "shading.softness",
      "shading.depth",
      "shading.tint",
      "shading.rim",
      "light.direction",
      "light.height",
      "light.color",
      "light.strength",
      "light.ambient",
      "tone.exposure",
      "tone.mode",
    ]);
    for (const issue of result.issues) {
      expect(issue.message.length).toBeGreaterThan(0);
    }
  });

  it("drops non-object nested values and non-object roots", () => {
    const nested = validateRenderSettings({
      style: "toon",
      outline: "wide",
      shading: [],
      light: null,
      tone: 1,
    });
    expect(nested.settings).toEqual({ style: "toon" });
    expect(nested.issues.map((issue) => issue.path)).toEqual([
      "outline",
      "shading",
      "light",
      "tone",
    ]);

    const root = validateRenderSettings("toon");
    expect(root.settings).toEqual({});
    expect(root.issues).toHaveLength(1);
    expect(root.issues[0]?.path).toBe("render");

    expect(validateRenderSettings(null)).toEqual({ settings: {}, issues: [] });
    expect(validateRenderSettings(undefined)).toEqual({ settings: {}, issues: [] });
  });

  it("ignores unknown keys inside nested objects without warning", () => {
    const result = validateRenderSettings({
      outline: { width: 0.4, extra: 1 },
      light: { direction: "left", flare: true },
      whatever: 2,
    });
    expect(result.issues).toEqual([]);
    expect(result.settings).toEqual({
      outline: { width: 0.4 },
      light: { direction: "left" },
    });
  });
});

describe("mergeRender", () => {
  it("deep merges with overrides winning field by field and never mutates inputs", () => {
    const base: RenderSettings = {
      style: "toon",
      outline: { width: 0.2, color: "#112233" },
      shading: { softness: 0.4 },
      light: { direction: "left" },
    };
    const overrides: RenderSettings = {
      outline: { color: "#445566" },
      shading: { depth: 0.8 },
      tone: { mode: "agx" },
    };
    const baseCopy = JSON.parse(JSON.stringify(base));
    const merged = mergeRender(base, overrides);
    expect(merged).toEqual({
      style: "toon",
      outline: { width: 0.2, color: "#445566" },
      shading: { softness: 0.4, depth: 0.8 },
      light: { direction: "left" },
      tone: { mode: "agx" },
    });
    expect(base).toEqual(baseCopy);
    expect(merged).not.toBe(base);
    expect(merged.outline).not.toBe(base.outline);
  });

  it("treats null/undefined as empty settings and returns a valid object", () => {
    expect(mergeRender(null, undefined)).toEqual({});
    expect(mergeRender(null, { style: "toon" })).toEqual({ style: "toon" });
    expect(mergeRender({ style: "toon" }, null)).toEqual({ style: "toon" });
    const target: RenderSettings = { light: { direction: "front" } };
    const merged = mergeRender(target, null);
    expect(merged).toEqual(target);
    expect(merged).not.toBe(target);
  });

  it("drops unknown/invalid fields while merging", () => {
    const merged = mergeRender(
      { style: "toon", outline: { width: 0.3 }, bogus: 1 } as unknown as RenderSettings,
      { outline: { width: 9 }, light: { direction: "front" } },
    );
    expect(merged).toEqual({
      style: "toon",
      outline: { width: 0.3 },
      light: { direction: "front" },
    });
  });

  it("lets an explicit override default beat the base value", () => {
    expect(
      mergeRender({ style: "toon", outline: { width: 0.5 } }, { outline: { width: 0 } }),
    ).toEqual({ style: "toon", outline: { width: 0 } });
    expect(
      resolveRenderSettings(mergeRender({ style: "toon" }, { style: "pbr" })),
    ).toMatchObject({ style: "pbr", outline: { width: 0 } });
  });
});

describe("authoredRender", () => {
  it("reads look.manifest.render in forms R/S and ignores document.render", () => {
    const look = lookWithManifest({
      render: { style: "toon", shading: { depth: 0.4 }, outline: { color: "#ABCdef" } },
    });
    const doc = {
      ...lookDocument({ look }),
      render: { style: "pbr", outline: { width: 0.9 } },
    };
    expect(authoredRender(doc)).toEqual({
      style: "toon",
      shading: { depth: 0.4 },
      outline: { color: "#abcdef" },
    });
  });

  it("reads body.manifest.render in form B and ignores garment manifests", () => {
    const body = lookWithManifest({
      render: { style: "toon", light: { direction: "left", strength: 1.5 } },
    });
    const garment = lookWithManifest({ render: { style: "pbr", outline: { width: 1 } } });
    const doc = bodyDocument({ body, garments: [garment] });
    expect(authoredRender(doc)).toEqual({
      style: "toon",
      light: { direction: "left", strength: 1.5 },
    });
  });

  it("parses manifest JSON strings and tolerates a legacy resolved look", () => {
    const look = lookWithManifest(
      JSON.stringify({ render: { style: "toon", outline: { width: 0.3 } } }),
    );
    expect(authoredRender(look)).toEqual({ style: "toon", outline: { width: 0.3 } });
    expect(authoredRender(JSON.stringify(lookDocument({ look })))).toEqual({
      style: "toon",
      outline: { width: 0.3 },
    });
  });

  it("returns {} when absent and drops invalid fields with optional issues", () => {
    expect(authoredRender(lookDocument({ look: lookWithManifest({}) }))).toEqual({});
    const issues: Array<{ path: string; message: string }> = [];
    const doc = lookDocument({
      look: lookWithManifest({
        render: { style: "toon", outline: { width: 5, color: "#000000" } },
      }),
    });
    expect(authoredRender(doc, issues)).toEqual({
      style: "toon",
      outline: { color: "#000000" },
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe("outline.width");
  });
});

describe("Anime additions (0.9.0)", () => {
  it("accepts the third style, the ten shadow types, the new ranges and colour override", () => {
    expect(RENDER_SHADOW_TYPES).toEqual([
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
    ]);
    expect(RENDER_OUTLINE_COLOR_MODES).toEqual(["model", "fixed"]);
    for (const type of RENDER_SHADOW_TYPES) {
      expect(
        validateRenderSettings({ style: "anime", shading: { type } }).issues,
      ).toEqual([]);
    }
    for (const colorMode of RENDER_OUTLINE_COLOR_MODES) {
      expect(validateRenderSettings({ outline: { colorMode } }).issues).toEqual([]);
    }
    const result = validateRenderSettings({
      style: "anime",
      outline: { density: 0.5, colorMode: "fixed", color: "#ABCDEF" },
      shading: { type: "deepSmooth", density: 0, reach: 2, colorOverride: "#FFEEDD" },
    });
    expect(result.issues).toEqual([]);
    expect(result.settings).toEqual({
      style: "anime",
      outline: { density: 0.5, colorMode: "fixed", color: "#abcdef" },
      shading: { type: "deepSmooth", density: 0, reach: 2, colorOverride: "#ffeedd" },
    });
    expect(validateRenderSettings({ shading: { reach: 0, density: 1, colorOverride: null } }).issues.map((i) => i.path)).toEqual([
      "shading.colorOverride",
    ]);
  });

  it("drops invalid new fields with one issue each and keeps valid siblings", () => {
    const result = validateRenderSettings({
      style: "anime",
      outline: { density: 1.1, colorMode: "part" },
      shading: { type: "soft", density: -0.1, reach: 2.1, colorOverride: "red" },
    });
    expect(result.settings).toEqual({ style: "anime" });
    expect(result.issues.map((issue) => issue.path)).toEqual([
      "outline.density",
      "outline.colorMode",
      "shading.type",
      "shading.density",
      "shading.reach",
      "shading.colorOverride",
    ]);
  });

  it("resolves Anime defaults and merges the new fields field by field", () => {
    expect(resolveRenderSettings({ style: "anime" })).toEqual({
      ...DEFAULT_RENDER_SETTINGS,
      style: "anime",
      outline: { ...DEFAULT_RENDER_SETTINGS.outline, width: 0.2 },
      shading: { ...DEFAULT_RENDER_SETTINGS.shading, type: "deepSmooth3" },
      light: { ...DEFAULT_RENDER_SETTINGS.light, shadows: "strong" },
      tone: { ...DEFAULT_RENDER_SETTINGS.tone, mode: "neutral" },
    });
    const merged = mergeRender(
      {
        style: "anime",
        shading: { type: "deepSmooth", density: 0.4, colorOverride: "#112233" },
        outline: { density: 0.6, colorMode: "fixed" },
      },
      {
        shading: { reach: 1.5, type: "boundary" },
        outline: { density: 0.9 },
      },
    );
    expect(merged).toEqual({
      style: "anime",
      shading: {
        type: "boundary",
        density: 0.4,
        reach: 1.5,
        colorOverride: "#112233",
      },
      outline: { density: 0.9, colorMode: "fixed" },
    });
  });

  it("maps the ten shadow types to the measured ramps (boundary, 10-90 width and span)", () => {
    expect(Object.keys(RENDER_SHADOW_TYPE_RULES)).toEqual(RENDER_SHADOW_TYPES);
    const measured: Record<string, { boundary: number; width: number }> = {
      perfectSmooth: { boundary: 0.505, width: 0.625 },
      deepSharp: { boundary: 0.5, width: 0.004 },
      deepSmooth: { boundary: 0.38, width: 0.534 },
      slightSmooth: { boundary: 0.253, width: 0.264 },
      slightSharp: { boundary: 0.21, width: 0.02 },
      deepSmooth1: { boundary: 0.5, width: 0.104 },
      deepSmooth2: { boundary: 0.501, width: 0.17 },
      deepSmooth3: { boundary: 0.502, width: 0.432 },
    };
    for (const [type, expected] of Object.entries(measured)) {
      const rule = RENDER_SHADOW_TYPE_RULES[type as keyof typeof RENDER_SHADOW_TYPE_RULES];
      expect(rule.boundary, type).toBeCloseTo(expected.boundary, 6);
      expect(rule.width, type).toBeCloseTo(expected.width, 6);
      expect(rule.span, type).toBeCloseTo(
        Math.min(1, Math.max(0.01, expected.width / 0.61)),
        6,
      );
      expect(rule.noShadow, type).toBeUndefined();
    }
    // Clamped spans: perfectSmooth's 0.625 / 0.61 is above 1, deepSharp's
    // 0.004 / 0.61 is below 0.01.
    expect(RENDER_SHADOW_TYPE_RULES.perfectSmooth.span).toBe(1);
    expect(RENDER_SHADOW_TYPE_RULES.deepSharp.span).toBe(0.01);
    // The three mod variants keep the 0.5 boundary and soften the edge.
    expect(RENDER_SHADOW_TYPE_RULES.deepSmooth1.boundary).toBeCloseTo(0.5, 6);
    expect(RENDER_SHADOW_TYPE_RULES.deepSmooth2.boundary).toBeCloseTo(0.501, 6);
    expect(RENDER_SHADOW_TYPE_RULES.deepSmooth3.boundary).toBeCloseTo(0.502, 6);
    expect(RENDER_SHADOW_TYPE_RULES.deepSmooth3.span).toBeGreaterThan(
      RENDER_SHADOW_TYPE_RULES.deepSmooth2.span,
    );
    expect(RENDER_SHADOW_TYPE_RULES.deepSmooth2.span).toBeGreaterThan(
      RENDER_SHADOW_TYPE_RULES.deepSmooth1.span,
    );
    // boundary keeps the 15-2 approximation (one edge cannot draw the game's
    // black line and mid plateau) and halves the per-material reach.
    expect(RENDER_SHADOW_TYPE_RULES.boundary.reachScale).toBe(0.5);
    // none stays lit only.
    expect(RENDER_SHADOW_TYPE_RULES.none.noShadow).toBe(true);
  });
});

describe("light.shadows (0.10.0)", () => {
  it("defaults to off for Soft and Toon, and strong for Anime (D300)", () => {
    expect(RENDER_SHADOW_MODES).toEqual(["off", "soft", "strong"]);
    expect(RENDER_DEFAULTS.light.shadows).toBe("off");
    expect(DEFAULT_RENDER_SETTINGS.light.shadows).toBe("off");
    expect(resolveRenderSettings({ style: "pbr" }).light.shadows).toBe("off");
    expect(resolveRenderSettings({ style: "toon" }).light.shadows).toBe("off");
    expect(resolveRenderSettings({ style: "anime" }).light.shadows).toBe("strong");
    expect(resolveRenderSettings({}).light.shadows).toBe("off");
    expect(resolveRenderSettings(null).light.shadows).toBe("off");
  });

  it("validates the three modes and drops wrong types or unknown values with one issue", () => {
    for (const shadows of RENDER_SHADOW_MODES) {
      const result = validateRenderSettings({ light: { shadows } });
      expect(result.issues).toEqual([]);
      expect(result.settings).toEqual({ light: { shadows } });
    }
    for (const shadows of ["on", "medium", 1, true, null, ""]) {
      const result = validateRenderSettings({ style: "anime", light: { shadows, height: 60 } });
      expect(result.settings).toEqual({ style: "anime", light: { height: 60 } });
      expect(result.issues).toEqual([
        { path: "light.shadows", message: "expected one of off, soft, strong; dropped" },
      ]);
    }
  });

  it("resolves and merges the field field-by-field", () => {
    expect(resolveRenderSettings({ style: "anime", light: { shadows: "soft" } }).light.shadows).toBe(
      "soft",
    );
    expect(
      mergeRender(
        { style: "anime", light: { shadows: "strong", height: 50 } },
        { light: { shadows: "soft" } },
      ),
    ).toEqual({ style: "anime", light: { shadows: "soft", height: 50 } });
    expect(
      resolveRenderSettings(
        authoredRender(
          lookDocument({
            look: lookWithManifest({ render: { style: "anime", light: { shadows: "strong" } } }),
          }),
        ),
      ).light,
    ).toEqual({
      direction: "frontRight",
      height: 40,
      color: "#ffffff",
      strength: 1,
      ambient: 1,
      shadows: "strong",
    });
  });

  it("maps the modes to fixed strength values and one fixed softness", () => {
    expect(RENDER_SHADOW_STRENGTHS).toEqual({ off: 0, soft: 0.6, strong: 1 });
    expect(RENDER_SHADOW_RADIUS).toBeGreaterThan(0);
  });
});

describe("light directions", () => {
  it("keeps frontRight exactly today's (1, 2, 2)", () => {
    expect(lightDirectionPosition("frontRight")).toEqual([1, 2, 2]);
    expect(FRONT_RIGHT_LIGHT_POSITION).toEqual([1, 2, 2]);
  });

  it("places the other directions at radius 3 and 40 degrees above the horizon", () => {
    for (const direction of ["left", "frontLeft", "front", "right"] as const) {
      const [x, y, z] = lightDirectionPosition(direction);
      expect(Math.hypot(x, y, z)).toBeCloseTo(3, 6);
      expect(y).toBeCloseTo(3 * Math.sin((40 * Math.PI) / 180), 6);
    }
    const left = lightDirectionPosition("left");
    const right = lightDirectionPosition("right");
    expect(left[0]).toBeLessThan(0);
    expect(right[0]).toBeGreaterThan(0);
    expect(left[2]).toBeGreaterThan(0);
    expect(right[2]).toBeGreaterThan(0);
    const front = lightDirectionPosition("front");
    expect(front[0]).toBeCloseTo(0, 10);
    expect(front[2]).toBeGreaterThan(2);
  });

  it("pairs each direction with its opposite on the front arc", () => {
    expect(oppositeLightDirection("left")).toBe("right");
    expect(oppositeLightDirection("right")).toBe("left");
    expect(oppositeLightDirection("frontLeft")).toBe("frontRight");
    expect(oppositeLightDirection("frontRight")).toBe("frontLeft");
    expect(oppositeLightDirection("front")).toBe("front");
  });

  it("sits left/right in the expected axes", () => {
    expect(lightDirectionPosition("left")[0]).toBeLessThan(lightDirectionPosition("frontLeft")[0]);
    expect(lightDirectionPosition("frontLeft")[0]).toBeLessThan(
      lightDirectionPosition("front")[0],
    );
    expect(lightDirectionPosition("front")[0]).toBeLessThan(
      lightDirectionPosition("frontRight")[0],
    );
    expect(lightDirectionPosition("frontRight")[0]).toBeLessThan(
      lightDirectionPosition("right")[0],
    );
  });
});


describe("built-in style follows the model (0.12.1, D309)", () => {
  it("uses the built-in style only when style is absent", () => {
    expect(resolveRenderSettings({}, "anime")).toEqual(resolveRenderSettings({ style: "anime" }));
    expect(resolveRenderSettings(null, "anime")).toEqual(resolveRenderSettings({ style: "anime" }));
    expect(resolveRenderSettings(undefined, "anime")).toEqual(
      resolveRenderSettings({ style: "anime" }),
    );
    expect(resolveRenderSettings({ outline: { width: 0.7 } }, "anime")).toMatchObject({
      style: "anime",
      outline: { width: 0.7 },
      shading: { type: "deepSmooth3" },
      light: { shadows: "strong" },
      tone: { mode: "neutral" },
    });
  });

  it("lets an authored style win over the built-in style", () => {
    expect(resolveRenderSettings({ style: "toon" }, "anime")).toEqual(
      resolveRenderSettings({ style: "toon" }),
    );
    expect(resolveRenderSettings({ style: "pbr" }, "anime")).toEqual(
      resolveRenderSettings({ style: "pbr" }),
    );
    expect(resolveRenderSettings({ style: "anime" }, "pbr")).toEqual(
      resolveRenderSettings({ style: "anime" }),
    );
  });

  it("keeps the pbr default for direct callers and for the pbr built-in style", () => {
    expect(resolveRenderSettings({}, "pbr")).toEqual(DEFAULT_RENDER_SETTINGS);
    expect(resolveRenderSettings({})).toEqual(DEFAULT_RENDER_SETTINGS);
  });
});

describe("light.height positions (D297)", () => {
  it("keeps frontRight at (1,2,2) at the 40-degree default and moves it at another height", () => {
    expect(lightDirectionPosition("frontRight")).toEqual([1, 2, 2]);
    expect(lightDirectionPosition("frontRight", 40)).toEqual([1, 2, 2]);
    const high = lightDirectionPosition("frontRight", 60);
    const horizontal = Math.cos((60 * Math.PI) / 180) * 3;
    expect(high[0]).toBeCloseTo(horizontal * Math.sin(Math.PI / 6), 9);
    expect(high[1]).toBeCloseTo(3 * Math.sin(Math.PI / 3), 9);
    expect(high[2]).toBeCloseTo(horizontal * Math.cos(Math.PI / 6), 9);
    expect(Math.hypot(...high)).toBeCloseTo(3, 9);
    expect(high[1]).toBeGreaterThan(2);
  });

  it("keeps every direction on the radius-3 hemisphere and raises the Y component with height", () => {
    for (const direction of ["left", "frontLeft", "front", "frontRight", "right"] as const) {
      let lastY = -Infinity;
      for (const height of [40, 50, 60, 70]) {
        const p = lightDirectionPosition(direction, height);
        expect(Math.hypot(...p)).toBeCloseTo(3, 9);
        if (!(direction === "frontRight" && height === 40)) {
          expect(p[1]).toBeCloseTo(3 * Math.sin((height * Math.PI) / 180), 9);
        }
        expect(p[1]).toBeGreaterThan(lastY);
        lastY = p[1];
      }
    }
  });
});
