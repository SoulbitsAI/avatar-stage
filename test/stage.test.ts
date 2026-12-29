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
import { BRIDGE_CHANNEL, channelOf } from "../src/bridge.js";
import { StageError, createStage, type CreateStageOptions, type Stage } from "../src/stage.js";
import type { AvatarStageState } from "../src/reducer.js";
import type { StageEvent, SetRenderPayload } from "../src/events.js";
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

  setView(view: unknown, options: { durationMs?: number }): {
    ok: true;
    view: { center: [number, number]; scale: number };
    applied: boolean;
  } {
    this.calls.push({ name: "setView", payload: { view, options } });
    const resolved =
      typeof view === "object" && view !== null
        ? (view as { center: [number, number]; scale: number })
        : { center: [0.5, 0.5] as [number, number], scale: 1 };
    return { ok: true, view: resolved, applied: true };
  }

  setBlink(action: { enabled: boolean }): void {
    this.calls.push({ name: "setBlink", payload: action });
  }

  setRender(action: SetRenderPayload): void {
    this.calls.push({ name: "setRender", payload: action });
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
    // A non-neutral expression event is a strong reaction, so auto-zoom asks
    // for the face view (eased) before the pose transition.
    expect(names).toEqual(["setView", "transition", "update", "setSpeaking"]);
    const setView = adapter.calls[0];
    expect(setView?.payload).toMatchObject({
      view: { center: [0.5, 0.22], scale: 2 },
      options: { durationMs: 500 },
    });
    const transition = adapter.calls[1];
    expect(transition?.payload).toMatchObject({ options: { crossfadeMs: 300, reason: "expression" } });
    expect(adapter.calls[2]?.payload).toMatchObject({ dtMs: 0 });

    adapter.calls.length = 0;
    stage.tick(26);
    expect(adapter.calls.map((call) => call.name)).toEqual(["update", "setSpeaking"]);
    expect(adapter.calls[0]?.payload).toMatchObject({ dtMs: 16 });
  });

  it("hands intensity and dominantEmotion to the adapter with the expression key", async () => {
    const { stage, adapter } = await created({ transitionMs: 300 });
    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        emotional_state: "happy",
        facial_expression: "smile",
        expression_key: "joy",
        dominant_emotion: "joy",
        dominant_intensity: 6,
      },
      t: 10,
    });
    stage.tick(10);
    expect(stage.snapshot().expression).toMatchObject({
      key: "joy",
      intensity: 0.6,
      dominantEmotion: "joy",
    });
    const transitions = adapter.calls.filter((call) => call.name === "transition");
    expect(transitions.at(-1)?.payload).toMatchObject({
      state: { expression: { key: "joy", intensity: 0.6, dominantEmotion: "joy" } },
    });

    adapter.calls.length = 0;
    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        emotional_state: "happy",
        facial_expression: "smile",
        expression_key: "joy",
        dominant_emotion: "joy",
        dominant_intensity: 3,
      },
      t: 20,
    });
    stage.tick(20);
    // Same key, changed intensity: the adapter gets the new state (and a transition).
    expect(adapter.calls.some((call) => call.name === "transition")).toBe(true);
    expect(stage.snapshot().expression.intensity).toBe(0.3);
    const update = adapter.calls.find((call) => call.name === "update");
    expect(update?.payload).toMatchObject({ state: { expression: { intensity: 0.3 } } });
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
      setView: () => ({ ok: false as const, code: "unsupported" as const, reason: "test" }),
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

