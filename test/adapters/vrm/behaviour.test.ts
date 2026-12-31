/**
 * The behaviour block of a look's manifest_json (0.15.0, 7-4e): lenient
 * parsing with structured issues, never throws.
 */

import { describe, expect, it } from "vitest";

import {
  parseVrmBehaviour,
  type VrmManifestIssue,
} from "../../../src/adapters/vrm/manifest.js";

function issuesByCode(issues: VrmManifestIssue[], code: string): VrmManifestIssue[] {
  return issues.filter((issue) => issue.code === code);
}

describe("parseVrmBehaviour (0.15.0)", () => {
  it("returns an all-null spec when the block is absent", () => {
    const expected = {
      gaze: {
        mode: null,
        headShare: null,
        glanceEvery: null,
        glanceHold: null,
        saccadeEvery: null,
        saccadeDegrees: null,
      },
      life: {
        idle: null,
        breath: null,
        micro: null,
        listeningNod: null,
        breathBeforeSpeaking: null,
        blink: null,
      },
      states: {
        thinking: { gaze: null, glance: null, blink: null },
        listening: { gaze: null, glance: null, blink: null },
        speaking: { gaze: null, glance: null, blink: null },
      },
    };
    expect(parseVrmBehaviour(undefined)).toEqual(expected);
    expect(parseVrmBehaviour(null)).toEqual(expected);
    const issues: VrmManifestIssue[] = [];
    expect(parseVrmBehaviour({}, issues)).toEqual(expected);
    expect(issues).toEqual([]);
  });

  it("parses the full grammar into the spec", () => {
    const issues: VrmManifestIssue[] = [];
    const spec = parseVrmBehaviour(
      {
        gaze: {
          mode: "life",
          headShare: 0.4,
          glance: { every: [4, 7], hold: [0.5, 1] },
          saccade: { every: [1, 2], degrees: { yaw: 3, pitch: 2 } },
        },
        life: {
          idle: "sine",
          breath: { enabled: true, rate: [14, 18], depth: 1.2 },
          micro: 0.5,
          listeningNod: { enabled: true, chance: 0.4, minGap: 10, double: 0.25 },
          breathBeforeSpeaking: { enabled: true, chance: 0.5, minGap: 25 },
          blink: { speakingEvery: [1.2, 2.5], double: 0.25 },
        },
        states: {
          thinking: { gaze: "down", glance: 2, blink: 1.5 },
          listening: { gaze: "user" },
          speaking: { gaze: "away", glance: 0.5, blink: 0.8 },
        },
      },
      issues,
    );
    expect(issues).toEqual([]);
    expect(spec).toEqual({
      gaze: {
        mode: "life",
        headShare: 0.4,
        glanceEvery: [4, 7],
        glanceHold: [0.5, 1],
        saccadeEvery: [1, 2],
        saccadeDegrees: { yaw: 3, pitch: 2 },
      },
      life: {
        idle: "sine",
        breath: { enabled: true, rate: [14, 18], depth: 1.2 },
        micro: 0.5,
        listeningNod: { enabled: true, chance: 0.4, minGap: 10, double: 0.25 },
        breathBeforeSpeaking: { enabled: true, chance: 0.5, minGap: 25 },
        blink: { speakingEvery: [1.2, 2.5], double: 0.25 },
      },
      states: {
        thinking: { gaze: "down", glance: 2, blink: 1.5 },
        listening: { gaze: "user", glance: null, blink: null },
        speaking: { gaze: "away", glance: 0.5, blink: 0.8 },
      },
    });
  });

  it("accepts JSON text, boolean shorthands, a numeric saccade degree and partial degrees", () => {
    const issues: VrmManifestIssue[] = [];
    const spec = parseVrmBehaviour(
      JSON.stringify({
        gaze: {
          mode: "user",
          saccade: { degrees: 6 },
        },
        life: {
          idle: "life",
          breath: true,
          micro: false,
          listeningNod: false,
          breathBeforeSpeaking: true,
        },
      }),
      issues,
    );
    expect(issues).toEqual([]);
    expect(spec.gaze.mode).toBe("user");
    expect(spec.gaze.saccadeDegrees).toEqual({ yaw: 6, pitch: 6 });
    expect(spec.life.idle).toBe("life");
    expect(spec.life.breath).toEqual({ enabled: true, rate: null, depth: null });
    expect(spec.life.micro).toBe(0);
    expect(spec.life.listeningNod).toEqual({
      enabled: false,
      chance: null,
      minGap: null,
      double: null,
    });
    expect(spec.life.breathBeforeSpeaking).toEqual({
      enabled: true,
      chance: null,
      minGap: null,
    });

    const partialIssues: VrmManifestIssue[] = [];
    const partial = parseVrmBehaviour(
      {
        gaze: { saccade: { degrees: { yaw: 5 } } },
        life: { micro: { scale: 0.7 }, breath: { detail: "level" } },
      },
      partialIssues,
    );
    expect(partial.gaze.saccadeDegrees).toEqual({ yaw: 5, pitch: 2.9 });
    expect(partial.life.micro).toBe(0.7);
    expect(partial.life.breath).toEqual({ enabled: null, rate: null, depth: null });
    // `breath` is an object group, so a nested unknown field is reported.
    expect(partialIssues.map((issue) => issue.code)).toEqual(["unknown_field"]);
    expect(partialIssues[0]!.path).toBe("behaviour.life.breath.detail");
  });

  it("warns once per unknown field and keeps the valid parts", () => {
    const issues: VrmManifestIssue[] = [];
    const spec = parseVrmBehaviour(
      {
        extra: true,
        gaze: {
          mode: "life",
          foo: 1,
          glance: { every: [3, 8], nope: "x" },
          saccade: { every: [1, 2], bar: null },
        },
        life: { idle: "sine", mystery: 4 },
        states: {
          thinking: { gaze: "down", unknown: 1 },
          listening: { gaze: "user", glance: 2 },
          bogus: { gaze: "user" },
        },
      },
      issues,
    );
    expect(spec.gaze.mode).toBe("life");
    expect(spec.gaze.glanceEvery).toEqual([3, 8]);
    expect(spec.life.idle).toBe("sine");
    expect(spec.states.thinking.gaze).toBe("down");
    expect(spec.states.listening.glance).toBe(2);
    expect(issues.every((issue) => issue.code === "unknown_field")).toBe(true);
    expect(issues.every((issue) => issue.severity === "warning")).toBe(true);
    expect(issues.every((issue) => issue.message.includes("ignored"))).toBe(true);
    expect(issues.map((issue) => issue.path).sort()).toEqual(
      [
        "behaviour.extra",
        "behaviour.gaze.foo",
        "behaviour.gaze.glance.nope",
        "behaviour.gaze.saccade.bar",
        "behaviour.life.mystery",
        "behaviour.states.bogus",
        "behaviour.states.thinking.unknown",
      ].sort(),
    );
  });

  it("reports wrong types as malformed_behaviour and ignores them", () => {
    const issues: VrmManifestIssue[] = [];
    const spec = parseVrmBehaviour(
      {
        gaze: {
          mode: "sideways",
          headShare: 2,
          glance: { every: [8, 3], hold: [-1, 1] },
          saccade: { every: [0, 1], degrees: [{ yaw: 1 }] },
        },
        life: {
          idle: "bouncy",
          breath: { enabled: "yes", rate: [1], depth: "high" },
          micro: "lots",
          listeningNod: { chance: 2, minGap: -1, double: 5 },
          breathBeforeSpeaking: 3,
          blink: { speakingEvery: "fast", double: -0.1 },
        },
        states: {
          thinking: "down",
          listening: { gaze: "sideways", glance: -2, blink: 1000 },
          speaking: null,
        },
      },
      issues,
    );
    expect(spec.gaze.mode).toBeNull();
    expect(spec.gaze.headShare).toBeNull();
    expect(spec.gaze.glanceEvery).toBeNull();
    expect(spec.gaze.glanceHold).toBeNull();
    expect(spec.gaze.saccadeEvery).toBeNull();
    const bad = issuesByCode(issues, "malformed_behaviour");
    expect(bad.length).toBeGreaterThan(8);
    expect(issues.every((issue) => issue.severity === "warning")).toBe(true);
    for (const path of [
      "behaviour.gaze.mode",
      "behaviour.gaze.headShare",
      "behaviour.gaze.glance.every",
      "behaviour.gaze.glance.hold",
      "behaviour.gaze.saccade.every",
      "behaviour.gaze.saccade.degrees",
      "behaviour.life.idle",
      "behaviour.life.breath.enabled",
      "behaviour.life.breath.rate",
      "behaviour.life.breath.depth",
      "behaviour.life.micro",
      "behaviour.life.listeningNod.chance",
      "behaviour.life.listeningNod.minGap",
      "behaviour.life.listeningNod.double",
      "behaviour.life.breathBeforeSpeaking",
      "behaviour.life.blink.speakingEvery",
    ]) {
      expect(bad.map((issue) => issue.path), path).toContain(path);
    }
    // A null that is not an object (states.listening) still parses valid siblings.
    expect(spec.states.listening.gaze).toBeNull();
    expect(spec.states.listening.glance).toBeNull();
    expect(spec.states.listening.blink).toBeNull();
    // `states.speaking: null` is treated as absent, not malformed.
    expect(spec.states.speaking).toEqual({ gaze: null, glance: null, blink: null });

    // Nested non-object groups and non-object blocks report one issue each.
    const nested: VrmManifestIssue[] = [];
    const nestedSpec = parseVrmBehaviour(
      {
        gaze: { glance: "x", saccade: 7 },
        life: { breath: "x", listeningNod: [], breathBeforeSpeaking: 2, blink: 3 },
        states: { thinking: 5, listening: "x", speaking: [] },
      },
      nested,
    );
    expect(nestedSpec.gaze.mode).toBeNull();
    for (const path of [
      "behaviour.gaze.glance",
      "behaviour.gaze.saccade",
      "behaviour.life.breath",
      "behaviour.life.listeningNod",
      "behaviour.life.breathBeforeSpeaking",
      "behaviour.life.blink",
      "behaviour.states.thinking",
      "behaviour.states.listening",
      "behaviour.states.speaking",
    ]) {
      expect(
        nested.filter((issue) => issue.path === path && issue.code === "malformed_behaviour"),
        path,
      ).toHaveLength(1);
    }
  });

  it("reports a non-object block once and never throws", () => {
    for (const input of [42, true, []]) {
      const issues: VrmManifestIssue[] = [];
      const spec = parseVrmBehaviour(input, issues);
      expect(spec.gaze.mode).toBeNull();
      expect(spec.life.idle).toBeNull();
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: "malformed_behaviour",
        severity: "warning",
        path: "behaviour",
      });
    }
    // Plain or malformed text that is not a JSON object is absent, no throw.
    for (const input of ["nope", "{bad json", ""]) {
      const issues: VrmManifestIssue[] = [];
      expect(parseVrmBehaviour(input, issues)).toEqual(parseVrmBehaviour(undefined));
      expect(issues).toEqual([]);
    }
  });
});
