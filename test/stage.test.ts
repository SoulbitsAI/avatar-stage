import { afterEach, describe, expect, it } from "vitest";

import {
  DuplicateAdapterError,
  TRANSITION_BUDGETS,
  TRANSITION_BUDGET_RANGE,
  getAdapterFactory,
  hasAdapter,
  listAdapterVariants,
  registerAdapter,
  resetAdapterRegistry,
  resolveTransitionMs,
  unregisterAdapter,
  type AdapterCreateOptions,
  type AppearanceManifest,
  type StageAdapter,
  type StageMountTarget,
} from "../src/adapter.js";
import { StageError, createStage, type CreateStageOptions, type Stage } from "../src/stage.js";
import type { AvatarStageState } from "../src/reducer.js";
import type { StageEvent } from "../src/events.js";
import { avatarStateSnapshot, entityUtterance } from "./fixtures/engine-payloads.js";
import type { Viseme } from "../src/viseme.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";

interface RecordedCall {
  name: string;
  payload?: unknown;
}

class RecordingAdapter implements StageAdapter {
  readonly variant = "fake";
  readonly calls: RecordedCall[] = [];
  readonly mounted: StageMountTarget[] = [];
  transitionCount = 0;
  destroyed = false;
  options: AdapterCreateOptions | null = null;

  mount(target: StageMountTarget): void {
    this.mounted.push(target);
    this.calls.push({ name: "mount" });
  }

  update(state: AvatarStageState, dtMs: number): void {
    this.calls.push({ name: "update", payload: { state, dtMs } });
  }

  setSpeaking(viseme: Viseme | null, amplitude: number): void {
    this.calls.push({ name: "setSpeaking", payload: { viseme, amplitude } });
  }

  loadAppearance(manifest: AppearanceManifest): void {
    this.calls.push({ name: "loadAppearance", payload: manifest });
  }

  transition(state: AvatarStageState, options: { crossfadeMs: number; reason: string }): void {
    this.transitionCount += 1;
    this.calls.push({ name: "transition", payload: { state, options } });
  }

  destroy(): void {
    this.destroyed = true;
    this.calls.push({ name: "destroy" });
  }

  names(): string[] {
    return this.calls.map((call) => call.name);
  }
}

function installFake(options: { override?: boolean } = {}): RecordingAdapter {
  const adapter = new RecordingAdapter();
  registerAdapter("fake", (createOptions) => {
    adapter.options = createOptions;
    return adapter;
  }, options);
  return adapter;
}

function manifest(variant = "fake"): AppearanceManifest {
  return {
    id: "binding-1",
    variant,
    library_item_id: "item-1",
    label: "Test",
    assets: [{ id: "poster-1", kind: "poster", url: "poster.webp" }],
    "x-vendor-field": { anything: true },
  };
}

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

async function created(options: Partial<CreateStageOptions> = {}): Promise<{
  stage: Stage;
  adapter: RecordingAdapter;
}> {
  const adapter = installFake();
  const stage = await createStage({
    variant: "fake",
    manifest: manifest(),
    transitionMs: 200,
    now: () => 0,
    ...options,
  });
  return { stage, adapter };
}

afterEach(() => {
  resetAdapterRegistry();
});

describe("adapter registry", () => {
  it("registers, looks up, lists and unregisters", () => {
    const adapter = installFake();
    expect(hasAdapter("FAKE")).toBe(true);
    expect(listAdapterVariants()).toEqual(["fake"]);
    const factory = getAdapterFactory("fake");
    expect(factory).toBeTypeOf("function");
    expect(factory?.({ transitionMs: 0, now: () => 0 })).toBe(adapter);
    expect(unregisterAdapter("fake")).toBe(true);
    expect(hasAdapter("fake")).toBe(false);
  });

  it("rejects a duplicate registration unless override is set", () => {
    installFake();
    expect(() => registerAdapter("fake", () => new RecordingAdapter())).toThrowError(
      DuplicateAdapterError,
    );
    expect(() =>
      registerAdapter("fake", () => new RecordingAdapter(), { override: true }),
    ).not.toThrow();
  });
});

describe("transition budgets", () => {
  it("pins the R4 budgets", () => {
    expect(TRANSITION_BUDGETS.desktop).toBe(300);
    expect(TRANSITION_BUDGETS.reducedMotion).toBe(0);
    expect(TRANSITION_BUDGETS.phone).toBeGreaterThanOrEqual(TRANSITION_BUDGET_RANGE.phone.min);
    expect(TRANSITION_BUDGETS.phone).toBeLessThanOrEqual(TRANSITION_BUDGET_RANGE.phone.max);
    expect(resolveTransitionMs("desktop")).toBe(300);
    expect(resolveTransitionMs("phone")).toBe(200);
    expect(resolveTransitionMs("phone", { reducedMotion: true })).toBe(0);
    expect(resolveTransitionMs(250)).toBe(250);
    expect(resolveTransitionMs(-10)).toBe(0);
  });
});