describe("view: auto-zoom, events and adapter contract (0.2.0)", () => {
  function setViewCalls(adapter: RecordingAdapter) {
    return adapter.calls.filter((call) => call.name === "setView");
  }

  it("zooms to face while speaking, eases 500 ms and returns to body after the 1.2 s hold", async () => {
    let clock = 0;
    const { stage, adapter } = await created({ now: () => clock });
    adapter.calls.length = 0;

    stage.dispatch({ type: "host/playback", payload: { active: true }, t: 0 });
    stage.tick(0);
    const zoom = setViewCalls(adapter);
    expect(zoom).toHaveLength(1);
    expect(zoom[0]?.payload).toMatchObject({
      view: { center: [0.5, 0.22], scale: 2 },
      options: { durationMs: 500 },
    });
    expect(stage.snapshot().view.name).toBe("face");
    expect(stage.snapshot().view.source).toBe("auto");
    expect(stage.snapshot().view.current).toEqual({ center: [0.5, 0.5], scale: 1 });

    // Easing halfway (dt 250): cubic-in-out at 0.5.
    stage.tick(250);
    expect(stage.snapshot().view.current.center[1]).toBeCloseTo(0.36, 9);
    expect(stage.snapshot().view.current.scale).toBeCloseTo(1.5, 9);
    // Still in flight: the same target must not re-trigger setView.
    expect(setViewCalls(adapter)).toHaveLength(1);

    stage.tick(500);
    expect(stage.snapshot().view.current).toEqual({ center: [0.5, 0.22], scale: 2 });
    expect(setViewCalls(adapter)).toHaveLength(1);

    // Speech stops at t=1000: hold the face view for 1200 ms.
    clock = 1000;
    stage.dispatch({ type: "host/playback", payload: { active: false }, t: 1000 });
    stage.tick(1000);
    expect(stage.snapshot().view.name).toBe("face");
    expect(setViewCalls(adapter)).toHaveLength(1);

    stage.tick(2199); // 1199 ms since the last activity
    expect(stage.snapshot().view.name).toBe("face");
    expect(setViewCalls(adapter)).toHaveLength(1);

    stage.tick(2200); // 1200 ms -> idle -> body (eased over 500 ms)
    expect(stage.snapshot().view.name).toBe("body");
    expect(stage.snapshot().view.source).toBe("auto");
    expect(setViewCalls(adapter)).toHaveLength(2);
    expect(setViewCalls(adapter)[1]?.payload).toMatchObject({
      view: { center: [0.5, 0.5], scale: 1 },
      options: { durationMs: 500 },
    });
    expect(stage.snapshot().view.current).not.toEqual({ center: [0.5, 0.5], scale: 1 });

    stage.tick(2700);
    expect(stage.snapshot().view.current).toEqual({ center: [0.5, 0.5], scale: 1 });
  });

  it("reacts to a strong (non-neutral) expression change for the hold time", async () => {
    let clock = 0;
    const { stage, adapter } = await created({ now: () => clock });
    adapter.calls.length = 0;

    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        entity_id: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
        emotional_state: "happy",
        facial_expression: "smile",
        expression_key: "joy",
      },
      t: 0,
    });
    stage.tick(0);
    expect(stage.snapshot().view.name).toBe("face");
    expect(setViewCalls(adapter)).toHaveLength(1);

    stage.tick(1199);
    expect(stage.snapshot().view.name).toBe("face");
    expect(setViewCalls(adapter)).toHaveLength(1);

    stage.tick(1200);
    expect(stage.snapshot().view.name).toBe("body");
    expect(setViewCalls(adapter)).toHaveLength(2);
  });

  it("does not zoom for a neutral expression change", async () => {
    const { stage, adapter } = await created();
    adapter.calls.length = 0;
    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        entity_id: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
        emotional_state: "calm",
        facial_expression: "neutral",
        expression_key: "neutral",
      },
      t: 0,
    });
    stage.tick(0);
    expect(setViewCalls(adapter)).toHaveLength(0);
    expect(stage.snapshot().view.name).toBe("body");
  });

  it("lets a gesture override win until the next speaking/strong-expression event", async () => {
    let clock = 0;
    const { stage, adapter } = await created({ now: () => clock });
    adapter.calls.length = 0;

    // User pinches to a custom view.
    stage.dispatch({
      type: "view_change",
      payload: {
        view: { center: [0.3, 0.4], scale: 2.5 },
        source: "gesture",
        override: true,
        durationMs: 0,
      },
      t: 0,
    });
    stage.tick(0);
    expect(stage.snapshot().view.override).toBe(true);
    expect(stage.snapshot().view.current).toEqual({ center: [0.3, 0.4], scale: 2.5 });
    expect(setViewCalls(adapter)).toHaveLength(1);
    expect(setViewCalls(adapter)[0]?.payload).toMatchObject({ options: { durationMs: 0 } });

    // Speaking starts later: override ends, auto-zoom takes over.
    clock = 100;
    stage.dispatch({ type: "host/playback", payload: { active: true }, t: 100 });
    stage.tick(100);
    expect(stage.snapshot().view.override).toBe(false);
    expect(stage.snapshot().view.name).toBe("face");
    expect(setViewCalls(adapter)).toHaveLength(2);

    // Gesture during speech: override holds even after speech stops.
    stage.tick(600); // finish face easing
    clock = 700;
    stage.dispatch({
      type: "view_change",
      payload: {
        view: { center: [0.4, 0.4], scale: 2.2 },
        source: "gesture",
        override: true,
        durationMs: 0,
      },
      t: 700,
    });
    stage.tick(700);
    clock = 800;
    stage.dispatch({ type: "host/playback", payload: { active: false }, t: 800 });
    stage.tick(800);
    expect(stage.snapshot().view.override).toBe(true);
    stage.tick(5000);
    expect(stage.snapshot().view.override).toBe(true);
    expect(stage.snapshot().view.target).toEqual({ center: [0.4, 0.4], scale: 2.2 });

    // A strong expression change clears the override and zooms to face.
    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        entity_id: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
        emotional_state: "happy",
        facial_expression: "smile",
        expression_key: "joy",
      },
      t: 5000,
    });
    stage.tick(5000);
    expect(stage.snapshot().view.override).toBe(false);
    expect(stage.snapshot().view.name).toBe("face");
  });

  it("autoZoom: false disables automatic view changes", async () => {
    const { stage, adapter } = await created({ autoZoom: false });
    adapter.calls.length = 0;
    stage.dispatch({ type: "host/playback", payload: { active: true }, t: 0 });
    stage.tick(0);
    expect(setViewCalls(adapter)).toHaveLength(0);
    expect(stage.snapshot().view.name).toBe("body");
  });

  it("honours custom auto-zoom options and manifest views presets", async () => {
    let clock = 0;
    const customManifest: AppearanceManifest = {
      ...manifest(),
      views: {
        body: { center: [0.5, 0.5], scale: 1 },
        face: { center: [0.5, 0.1], scale: 3 },
        closeup: { center: [0.5, 0.2], scale: 2 },
      },
    };
    const { stage, adapter } = await created({
      manifest: customManifest,
      now: () => clock,
      autoZoom: { holdMs: 300, transitionMs: 120, faceView: "closeup" },
    });
    expect(stage.getViews().face).toEqual({ center: [0.5, 0.1], scale: 3 });
    expect(stage.getViews().body).toEqual({ center: [0.5, 0.5], scale: 1 });
    adapter.calls.length = 0;

    stage.dispatch({ type: "host/playback", payload: { active: true }, t: 0 });
    stage.tick(0);
    expect(setViewCalls(adapter)[0]?.payload).toMatchObject({
      view: { center: [0.5, 0.2], scale: 2 },
      options: { durationMs: 120 },
    });
    expect(stage.snapshot().view.name).toBe("closeup");

    // Stop: hold 300 ms then back to body.
    clock = 500;
    stage.tick(500); // finish closeup easing; still speaking
    stage.dispatch({ type: "host/playback", payload: { active: false }, t: 500 });
    stage.tick(500);
    expect(stage.snapshot().view.name).toBe("closeup");
    stage.tick(799);
    expect(stage.snapshot().view.name).toBe("closeup");
    stage.tick(800);
    expect(stage.snapshot().view.name).toBe("body");
  });

  it("snaps in reduced-motion mode", async () => {
    const { stage, adapter } = await created({ reducedMotion: true });
    adapter.calls.length = 0;
    stage.dispatch({ type: "host/playback", payload: { active: true }, t: 0 });
    stage.tick(0);
    expect(setViewCalls(adapter)[0]?.payload).toMatchObject({ options: { durationMs: 0 } });
    expect(stage.snapshot().view.current).toEqual({ center: [0.5, 0.22], scale: 2 });
  });

  it("resolves named manifest views for stage.setView and holds until the next set", async () => {
    const customManifest: AppearanceManifest = {
      ...manifest(),
      views: {
        body: { center: [0.5, 0.5], scale: 1 },
        face: { center: [0.5, 0.17], scale: 2.4 },
        bust: { center: [0.5, 0.3], scale: 1.8 },
      },
    };
    const { stage, adapter } = await created({ manifest: customManifest });
    // Auto-zoom is on but idle: no view change yet.
    stage.tick(0);
    adapter.calls.length = 0;

    stage.setView("bust");
    stage.dispatch({ type: "view_change", payload: {} }); // hold event
    stage.tick(16);
    expect(stage.snapshot().view.name).toBe("bust");
    expect(stage.snapshot().view.target).toEqual({ center: [0.5, 0.3], scale: 1.8 });
    expect(stage.snapshot().view.source).toBe("host");
    expect(setViewCalls(adapter)).toHaveLength(1);
    expect(setViewCalls(adapter)[0]?.payload).toMatchObject({ options: { durationMs: 500 } });

    // Unknown view: warning and hold.
    stage.setView("nope");
    stage.tick(32);
    expect(stage.snapshot().view.name).toBe("bust");
    expect(stage.snapshot().warnings.map((warning) => warning.code)).toContain("unknown_view");
  });

  it("re-resolves the view target on appearance swap and exposes getViews", async () => {
    const { stage, adapter } = await created();
    expect(Object.keys(stage.getViews()).sort()).toEqual(["body", "face"]);
    stage.dispatch({
      type: "view_change",
      payload: { view: "face", source: "host", durationMs: 0 },
      t: 0,
    });
    stage.tick(0);
    expect(stage.snapshot().view.target).toEqual({ center: [0.5, 0.22], scale: 2 });
    adapter.calls.length = 0;

    await stage.loadAppearance({
      ...manifest(),
      views: { face: { center: [0.5, 0.14], scale: 2.8 } },
    });
    expect(stage.getViews().face).toEqual({ center: [0.5, 0.14], scale: 2.8 });
    expect(stage.getViews().body).toEqual({ center: [0.5, 0.5], scale: 1 });
    expect(stage.snapshot().view.target).toEqual({ center: [0.5, 0.14], scale: 2.8 });
    expect(setViewCalls(adapter)).toHaveLength(1);
    expect(setViewCalls(adapter)[0]?.payload).toMatchObject({
      view: { center: [0.5, 0.14], scale: 2.8 },
      options: { durationMs: 0 },
    });
  });

  it("retargets mid-flight when a different view is requested", async () => {
    let clock = 0;
    const { stage, adapter } = await created({ now: () => clock });
    adapter.calls.length = 0;
    stage.dispatch({ type: "host/playback", payload: { active: true }, t: 0 });
    stage.tick(0);
    expect(setViewCalls(adapter)).toHaveLength(1);

    // Request a different view while the face transition is still in flight.
    clock = 100;
    stage.setView({ center: [0.5, 0.5], scale: 1.5 }, { durationMs: 200 });
    stage.tick(100);
    expect(setViewCalls(adapter)).toHaveLength(2);
    expect(setViewCalls(adapter)[1]?.payload).toMatchObject({
      view: { center: [0.5, 0.5], scale: 1.5 },
      options: { durationMs: 200 },
    });
    expect(stage.snapshot().view.target).toEqual({ center: [0.5, 0.5], scale: 1.5 });
    expect(stage.snapshot().view.current).not.toEqual({ center: [0.5, 0.5], scale: 1.5 });
    // Complete the retarget and verify the current view arrives at the new target.
    stage.tick(300);
    expect(stage.snapshot().view.current).toEqual({ center: [0.5, 0.5], scale: 1.5 });
  });
});

