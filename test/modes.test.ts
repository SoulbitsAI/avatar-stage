import { describe, expect, expectTypeOf, it } from "vitest";

import {
  CAPABILITY_FLAGS,
  CAPABILITY_FLAG_IDS,
  MODE_SWITCHER_CONTEXTS,
  STAGE_MODES,
  STAGE_MODE_ENTRIES,
  STAGE_TRANSITION_ACTIONS,
  capabilityFlagsForMode,
  getCapabilityFlag,
  isCapabilityFlag,
  isStageMode,
  requiresStageInstance,
  resolveModeSwitcher,
  resolveStageMode,
  resolveStageModeDetailed,
  stageTransitionAction,
  type StageHandle,
  type StageMode,
} from "../src/modes.js";
import type { Stage } from "../src/stage.js";
import {
  CAPABILITY_FLAG_SNAPSHOT,
  MODE_RESOLUTION_CASES,
  MODE_SWITCHER_CASES,
  STAGE_TRANSITION_CASES,
} from "../src/testdata.js";

describe("mode types", () => {
  it("is satisfied structurally by the core Stage handle", () => {
    // The lazy lifecycle seam must not need a wrapper: `Stage` already has
    // dispatch/snapshot/destroy with the right shapes.
    expectTypeOf<Stage>().toMatchTypeOf<StageHandle>();
  });

  it("declares exactly three modes, one of them the baseline", () => {
    expect(STAGE_MODES).toEqual(["chat-only", "side-by-side", "fullscreen"]);
    expect(STAGE_MODE_ENTRIES).toEqual(["side-by-side", "fullscreen"]);
    expect(isStageMode("chat-only")).toBe(true);
    expect(isStageMode("side-by-side")).toBe(true);
    expect(isStageMode("fullscreen")).toBe(true);
  });

  it("rejects anything that is not a mode", () => {
    for (const value of ["", "CHAT-ONLY", " chat-only", "stage", "floating", 0, null, undefined]) {
      expect(isStageMode(value)).toBe(false);
    }
  });

  it("knows which modes require a stage instance", () => {
    expect(requiresStageInstance("chat-only")).toBe(false);
    expect(requiresStageInstance("side-by-side")).toBe(true);
    expect(requiresStageInstance("fullscreen")).toBe(true);
  });
});

