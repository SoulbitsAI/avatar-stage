import { describe, expect, it } from "vitest";

import {
  fitsBodyArmature,
  parseArmatureSignature,
  parseVrmAppearance,
  parseVrmManifest,
  vrmAppearanceRefusal,
} from "../../../src/adapters/vrm/manifest.js";
import {
  ARMATURE,
  bodyDocument,
  bodyLook,
  garmentLook,
  lookDocument,
  modelAsset,
  resolvedLook,
} from "./fakes.js";

describe("parseVrmManifest", () => {
  it("parses a resolved look: model source, outfit states and default state", () => {
    const look = resolvedLook({
      id: "look-1",
      manifest: {
        outfit_states: {
          default: { show: ["Body"], hide: ["BodyAlt"] },
          alt: { show: ["BodyAlt"], hide: ["Body"] },
        },
      },
      assets: [modelAsset("m-1", "/api/avatar/assets/m-1")],
    });
    const manifest = parseVrmManifest(look);
    expect(manifest.libraryItemId).toBe("look-1");
    expect(manifest.variant).toBe("vrm");
    expect(manifest.source).toEqual({
      url: "/api/avatar/assets/m-1",
      mime: "model/gltf-binary",
      reference: null,
      format: "vrm",
    });
    expect(manifest.outfitStates.get("default")).toEqual({ show: ["Body"], hide: ["BodyAlt"] });
    expect(manifest.outfitStates.get("alt")).toEqual({ show: ["BodyAlt"], hide: ["Body"] });
    expect(manifest.defaultState).toBe("default");
    expect(manifest.issues).toEqual([]);
  });

  it("accepts the authored manifest as a JSON string and an AppearanceManifest wrapper", () => {
    const manifest = parseVrmManifest({
      id: "binding-1",
      variant: "vrm",
      library_item_id: "look-2",
      manifest: JSON.stringify({
        outfit_states: { plain: { show: ["Body"], hide: [] } },
      }),
      assets: [modelAsset("m-2", "/api/avatar/assets/m-2")],
    });
    expect(manifest.id).toBe("binding-1");
    expect(manifest.libraryItemId).toBe("look-2");
    expect(manifest.outfitStates.get("plain")).toEqual({ show: ["Body"], hide: [] });
    // No "default" key: no default state (the first declared state is not used).
    expect(manifest.defaultState).toBeNull();
  });

  it("default state is the default key when declared; defaultState/default_state are ignored", () => {
    const withDefault = parseVrmManifest({
      variant: "vrm",
      manifest: {
        outfit_states: {
          a: { show: [], hide: [] },
          default: { show: ["Body"], hide: [] },
        },
      },
    });
    expect(withDefault.defaultState).toBe("default");
    const authored = parseVrmManifest({
      variant: "vrm",
      manifest: {
        outfit_states: { a: { show: [], hide: [] }, b: { show: [], hide: [] } },
        defaultState: "b",
        default_state: "a",
      },
    });
    expect(authored.defaultState).toBeNull();
    const none = parseVrmManifest({ variant: "vrm", manifest: {} });
    expect(none.defaultState).toBeNull();
    expect(none.outfitStates.size).toBe(0);
  });

  it("resolves the model asset by kind, extension or a lone non-preview asset", () => {
    const byKind = parseVrmManifest({
      variant: "vrm",
      manifest: {},
      assets: [
        { id: "p", kind: "poster", url: "/api/avatar/assets/p" },
        { id: "m", kind: "model", url: "/api/avatar/assets/m" },
      ],
    });
    expect(byKind.source?.url).toBe("/api/avatar/assets/m");
    expect(byKind.source?.format).toBe("vrm");

    const byExtension = parseVrmManifest({
      variant: "vrm",
      manifest: {},
      assets: [{ id: "m", kind: "other", url: "/api/avatar/assets/m.glb" }],
    });
    expect(byExtension.source?.url).toBe("/api/avatar/assets/m.glb");
    expect(byExtension.source?.format).toBe("glb");

    const lone = parseVrmManifest({
      variant: "vrm",
      manifest: {},
      assets: [{ id: "m", kind: "other", url: "/api/avatar/assets/m" }],
    });
    expect(lone.source?.url).toBe("/api/avatar/assets/m");

    const authoredRef = parseVrmManifest({
      variant: "vrm",
      manifest: { source: "m-1" },
      assets: [modelAsset("m-1", "/api/avatar/assets/m-1")],
    });
    expect(authoredRef.source?.url).toBe("/api/avatar/assets/m-1");
    expect(authoredRef.source?.reference).toBe("m-1");

    const missing = parseVrmManifest({
      variant: "vrm",
      manifest: {},
      assets: [{ id: "p", kind: "poster", url: "/api/avatar/assets/p" }],
    });
    expect(missing.source).toBeNull();
    expect(missing.issues.some((issue) => issue.code === "missing_source")).toBe(true);
  });

  it("parses the garment declaration: armature, attach and hides", () => {
    const manifest = parseVrmManifest(
      garmentLook({
        id: "garment-top",
        manifest: {
          armature: ARMATURE,
          attach: "skinned",
          hides: ["body_cover_mune", "bra_cover_top"],
        },
      }),
      { formatHint: "glb" },
    );
    expect(manifest.armature).toEqual(ARMATURE);
    expect(manifest.attach).toBe("skinned");
    expect(manifest.hides).toEqual(["body_cover_mune", "bra_cover_top"]);
    expect(manifest.source?.format).toBe("glb");
    expect(manifest.issues).toEqual([]);
  });

  it("reports malformed entries as issues instead of throwing", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      manifest: {
        outfit_states: {
          bad: "nope",
          plain: { show: "Body", hide: ["Body", 3] },
        },
        armature: { bones: [] },
        hides: "body_cover_top",
        attach: 4,
      },
      assets: [modelAsset("m", "/api/avatar/assets/m")],
    });
    const codes = manifest.issues.map((issue) => issue.code);
    expect(codes).toContain("malformed_outfit_state");
    expect(codes).toContain("malformed_armature");
    expect(codes).toContain("malformed_hides");
    expect(codes).toContain("malformed_attach");
    expect(manifest.outfitStates.get("plain")).toEqual({ show: [], hide: ["Body"] });
    expect(manifest.armature).toBeNull();
    expect(manifest.hides).toEqual([]);
    expect(manifest.attach).toBeNull();
  });

  it("tolerates a non-object input", () => {
    const manifest = parseVrmManifest(42);
    expect(manifest.issues.some((issue) => issue.code === "not_an_object")).toBe(true);
    expect(manifest.source).toBeNull();
  });
});

