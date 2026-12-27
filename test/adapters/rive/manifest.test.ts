import { describe, expect, it } from "vitest";

import {
  RIVE_DEFAULT_STATE,
  parseRiveManifest,
  resolveExpressionMapping,
  resolveStanceMapping,
  riveExpressionKeys,
  validateRiveManifest,
} from "../../../src/adapters/rive/manifest.js";

const AUTHORED = {
  artboard: "Character",
  stateMachine: "Main",
  defaultState: "neutral",
  "x-author-field": { keep: true },
  mappings: {
    neutral: { input: "expr_neutral", value: true },
    joy: { input: "expr_joy", value: true },
    anger: { input: "expression", value: 0.25 },
  },
  visemes: { aa: "mouth_aa", MB: "mouth_MB", sil: "mouth_idle" },
  stances: { bow: "is_bowing" },
  triggers: { speaking: "on_speak", listeningStart: "on_listen" },
  assets: [
    { id: "riv-asset", kind: "riv", mime: "application/octet-stream", url: "/api/avatar/assets/uuid-riv" },
  ],
};

const RESOLVED = {
  library_item_id: "item-1",
  name: "Rig",
  variant: "rive",
  manifest: AUTHORED,
  assets: [
    {
      id: "riv-asset",
      kind: "riv",
      mime: "application/octet-stream",
      url: "/api/avatar/assets/uuid-riv",
      poster_url: "",
      flags: {},
    },
  ],
};

function parsed(source: unknown = AUTHORED) {
  return parseRiveManifest(source);
}

describe("rive manifest parsing", () => {
  it("parses the authored schema and tolerates unknown fields", () => {
    const manifest = parsed();
    expect(manifest.artboard).toBe("Character");
    expect(manifest.stateMachine).toBe("Main");
    expect(manifest.defaultState).toBe("neutral");
    expect(riveExpressionKeys(manifest)).toEqual(["neutral", "joy", "anger"]);
    expect(manifest.mappings.get("anger")).toEqual({ input: "expression", value: 0.25 });
    expect(manifest.visemes.get("sil")).toEqual({ input: "mouth_idle" });
    expect(manifest.issues).toEqual([]);
    expect(manifest.raw).toBe(AUTHORED);
  });

  it("accepts a bare input-name mapping and a nested `{input}` form", () => {
    const manifest = parsed({
      mappings: { joy: "expr_joy", smile: { input: "expr_smile" } },
    });
    expect(manifest.mappings.get("joy")).toEqual({ input: "expr_joy" });
    expect(manifest.mappings.get("smile")).toEqual({ input: "expr_smile" });
  });

  it("normalizes viseme aliases and skips unknown visemes with an issue", () => {
    const manifest = parsed({
      visemes: { aa: "mouth_aa", m: "mouth_m", notAViseme: "mouth_x" },
    });
    expect(manifest.visemes.get("aa")).toEqual({ input: "mouth_aa" });
    expect(manifest.visemes.get("MB")).toEqual({ input: "mouth_m" });
    expect(manifest.visemes.has("sil")).toBe(false);
    expect(manifest.issues.some((issue) => issue.code === "unknown_viseme")).toBe(true);
  });

  it("reads the engine-resolved document and resolves the .riv asset", () => {
    const manifest = parsed(RESOLVED);
    expect(manifest.libraryItemId).toBe("item-1");
    expect(manifest.source?.url).toBe("/api/avatar/assets/uuid-riv");
    expect(manifest.source?.mime).toBe("application/octet-stream");
  });

  it("substitutes an authored asset id reference with the resolved URL", () => {
    const manifest = parsed({
      manifest: {
        ...AUTHORED,
        source: { asset_id: "riv-asset" },
      },
      assets: RESOLVED.assets,
    });
    expect(manifest.source?.url).toBe("/api/avatar/assets/uuid-riv");
    expect(manifest.source?.reference).toBe("riv-asset");
  });

  it("accepts `manifest` as a JSON string (the .sba manifest_json form)", () => {
    const manifest = parsed({
      variant: "rive",
      manifest: JSON.stringify(AUTHORED),
      assets: RESOLVED.assets,
    });
    expect(manifest.artboard).toBe("Character");
    expect(manifest.mappings.size).toBe(3);
  });

  it("falls back to the single asset when no authored reference exists", () => {
    const manifest = parsed({ mappings: {}, assets: [{ url: "/only.riv", mime: null }] });
    expect(manifest.source?.url).toBe("/only.riv");
  });

  it("prefers a .riv-looking asset among many", () => {
    const manifest = parsed({
      mappings: {},
      assets: [
        { url: "/poster.webp", mime: "image/webp", kind: "poster" },
        { url: "/rig.riv", mime: "application/octet-stream", kind: "binary" },
      ],
    });
    expect(manifest.source?.url).toBe("/rig.riv");
  });

  it("defaults the default state to neutral", () => {
    expect(parsed({ mappings: {} }).defaultState).toBe(RIVE_DEFAULT_STATE);
    expect(parsed({ mappings: {}, default_state: "calm" }).defaultState).toBe("calm");
    expect(parsed({ mappings: {}, defaultState: { expression: "calm" } }).defaultState).toBe(
      "calm",
    );
  });

  it("reads triggers with the accepted spellings", () => {
    const manifest = parsed(AUTHORED);
    expect(manifest.triggers).toEqual({
      speaking: "on_speak",
      listening: "on_listen",
      thinking: null,
    });
  });

  it("reads the blink trigger input and warns on a malformed one (0.6.0)", () => {
    const withBlink = parsed({
      mappings: { neutral: "expr_neutral" },
      triggers: { speaking: "on_speak", blink: "on_blink" },
    });
    expect(withBlink.blinkTrigger).toBe("on_blink");
    expect(parsed({ mappings: {}, triggers: { speaking: "on_speak" } }).blinkTrigger).toBeNull();
    expect(
      parsed({ mappings: {}, triggers: { blink: { input: "  " } } }).blinkTrigger,
    ).toBeNull();
    expect(
      parsed({ mappings: {}, triggers: { blink: { input: "  " } } }).issues.map((i) => i.code),
    ).toContain("malformed_trigger");
  });

  it("never throws on junk input", () => {
    for (const input of [null, undefined, 42, "nope", [], { manifest: "not json" }]) {
      expect(() => parseRiveManifest(input)).not.toThrow();
      expect(parseRiveManifest(input).issues.length).toBeGreaterThan(0);
    }
  });

  it("skips malformed mappings with a structured issue", () => {
    const manifest = parsed({ mappings: { joy: 42, calm: { input: "  " } } });
    expect(manifest.mappings.size).toBe(0);
    const codes = manifest.issues.map((issue) => issue.code);
    expect(codes).toContain("malformed_mapping");
  });
});

