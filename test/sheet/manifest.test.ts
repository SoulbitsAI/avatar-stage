import { describe, expect, it } from "vitest";

import {
  NEUTRAL_KEY,
  orderSheetSources,
  parseSheetManifest,
  preferredSource,
  resolveEntryKey,
  sheetEntryKind,
  sheetEntryKeys,
  type SheetManifest,
  type SheetSource,
} from "../../src/adapters/sheet/manifest.js";

const authored = {
  id: "binding-1",
  variant: "sheet",
  background_token: "studio",
  "x-author-field": { keep: true },
  entries: {
    neutral: {
      poster: "/poster-neutral.webp",
      sources: [{ url: "/neutral.mp4", mime: "video/mp4", kind: "clip" }],
    },
    joy: {
      poster: "/poster-joy.webp",
      sources: [
        { url: "/joy.webm", mime: "video/webm", kind: "clip" },
        { url: "/joy.mp4", mime: "video/mp4", kind: "clip" },
      ],
      "x-entry-field": 7,
    },
    calm: {
      poster: "/calm.webp",
      sources: [{ url: "/calm.webp", mime: "image/webp", kind: "still" }],
    },
  },
};

function manifestOf(source: unknown): SheetManifest {
  return parseSheetManifest(source);
}

describe("sheet manifest parsing", () => {
  it("parses the authored shape and tolerates unknown fields", () => {
    const manifest = manifestOf(authored);
    expect(manifest.backgroundToken).toBe("studio");
    expect(manifest.id).toBe("binding-1");
    expect(sheetEntryKeys(manifest)).toEqual(["neutral", "joy", "calm"]);
    expect(manifest.warnings).toEqual([]);
    expect(manifest.raw).toBe(authored);
    expect(sheetEntryKind(manifest.entries.get("joy")!)).toBe("clip");
    expect(sheetEntryKind(manifest.entries.get("calm")!)).toBe("still");
  });

  it("orders clip sources MP4-first / WebM-last", () => {
    const joy = manifestOf(authored).entries.get("joy")!;
    expect(joy.sources.map((source) => source.url)).toEqual(["/joy.mp4", "/joy.webm"]);
    expect(preferredSource(joy)?.url).toBe("/joy.mp4");
  });

  it("keeps still order untouched and derives kinds from mime", () => {
    const still = manifestOf({
      entries: {
        a: {
          sources: [
            { url: "/a-2.webp", mime: "image/webp" },
            { url: "/a-1.png", mime: "image/png" },
          ],
        },
      },
    }).entries.get("a")!;
    expect(still.kind).toBe("still");
    expect(still.poster).toBe("/a-2.webp");
    expect(still.sources.map((source) => source.url)).toEqual(["/a-2.webp", "/a-1.png"]);
  });

  it("accepts array-shaped entries and string source shorthands", () => {
    const manifest = manifestOf({
      entries: [
        { key: "neutral", poster: "/n.webp", sources: ["/n.mp4"] },
        { key: "", sources: ["/bad.mp4"] },
        "not-an-entry",
      ],
    });
    expect(sheetEntryKeys(manifest)).toEqual(["neutral"]);
    expect(manifest.entries.get("neutral")?.sources[0]?.kind).toBe("clip");
    expect(manifest.warnings.length).toBeGreaterThan(0);
  });

  it("reads the engine-resolved document, substituting asset ids with URLs", () => {
    const resolved = {
      id: "binding-1",
      library_item_id: "item-1",
      variant: "sheet",
      manifest: {
        background_token: "baked",
        entries: {
          neutral: {
            poster: "asset-poster",
            sources: [{ url: "asset-mp4", kind: "clip" }],
          },
          joy: {
            poster: "asset-joy-poster",
            sources: [
              { url: "sha-joy-webm", kind: "clip" },
              { url: "sha-joy-mp4", kind: "clip", stacked: false },
            ],
          },
        },
      },
      assets: [
        {
          id: "asset-poster",
          url: "/api/avatar/assets/uuid-poster",
          poster_url: "/api/avatar/assets/uuid-poster/poster",
          mime: "image/webp",
          kind: "poster",
          flags: {},
        },
        {
          id: "asset-mp4",
          url: "/api/avatar/assets/uuid-neutral",
          poster_url: "/api/avatar/assets/uuid-neutral/poster",
          mime: "video/mp4",
          kind: "clip",
          flags: { stacked: false },
        },
        {
          id: "asset-joy-poster",
          url: "/api/avatar/assets/uuid-joy-poster",
          poster_url: "/api/avatar/assets/uuid-joy-poster/poster",
          mime: "image/webp",
          kind: "poster",
          flags: {},
        },
        {
          content_sha256: "sha-joy-mp4",
          url: "/api/avatar/assets/uuid-joy-mp4",
          poster_url: "/api/avatar/assets/uuid-joy-mp4/poster",
          mime: "video/mp4",
          kind: "clip",
          flags: { stacked: true },
        },
        {
          content_sha256: "sha-joy-webm",
          url: "/api/avatar/assets/uuid-joy-webm",
          poster_url: "/api/avatar/assets/uuid-joy-webm/poster",
          mime: "video/webm",
          kind: "clip",
          flags: {},
        },
      ],
    };

    const manifest = manifestOf(resolved);
    expect(manifest.libraryItemId).toBe("item-1");
    expect(manifest.backgroundToken).toBe("baked");
    const neutral = manifest.entries.get("neutral")!;
    expect(neutral.poster).toBe("/api/avatar/assets/uuid-poster/poster");
    expect(neutral.sources[0]?.url).toBe("/api/avatar/assets/uuid-neutral");
    expect(neutral.sources[0]?.mime).toBe("video/mp4");

    const joy = manifest.entries.get("joy")!;
    expect(joy.sources.map((source) => source.url)).toEqual([
      "/api/avatar/assets/uuid-joy-mp4",
      "/api/avatar/assets/uuid-joy-webm",
    ]);
    expect(joy.sources[0]?.stacked).toBe(true);
    expect(joy.poster).toBe("/api/avatar/assets/uuid-joy-poster/poster");
  });

  it("derives a poster from a referenced asset when the entry omits one", () => {
    const manifest = manifestOf({
      manifest: {
        entries: {
          neutral: { sources: [{ url: "asset-clip", kind: "clip" }] },
        },
      },
      assets: [
        {
          id: "asset-clip",
          url: "/api/avatar/assets/uuid-clip",
          poster_url: "/api/avatar/assets/uuid-clip/poster",
          mime: "video/mp4",
          kind: "clip",
          flags: {},
        },
      ],
    });
    expect(manifest.entries.get("neutral")?.poster).toBe(
      "/api/avatar/assets/uuid-clip/poster",
    );
  });

  it("accepts `manifest` as a JSON string (the .sba manifest_json form)", () => {
    const manifest = manifestOf({
      variant: "sheet",
      manifest: JSON.stringify(authored),
      assets: [],
    });
    expect(manifest.backgroundToken).toBe("studio");
    expect(manifest.entries.size).toBe(3);
  });

  it("infers kind from extension and defaults poster-less stills to their source", () => {
    const manifest = manifestOf({
      entries: {
        smile: { sources: [{ url: "/smile.png" }] },
        wave: { sources: [{ url: "/wave.mp4" }] },
      },
    });
    expect(manifest.entries.get("smile")?.kind).toBe("still");
    expect(manifest.entries.get("smile")?.poster).toBe("/smile.png");
    expect(manifest.entries.get("wave")?.kind).toBe("clip");
    expect(manifest.entries.get("wave")?.poster).toBeNull();
  });

  it("skips malformed entries with warnings instead of throwing", () => {
    const manifest = manifestOf({
      entries: {
        good: { poster: "/good.webp", sources: [{ url: "/good.mp4", mime: "video/mp4" }] },
        empty: {},
        junk: 42,
      },
    });
    expect(sheetEntryKeys(manifest)).toEqual(["good"]);
    expect(manifest.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"empty"'),
        expect.stringContaining('"junk"'),
      ]),
    );
  });

  it("never throws on junk input", () => {
    for (const input of [null, undefined, 42, "nope", [], { manifest: "not json" }]) {
      expect(() => parseSheetManifest(input)).not.toThrow();
      expect(parseSheetManifest(input).entries.size).toBe(0);
    }
  });
});

