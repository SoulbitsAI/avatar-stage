import { describe, expect, it, vi } from "vitest";

import { STAGE_LOCAL_EVENT_TYPE } from "../../../src/events.js";
import {
  createInitialState,
  reduce,
  type AvatarStageState,
} from "../../../src/reducer.js";
import type { CharacterExpressionPayload } from "../../../src/events.js";
import {
  RIVE_TRANSITION_BUDGET,
  RiveAdapter,
  RiveAdapterError,
  type RiveAdapterOptions,
} from "../../../src/adapters/rive/adapter.js";
import type { RiveRuntimeLoader } from "../../../src/adapters/rive/runtime.js";
import { FakeRuntime, fakeCanvas, type FakeInputSpec, type FakeRuntimeSpec } from "./fakes.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";

/** The state-machine inputs the test rig exposes. */
const INPUTS: FakeInputSpec[] = [
  { name: "expr_neutral", type: "bool" },
  { name: "expr_joy", type: "bool" },
  { name: "expr_wink", type: "bool" },
  { name: "expression", type: "number", value: 0 },
  { name: "is_bowing", type: "bool" },
  { name: "mouth_aa", type: "number", value: 0 },
  { name: "mouth_MB", type: "bool" },
  { name: "mouth_sil", type: "number", value: 0 },
  { name: "on_speak", type: "trigger" },
  { name: "on_listen", type: "trigger" },
];

const AUTHORED = {
  artboard: "Character",
  stateMachine: "Main",
  defaultState: "neutral",
  mappings: {
    neutral: { input: "expr_neutral", value: true },
    joy: { input: "expr_joy", value: true },
    wink: { input: "expr_wink", value: true },
    anger: { input: "expression", value: 0.25 },
  },
  visemes: { aa: "mouth_aa", MB: "mouth_MB", sil: "mouth_sil" },
  stances: { bow: { input: "is_bowing", value: true } },
  triggers: { speaking: "on_speak", listening: "on_listen" },
};

const MANIFEST = {
  id: "binding-rive",
  variant: "rive",
  library_item_id: "item-1",
  manifest: AUTHORED,
  assets: [
    { id: "riv", kind: "riv", mime: "application/octet-stream", url: "/api/avatar/assets/riv" },
  ],
};

function stateWith(options: {
  expression?: string;
  stance?: string | null;
  speaking?: boolean;
  listening?: boolean;
  thinking?: boolean;
} = {}): AvatarStageState {
  let state = createInitialState({ entityId: ENTITY });
  const payload: Record<string, unknown> = {
    entity_id: ENTITY,
    emotional_state: "calm",
    facial_expression: "x",
  };
  if (options.expression !== undefined) payload.expression_key = options.expression;
  if (options.stance !== undefined) payload.stance_key = options.stance ?? "";
  if (options.expression !== undefined || options.stance !== undefined) {
    state = reduce(state, {
      type: "AI_EXPRESSION_UPDATE",
      payload: payload as unknown as CharacterExpressionPayload,
      t: 0,
    });
  }
  if (options.speaking !== undefined) {
    state = reduce(state, {
      type: STAGE_LOCAL_EVENT_TYPE.HOST_PLAYBACK,
      payload: { active: options.speaking },
      t: 0,
    });
  }
  if (options.listening !== undefined) {
    state = reduce(state, {
      type: options.listening ? "STT_SPEECH_STARTED" : "STT_SPEECH_STOPPED",
      payload: {},
      t: 0,
    });
  }
  if (options.thinking !== undefined) {
    state = reduce(state, {
      type: "TYPING_INDICATOR",
      payload: { entity_id: ENTITY, is_typing: options.thinking },
      t: 0,
    });
  }
  return state;
}

interface MakeAdapterOptions {
  spec?: FakeRuntimeSpec;
  options?: Partial<RiveAdapterOptions>;
  manifest?: unknown;
}

function makeAdapter(overrides: MakeAdapterOptions = {}) {
  const runtime = new FakeRuntime({
    inputs: INPUTS,
    artboards: [{ name: "Character", stateMachines: ["Main"] }],
    ...overrides.spec,
  });
  const runtimeLoader = vi.fn<RiveRuntimeLoader>(async () => runtime);
  const log = vi.fn();
  const fetchBytes = vi.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => new ArrayBuffer(16),
  }));
  const adapter = new RiveAdapter(
    { transitionMs: 300, now: () => 0 },
    {
      runtimeLoader,
      fetchBytes,
      document: null,
      log,
      ...overrides.options,
    },
  );
  return { adapter, runtime, runtimeLoader, log, fetchBytes, manifest: overrides.manifest ?? MANIFEST };
}

