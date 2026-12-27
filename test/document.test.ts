import { describe, expect, it } from "vitest";

import {
  canRenderDocument,
  documentForm,
  documentLook,
  documentLookId,
  documentRenderRefusal,
  isAppearanceDocument,
  isResolvedLook,
  parseAppearanceDocument,
  type AppearanceDocument,
} from "../src/document.js";
import { createInitialState, reduce, type AvatarStageState } from "../src/reducer.js";
import type { CharacterExpressionPayload, StageEvent } from "../src/events.js";
import { parseRiveManifest } from "../src/adapters/rive/manifest.js";
import { parseSheetManifest } from "../src/adapters/sheet/manifest.js";
import { avatarStateSnapshot } from "./fixtures/engine-payloads.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";

const RIVE_LOOK = {
  library_item_id: "look-front",
  name: "Front",
  variant: "rive",
  manifest: {
    artboard: "Character",
    stateMachine: "Main",
    mappings: { neutral: { input: "expr_neutral", value: true } },
  },
  provenance: {},
  assets: [{ id: "riv-1", kind: "riv", url: "/api/avatar/assets/riv-1" }],
};

const VRM_LOOK = {
  library_item_id: "look-vrm",
  name: "VRM look",
  variant: "vrm",
  manifest: {
    outfit_states: {
      plain: { show: ["Body"], hide: ["BodyAlt"] },
      alt: { show: ["BodyAlt"], hide: ["Body"] },
    },
  },
  provenance: {},
  assets: [{ id: "m-1", kind: "model", url: "/api/avatar/assets/m-1" }],
};

const BODY_LOOK = {
  library_item_id: "body-1",
  name: "Body",
  variant: "vrm",
  manifest: { armature: { bones: ["Hips", "Spine"], height_m: 1.6, scale: 1 } },
  provenance: {},
  assets: [{ id: "b-1", kind: "model", url: "/api/avatar/assets/b-1" }],
};

const GARMENT_LOOK = {
  library_item_id: "garment-top",
  name: "Top",
  variant: "vrm",
  manifest: {
    armature: { bones: ["Hips", "Spine"], height_m: 1.6, scale: 1 },
    attach: "skinned",
    hides: ["body_cover_top"],
  },
  provenance: {},
  assets: [{ id: "g-1", kind: "model", flags: { garment: true }, url: "/api/avatar/assets/g-1" }],
};

function formR(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appearance_id: "app-1",
    set_id: "soulbits.draconia.default",
    outfit_id: "default",
    stance: "seated",
    nsfw: false,
    disabled: false,
    look: RIVE_LOOK,
    body: null,
    garments: [],
    state: null,
    ...overrides,
  };
}

function formS(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return formR({ look: VRM_LOOK, state: "plain", ...overrides });
}

function formB(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return formR({ look: null, body: BODY_LOOK, garments: [GARMENT_LOOK], state: null, ...overrides });
}

function parsed(value: Record<string, unknown>): AppearanceDocument {
  const doc = parseAppearanceDocument(value);
  if (!doc) throw new Error("expected a valid appearance document");
  return doc;
}

