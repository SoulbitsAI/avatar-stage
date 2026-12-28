import { describe, expect, it } from "vitest";

import { BRIDGE_CHANNEL, channelOf } from "../src/bridge.js";
import {
  STAGE_EVENT_TYPES,
  STAGE_LOCAL_EVENT_TYPE,
  parseSetRenderPayload,
  type SetRenderEvent,
  type SetRenderPayload,
} from "../src/events.js";
import { createInitialState, reduce } from "../src/reducer.js";

function setRender(payload: unknown, t = 10): SetRenderEvent {
  return { type: STAGE_LOCAL_EVENT_TYPE.SET_RENDER, payload: payload as SetRenderPayload, t };
}

describe("setRender payload parsing", () => {
  it("accepts null (defaults) and a settings object (also empty)", () => {
    expect(parseSetRenderPayload({ render: null })).toEqual({ render: null });
    expect(parseSetRenderPayload({ render: {} })).toEqual({ render: {} });
    expect(
      parseSetRenderPayload({
        render: { style: "toon", outline: { width: 0.5, color: "#ABCDEF" } },
      }),
    ).toEqual({ render: { style: "toon", outline: { width: 0.5, color: "#abcdef" } } });
  });

  it("accepts the Anime style and shadow/outline additions (0.9.0)", () => {
    expect(
      parseSetRenderPayload({
        render: {
          style: "anime",
          outline: { density: 0.4, colorMode: "fixed", color: "#ABCDEF" },
          shading: { type: "deepSharp", density: 0.7, reach: 1.5, colorOverride: "#112233" },
        },
      }),
    ).toEqual({
      render: {
        style: "anime",
        outline: { density: 0.4, colorMode: "fixed", color: "#abcdef" },
        shading: { type: "deepSharp", density: 0.7, reach: 1.5, colorOverride: "#112233" },
      },
    });
    const issues: Array<{ path: string; message: string }> = [];
    expect(
      parseSetRenderPayload(
        { render: { style: "anime", shading: { type: "soft", reach: 3 }, outline: { colorMode: "own" } } },
        issues,
      ),
    ).toEqual({ render: { style: "anime" } });
    expect(issues.map((issue) => issue.path)).toEqual([
      "outline.colorMode",
      "shading.type",
      "shading.reach",
    ]);
  });

  it("drops invalid fields with issues and keeps valid siblings", () => {
    const issues: Array<{ path: string; message: string }> = [];
    const parsed = parseSetRenderPayload(
      {
        render: {
          style: "toon",
          outline: { width: 2, color: "blue" },
          shading: { depth: 0.4 },
          unknown: true,
        },
      },
      issues,
    );
    expect(parsed).toEqual({ render: { style: "toon", shading: { depth: 0.4 } } });
    expect(issues.map((issue) => issue.path)).toEqual(["outline.width", "outline.color"]);
  });

  it("rejects malformed payloads: missing render, wrong type, arrays and non-objects", () => {
    expect(parseSetRenderPayload(null)).toBeNull();
    expect(parseSetRenderPayload(arrayOrNonObject())).toBeNull();
    expect(parseSetRenderPayload({})).toBeNull();
    expect(parseSetRenderPayload({ render: undefined })).toBeNull();
    expect(parseSetRenderPayload({ render: "toon" })).toBeNull();
    expect(parseSetRenderPayload({ render: 3 })).toBeNull();
    expect(parseSetRenderPayload({ render: [] })).toBeNull();
    expect(parseSetRenderPayload({ render: true })).toBeNull();
  });
});

function arrayOrNonObject(): unknown {
  return ["render"];
}

describe("setRender in the reducer", () => {
  it("updates only lastEventAt and leaves the rest of the state untouched", () => {
    const before = createInitialState({ entityId: "entity-1" });
    const after = reduce(
      before,
      setRender({ render: { style: "toon", outline: { width: 0.5 } } }, 42),
    );
    expect(after.lastEventAt).toBe(42);
    expect(after.warnings).toEqual([]);
    expect(after.expression).toEqual(before.expression);
    expect(after.appearance).toEqual(before.appearance);
    expect(after.speaking).toEqual(before.speaking);
    expect(after.view).toEqual(before.view);
    expect(reduce(before, setRender({ render: null }, 43)).warnings).toEqual([]);
  });

  it("warns invalid_render once per distinct dropped field and keeps the event valid", () => {
    const event = setRender(
      { render: { style: "toon", outline: { width: 4 }, light: { direction: "up" } } },
      7,
    );
    const state = reduce(createInitialState({ entityId: "entity-1" }), event);
    expect(state.warnings).toEqual([
      {
        code: "invalid_render",
        detail: "outline.width: expected a number between 0 and 1; dropped",
        at: 7,
      },
      {
        code: "invalid_render",
        detail: "light.direction: expected one of left, frontLeft, front, frontRight, right; dropped",
        at: 7,
      },
    ]);
    const again = reduce(state, event);
    expect(again.warnings).toHaveLength(2);
    expect(again.lastEventAt).toBe(7);
  });

  it("warns unhandled_event for a malformed setRender payload", () => {
    const state = reduce(
      createInitialState({ entityId: "entity-1" }),
      setRender({ render: "toon" }, 9),
    );
    expect(state.warnings).toEqual([
      { code: "unhandled_event", detail: "setRender without a valid payload", at: 9 },
    ]);
    expect(state.lastEventAt).toBe(9);
  });
});

describe("setRender registration", () => {
  it("is a stage event and routes on the appearance bridge channel", () => {
    expect(STAGE_EVENT_TYPES).toContain("setRender");
    expect(
      channelOf({
        v: 1,
        type: "stage/event",
        event: { type: "setRender", payload: { render: null } },
      }),
    ).toBe(BRIDGE_CHANNEL.APPEARANCE);
  });
});