describe("createStage", () => {
  it("rejects an unregistered variant", async () => {
    await expect(createStage({ variant: "nope" })).rejects.toMatchObject({
      name: "StageError",
      code: "adapter_not_registered",
    });
  });

  it("mounts, loads the manifest and exposes the budget", async () => {
    const target = { tagName: "DIV" } as unknown as StageMountTarget;
    const { stage, adapter } = await created({ canvas: target });
    expect(stage.variant).toBe("fake");
    expect(stage.transitionMs).toBe(200);
    expect(adapter.mounted).toEqual([target]);
    expect(adapter.names()).toContain("loadAppearance");
    expect(stage.getManifest()).toEqual(manifest());
    expect(adapter.options?.transitionMs).toBe(200);
    expect(stage.snapshot().expression.key).toBe("neutral");
  });

  it("fetches a manifest through the injected fetch", async () => {
    installFake();
    const urls: string[] = [];
    const stage = await createStage({
      variant: "fake",
      manifestUrl: "https://engine.local/api/avatar/appearances/1/manifest",
      fetchImpl: async (url) => {
        urls.push(url);
        return jsonResponse(manifest());
      },
      now: () => 0,
    });
    expect(urls).toEqual(["https://engine.local/api/avatar/appearances/1/manifest"]);
    expect(stage.getManifest()?.id).toBe("binding-1");
  });

  it("reports fetch and validation failures with typed errors", async () => {
    installFake();
    await expect(
      createStage({
        variant: "fake",
        manifestUrl: "https://engine.local/x",
        fetchImpl: async () => jsonResponse({}, 500),
        now: () => 0,
      }),
    ).rejects.toMatchObject({ code: "manifest_fetch_failed" });

    await expect(
      createStage({
        variant: "fake",
        manifestUrl: "https://engine.local/x",
        fetchImpl: async () => jsonResponse({ variant: "fake" }),
        now: () => 0,
      }),
    ).rejects.toMatchObject({ code: "manifest_invalid" });

    await expect(
      createStage({
        variant: "fake",
        manifestUrl: "https://engine.local/x",
        fetchImpl: async () => jsonResponse(manifest("sheet")),
        now: () => 0,
      }),
    ).rejects.toMatchObject({ code: "manifest_variant_mismatch" });
  });

  it("rejects a mismatched inline manifest", async () => {
    installFake();
    await expect(
      createStage({ variant: "fake", manifest: manifest("vrm"), now: () => 0 }),
    ).rejects.toMatchObject({ code: "manifest_variant_mismatch" });
  });

  it("rejects a StageError when dispatching after destroy", async () => {
    const { stage } = await created();
    stage.destroy();
    expect(() => stage.dispatch({ type: "STT_SPEECH_STARTED" })).toThrowError(StageError);
  });

  it("destroys the adapter once", async () => {
    const { stage, adapter } = await created();
    stage.destroy();
    stage.destroy();
    expect(adapter.destroyed).toBe(true);
    expect(adapter.names().filter((name) => name === "destroy")).toHaveLength(1);
  });
});