describe("source ordering", () => {
  const source = (url: string, mime: string): SheetSource => ({
    url,
    mime,
    kind: "clip",
    stacked: false,
  });

  it("keeps MP4 first, unknown in the middle and WebM last, stably", () => {
    const ordered = orderSheetSources([
      source("/a.webm", "video/webm"),
      source("/b.avi", "video/x-msvideo"),
      source("/c.mp4", "video/mp4"),
      source("/d.webm", "video/webm"),
      source("/e.mp4", "video/mp4"),
    ]);
    expect(ordered.map((item) => item.url)).toEqual([
      "/c.mp4",
      "/e.mp4",
      "/b.avi",
      "/a.webm",
      "/d.webm",
    ]);
  });
});

describe("subset fallback (decision #4)", () => {
  const manifest = manifestOf({
    entries: {
      neutral: { sources: ["/neutral.mp4"] },
      joy: { sources: ["/joy.mp4"] },
      trust: { sources: ["/trust.mp4"] },
    },
  });

  it("matches exactly first", () => {
    expect(resolveEntryKey(manifest, "joy")).toEqual({
      key: "joy",
      exact: true,
      fallback: false,
      reason: "exact",
    });
  });

  it("steps a compound key to its first known component", () => {
    expect(resolveEntryKey(manifest, "trust+joy")).toEqual({
      key: "trust",
      exact: false,
      fallback: true,
      reason: "compound",
    });
  });

  it("steps a missing key to neutral", () => {
    expect(resolveEntryKey(manifest, "excited")).toEqual({
      key: NEUTRAL_KEY,
      exact: false,
      fallback: true,
      reason: "neutral",
    });
  });

  it("falls back to the first entry when neutral is absent", () => {
    const withoutNeutral = manifestOf({ entries: { calm: { sources: ["/calm.mp4"] } } });
    expect(resolveEntryKey(withoutNeutral, "joy")?.key).toBe("calm");
    expect(resolveEntryKey(withoutNeutral, "joy")?.reason).toBe("first");
  });

  it("returns null for an empty appearance", () => {
    expect(resolveEntryKey(manifestOf({ entries: {} }), "joy")).toBeNull();
  });
});