describe("armature helpers", () => {
  it("parses an armature signature and rejects malformed ones", () => {
    expect(parseArmatureSignature(ARMATURE)).toEqual(ARMATURE);
    expect(parseArmatureSignature({ bones: ["Hips"] })).toEqual({ bones: ["Hips"] });
    expect(parseArmatureSignature({ bones: [] })).toBeNull();
    expect(parseArmatureSignature({ bones: ["Hips", ""] })).toBeNull();
    expect(parseArmatureSignature({ bones: "Hips" })).toBeNull();
    expect(parseArmatureSignature(null)).toBeNull();
  });

  it("reads fits_body.armature when a host carries it", () => {
    expect(fitsBodyArmature({ fits_body: { look_id: "body", armature: ARMATURE } })).toEqual(
      ARMATURE,
    );
    expect(fitsBodyArmature({ fits_body: { look_id: "body" } })).toBeNull();
    expect(fitsBodyArmature({})).toBeNull();
  });
});

describe("parseVrmAppearance", () => {
  it("parses a form R document", () => {
    const parsed = parseVrmAppearance(
      lookDocument({ look: resolvedLook({ id: "look-r", manifest: {} }), stance: "seated" }),
    );
    expect(parsed?.form).toBe("r");
    expect(parsed?.stance).toBe("seated");
    expect(parsed?.state).toBeNull();
    expect(parsed?.look?.libraryItemId).toBe("look-r");
    expect(parsed?.body).toBeNull();
    expect(parsed?.garments).toEqual([]);
  });

  it("parses a form S document with its state", () => {
    const parsed = parseVrmAppearance(
      lookDocument({
        look: resolvedLook({
          id: "look-s",
          manifest: { outfit_states: { plain: { show: ["Body"], hide: [] } } },
        }),
        state: "plain",
      }),
    );
    expect(parsed?.form).toBe("s");
    expect(parsed?.state).toBe("plain");
    expect(parsed?.look?.outfitStates.has("plain")).toBe(true);
  });

  it("parses a form B document with its body and garments in order", () => {
    const parsed = parseVrmAppearance(
      bodyDocument({
        body: bodyLook(),
        garments: [garmentLook({ id: "garment-top" }), garmentLook({ id: "garment-bottom" })],
      }),
    );
    expect(parsed?.form).toBe("b");
    expect(parsed?.look).toBeNull();
    expect(parsed?.body?.libraryItemId).toBe("body-1");
    expect(parsed?.garments.map((garment) => garment.libraryItemId)).toEqual([
      "garment-top",
      "garment-bottom",
    ]);
    expect(parsed?.garments[0]?.source?.format).toBe("glb");
  });

  it("parses garments_off and the appearance id in form B", () => {
    const parsed = parseVrmAppearance(
      bodyDocument({
        appearanceId: "appearance-7",
        body: bodyLook(),
        garments: [garmentLook({ id: "garment-top" })],
        garmentsOff: [garmentLook({ id: "garment-bottom" })],
      }),
    );
    expect(parsed?.appearanceId).toBe("appearance-7");
    expect(parsed?.garments.map((garment) => garment.libraryItemId)).toEqual(["garment-top"]);
    expect(parsed?.garmentsOff.map((garment) => garment.libraryItemId)).toEqual([
      "garment-bottom",
    ]);
    expect(parsed?.garmentsOff[0]?.source?.format).toBe("glb");
  });

  it("parses a legacy single look (form R, or form S when it carries a state)", () => {
    const look = resolvedLook({ id: "look-legacy", manifest: {} });
    const r = parseVrmAppearance(look);
    expect(r?.form).toBe("r");
    expect(r?.look?.libraryItemId).toBe("look-legacy");
    const s = parseVrmAppearance({ ...look, state: "plain" });
    expect(s?.form).toBe("s");
    expect(s?.state).toBe("plain");
  });

  it("refuses a document whose look is another variant", () => {
    const riveDocument = lookDocument({
      look: resolvedLook({ id: "look-rive", variant: "rive", manifest: {} }),
    });
    expect(vrmAppearanceRefusal(riveDocument)).toContain("rive");
    expect(parseVrmAppearance(riveDocument)).toBeNull();
    expect(vrmAppearanceRefusal({ variant: "sheet", manifest: {} })).toContain("sheet");
    expect(vrmAppearanceRefusal(resolvedLook({ id: "look-vrm", variant: "vrm" }))).toBeNull();
  });
});