async function mounted(overrides: MakeAdapterOptions & { state?: AvatarStageState } = {}) {
  const harness = makeAdapter(overrides);
  await harness.adapter.loadAppearance((overrides.manifest ?? MANIFEST) as never);
  await harness.adapter.mount(fakeCanvas(), overrides.state ?? stateWith({ expression: "neutral" }));
  const session = harness.runtime.instances[0];
  if (!session) throw new Error("the fake runtime never created a state-machine instance");
  return { ...harness, session };
}

function input(session: { byName(name: string): { writes: unknown[]; fires: number } | null }, name: string) {
  const found = session.byName(name);
  if (!found) throw new Error(`no input "${name}"`);
  return found;
}

describe("rive adapter registration + lazy runtime", () => {
  it("does not load the peer runtime until mount", async () => {
    const { adapter, runtimeLoader, runtime } = makeAdapter();
    await adapter.loadAppearance(MANIFEST as never);
    expect(runtimeLoader).not.toHaveBeenCalled();
    expect(runtime.loads).toHaveLength(0);

    await adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }));
    expect(runtimeLoader).toHaveBeenCalledTimes(1);
    expect(runtime.loads).toHaveLength(1);
  });

  it("loads the runtime once per adapter (appearance swaps reuse it)", async () => {
    const { adapter, runtimeLoader } = await mounted();
    await adapter.loadAppearance(MANIFEST as never);
    expect(runtimeLoader).toHaveBeenCalledTimes(1);
  });

  it("reports the state-machine transition budget", async () => {
    const { adapter } = await mounted();
    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.budget).toBe("state-machine");
    expect(RIVE_TRANSITION_BUDGET).toBe("state-machine");
    expect(diagnostics.transitionMs).toBe(300);
    expect(diagnostics.status).toBe("ready");
    expect(diagnostics.artboardName).toBe("Character");
    expect(diagnostics.stateMachineName).toBe("Main");
    expect(diagnostics.inputCount).toBe(INPUTS.length);
  });
});

describe("expression + stance mapping", () => {
  it("applies the initial expression on mount", async () => {
    const { session, adapter } = await mounted({
      state: stateWith({ expression: "neutral" }),
    });
    expect(input(session, "expr_neutral").writes).toEqual([true]);
    expect(adapter.getDiagnostics().expressionKey).toBe("neutral");
    expect(adapter.getDiagnostics().renderFrames).toBe(1);
  });

  it("sets the boolean input for a changed expression and releases the old one", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });

    adapter.transition(stateWith({ expression: "joy" }), {
      crossfadeMs: 300,
      reason: "expression",
    });

    expect(input(session, "expr_joy").writes).toEqual([true]);
    expect(input(session, "expr_neutral").writes).toEqual([true, false]);
    expect(adapter.getDiagnostics().expressionKey).toBe("joy");
  });

  it("writes a number input with the manifest value", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });
    adapter.transition(stateWith({ expression: "anger" }), {
      crossfadeMs: 0,
      reason: "expression",
    });
    expect(input(session, "expression").writes).toEqual([0.25]);
  });

  it("applies and clears a stance", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });

    adapter.transition(stateWith({ expression: "neutral", stance: "bow" }), {
      crossfadeMs: 300,
      reason: "expression",
    });
    expect(input(session, "is_bowing").writes).toEqual([true]);
    expect(adapter.getDiagnostics().stanceKey).toBe("bow");

    adapter.transition(stateWith({ expression: "neutral", stance: null }), {
      crossfadeMs: 300,
      reason: "expression",
    });
    expect(input(session, "is_bowing").writes).toEqual([true, false]);
    expect(adapter.getDiagnostics().stanceKey).toBeNull();
  });

  it("does not write inputs when the state is unchanged (diffing)", async () => {
    const { adapter, session, runtime } = await mounted({
      state: stateWith({ expression: "joy" }),
    });
    const timelinesBefore = runtime.timeline.length;
    const advancesBefore = session.advances.length;

    const same = stateWith({ expression: "joy" });
    adapter.transition(same, { crossfadeMs: 300, reason: "expression" });
    adapter.update(same, 16);
    adapter.update(same, 16);

    expect(runtime.timeline.length).toBe(timelinesBefore);
    expect(session.advances.length).toBe(advancesBefore + 2);
  });

  it("re-sets a shared boolean input so the state machine sees the edge", async () => {
    const shared = {
      ...MANIFEST,
      manifest: {
        ...AUTHORED,
        mappings: {
          neutral: { input: "expr_neutral", value: true },
          joy: { input: "expr_neutral", value: true },
        },
      },
    };
    const { adapter, session } = await mounted({ manifest: shared, state: stateWith({ expression: "neutral" }) });

    adapter.transition(stateWith({ expression: "joy" }), {
      crossfadeMs: 300,
      reason: "expression",
    });

    // Same input, same value: it is written again (not released/skipped).
    expect(input(session, "expr_neutral").writes).toEqual([true, true]);
    expect(adapter.getDiagnostics().expressionKey).toBe("joy");
  });

  it("steps an unknown expression to neutral once (decision #4)", async () => {
    const { adapter, session, log } = await mounted({ state: stateWith({ expression: "neutral" }) });

    adapter.transition(stateWith({ expression: "excited" }), {
      crossfadeMs: 300,
      reason: "expression",
    });
    expect(adapter.getDiagnostics().expressionKey).toBe("neutral");
    expect(adapter.getDiagnostics().fallbacks).toBeGreaterThan(0);
    expect(input(session, "expr_neutral").writes.length).toBe(2);

    const logCalls = log.mock.calls.length;
    adapter.transition(stateWith({ expression: "excited" }), {
      crossfadeMs: 300,
      reason: "expression",
    });
    expect(log.mock.calls.length).toBe(logCalls);
  });

  it("resolves a plugin-namespaced key to the authored mapping", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });

    adapter.transition(
      stateWith({ expression: "plugin:soulbits.desktop.ui:wink" }),
      { crossfadeMs: 300, reason: "expression" },
    );

    expect(input(session, "expr_wink").writes).toEqual([true]);
    expect(adapter.getDiagnostics().expressionKey).toBe("wink");
    expect(adapter.getDiagnostics().fallbacks).toBe(0);
  });
});