describe("document type guards", () => {
  it("accepts the three forms", () => {
    expect(isAppearanceDocument(formR())).toBe(true);
    expect(isAppearanceDocument(formS())).toBe(true);
    expect(isAppearanceDocument(formB())).toBe(true);
    expect(isAppearanceDocument(formB({ garments: [] }))).toBe(true);
  });

  it("reads garments_off and defaults it to an empty list", () => {
    const doc = parsed(formB({ garments: [], garments_off: [GARMENT_LOOK] }));
    expect(doc.garments).toEqual([]);
    expect(doc.garments_off).toEqual([GARMENT_LOOK]);
    expect(parsed(formB()).garments_off).toEqual([]);
    expect(parseAppearanceDocument(formB({ look: null, garments_off: [GARMENT_LOOK] }))).not.toBeNull();
  });

  it("rejects a malformed garments_off", () => {
    expect(parseAppearanceDocument(formB({ garments_off: "nope" }))).toBeNull();
    expect(parseAppearanceDocument(formB({ garments_off: [{ name: "no ids" }] }))).toBeNull();
  });

  it("accepts a JSON-string document and fills optional defaults", () => {
    const doc = parseAppearanceDocument(
      JSON.stringify({ appearance_id: "app-9", look: RIVE_LOOK }),
    );
    expect(doc).not.toBeNull();
    expect(doc?.appearance_id).toBe("app-9");
    expect(doc?.set_id).toBeNull();
    expect(doc?.outfit_id).toBeNull();
    expect(doc?.stance).toBe("");
    expect(doc?.nsfw).toBe(false);
    expect(doc?.disabled).toBe(false);
    expect(doc?.body).toBeNull();
    expect(doc?.garments).toEqual([]);
    expect(doc?.state).toBeNull();
  });

  it("rejects malformed documents", () => {
    expect(parseAppearanceDocument(null)).toBeNull();
    expect(parseAppearanceDocument("not json")).toBeNull();
    expect(parseAppearanceDocument([])).toBeNull();
    // Today's resolved look document has no appearance_id.
    expect(parseAppearanceDocument(RIVE_LOOK)).toBeNull();
    // No look and no body.
    expect(parseAppearanceDocument(formR({ look: null, body: null }))).toBeNull();
    // appearance_id missing/empty.
    expect(parseAppearanceDocument(formR({ appearance_id: "" }))).toBeNull();
    expect(parseAppearanceDocument(formR({ appearance_id: 7 }))).toBeNull();
    // A malformed look/body/garment.
    expect(parseAppearanceDocument(formR({ look: { variant: "rive" } }))).toBeNull();
    expect(parseAppearanceDocument(formB({ body: { library_item_id: "b" } }))).toBeNull();
    expect(parseAppearanceDocument(formB({ garments: [{ name: "no ids" }] }))).toBeNull();
    expect(parseAppearanceDocument(formB({ garments: "nope" }))).toBeNull();
    // A non-string state.
    expect(parseAppearanceDocument(formS({ state: 3 }))).toBeNull();
  });

  it("isResolvedLook requires library_item_id and variant, tolerates extra fields", () => {
    expect(isResolvedLook(RIVE_LOOK)).toBe(true);
    expect(isResolvedLook({ ...RIVE_LOOK, future_field: { a: 1 } })).toBe(true);
    expect(isResolvedLook({ variant: "rive" })).toBe(false);
    expect(isResolvedLook({ library_item_id: "x" })).toBe(false);
    expect(isResolvedLook({ ...RIVE_LOOK, assets: "nope" })).toBe(false);
    expect(isResolvedLook(null)).toBe(false);
  });
});

describe("document form and look helpers", () => {
  it("names the form from look and state", () => {
    expect(documentForm(parsed(formR()))).toBe("r");
    expect(documentForm(parsed(formS()))).toBe("s");
    expect(documentForm(parsed(formB()))).toBe("b");
    expect(documentForm(parsed(formS({ state: null })))).toBe("r");
  });

  it("returns the mounted look and its library item id", () => {
    const r = parsed(formR());
    expect(documentLook(r)?.library_item_id).toBe("look-front");
    expect(documentLookId(r)).toBe("look-front");
    const b = parsed(formB());
    expect(documentLook(b)?.library_item_id).toBe("body-1");
    expect(documentLookId(b)).toBe("body-1");
  });

  it("refuses a form B document on adapters that cannot render it", () => {
    const b = parsed(formB());
    expect(documentRenderRefusal(b, "vrm")).toBeNull();
    expect(canRenderDocument(b, "vrm")).toBe(true);
    expect(canRenderDocument(b, "rive")).toBe(false);
    expect(canRenderDocument(b, "sheet")).toBe(false);
    expect(documentRenderRefusal(b, "rive")).toContain("form B");
    expect(documentRenderRefusal(b, "sheet")).toContain("form B");
  });

  it("matches the mounted look's variant for forms R and S", () => {
    const r = parsed(formR());
    expect(canRenderDocument(r, "rive")).toBe(true);
    expect(canRenderDocument(r, "vrm")).toBe(false);
    expect(canRenderDocument(r, "sheet")).toBe(false);
    const s = parsed(formS());
    expect(canRenderDocument(s, "vrm")).toBe(true);
    expect(canRenderDocument(s, "rive")).toBe(false);
    expect(documentRenderRefusal(s, "rive")).toContain("vrm");
  });

  it("Rive and sheet parse a form R document through its mounted look and find nothing in form B", () => {
    // The appearance document as fetched: the parsers read `look` (`manifest`,
    // `assets`, `library_item_id`) and keep `appearance_id` as the identity.
    const rive = parseRiveManifest(formR());
    expect(rive.id).toBe("app-1");
    expect(rive.libraryItemId).toBe("look-front");
    expect(rive.source?.url).toBe("/api/avatar/assets/riv-1");
    expect(rive.mappings.has("neutral")).toBe(true);
    expect(rive.issues.filter((issue) => issue.severity === "error")).toEqual([]);

    const sheetDoc = formR({
      look: {
        library_item_id: "sheet-1",
        name: "Sheet",
        variant: "sheet",
        manifest: {
          entries: { neutral: { sources: [{ asset_id: "s-1" }] } },
        },
        provenance: {},
        assets: [
          { id: "s-1", kind: "still", mime: "image/png", url: "/api/avatar/assets/s-1" },
        ],
      },
    });
    const sheet = parseSheetManifest(sheetDoc);
    expect(sheet.id).toBe("app-1");
    expect(sheet.libraryItemId).toBe("sheet-1");
    expect(sheet.entries.has("neutral")).toBe(true);
    expect(sheet.entries.get("neutral")?.sources[0]?.url).toBe("/api/avatar/assets/s-1");

    // A form B document (look null, body set) is refused: no source, no entries.
    const riveB = parseRiveManifest(formB());
    expect(riveB.source).toBeNull();
    expect(riveB.issues.some((issue) => issue.code === "not_an_object")).toBe(true);
    const sheetB = parseSheetManifest(formB());
    expect(sheetB.entries.size).toBe(0);
    expect(sheetB.warnings.length).toBeGreaterThan(0);
  });
});