describe("setBlink action (0.6.0)", () => {
  it("dispatches setBlink to the mounted adapter and leaves state untouched", async () => {
    const { stage, adapter } = await created();
    const before = stage.snapshot();
    adapter.calls.length = 0;

    stage.dispatch({ type: "setBlink", payload: { enabled: false } });
    stage.tick(0);
    expect(adapter.calls.filter((call) => call.name === "setBlink")).toEqual([
      { name: "setBlink", payload: { enabled: false } },
    ]);
    expect(stage.snapshot().expression).toEqual(before.expression);
    expect(stage.snapshot().appearance).toEqual(before.appearance);
    expect(stage.snapshot().speaking).toEqual(before.speaking);

    adapter.calls.length = 0;
    stage.setBlink({ enabled: true });
    stage.tick(16);
    expect(adapter.calls.filter((call) => call.name === "setBlink")).toEqual([
      { name: "setBlink", payload: { enabled: true } },
    ]);
  });

  it("rejects a malformed setBlink payload with a warning", async () => {
    const { stage, adapter } = await created();
    adapter.calls.length = 0;
    stage.dispatch({ type: "setBlink", payload: { enabled: "yes" } } as never);
    stage.tick(0);
    expect(adapter.calls.filter((call) => call.name === "setBlink")).toEqual([]);
    expect(stage.snapshot().warnings.map((warning) => warning.code)).toContain("unhandled_event");
  });

  it("routes setBlink on the appearance bridge channel", () => {
    expect(
      channelOf({
        v: 1,
        type: "stage/event",
        event: { type: "setBlink", payload: { enabled: false } },
      }),
    ).toBe(BRIDGE_CHANNEL.APPEARANCE);
  });
});

