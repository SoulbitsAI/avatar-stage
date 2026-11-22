import { describe, expect, it } from "vitest";

import {
  COMPOUND_KEY_SPLIT,
  PLUGIN_KEY_PREFIX,
  bareKeyOf,
  matchAvailableKey,
  parsePluginKey,
  pluginNamespacedKey,
  splitCompoundKey,
} from "../src/keys.js";

describe("plugin key parsing (open question #13)", () => {
  it("splits the engine's namespaced form", () => {
    expect(parsePluginKey("plugin:soulbits.desktop.ui:wink")).toEqual({
      pluginId: "soulbits.desktop.ui",
      key: "wink",
    });
    expect(parsePluginKey("  plugin:soulbits.app.ui:joy+trust  ")).toEqual({
      pluginId: "soulbits.app.ui",
      key: "joy+trust",
    });
  });

  it("keeps a colon inside the authored key", () => {
    expect(parsePluginKey("plugin:acme.game:face:wink")).toEqual({
      pluginId: "acme.game",
      key: "face:wink",
    });
  });

  it("rejects everything that is not a well-formed namespace", () => {
    for (const input of [
      "",
      "wink",
      "plugin:",
      "plugin:only-id",
      "plugin::wink",
      "plugin:id:",
      "PLUGIN:id:wink",
    ]) {
      expect(parsePluginKey(input)).toBeNull();
    }
  });

  it("namespaces the way the engine does", () => {
    expect(pluginNamespacedKey("soulbits.desktop.ui", "wink")).toBe(
      "plugin:soulbits.desktop.ui:wink",
    );
    expect(PLUGIN_KEY_PREFIX).toBe("plugin:");
  });

  it("exposes the bare authoring key", () => {
    expect(bareKeyOf("plugin:soulbits.desktop.ui:wink")).toBe("wink");
    expect(bareKeyOf("  joy  ")).toBe("joy");
    expect(bareKeyOf("plugin::wink")).toBe("plugin::wink");
    expect(bareKeyOf("   ")).toBeNull();
  });
});

describe("matchAvailableKey", () => {
  const available = ["neutral", "joy", "trust"];

  it("matches an exact key before anything else", () => {
    expect(matchAvailableKey("joy", available)).toEqual({ key: "joy", reason: "exact" });
  });

  it("bridges a namespaced request to the authored bare key", () => {
    expect(matchAvailableKey("plugin:soulbits.desktop.ui:joy", available)).toEqual({
      key: "joy",
      reason: "namespace",
    });
    expect(matchAvailableKey("plugin:acme.game:trust+joy", available)).toBeNull();
  });

  it("bridges a bare request to the namespaced spelling", () => {
    expect(matchAvailableKey("wink", ["plugin:soulbits.desktop.ui:wink", "neutral"])).toEqual({
      key: "plugin:soulbits.desktop.ui:wink",
      reason: "namespace",
    });
  });

  it("picks the first namespaced spelling deterministically", () => {
    expect(
      matchAvailableKey("wink", [
        "plugin:acme.game:wink",
        "plugin:soulbits.desktop.ui:wink",
      ]),
    ).toEqual({ key: "plugin:acme.game:wink", reason: "namespace" });
  });

  it("does not confuse a different key that shares the plugin", () => {
    expect(matchAvailableKey("plugin:acme.game:smile", available)).toBeNull();
  });

  it("returns null for empty requests and missing keys", () => {
    expect(matchAvailableKey("", available)).toBeNull();
    expect(matchAvailableKey("   ", available)).toBeNull();
    expect(matchAvailableKey("excited", available)).toBeNull();
    expect(matchAvailableKey("joy", [])).toBeNull();
  });

  it("accepts any iterable (a Map's keys)", () => {
    const map = new Map([
      ["neutral", 1],
      ["joy", 2],
    ]);
    expect(matchAvailableKey("plugin:x:joy", map.keys())).toEqual({
      key: "joy",
      reason: "namespace",
    });
  });
});

describe("compound keys", () => {
  it("splits the separators both adapters accept", () => {
    expect(splitCompoundKey("joy+trust")).toEqual(["joy", "trust"]);
    expect(splitCompoundKey("joy & trust")).toEqual(["joy", "trust"]);
    expect(splitCompoundKey("joy/trust")).toEqual(["joy", "trust"]);
    expect(splitCompoundKey("joy")).toEqual(["joy"]);
    expect(splitCompoundKey("  ")).toEqual([]);
    expect(String(COMPOUND_KEY_SPLIT)).toContain("+");
  });

  it("does not split the plugin namespace itself", () => {
    expect(splitCompoundKey("plugin:soulbits.desktop.ui:wink")).toEqual([
      "plugin:soulbits.desktop.ui:wink",
    ]);
  });
});