describe("rive manifest validation (import-time hook)", () => {
  it("returns ok for a complete manifest", () => {
    const validation = validateRiveManifest(RESOLVED);
    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);
    expect(validation.manifest.artboard).toBe("Character");
  });

  it("records missing artboard / state-machine names as warnings (runtime degrades)", () => {
    const validation = validateRiveManifest({
      mappings: { neutral: "expr_neutral" },
      assets: RESOLVED.assets,
    });
    expect(validation.ok).toBe(true);
    const codes = validation.issues.map((issue) => issue.code);
    expect(codes).toContain("missing_artboard");
    expect(codes).toContain("missing_state_machine");
    expect(validation.issues.every((issue) => issue.severity === "warning")).toBe(true);
  });

  it("reports a missing .riv source as an error", () => {
    const validation = validateRiveManifest({ artboard: "Character", mappings: {} });
    expect(validation.ok).toBe(false);
    const issue = validation.issues.find((entry) => entry.code === "missing_source");
    expect(issue?.severity).toBe("error");
    expect(issue?.path).toBe("assets");
  });

  it("reports an unusable document as an error and empty mappings as a warning", () => {
    const invalid = validateRiveManifest("not a manifest");
    expect(invalid.ok).toBe(false);
    expect(invalid.issues[0]?.code).toBe("not_an_object");

    const empty = validateRiveManifest({
      artboard: "Character",
      stateMachine: "Main",
      assets: RESOLVED.assets,
    });
    expect(empty.ok).toBe(true);
    expect(empty.issues.some((issue) => issue.code === "no_mappings")).toBe(true);
  });
});

describe("expression mapping resolution (neutral fallback + namespace)", () => {
  const manifest = parsed({
    mappings: {
      neutral: { input: "expr_neutral", value: true },
      joy: { input: "expr_joy", value: true },
      wink: { input: "expr_wink", value: true },
    },
  });

  it("matches exactly first", () => {
    expect(resolveExpressionMapping(manifest, "joy")).toMatchObject({
      key: "joy",
      exact: true,
      fallback: false,
      reason: "exact",
    });
  });

  it("resolves a plugin-namespaced key to the authored mapping", () => {
    expect(resolveExpressionMapping(manifest, "plugin:soulbits.desktop.ui:wink")).toMatchObject({
      key: "wink",
      mapping: { input: "expr_wink", value: true },
      exact: false,
      fallback: false,
      reason: "namespace",
    });
  });

  it("resolves a bare key to its namespaced mapping", () => {
    const namespaced = parsed({
      mappings: { "plugin:acme.game:smile": { input: "expr_smile", value: true } },
    });
    expect(resolveExpressionMapping(namespaced, "smile")).toMatchObject({
      key: "plugin:acme.game:smile",
      reason: "namespace",
    });
  });

  it("steps a compound key to its first known component", () => {
    expect(resolveExpressionMapping(manifest, "trust+joy")).toMatchObject({
      key: "joy",
      fallback: true,
      reason: "compound",
    });
  });

  it("steps a missing key to neutral (decision #4)", () => {
    expect(resolveExpressionMapping(manifest, "excited")).toMatchObject({
      key: "neutral",
      fallback: true,
      reason: "neutral",
    });
  });

  it("uses the manifest defaultState when there is no neutral mapping", () => {
    const calm = parsed({
      defaultState: "calm",
      mappings: { calm: { input: "expr_calm", value: true } },
    });
    expect(resolveExpressionMapping(calm, "excited")).toMatchObject({
      key: "calm",
      fallback: true,
      reason: "default",
    });

    const noNeutral = parsed({
      defaultState: "calm",
      mappings: { other: { input: "other", value: true } },
    });
    expect(resolveExpressionMapping(noNeutral, "excited")).toMatchObject({
      key: null,
      mapping: null,
      reason: "none",
    });
  });

  it("returns no mapping when nothing can be resolved", () => {
    const empty = parsed({ mappings: { other: { input: "other", value: true } } });
    const resolved = resolveExpressionMapping(empty, "excited");
    expect(resolved.mapping).toBeNull();
    expect(resolved.reason).toBe("none");
  });

  it("treats an empty request as the default state", () => {
    expect(resolveExpressionMapping(manifest, "  ").key).toBe("neutral");
  });
});