describe("stance re-seed against the reducer path", () => {
  function seeded(): AvatarStageState {
    return reduce(createInitialState({ entityId: ENTITY }), {
      type: "stage/snapshot",
      payload: avatarStateSnapshot,
      t: 1,
    });
  }

  function stanceEvent(stance: string): StageEvent {
    const payload: CharacterExpressionPayload = {
      entity_id: ENTITY,
      emotional_state: "calm",
      facial_expression: "neutral",
      expression_key: "neutral",
      stance_key: stance,
    };
    return { type: "AI_EXPRESSION_UPDATE", payload, t: 200 };
  }

  it("re-seeds the look from the document before the stance is dispatched", () => {
    const before = seeded();
    expect(before.appearance?.libraryItemId).toBe("0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6080");

    // The stance's document names another look: re-seed with it first.
    const document = formR({
      appearance_id: "app-1",
      stance: "seated",
      look: { ...RIVE_LOOK, library_item_id: "look-seated" },
    });
    const reseeded = reduce(before, {
      type: "APPEARANCE_UPDATE",
      payload: { ...document, entity_id: ENTITY } as never,
      t: 100,
    });
    expect(reseeded.appearance?.libraryItemId).toBe("look-seated");
    expect(reseeded.appearance?.bindingId).toBe("app-1");

    // Then the stance is dispatched onto the re-seeded state.
    const after = reduce(reseeded, stanceEvent("seated"));
    expect(after.stance).toBe("seated");
    expect(after.appearance?.libraryItemId).toBe("look-seated");
  });

  it("does not change the look when only the stance is dispatched", () => {
    const before = seeded();
    const after = reduce(before, stanceEvent("seated"));
    expect(after.stance).toBe("seated");
    expect(after.appearance?.libraryItemId).toBe("0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6080");
  });

  it("re-seeds a form B document from body.library_item_id", () => {
    const before = seeded();
    const document = formB({ appearance_id: "app-b", body: { ...BODY_LOOK, library_item_id: "body-9" } });
    const reseeded = reduce(before, {
      type: "APPEARANCE_UPDATE",
      payload: { ...document, entity_id: ENTITY } as never,
      t: 100,
    });
    expect(reseeded.appearance?.libraryItemId).toBe("body-9");
    expect(reseeded.appearance?.bindingId).toBe("app-b");
  });

  it("keeps the legacy APPEARANCE_UPDATE shape unchanged", () => {
    const before = seeded();
    const next = reduce(before, {
      type: "APPEARANCE_UPDATE",
      payload: {
        entity_id: ENTITY,
        appearance_id: "design-1",
        binding_id: "binding-1",
        reason: "reveal",
      },
      t: 50,
    });
    expect(next.appearance?.libraryItemId).toBe("design-1");
    expect(next.appearance?.bindingId).toBe("binding-1");
    expect(next.appearance?.reason).toBe("reveal");
  });
});
