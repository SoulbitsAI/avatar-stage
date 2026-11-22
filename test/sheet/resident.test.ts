import { describe, expect, it } from "vitest";

import type { SheetEntry } from "../../src/adapters/sheet/manifest.js";
import { sheetEntryKind } from "../../src/adapters/sheet/manifest.js";
import {
  ResidentBudgetError,
  SHEET_RESIDENT_LIMITS,
  SheetResidentManager,
  type SheetResidentOptions,
} from "../../src/adapters/sheet/resident.js";
import { entryOf, FakeEntryPlayer } from "./fakes.js";

interface Harness {
  manager: SheetResidentManager;
  events: string[];
  fetched: string[];
  posters: string[];
}

function harness(
  entries: SheetEntry[],
  options: Partial<SheetResidentOptions> = {},
): Harness {
  const events: string[] = [];
  const fetched: string[] = [];
  const posters: string[] = [];
  const manager = new SheetResidentManager({
    createPlayer: (entry) =>
      new FakeEntryPlayer(entry.key, sheetEntryKind(entry), events),
    fetchBytes: async (url) => {
      fetched.push(url);
      return new ArrayBuffer(24);
    },
    decodePoster: async (url, key) => {
      posters.push(url);
      return { key, url, image: { fake: true }, width: 512, height: 512 };
    },
    now: () => 1_000,
    ...options,
  });
  manager.setManifest(new Map(entries.map((entry) => [entry.key, entry])));
  return { manager, events, fetched, posters };
}

describe("resident preload (bytes + decoded poster, never a decoder)", () => {
  it("fetches the preferred source and decodes the poster", async () => {
    const { manager, fetched, posters } = harness([entryOf("joy", "clip")]);
    const preloaded = await manager.preload("joy");

    expect(fetched).toEqual(["/joy.mp4"]);
    expect(posters).toEqual(["/poster-joy.webp"]);
    expect(preloaded?.key).toBe("joy");
    expect(preloaded?.byteSize).toBe(24);
    expect(preloaded?.poster?.width).toBe(512);
    expect(manager.stats().preloadedEntries).toBe(1);
    expect(manager.stats().liveDecoders).toBe(0);
  });

  it("keeps exactly one preload and evicts the previous one", async () => {
    const { manager } = harness([entryOf("joy", "clip"), entryOf("calm", "clip")]);
    await manager.preload("joy");
    await manager.preload("calm");

    const stats = manager.stats();
    expect(stats.preloadedEntries).toBe(1);
    expect(stats.preloadKey).toBe("calm");
    expect(manager.getPreload()?.key).toBe("calm");
    expect(() => manager.assertBudget()).not.toThrow();
  });

  it("survives a failed fetch and still decodes the poster", async () => {
    const { manager } = harness([entryOf("joy", "clip")], {
      fetchBytes: async () => {
        throw new Error("offline");
      },
    });
    const preloaded = await manager.preload("joy");
    expect(preloaded?.bytes).toBeNull();
    expect(preloaded?.poster).not.toBeNull();
    expect(preloaded?.complete).toBe(true);
  });
});

describe("resident live decoder slot", () => {
  it("never overlaps two decoders: the old entry is destroyed first", () => {
    const { manager, events } = harness([
      entryOf("a", "clip"),
      entryOf("b", "clip"),
    ]);

    manager.acquireLive("a", entryOf("a", "clip"));
    manager.acquireLive("b", entryOf("b", "clip"));

    expect(events).toEqual([
      "create:clip:a",
      "destroy:clip:a",
      "create:clip:b",
    ]);
    const stats = manager.stats();
    expect(stats.liveDecoders).toBe(1);
    expect(stats.liveDecoderHighWater).toBe(1);
    expect(stats.liveKey).toBe("b");
    expect(() => manager.assertBudget()).not.toThrow();
  });

  it("reuses the same live entry without recreating it", () => {
    const { manager, events } = harness([entryOf("a", "clip")]);
    manager.acquireLive("a", entryOf("a", "clip"));
    manager.acquireLive("a", entryOf("a", "clip"));
    expect(events.filter((event) => event.startsWith("create:"))).toHaveLength(1);
    expect(manager.stats().liveDecoderHighWater).toBe(1);
  });

  it("counts a still as no decoder and enforces ≤2 decoded stills", () => {
    const { manager } = harness([
      entryOf("a", "still"),
      entryOf("b", "still"),
    ]);
    manager.acquireLive("a", entryOf("a", "still"));
    expect(manager.stats().liveDecoders).toBe(0);

    manager.acquireLive("b", entryOf("b", "still"));
    expect(manager.stats().decodedStills).toBe(1);
    expect(manager.stats().decodedStills).toBeLessThanOrEqual(
      SHEET_RESIDENT_LIMITS.decodedStills,
    );
  });

  it("releases the decoder idempotently", () => {
    const { manager, events } = harness([entryOf("a", "clip")]);
    manager.acquireLive("a", entryOf("a", "clip"));
    manager.releaseLive();
    manager.releaseLive();
    expect(events.filter((event) => event.startsWith("destroy:"))).toHaveLength(1);
    expect(manager.stats().liveDecoders).toBe(0);
  });
});

describe("poster cache + eviction order", () => {
  it("keeps at most two decoded stills, oldest poster first", async () => {
    const { manager } = harness([
      entryOf("a", "clip"),
      entryOf("b", "clip"),
      entryOf("c", "clip"),
    ]);
    await manager.poster("a");
    await manager.poster("b");
    await manager.poster("c");

    const stats = manager.stats();
    expect(stats.posterKeys).toEqual(["b", "c"]);
    expect(stats.decodedStills).toBeLessThanOrEqual(SHEET_RESIDENT_LIMITS.decodedStills);
    expect(() => manager.assertBudget()).not.toThrow();
  });

  it("evicts a poster before the preload and never the live entry", async () => {
    const { manager } = harness([
      entryOf("live", "still"),
      entryOf("next", "clip"),
      entryOf("a", "clip"),
    ]);
    manager.acquireLive("live", entryOf("live", "still"));
    await manager.preload("next");
    await manager.poster("a");

    const stats = manager.stats();
    expect(stats.liveKey).toBe("live");
    expect(stats.preloadedEntries).toBe(1);
    expect(stats.decodedStills).toBeLessThanOrEqual(SHEET_RESIDENT_LIMITS.decodedStills);
    expect(() => manager.assertBudget()).not.toThrow();
  });

  it("lowers the live decoder budget to 0 only when overridden (assertable invariant)", () => {
    const { manager } = harness([entryOf("a", "clip")], {
      limits: { liveDecoders: 0 },
    });
    manager.acquireLive("a", entryOf("a", "clip"));
    expect(() => manager.assertBudget()).toThrow(ResidentBudgetError);
  });

  it("takePreload consumes the slot and keeps the poster", async () => {
    const { manager } = harness([entryOf("a", "clip")]);
    await manager.preload("a");
    const taken = manager.takePreload("a");
    expect(taken?.key).toBe("a");
    expect(manager.stats().preloadedEntries).toBe(0);
    expect(manager.stats().preloadedEntries).toBe(0);
    expect(manager.stats().posterKeys).toContain("a");
  });
});