describe("stance mapping resolution", () => {
  const manifest = parsed({
    stances: {
      bow: { input: "is_bowing", value: true },
      wave: { input: "is_waving", value: true },
      "plugin:acme.game:smile": { input: "is_smiling", value: true },
    },
  });

  it("matches exact, namespaced and author-namespaced stances", () => {
    expect(resolveStanceMapping(manifest, "bow")).toMatchObject({
      key: "bow",
      reason: "exact",
      exact: true,
    });
    expect(resolveStanceMapping(manifest, "plugin:acme.game:wave")).toMatchObject({
      key: "wave",
      reason: "namespace",
      exact: false,
    });
    expect(resolveStanceMapping(manifest, "smile")).toMatchObject({
      key: "plugin:acme.game:smile",
      reason: "namespace",
    });
  });

  it("clears unknown and absent stances (no neutral stance)", () => {
    expect(resolveStanceMapping(manifest, "sprawl").mapping).toBeNull();
    expect(resolveStanceMapping(manifest, null).mapping).toBeNull();
    expect(resolveStanceMapping(manifest, "").reason).toBe("none");
  });
});

describe("manifest views grammar (0.2.0)", () => {
  it("defaults to body/face when a manifest declares no views (0.1.3 compatibility)", () => {
    const manifest = parsed(AUTHORED);
    expect(manifest.views).toEqual({
      body: { center: [0.5, 0.5], scale: 1 },
      face: { center: [0.5, 0.22], scale: 2 },
    });
    // No new issues appear for a manifest without `views`.
    expect(manifest.issues).toEqual([]);
    expect(validateRiveManifest(RESOLVED).ok).toBe(true);
  });

  it("parses declared views (including extra named presets) and preserves unknown fields", () => {
    const manifest = parsed({
      ...AUTHORED,
      views: {
        body: { center: [0.5, 0.5], scale: 1.0 },
        face: { center: [0.5, 0.17], scale: 2.4 },
        bust: { center: [0.5, 0.3], scale: 1.8 },
      },
      "x-extra": { kept: true },
    });
    expect(manifest.views.face).toEqual({ center: [0.5, 0.17], scale: 2.4 });
    expect(manifest.views.bust).toEqual({ center: [0.5, 0.3], scale: 1.8 });
    expect(manifest.issues).toEqual([]);
    expect((manifest.raw as Record<string, unknown>)["x-extra"]).toEqual({ kept: true });
  });

  it("derives the face preset from anchors when views.face is absent", () => {
    const manifest = parsed({
      ...AUTHORED,
      anchors: { face: [0.42, 0.19] },
    });
    expect(manifest.views.face).toEqual({ center: [0.42, 0.19], scale: 2 });
    expect(manifest.views.body).toEqual({ center: [0.5, 0.5], scale: 1 });

    const head = parsed({
      ...AUTHORED,
      anchors: { head: { x: 0.4, y: 0.16, scale: 2.8 } },
    });
    expect(head.views.face).toEqual({ center: [0.4, 0.16], scale: 2.8 });
  });

  it("reports malformed views entries as warnings and keeps the defaults", () => {
    const validation = validateRiveManifest({
      ...RESOLVED,
      manifest: { ...AUTHORED, views: { face: { center: [0.5, 0.5], scale: "big" } } },
    });
    expect(validation.ok).toBe(true);
    const viewIssue = validation.issues.find((issue) => issue.code === "malformed_view");
    expect(viewIssue?.severity).toBe("warning");
    expect(viewIssue?.path).toBe("views.face");
    expect(validation.manifest.views.face).toEqual({ center: [0.5, 0.22], scale: 2 });

    const notObject = parsed({ ...AUTHORED, views: "nope" });
    expect(notObject.issues.some((issue) => issue.code === "malformed_view")).toBe(true);
    expect(notObject.views.body).toEqual({ center: [0.5, 0.5], scale: 1 });
  });
});