describe("plugin-namespaced keys (open question #13)", () => {
  const manifest = manifestOf({
    entries: {
      neutral: { sources: ["/neutral.mp4"] },
      joy: { sources: ["/joy.mp4"] },
      trust: { sources: ["/trust.mp4"] },
    },
  });

  it("bridges a plugin-namespaced emitted key to the authored entry", () => {
    expect(resolveEntryKey(manifest, "plugin:soulbits.desktop.ui:joy")).toEqual({
      key: "joy",
      exact: false,
      fallback: false,
      reason: "namespace",
    });
  });

  it("bridges a bare emitted key to a namespaced authored entry", () => {
    const namespaced = manifestOf({
      entries: {
        neutral: { sources: ["/neutral.mp4"] },
        "plugin:acme.game:wink": { sources: ["/wink.mp4"] },
      },
    });
    expect(resolveEntryKey(namespaced, "wink")).toEqual({
      key: "plugin:acme.game:wink",
      exact: false,
      fallback: false,
      reason: "namespace",
    });
  });

  it("strips namespaces inside a compound key", () => {
    expect(resolveEntryKey(manifest, "plugin:acme.game:joy+trust")).toMatchObject({
      key: "joy",
      fallback: true,
      reason: "namespace",
    });
  });

  it("still steps an unknown namespaced key to neutral", () => {
    expect(resolveEntryKey(manifest, "plugin:acme.game:excited")).toEqual({
      key: NEUTRAL_KEY,
      exact: false,
      fallback: true,
      reason: "neutral",
    });
  });

  it("prefers an exact namespaced entry over its bare spelling", () => {
    const both = manifestOf({
      entries: {
        joy: { sources: ["/joy.mp4"] },
        "plugin:acme.game:joy": { sources: ["/game-joy.mp4"] },
      },
    });
    expect(resolveEntryKey(both, "plugin:acme.game:joy")).toMatchObject({
      key: "plugin:acme.game:joy",
      exact: true,
      reason: "exact",
    });
  });
});

describe("sheet manifest views grammar (0.2.0)", () => {
  it("defaults to body/face when a manifest declares no views", () => {
    const manifest = parseSheetManifest(authored);
    expect(manifest.views).toEqual({
      body: { center: [0.5, 0.5], scale: 1 },
      face: { center: [0.5, 0.22], scale: 2 },
    });
  });

  it("parses declared views from the authored and nested manifest documents", () => {
    const authoredViews = parseSheetManifest({
      ...authored,
      views: { face: { center: [0.5, 0.15], scale: 2.2 } },
    });
    expect(authoredViews.views.face).toEqual({ center: [0.5, 0.15], scale: 2.2 });

    const nested = parseSheetManifest({
      variant: "sheet",
      manifest: {
        entries: authored.entries,
        views: { face: { center: [0.5, 0.12], scale: 2.6 } },
      },
    });
    expect(nested.views.face).toEqual({ center: [0.5, 0.12], scale: 2.6 });
  });
});