describe("manifest.render (0.7.0)", () => {
  it("is null when absent or null", () => {
    expect(parseVrmManifest({ manifest: {} }).render).toBeNull();
    expect(parseVrmManifest({ manifest: { render: null } }).render).toBeNull();
  });

  it("parses a valid render object (and a JSON string) with no issues", () => {
    const assets = [modelAsset("m", "/api/avatar/assets/m")];
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets,
      manifest: {
        render: {
          style: "toon",
          outline: { width: 0.4, color: "#AABBCC" },
          shading: { softness: 0.2, depth: 0.7, tint: "#112233", rim: 0.5 },
          light: { direction: "left", color: "#FFEEDD", strength: 1.2, ambient: 0.8 },
          tone: { exposure: 1.1, mode: "agx" },
          unknown: true,
        },
      },
    });
    expect(manifest.render).toEqual({
      style: "toon",
      outline: { width: 0.4, color: "#aabbcc" },
      shading: { softness: 0.2, depth: 0.7, tint: "#112233", rim: 0.5 },
      light: { direction: "left", color: "#ffeedd", strength: 1.2, ambient: 0.8 },
      tone: { exposure: 1.1, mode: "agx" },
    });
    expect(manifest.issues).toEqual([]);

    const fromString = parseVrmManifest({
      variant: "vrm",
      assets,
      manifest: JSON.stringify({ render: { style: "toon" } }),
    });
    expect(fromString.render).toEqual({ style: "toon" });
    expect(fromString.issues).toEqual([]);
  });

  it("drops invalid fields with malformed_render issues and keeps the rest", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets: [modelAsset("m", "/api/avatar/assets/m")],
      manifest: {
        render: {
          style: "toon",
          outline: { width: 3, color: "purple" },
          light: { direction: "up" },
        },
      },
    });
    expect(manifest.render).toEqual({ style: "toon" });
    const renderIssues = manifest.issues.filter((issue) => issue.code === "malformed_render");
    expect(renderIssues.map((issue) => issue.path)).toEqual([
      "render.outline.width",
      "render.outline.color",
      "render.light.direction",
    ]);
    expect(renderIssues.every((issue) => issue.severity === "warning")).toBe(true);
  });

  it("warns malformed_render for a non-object render", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets: [modelAsset("m", "/api/avatar/assets/m")],
      manifest: { render: "toon" },
    });
    expect(manifest.render).toBeNull();
    expect(manifest.issues).toEqual([
      expect.objectContaining({
        code: "malformed_render",
        path: "render",
        severity: "warning",
      }),
    ]);
  });
});
