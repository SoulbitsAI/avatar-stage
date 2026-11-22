import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getAdapterFactory, hasAdapter, resetAdapterRegistry } from "../../../src/adapter.js";
import { createStage, type Stage } from "../../../src/stage.js";
import {
  RiveAdapter,
  registerRiveAdapter,
} from "../../../src/adapters/rive/adapter.js";
import "../../../src/adapters/rive/index.js";
import { FakeRuntime, fakeCanvas, type FakeInputSpec } from "./fakes.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";

const INPUTS: FakeInputSpec[] = [
  { name: "expr_neutral", type: "bool" },
  { name: "expr_joy", type: "bool" },
  { name: "mouth_aa", type: "number", value: 0 },
];

const MANIFEST = {
  id: "binding-rive",
  variant: "rive",
  manifest: {
    artboard: "Character",
    stateMachine: "Main",
    mappings: {
      neutral: { input: "expr_neutral", value: true },
      joy: { input: "expr_joy", value: true },
    },
    visemes: { aa: "mouth_aa" },
  },
  assets: [{ id: "riv", kind: "riv", url: "/api/avatar/assets/riv" }],
};

let stage: Stage | null = null;

beforeEach(() => {
  resetAdapterRegistry();
  registerRiveAdapter();
});

afterEach(() => {
  stage?.destroy();
  stage = null;
  resetAdapterRegistry();
});

describe("createStage + rive adapter", () => {
  it("registers the variant from the entry point and drives the tick order", async () => {
    expect(hasAdapter("rive")).toBe(true);
    expect(getAdapterFactory("rive")).toBeTypeOf("function");

    const runtime = new FakeRuntime({
      inputs: INPUTS,
      artboards: [{ name: "Character", stateMachines: ["Main"] }],
    });

    stage = await createStage({
      variant: "rive",
      manifest: MANIFEST,
      canvas: fakeCanvas(),
      transitionMs: 300,
      now: () => 0,
      adapterOptions: {
        runtimeLoader: async () => runtime,
        fetchBytes: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(16),
        }),
        document: null,
        log: () => {},
      },
    });

    const adapter = stage.adapter as RiveAdapter;
    expect(adapter.getDiagnostics().expressionKey).toBe("neutral");

    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        entity_id: ENTITY,
        emotional_state: "joy",
        facial_expression: "smile",
        expression_key: "joy",
      },
      t: 0,
    });
    stage.tick(16);

    expect(adapter.getDiagnostics().expressionKey).toBe("joy");
    const session = runtime.instances[0]!;
    expect(session.byName("expr_joy")?.writes).toEqual([true]);
    expect(session.byName("expr_neutral")?.writes).toEqual([true, false]);

    // The stage writes the mouth last, from `setSpeaking` — and only while a
    // speaking window is open.
    stage.dispatch({ type: "host/playback", payload: { active: true }, t: 16 });
    stage.setSpeaking("aa", 0.5);
    stage.tick(32);
    expect(session.byName("mouth_aa")?.writes).toEqual([0.5]);
    expect(runtime.timeline.map((event) => event.input)).toEqual([
      "expr_neutral",
      "expr_neutral",
      "expr_joy",
      "mouth_aa",
    ]);
  });

  it("turns a runtime failure into the stage's mount error path", async () => {
    const failing = vi.fn(async () => {
      throw new Error("no wasm");
    });
    await expect(
      createStage({
        variant: "rive",
        manifest: MANIFEST,
        canvas: fakeCanvas(),
        now: () => 0,
        adapterOptions: { runtimeLoader: failing, document: null, log: () => {} },
      }),
    ).rejects.toMatchObject({ code: "mount_failed" });
  });
});