describe("resolveStageMode — shared matrix", () => {
  it("has a case for every cell of the pinned matrix", () => {
    const keys = new Set<string>();
    for (const c of MODE_RESOLUTION_CASES) {
      keys.add(`${c.avatarsOff}|${c.appearanceCount}|${c.storedPreference ?? "unset"}`);
    }
    for (const avatarsOff of [false, true]) {
      for (const appearanceCount of [0, 1, 3]) {
        for (const storedPreference of [null, "chat-only", "side-by-side", "fullscreen"] as const) {
          expect(keys.has(`${avatarsOff}|${appearanceCount}|${storedPreference ?? "unset"}`)).toBe(
            true,
          );
        }
      }
    }
    // ...plus the documented standalone "never auto-enter" row.
    expect(MODE_RESOLUTION_CASES.some((c) => c.id === "never-auto-enter")).toBe(true);
    expect(MODE_RESOLUTION_CASES).toHaveLength(25);
  });

  it("resolves every shared matrix case", () => {
    for (const testCase of MODE_RESOLUTION_CASES) {
      const inputs = {
        appearanceCount: testCase.appearanceCount,
        avatarsOff: testCase.avatarsOff,
        ...(testCase.storedPreference === null
          ? {}
          : { storedPreference: testCase.storedPreference }),
      };
      expect(resolveStageMode(inputs), testCase.id).toBe(testCase.expected);
      expect(resolveStageModeDetailed(inputs), testCase.id).toEqual({
        mode: testCase.expected,
        reason: testCase.reason,
      });
    }
  });

  it("treats an explicitly stored chat-only exactly like the unset default", () => {
    const base = { appearanceCount: 2, avatarsOff: false };
    expect(resolveStageMode({ ...base })).toBe("chat-only");
    expect(resolveStageMode({ ...base, storedPreference: null })).toBe("chat-only");
    expect(resolveStageMode({ ...base, storedPreference: "chat-only" })).toBe("chat-only");
  });

  it("never auto-enters a stage mode from appearances alone", () => {
    for (const appearanceCount of [1, 2, 3, 99]) {
      expect(
        resolveStageModeDetailed({ appearanceCount, avatarsOff: false, storedPreference: null }),
      ).toEqual({ mode: "chat-only", reason: "never-auto-enter" });
    }
  });

  it("lets avatarsOff win over a stored stage preference", () => {
    for (const storedPreference of STAGE_MODE_ENTRIES) {
      expect(resolveStageMode({ appearanceCount: 3, avatarsOff: true, storedPreference })).toBe(
        "chat-only",
      );
    }
  });

  it("ignores an unreadable stored preference instead of throwing", () => {
    for (const storedPreference of ["", "FULLSCREEN", "stage", true, 3] as unknown[]) {
      expect(
        resolveStageMode({
          appearanceCount: 2,
          avatarsOff: false,
          storedPreference: storedPreference as StageMode,
        }),
      ).toBe("chat-only");
    }
    expect(
      resolveStageModeDetailed({
        appearanceCount: 2,
        avatarsOff: false,
        storedPreference: "nope" as StageMode,
      }),
    ).toEqual({ mode: "chat-only", reason: "invalid-preference" });
  });

  it("normalizes degenerate appearance counts to zero", () => {
    for (const appearanceCount of [0, -1, -12, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveStageModeDetailed({ appearanceCount, avatarsOff: false, storedPreference: "fullscreen" })
          .reason,
      ).toBe("no-appearances");
    }
  });

  it("preserves a stage preference while avatars are off (so it can be restored)", () => {
    // The stored value is not destroyed by the override; only its application is.
    const storedPreference: StageMode = "fullscreen";
    expect(resolveStageMode({ appearanceCount: 1, avatarsOff: true, storedPreference })).toBe(
      "chat-only",
    );
    expect(resolveStageMode({ appearanceCount: 1, avatarsOff: false, storedPreference })).toBe(
      "fullscreen",
    );
  });
});

describe("stageTransitionAction — shared transition table", () => {
  it("covers every from x to pair", () => {
    const pairs = new Set(STAGE_TRANSITION_CASES.map((c) => `${c.from}->${c.to}`));
    for (const from of STAGE_MODES) {
      for (const to of STAGE_MODES) {
        expect(pairs.has(`${from}->${to}`)).toBe(true);
      }
    }
    expect(STAGE_TRANSITION_CASES).toHaveLength(9);
  });

  it("passes every shared transition case", () => {
    for (const testCase of STAGE_TRANSITION_CASES) {
      expect(stageTransitionAction(testCase.from, testCase.to), testCase.id).toBe(
        testCase.expected,
      );
      expect(STAGE_TRANSITION_ACTIONS).toContain(testCase.expected);
    }
  });

  it("creates a stage only when crossing from chat-only into a stage mode", () => {
    for (const from of STAGE_MODES) {
      for (const to of STAGE_MODES) {
        const action = stageTransitionAction(from, to);
        if (action === "create") expect(requiresStageInstance(from)).toBe(false);
        if (action === "create") expect(requiresStageInstance(to)).toBe(true);
        if (action === "teardown") expect(requiresStageInstance(from)).toBe(true);
        if (action === "teardown") expect(requiresStageInstance(to)).toBe(false);
      }
    }
  });
});

describe("resolveModeSwitcher — shared dock table", () => {
  it("passes every shared dock case", () => {
    for (const testCase of MODE_SWITCHER_CASES) {
      const state = resolveModeSwitcher({
        appearanceCount: testCase.appearanceCount,
        avatarsOff: testCase.avatarsOff,
        context: testCase.context,
      });
      expect(state.visible, testCase.id).toBe(testCase.expectedVisible);
      expect(state.enabled, testCase.id).toBe(testCase.expectedEnabled);
      expect(MODE_SWITCHER_CONTEXTS).toContain(testCase.context);
    }
  });

  it("defaults to the main chat surface", () => {
    expect(resolveModeSwitcher({ appearanceCount: 1, avatarsOff: false })).toEqual({
      visible: true,
      enabled: true,
      reason: "available",
    });
  });

  it("is enabled only with at least one appearance and avatars on", () => {
    for (const appearanceCount of [0, 1, 3]) {
      for (const avatarsOff of [false, true]) {
        const state = resolveModeSwitcher({ appearanceCount, avatarsOff });
        expect(state.enabled).toBe(appearanceCount > 0 && !avatarsOff);
        if (!state.enabled && state.reason === "no-appearances") expect(state.visible).toBe(true);
      }
    }
  });
});