describe("visemes (composited last)", () => {
  it("writes the viseme input only from setSpeaking, after the pose", async () => {
    const { adapter, runtime, session } = await mounted({
      state: stateWith({ expression: "neutral" }),
    });
    runtime.timeline.length = 0;

    adapter.update(stateWith({ expression: "joy" }), 16);
    expect(input(session, "mouth_aa").writes).toEqual([]);

    adapter.setSpeaking("aa", 0.6);
    expect(input(session, "mouth_aa").writes).toEqual([0.6]);

    const names = runtime.timeline.map((event) => event.input);
    // The pose is fully written (old expression released, new one set) before
    // the mouth channel: compositing-last by construction.
    expect(names).toEqual(["expr_neutral", "expr_joy", "mouth_aa"]);
  });

  it("scales numeric viseme inputs and gates boolean ones by amplitude", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });

    adapter.setSpeaking("aa", 0.5);
    adapter.setSpeaking("MB", 0.4);
    expect(input(session, "mouth_MB").writes).toEqual([true]);

    adapter.setSpeaking("MB", 0);
    expect(input(session, "mouth_MB").writes).toEqual([true, false]);
  });

  it("maps silence to the `sil` entry when the manifest declares one", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });
    adapter.setSpeaking("aa", 0.6);
    adapter.setSpeaking(null, 0);
    expect(input(session, "mouth_sil").writes).toEqual([0]);
    expect(adapter.getDiagnostics().viseme).toBe("sil");
  });

  it("logs a debug no-op for an unmapped viseme", async () => {
    const { adapter, log, session } = await mounted({ state: stateWith({ expression: "neutral" }) });
    adapter.setSpeaking("O", 0.5);
    expect(session.byName("mouth_O")).toBeNull();
    expect(
      log.mock.calls.some(([message]) => String(message).includes('viseme "O" has no mapping')),
    ).toBe(true);
  });

  it("does not rewrite the mouth when neither viseme nor amplitude changed", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });
    adapter.setSpeaking("aa", 0.4);
    adapter.setSpeaking("aa", 0.4);
    expect(input(session, "mouth_aa").writes).toHaveLength(1);
  });
});