describe("setRender action (0.7.0)", () => {
  it("dispatches setRender to the mounted adapter, latest wins, and leaves state untouched", async () => {
    const { stage, adapter } = await created();
    const before = stage.snapshot();
    adapter.calls.length = 0;

    stage.dispatch({
      type: "setRender",
      payload: { render: { style: "toon", outline: { width: 0.4 } } },
    });
    stage.tick(0);
    stage.setRender({
      render: { style: "toon", outline: { width: 0.8 }, light: { direction: "left" } },
    });
    stage.tick(16);
    expect(adapter.calls.filter((call) => call.name === "setRender")).toEqual([
      { name: "setRender", payload: { render: { style: "toon", outline: { width: 0.4 } } } },
      {
        name: "setRender",
        payload: {
          render: { style: "toon", outline: { width: 0.8 }, light: { direction: "left" } },
        },
      },
    ]);
    expect(stage.snapshot().expression).toEqual(before.expression);
    expect(stage.snapshot().appearance).toEqual(before.appearance);
    expect(stage.snapshot().speaking).toEqual(before.speaking);
    expect(stage.snapshot().view).toEqual(before.view);

    adapter.calls.length = 0;
    stage.setRender({ render: null });
    stage.tick(32);
    expect(adapter.calls.filter((call) => call.name === "setRender")).toEqual([
      { name: "setRender", payload: { render: null } },
    ]);
  });

  it("drops invalid setRender fields with invalid_render warnings but still applies the rest", async () => {
    const { stage, adapter } = await created();
    adapter.calls.length = 0;
    stage.dispatch({
      type: "setRender",
      payload: { render: { style: "toon", outline: { width: 9 }, tone: { mode: "aces" } } },
    });
    stage.tick(0);
    expect(adapter.calls.filter((call) => call.name === "setRender")).toEqual([
      { name: "setRender", payload: { render: { style: "toon", tone: { mode: "aces" } } } },
    ]);
    const codes = stage.snapshot().warnings.map((warning) => warning.code);
    expect(codes).toContain("invalid_render");
  });

  it("rejects a malformed setRender payload with an unhandled_event warning", async () => {
    const { stage, adapter } = await created();
    adapter.calls.length = 0;
    stage.dispatch({ type: "setRender", payload: { render: "toon" } } as never);
    stage.tick(0);
    expect(adapter.calls.filter((call) => call.name === "setRender")).toEqual([]);
    expect(stage.snapshot().warnings.map((warning) => warning.code)).toContain("unhandled_event");
  });

  it("routes setRender on the appearance bridge channel", () => {
    expect(
      channelOf({
        v: 1,
        type: "stage/event",
        event: { type: "setRender", payload: { render: null } },
      }),
    ).toBe(BRIDGE_CHANNEL.APPEARANCE);
  });
});