describe("capability flags (⚑)", () => {
  it("declares exactly the two scheduled controls, in registry order", () => {
    expect(CAPABILITY_FLAG_IDS).toEqual(["camera", "realtime-chat-in-fullscreen"]);
    expect(CAPABILITY_FLAGS.map((flag) => flag.id)).toEqual([...CAPABILITY_FLAG_IDS]);
  });

  it("matches the shared snapshot table", () => {
    const projected = CAPABILITY_FLAGS.map((flag) => ({
      id: flag.id,
      label: flag.label,
      phase: flag.phase,
      modes: [...flag.modes],
      status: flag.status,
    }));
    expect(projected).toEqual(
      CAPABILITY_FLAG_SNAPSHOT.map((row) => ({ ...row, modes: [...row.modes] })),
    );
  });

  it("gives every flag complete, presentable metadata", () => {
    for (const flag of CAPABILITY_FLAGS) {
      expect(flag.label.trim()).not.toBe("");
      expect(flag.summary.trim().length).toBeGreaterThan(10);
      expect(flag.status).toBe("reserved");
      expect(["10", "later"]).toContain(flag.phase);
      expect(flag.modes.length).toBeGreaterThan(0);
      for (const mode of flag.modes) expect(STAGE_MODES).toContain(mode);
    }
    expect(new Set(CAPABILITY_FLAGS.map((flag) => flag.id)).size).toBe(CAPABILITY_FLAGS.length);
  });

  it("keeps the retired stream-variant flag out of the registry", () => {
    for (const flag of CAPABILITY_FLAGS) {
      expect(flag.id).not.toContain("stream");
    }
  });

  it("pins the phase origin and mode placement of each flag", () => {
    expect(getCapabilityFlag("camera")).toMatchObject({
      phase: "10",
      modes: ["side-by-side", "fullscreen"],
    });
    expect(getCapabilityFlag("realtime-chat-in-fullscreen")).toMatchObject({
      phase: "later",
      modes: ["fullscreen"],
    });
    expect(getCapabilityFlag("camera")?.summary).toContain("Phase 10");
  });

  it("resolves flags per mode — chat-only lights none, fullscreen the most", () => {
    expect(capabilityFlagsForMode("chat-only")).toEqual([]);
    expect(capabilityFlagsForMode("side-by-side").map((flag) => flag.id)).toEqual(["camera"]);
    expect(capabilityFlagsForMode("fullscreen").map((flag) => flag.id)).toEqual([
      "camera",
      "realtime-chat-in-fullscreen",
    ]);
  });

  it("guards unknown ids", () => {
    expect(isCapabilityFlag("camera")).toBe(true);
    expect(isCapabilityFlag("stream")).toBe(false);
    expect(isCapabilityFlag("Camera")).toBe(false);
    expect(isCapabilityFlag(null)).toBe(false);
    expect(getCapabilityFlag("stream" as never)).toBeUndefined();
  });
});

describe("testdata module", () => {
  it("is data-only: every table is a frozen-shape array of plain objects", () => {
    for (const table of [
      MODE_RESOLUTION_CASES,
      STAGE_TRANSITION_CASES,
      MODE_SWITCHER_CASES,
      CAPABILITY_FLAG_SNAPSHOT,
    ]) {
      expect(Array.isArray(table)).toBe(true);
      expect(table.length).toBeGreaterThan(0);
      for (const row of table) expect(typeof row).toBe("object");
    }
  });

  it("uses unique row ids in every table", () => {
    for (const table of [
      MODE_RESOLUTION_CASES,
      STAGE_TRANSITION_CASES,
      MODE_SWITCHER_CASES,
      CAPABILITY_FLAG_SNAPSHOT,
    ]) {
      const ids = table.map((row) => row.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});