describe("activity triggers", () => {
  it("fires the speaking trigger on the rising edge only", async () => {
    const { adapter, session } = await mounted({ state: stateWith({ expression: "neutral" }) });

    adapter.update(stateWith({ expression: "neutral", speaking: true }), 16);
    adapter.update(stateWith({ expression: "neutral", speaking: true }), 16);
    expect(input(session, "on_speak").fires).toBe(1);

    adapter.update(stateWith({ expression: "neutral", speaking: false }), 16);
    adapter.update(stateWith({ expression: "neutral", speaking: true }), 16);
    expect(input(session, "on_speak").fires).toBe(2);
  });

  it("fires the listening trigger and debug-logs an undeclared one", async () => {
    const { adapter, log, session } = await mounted({ state: stateWith({ expression: "neutral" }) });

    adapter.update(stateWith({ expression: "neutral", listening: true }), 16);
    expect(input(session, "on_listen").fires).toBe(1);

    adapter.update(stateWith({ expression: "neutral", listening: true, thinking: true }), 16);
    expect(
      log.mock.calls.some(([message]) => String(message).includes("no `thinking` trigger")),
    ).toBe(true);
  });
});

describe("trigger writes on the pinned runtime shape (no SMIInput#fire)", () => {
  /**
   * `@rive-app/canvas-advanced@2.54.0` declares `SMIInput#fire()` in its `.d.ts`
   * but its prototype only has `type`, `name`, `asBool`, `asNumber`,
   * `asTrigger`: the trigger pointer from `asTrigger()` is what fires. These
   * inputs model that shape, so a regression back to `input.fire()` fails all
   * three trigger sites.
   */
  const RUNTIME_SHAPE: FakeInputSpec[] = [
    ...INPUTS.filter((spec) => spec.name !== "on_speak" && spec.name !== "on_listen"),
    { name: "on_speak", type: "trigger", noDirectFire: true },
    { name: "on_listen", type: "trigger", noDirectFire: true },
    { name: "expr_trigger", type: "trigger", noDirectFire: true },
    { name: "mouth_trigger", type: "trigger", noDirectFire: true },
  ];

  it("fires an expression-mapped trigger through asTrigger().fire()", async () => {
    const manifest = {
      ...MANIFEST,
      manifest: {
        ...AUTHORED,
        mappings: { ...AUTHORED.mappings, flare: { input: "expr_trigger", value: true } },
      },
    };
    const { adapter, session } = await mounted({
      spec: { inputs: RUNTIME_SHAPE },
      manifest,
      state: stateWith({ expression: "neutral" }),
    });

    adapter.transition(stateWith({ expression: "flare" }), {
      crossfadeMs: 300,
      reason: "expression",
    });

    expect(input(session, "expr_trigger").fires).toBe(1);
    expect(adapter.getDiagnostics().triggerFires).toBe(1);
  });

  it("fires a viseme-mapped trigger on the changed viseme only", async () => {
    const manifest = {
      ...MANIFEST,
      manifest: { ...AUTHORED, visemes: { ...AUTHORED.visemes, E: "mouth_trigger" } },
    };
    const { adapter, session } = await mounted({
      spec: { inputs: RUNTIME_SHAPE },
      manifest,
      state: stateWith({ expression: "neutral" }),
    });

    adapter.setSpeaking("E", 0.5);
    expect(input(session, "mouth_trigger").fires).toBe(1);

    adapter.setSpeaking("E", 0.5);
    expect(input(session, "mouth_trigger").fires).toBe(1);
  });

  it("fires an activity trigger through asTrigger().fire() and counts it", async () => {
    const { adapter, session } = await mounted({
      spec: { inputs: RUNTIME_SHAPE },
      state: stateWith({ expression: "neutral" }),
    });

    adapter.update(stateWith({ expression: "neutral", listening: true }), 16);
    adapter.update(stateWith({ expression: "neutral", listening: true, speaking: true }), 16);

    expect(input(session, "on_listen").fires).toBe(1);
    expect(input(session, "on_speak").fires).toBe(1);
    expect(adapter.getDiagnostics().triggerFires).toBe(2);
  });
});