describe("frame loop", () => {
  it("feeds the reducer output to the adapter at tick cadence", async () => {
    const { stage, adapter } = await created({ transitionMs: 300 });
    adapter.calls.length = 0;

    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        emotional_state: "happy",
        facial_expression: "normal",
        expression_key: "joy",
        stance_key: "relaxed",
        source: "turn",
      },
      t: 10,
    });
    stage.tick(10);

    const names = adapter.names();
    expect(names).toEqual(["transition", "update", "setSpeaking"]);
    const transition = adapter.calls[0];
    expect(transition?.payload).toMatchObject({ options: { crossfadeMs: 300, reason: "expression" } });
    expect(adapter.calls[1]?.payload).toMatchObject({ dtMs: 0 });

    adapter.calls.length = 0;
    stage.tick(26);
    expect(adapter.calls.map((call) => call.name)).toEqual(["update", "setSpeaking"]);
    expect(adapter.calls[0]?.payload).toMatchObject({ dtMs: 16 });
  });

  it("composites the viseme after the pose on every frame", async () => {
    const { stage, adapter } = await created();
    stage.dispatch({ type: "host/playback", payload: { active: true } });
    stage.setSpeaking("PP", 0.7);
    stage.tick(0);
    stage.tick(16);

    const visemeCalls = adapter.calls.filter((call) => call.name === "setSpeaking");
    const visemeCall = visemeCalls[visemeCalls.length - 1];
    expect(visemeCall?.payload).toMatchObject({ viseme: "MB", amplitude: 0.7 });
    const lastTickNames = adapter.names().slice(-2);
    expect(lastTickNames).toEqual(["update", "setSpeaking"]);
  });

  it("closes a stale speaking window when its duration elapses", async () => {
    const { stage } = await created();
    stage.dispatch({ type: "ENTITY_UTTERANCE", payload: entityUtterance, t: 0 });
    stage.tick(0);
    expect(stage.snapshot().speaking.active).toBe(true);
    expect(stage.snapshot().speaking.until).toBe(3400);

    stage.tick(3399);
    expect(stage.snapshot().speaking.active).toBe(true);

    stage.tick(3400);
    expect(stage.snapshot().speaking.active).toBe(false);
    expect(stage.snapshot().speaking.viseme).toBeNull();
  });

  it("closes a stale speaking window with the default host clock (Date.now)", async () => {
    // No injected `now`: the documented default is Date.now, the same domain
    // host event timestamps (`t`) use. Before the fix the default was
    // performance.now(), so `until` (Date.now + duration) was never reached.
    installFake();
    const stage = await createStage({
      variant: "fake",
      manifest: manifest(),
      transitionMs: 200,
    });
    const past = Date.now() - 10_000;
    stage.dispatch({
      type: "ENTITY_UTTERANCE",
      payload: { ...entityUtterance, audio_duration: 1 },
      t: past,
    });
    stage.tick();
    expect(stage.snapshot().speaking.active).toBe(true);

    // Next tick: `now` (Date.now) is past `until` (past + 1000) -> auto-close.
    stage.tick();
    expect(stage.snapshot().speaking.active).toBe(false);
    expect(stage.snapshot().speaking.viseme).toBeNull();
  });

  it("replays a snapshot through applySnapshot", async () => {
    const { stage } = await created();
    stage.applySnapshot(avatarStateSnapshot);
    stage.tick(0);
    const state = stage.snapshot();
    expect(state.entityId).toBe(ENTITY);
    expect(state.expression.key).toBe("joy");
    expect(state.appearance?.bindingId).toBe("0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6081");
  });

  it("starts and stops with the injected scheduler", async () => {
    const callbacks: Array<() => void> = [];
    let cancelled = 0;
    const scheduler = (callback: () => void) => {
      callbacks.push(callback);
      return () => {
        cancelled += 1;
      };
    };
    const { stage, adapter } = await created({ scheduler });
    adapter.calls.length = 0;

    stage.start();
    expect(stage.isRunning()).toBe(true);
    expect(callbacks).toHaveLength(1);

    stage.dispatch({ type: "STT_SPEECH_STARTED" });
    const frame = callbacks.shift();
    frame?.();
    expect(stage.snapshot().listening).toBe(true);
    expect(adapter.names()).toContain("update");
    expect(callbacks).toHaveLength(1);

    stage.stop();
    expect(stage.isRunning()).toBe(false);
    expect(cancelled).toBeGreaterThan(0);
  });

  it("auto-starts when asked", async () => {
    const callbacks: Array<() => void> = [];
    const { stage } = await created({
      autoStart: true,
      scheduler: (callback) => {
        callbacks.push(callback);
        return () => {};
      },
    });
    expect(stage.isRunning()).toBe(true);
    stage.stop();
  });

  it("surfaces warnings once each", async () => {
    const warnings: string[] = [];
    installFake();
    const stage = await createStage({
      variant: "fake",
      manifest: manifest(),
      now: () => 0,
      transitionMs: 0,
      onWarning: (warning) => warnings.push(warning.code),
    });
    const event: StageEvent = {
      type: "host/viseme",
      payload: { viseme: "zzz", amplitude: 0.5 },
    };
    stage.dispatch(event);
    stage.tick(0);
    stage.dispatch(event);
    stage.tick(16);
    expect(warnings).toEqual(["unknown_viseme"]);
  });

  it("stops the loop and reports when the adapter throws", async () => {
    const errors: unknown[] = [];
    const callbacks: Array<() => void> = [];
    registerAdapter("broken", () => ({
      variant: "broken",
      mount: () => {},
      update: () => {
        throw new Error("gpu lost");
      },
      setSpeaking: () => {},
      loadAppearance: () => {},
      transition: () => {},
      destroy: () => {},
    }));
    const stage = await createStage({
      variant: "broken",
      now: () => 0,
      onError: (error) => errors.push(error),
      scheduler: (callback) => {
        callbacks.push(callback);
        return () => {};
      },
    });
    stage.start();
    callbacks.shift()?.();
    expect(errors).toHaveLength(1);
    expect(stage.isRunning()).toBe(false);
  });
});
