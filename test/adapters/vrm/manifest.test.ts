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

describe("manifest face grammar (0.11.0, 7-4a)", () => {
  const assets = [modelAsset("m", "/api/avatar/assets/m")];

  it("is empty when the manifest has no expressions, visemes or blink", () => {
    const manifest = parseVrmManifest({ variant: "vrm", assets, manifest: {} });
    expect(manifest.expressions.size).toBe(0);
    expect(manifest.visemes.size).toBe(0);
    expect(manifest.blink).toBeNull();
    expect(manifest.issues).toEqual([]);
  });

  it("parses expressions, visemes and blink with typed defaults", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets,
      manifest: {
        expressions: {
          joy: {
            preset: "happy",
            morphs: { "Eye Happy": 1, "Eyebrow Smug": 0.3 },
            mouth: { "Mouth Happy (Broad)": 0.8 },
            blink: "none",
            head: { pitch: -4, yaw: 0, roll: 6 },
            gaze: "user",
            scaleWithIntensity: false,
          },
          neutral: { morphs: { "Eye Default": 1 } },
        },
        visemes: {
          aa: { morphs: { "Mouth Big A": 1 } },
          I: { preset: "ih" },
        },
        blink: { morphs: { "Eye Closed": 1 }, interval: [2, 6], duration: 220 },
      },
    });
    expect(manifest.issues).toEqual([]);
    expect(manifest.expressions.get("joy")).toEqual({
      preset: "happy",
      morphs: { "Eye Happy": 1, "Eyebrow Smug": 0.3 },
      mouth: { "Mouth Happy (Broad)": 0.8 },
      blink: "none",
      head: { pitch: -4, yaw: 0, roll: 6 },
      gaze: "user",
      scaleWithIntensity: false,
      composed: true,
    });
    expect(manifest.expressions.get("neutral")).toEqual({
      preset: null,
      morphs: { "Eye Default": 1 },
      mouth: {},
      blink: "additive",
      head: null,
      gaze: null,
      scaleWithIntensity: true,
      composed: true,
    });
    expect(manifest.visemes.get("aa")).toEqual({
      preset: null,
      morphs: { "Mouth Big A": 1 },
    });
    expect(manifest.visemes.get("I")).toEqual({ preset: "ih", morphs: {} });
    expect(manifest.blink).toEqual({
      morphs: { "Eye Closed": 1 },
      interval: [2, 6],
      duration: 220,
    });
  });

  it("reports unknown fields as warnings and wrong types as issues while keeping valid parts", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets,
      manifest: {
        expressions: {
          joy: {
            morphs: { "Eye Happy": 1, "Bad Weight": "1", "Negative": -1 },
            mouth: "nope",
            blink: "sometimes",
            head: { pitch: "up", yaw: 2, extra: true },
            scaleWithIntensity: "yes",
            mystery: 1,
          },
          broken: "nope",
        },
        visemes: {
          aa: { morphs: { "Mouth Big A": 1 }, preset: 7, unknown: true },
          bad: [],
        },
        blink: { morphs: { "Eye Closed": "one" }, interval: [5, 2], duration: -1, extra: 0 },
      },
    });
    const codes = manifest.issues.map((issue) => issue.code);
    expect(codes).toContain("unknown_field");
    expect(codes).toContain("malformed_expressions");
    expect(codes).toContain("malformed_visemes");
    expect(codes).toContain("malformed_blink");
    expect(manifest.issues.every((issue) => issue.severity === "warning")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.joy.mystery")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.joy.head.extra")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.joy.head.pitch")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "visemes.aa.unknown")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "blink.extra")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.joy.morphs.Bad Weight")).toBe(true);

    expect(manifest.expressions.get("joy")).toMatchObject({
      preset: null,
      morphs: { "Eye Happy": 1 },
      mouth: {},
      blink: "additive",
      head: { yaw: 2 },
      gaze: null,
      scaleWithIntensity: true,
      composed: true,
    });
    expect(manifest.expressions.has("broken")).toBe(false);
    expect(manifest.visemes.get("aa")).toEqual({ preset: null, morphs: { "Mouth Big A": 1 } });
    expect(manifest.visemes.has("bad")).toBe(false);
    expect(manifest.blink).toEqual({ morphs: {}, interval: null, duration: null });
  });

  it("parses graded expressions with defaults and no issues (0.12.0)", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets,
      manifest: {
        expressions: {
          joy: {
            grades: [
              {
                at: 0,
                morphs: { "Eye Smiling": 1 },
                mouth: { "Mouth Happy (Slight)": 1 },
              },
              {
                at: 0.45,
                preset: "relaxed",
                morphs: { "Eye Happy": 1 },
                mouth: { "Mouth Happy (Moderate)": 1 },
              },
              {
                at: 0.75,
                morphs: { "Eye Happy, Closed": 1, "Eyebrow Smug": 0.5 },
                mouth: { "Mouth Happy (Broad)": 1 },
                closesEyes: true,
                eyesOpen: { "Eye Happy": 1 },
                closedEyesMaxSeconds: 3,
                closedEyesWhile: "always",
              },
            ],
          },
        },
      },
    });
    expect(manifest.issues).toEqual([]);
    const joy = manifest.expressions.get("joy");
    expect(joy).toMatchObject({
      preset: null,
      morphs: {},
      mouth: {},
      blink: "additive",
      head: null,
      gaze: null,
      scaleWithIntensity: false,
      composed: true,
    });
    expect(joy?.grades).toEqual([
      {
        at: 0,
        preset: null,
        morphs: { "Eye Smiling": 1 },
        mouth: { "Mouth Happy (Slight)": 1 },
        closesEyes: false,
        eyesOpen: null,
        closedEyesMaxSeconds: 5,
        closedEyesWhile: "speaking",
      },
      {
        at: 0.45,
        preset: "relaxed",
        morphs: { "Eye Happy": 1 },
        mouth: { "Mouth Happy (Moderate)": 1 },
        closesEyes: false,
        eyesOpen: null,
        closedEyesMaxSeconds: 5,
        closedEyesWhile: "speaking",
      },
      {
        at: 0.75,
        preset: null,
        morphs: { "Eye Happy, Closed": 1, "Eyebrow Smug": 0.5 },
        mouth: { "Mouth Happy (Broad)": 1 },
        closesEyes: true,
        eyesOpen: { "Eye Happy": 1 },
        closedEyesMaxSeconds: 3,
        closedEyesWhile: "always",
      },
    ]);
  });

  it("reports grade issues and enforces single-form/grades exclusivity (0.12.0)", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets,
      manifest: {
        expressions: {
          bad: {
            grades: [
              {
                at: 0.2,
                closesEyes: "yes",
                eyesOpen: "nope",
                closedEyesMaxSeconds: -1,
                closedEyesWhile: "never",
                extra: 1,
              },
              { at: 0.2 },
              "not an object",
              { at: 1.5 },
            ],
          },
          missingAt: { grades: [{ morphs: {} }] },
          notArray: { grades: "nope" },
          empty: { grades: [] },
          tooMany: {
            grades: [
              { at: 0 },
              { at: 0.2 },
              { at: 0.4 },
              { at: 0.6 },
              { at: 0.8 },
            ],
          },
          both: {
            morphs: { "Eye Happy": 1 },
            mouth: { "Mouth Happy (Broad)": 1 },
            preset: "happy",
            grades: [{ at: 0, morphs: { "Eye Smiling": 1 } }],
          },
        },
      },
    });
    expect(manifest.issues.every((issue) => issue.severity === "warning")).toBe(true);
    expect(manifest.issues.every((issue) => issue.code === "malformed_expressions" || issue.code === "unknown_field")).toBe(true);
    expect(manifest.issues.map((issue) => issue.code)).toContain("unknown_field");
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[0].extra")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[0].closesEyes")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[0].eyesOpen")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[0].closedEyesMaxSeconds")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[0].closedEyesWhile")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[2]")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[3].at")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.bad.grades[0].at")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.missingAt.grades[0].at")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.notArray.grades")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.empty.grades")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.tooMany.grades")).toBe(true);
    expect(manifest.issues.some((issue) => issue.path === "expressions.both")).toBe(true);

    const bad = manifest.expressions.get("bad");
    expect(bad?.grades).toHaveLength(2);
    expect(bad?.grades?.[0]).toMatchObject({
      at: 0.2,
      closesEyes: false,
      eyesOpen: null,
      closedEyesMaxSeconds: 5,
      closedEyesWhile: "speaking",
    });
    expect(manifest.expressions.get("missingAt")?.grades).toEqual([]);
    expect(manifest.expressions.get("notArray")?.grades).toEqual([]);
    expect(manifest.expressions.get("empty")?.grades).toEqual([]);
    expect(manifest.expressions.get("tooMany")?.grades).toHaveLength(5);

    const both = manifest.expressions.get("both");
    expect(both).toMatchObject({
      preset: null,
      morphs: {},
      mouth: {},
      scaleWithIntensity: false,
    });
    expect(both?.grades).toEqual([
      {
        at: 0,
        preset: null,
        morphs: { "Eye Smiling": 1 },
        mouth: {},
        closesEyes: false,
        eyesOpen: null,
        closedEyesMaxSeconds: 5,
        closedEyesWhile: "speaking",
      },
    ]);
  });

  it("treats malformed top-level blocks as warnings", () => {
    const manifest = parseVrmManifest({
      variant: "vrm",
      assets,
      manifest: { expressions: [], visemes: "aa", blink: 1 },
    });
    expect(manifest.expressions.size).toBe(0);
    expect(manifest.visemes.size).toBe(0);
    expect(manifest.blink).toBeNull();
    expect(manifest.issues.map((issue) => issue.code)).toEqual([
      "malformed_expressions",
      "malformed_visemes",
      "malformed_blink",
    ]);
  });
});