describe("fallbacks", () => {
  it("degrades a missing artboard + state machine to the first ones with a log", async () => {
    const { adapter, session, log } = await mounted({
      spec: { artboards: [{ name: "Other", stateMachines: ["Alt"] }] },
      state: stateWith({ expression: "neutral" }),
    });
    expect(session.name).toBe("Alt");
    expect(adapter.getDiagnostics().artboardName).toBe("Other");
    expect(adapter.getDiagnostics().status).toBe("degraded");
    expect(
      log.mock.calls.some(([message]) => String(message).includes('artboard "Character" not found')),
    ).toBe(true);
    expect(
      log.mock.calls.some(([message]) => String(message).includes('state machine "Main" not found')),
    ).toBe(true);
  });

  it("survives a file with no artboards as a failed session", async () => {
    const { adapter } = makeAdapter({ spec: { artboards: [] } });
    await adapter.loadAppearance(MANIFEST as never);
    await expect(adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }))).rejects.toMatchObject({
      code: "artboard_missing",
    });
    expect(adapter.getDiagnostics().status).toBe("failed");
  });

  it("renders the artboard when the file has no state machine", async () => {
    const harness = makeAdapter({ spec: { artboards: [{ name: "Character", stateMachines: [] }] } });
    await harness.adapter.loadAppearance(MANIFEST as never);
    await harness.adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }));

    expect(harness.adapter.getDiagnostics().status).toBe("degraded");
    expect(harness.adapter.getDiagnostics().inputCount).toBe(0);

    harness.adapter.update(stateWith({ expression: "joy" }), 16);
    harness.adapter.setSpeaking("aa", 0.5);
    expect(harness.runtime.renderers[0]?.draws).toBe(2);
    expect(harness.runtime.renderers[0]?.frames).toBe(2);
  });

  it("logs a no-op when a manifest mapping names an input the rig lacks", async () => {
    const manifest = {
      ...MANIFEST,
      manifest: { ...AUTHORED, mappings: { neutral: { input: "nope", value: true } } },
    };
    const { adapter, log } = await mounted({ manifest, state: stateWith({ expression: "neutral" }) });
    expect(
      log.mock.calls.some(([message]) => String(message).includes('input "nope" is not on the state machine')),
    ).toBe(true);
    expect(adapter.getDiagnostics().inputCount).toBe(INPUTS.length);
  });

  it("mounts without a source as a non-fatal no-source appearance", async () => {
    const manifest = { id: "binding-rive", variant: "rive", manifest: AUTHORED };
    const harness = makeAdapter({ manifest });
    await harness.adapter.loadAppearance(manifest as never);
    await harness.adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }));
    expect(harness.adapter.getDiagnostics().status).toBe("no-source");
    expect(harness.adapter.getDiagnostics().artboardName).toBeNull();
    expect(harness.runtime.loads).toHaveLength(0);
  });
});

describe("error path", () => {
  it("surfaces a missing peer runtime through mount", async () => {
    const runtimeLoader = vi.fn(async () => {
      throw new Error("Cannot find module '@rive-app/canvas-advanced'");
    });
    const adapter = new RiveAdapter(
      { transitionMs: 300, now: () => 0 },
      { runtimeLoader, document: null, log: () => {} },
    );
    await adapter.loadAppearance(MANIFEST as never);
    await expect(adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }))).rejects.toBeInstanceOf(
      RiveAdapterError,
    );
    await expect(adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }))).rejects.toMatchObject({
      code: "runtime_unavailable",
    });
    expect(adapter.getDiagnostics().status).toBe("failed");
  });

  it("surfaces a decode failure through mount", async () => {
    const { adapter } = makeAdapter({ spec: { failLoad: new Error("bad .riv") } });
    await adapter.loadAppearance(MANIFEST as never);
    await expect(adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }))).rejects.toMatchObject({
      code: "file_load_failed",
    });
  });

  it("surfaces a bytes fetch failure", async () => {
    const adapter = new RiveAdapter(
      { transitionMs: 300, now: () => 0 },
      {
        runtimeLoader: async () => new FakeRuntime({ inputs: INPUTS }),
        fetchBytes: async () => ({
          ok: false,
          status: 404,
          arrayBuffer: async () => new ArrayBuffer(0),
        }),
        document: null,
        log: () => {},
      },
    );
    await adapter.loadAppearance(MANIFEST as never);
    await expect(adapter.mount(fakeCanvas(), stateWith({ expression: "neutral" }))).rejects.toMatchObject({
      code: "bytes_fetch_failed",
    });
  });
});

describe("value writes on the pinned runtime shape (no SMIInput#value)", () => {
  /**
   * `@rive-app/canvas-advanced@2.54.0` has no `SMIInput#value` and its
   * `SMIInput` export carries no type constants (`SMIInput.bool === undefined`).
   * The value lives only on the `asBool()` / `asNumber()` pointer, so a flat
   * `input.value = x` is a silent no-op — these inputs model exactly that and
   * fail if the adapter ever writes the base input again.
   */
  it("writes an expression boolean through asBool() and releases the previous key", async () => {
    const { adapter, session } = await mounted({
      spec: { inputs: INPUTS, pinnedInputs: true },
      state: stateWith({ expression: "neutral" }),
    });

    adapter.transition(stateWith({ expression: "joy" }), {
      crossfadeMs: 300,
      reason: "expression",
    });

    expect(input(session, "expr_joy").writes).toEqual([true]);
    // written true at mount (the neutral default), then released to false.
    expect(input(session, "expr_neutral").writes).toEqual([true, false]);
    expect(adapter.getDiagnostics().expressionWrites).toBe(2);
  });

  it("writes a number expression mapping through asNumber()", async () => {
    const { adapter, session } = await mounted({
      spec: { inputs: INPUTS, pinnedInputs: true },
      state: stateWith({ expression: "neutral" }),
    });

    adapter.transition(stateWith({ expression: "anger" }), {
      crossfadeMs: 300,
      reason: "expression",
    });

    expect(input(session, "expression").writes).toEqual([0.25]);
  });

  it("writes the viseme number through asNumber() and releases it on silence", async () => {
    const { adapter, session } = await mounted({
      spec: { inputs: INPUTS, pinnedInputs: true },
      state: stateWith({ expression: "neutral" }),
    });

    adapter.setSpeaking("aa", 0.8);
    expect(input(session, "mouth_aa").writes).toEqual([0.8]);

    adapter.setSpeaking(null, 0);
    expect(input(session, "mouth_aa").writes.at(-1)).toBe(0);
    expect(input(session, "mouth_sil").writes.at(-1)).toBe(0);
    expect(adapter.getDiagnostics().visemeWrites).toBeGreaterThanOrEqual(2);
  });

  it("classifies the three kinds from the specialization pointers", async () => {
    const { adapter, session } = await mounted({
      spec: {
        inputs: [
          { name: "a_bool", type: "bool" },
          { name: "a_number", type: "number", value: 0 },
          { name: "a_trigger", type: "trigger" },
        ],
        pinnedInputs: true,
      },
      state: stateWith({ expression: "neutral" }),
    });

    // A trigger still fires through asTrigger().fire(); bools/numbers write via
    // their pointers (a misclassification shows up as a fire or no write).
    (adapter as unknown as { applyActivityTrigger(name: string, label: string, active: boolean): void })
      .applyActivityTrigger("a_trigger", "speaking", true);
    expect(input(session, "a_trigger").fires).toBe(1);
    expect(input(session, "a_bool").writes).toEqual([]);
  });
});

describe("teardown", () => {
  it("frees the renderer, state machine, artboard and file", async () => {
    const { adapter, runtime, session } = await mounted({
      state: stateWith({ expression: "neutral" }),
    });
    const renderer = runtime.renderers[0]!;
    const file = runtime.files[0]!;

    adapter.destroy();
    expect(session.deleted).toBe(true);
    expect(renderer.deleted).toBe(true);
    expect(file.artboards[0]?.deleted).toBe(true);
    expect(file.unrefed).toBe(true);
    expect(adapter.getDiagnostics().status).toBe("destroyed");

    // Idempotent, and updates after destroy are ignored.
    expect(() => adapter.destroy()).not.toThrow();
    expect(() => adapter.update(stateWith({ expression: "joy" }), 16)).not.toThrow();
    expect(adapter.getDiagnostics().renderFrames).toBe(1);
  });

  it("swaps appearances without leaking the previous session", async () => {
    const { adapter, runtime } = await mounted({ state: stateWith({ expression: "neutral" }) });
    const first = runtime.instances[0]!;
    const firstRenderer = runtime.renderers[0]!;

    await adapter.loadAppearance(MANIFEST as never);

    expect(first.deleted).toBe(true);
    expect(firstRenderer.deleted).toBe(true);
    expect(runtime.instances).toHaveLength(2);
    expect(runtime.renderers).toHaveLength(2);
    expect(adapter.getDiagnostics().status).toBe("ready");
  });

  it("creates a canvas under a container target", async () => {
    const canvas = fakeCanvas(320, 240);
    const container = {
      clientWidth: 320,
      clientHeight: 240,
      appendChild: vi.fn(),
    } as unknown as HTMLElement;
    const documentLike = { createElement: () => canvas } as unknown as Document;

    const { adapter } = makeAdapter({ options: { document: documentLike } });
    await adapter.loadAppearance(MANIFEST as never);
    await adapter.mount(container, stateWith({ expression: "neutral" }));

    expect(container.appendChild).toHaveBeenCalledWith(canvas);
    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(240);
  });
});
