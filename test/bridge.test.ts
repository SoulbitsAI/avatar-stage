import { describe, expect, it } from "vitest";

import {
  BRIDGE_CHANNEL,
  BRIDGE_MESSAGE_TYPE,
  DEFAULT_BRIDGE_INTERVAL_MS,
  channelOf,
  createBridgeBatcher,
  createHostClock,
  decodeEnvelope,
  encodeEnvelope,
  hostClockHandshake,
  toWireState,
  type BridgeEnvelope,
  type HostClockEnvelope,
  type StageEventEnvelope,
} from "../src/bridge.js";
import { BRIDGE_ENVELOPE_VERSION } from "../src/events.js";
import { createInitialState, reduce } from "../src/reducer.js";
import {
  aiExpressionUpdateFull,
  avatarStateSnapshot,
  entityUtterance as entityUtteranceForCase,
  typingIndicator,
} from "./fixtures/engine-payloads.js";

function viseme(amplitude: number, t: number, name = "aa"): StageEventEnvelope {
  return {
    v: 1,
    type: "stage/event",
    event: { type: "host/viseme", payload: { viseme: name, amplitude }, t },
  };
}

describe("envelope codec", () => {
  const envelopes: BridgeEnvelope[] = [
    {
      v: 1,
      type: "stage/event",
      event: { type: "TYPING_INDICATOR", payload: typingIndicator },
    },
    {
      v: 1,
      type: "stage/state",
      state: toWireState(createInitialState({ entityId: "e1" })),
    },
    {
      v: 1,
      type: "stage/ready",
      variant: "sheet",
      manifestId: "m1",
      transitionMs: 200,
    },
    hostClockHandshake(1234),
  ];

  it("round-trips every envelope type", () => {
    for (const envelope of envelopes) {
      const decoded = decodeEnvelope(encodeEnvelope(envelope));
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(decoded.envelope).toEqual(envelope);
    }
  });

  it("rejects malformed JSON without throwing", () => {
    expect(decodeEnvelope("{not json")).toEqual({ ok: false, error: "malformed JSON" });
  });

  it("rejects a non-object envelope", () => {
    expect(decodeEnvelope("[]")).toMatchObject({ ok: false });
    expect(decodeEnvelope("42")).toMatchObject({ ok: false });
  });

  it("rejects an unsupported protocol version", () => {
    const result = decodeEnvelope(JSON.stringify({ v: 2, type: "stage/ready" }));
    expect(result).toEqual({ ok: false, error: "unsupported envelope version: 2" });
  });

  it("rejects an unknown envelope type", () => {
    const result = decodeEnvelope(JSON.stringify({ v: 1, type: "stage/wat" }));
    expect(result).toEqual({ ok: false, error: "unknown envelope type: stage/wat" });
  });

  it("rejects a stage/event carrying an unknown event type", () => {
    const result = decodeEnvelope(
      JSON.stringify({ v: 1, type: "stage/event", event: { type: "NOT_AN_EVENT" } }),
    );
    expect(result).toEqual({ ok: false, error: "stage/event carries no known event type" });
  });

  it("rejects a stage/state without state", () => {
    const result = decodeEnvelope(JSON.stringify({ v: 1, type: "stage/state" }));
    expect(result).toEqual({ ok: false, error: "stage/state carries no state" });
  });
});

describe("channel mapping", () => {
  it("routes envelopes to their coalescing channel", () => {
    expect(channelOf(viseme(0.5, 1))).toBe(BRIDGE_CHANNEL.VISEME);
    expect(
      channelOf({
        v: 1,
        type: "stage/event",
        event: { type: "AI_EXPRESSION_UPDATE", payload: aiExpressionUpdateFull },
      }),
    ).toBe(BRIDGE_CHANNEL.EXPRESSION);
    expect(
      channelOf({
        v: 1,
        type: "stage/event",
        event: {
          type: "APPEARANCE_UPDATE",
          payload: { entity_id: "e", appearance_id: "a" },
        },
      }),
    ).toBe(BRIDGE_CHANNEL.APPEARANCE);
    expect(
      channelOf({
        v: 1,
        type: "stage/event",
        event: { type: "TYPING_INDICATOR", payload: typingIndicator },
      }),
    ).toBe(BRIDGE_CHANNEL.STATE);
    expect(channelOf(hostClockHandshake(1))).toBe(BRIDGE_CHANNEL.CONTROL);
  });
});

describe("batcher", () => {
  it("flushes at most once per rate window", () => {
    const batcher = createBridgeBatcher();
    expect(DEFAULT_BRIDGE_INTERVAL_MS).toBeCloseTo(16.6667, 3);

    batcher.enqueue(viseme(0.2, 1));
    const first = batcher.flush({ now: 100 });
    expect(first).toHaveLength(1);

    batcher.enqueue(viseme(0.3, 2));
    expect(batcher.flush({ now: 101 })).toEqual([]);
    expect(batcher.flush({ now: 110 })).toEqual([]);
    expect(batcher.flush({ now: 120 })).toHaveLength(1);
  });

  it("keeps the latest envelope per channel (latest-wins)", () => {
    const batcher = createBridgeBatcher();
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "AI_EXPRESSION_UPDATE", payload: { ...aiExpressionUpdateFull, expression_key: "a" } },
    });
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "AI_EXPRESSION_UPDATE", payload: { ...aiExpressionUpdateFull, expression_key: "b" } },
    });
    batcher.enqueue(viseme(0.5, 3));
    const flushed = batcher.flush({ now: 0, force: true });
    expect(flushed).toHaveLength(2);
    const expression = flushed.find(
      (envelope) => envelope.type === "stage/event" && envelope.event.type === "AI_EXPRESSION_UPDATE",
    );
    expect(expression).toMatchObject({
      type: "stage/event",
      event: { payload: { expression_key: "b" } },
    });
    expect(batcher.stats()).toMatchObject({ enqueued: 3, coalesced: 1, flushed: 2, dropped: 0 });
  });

  it("coalesces the viseme channel into one envelope with the peak amplitude", () => {
    const batcher = createBridgeBatcher();
    const amplitudes = [0.1, 0.9, 0.2, 0.4, 0.3];
    for (const [index, amplitude] of amplitudes.entries()) {
      batcher.enqueue(viseme(amplitude, index, index === 4 ? "O" : "aa"));
    }
    const flushed = batcher.flush({ now: 0, force: true });
    expect(flushed).toHaveLength(1);
    const envelope = flushed[0] as StageEventEnvelope;
    expect(envelope.event.type).toBe("host/viseme");
    if (envelope.event.type === "host/viseme") {
      // Latest viseme, peak amplitude of the window.
      expect(envelope.event.payload.viseme).toBe("O");
      expect(envelope.event.payload.amplitude).toBe(0.9);
    }
    expect(batcher.stats().coalesced).toBe(amplitudes.length - 1);
  });

  it("drops envelopes over the flush budget (backpressure)", () => {
    const dropped: BridgeEnvelope[] = [];
    const batcher = createBridgeBatcher({
      maxEnvelopesPerFlush: 2,
      onDrop: (envelope) => dropped.push(envelope),
    });
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "AI_EXPRESSION_UPDATE", payload: aiExpressionUpdateFull },
    });
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "APPEARANCE_UPDATE", payload: { entity_id: "e", appearance_id: "a" } },
    });
    batcher.enqueue({ v: 1, type: "stage/state", state: toWireState(createInitialState()) });
    batcher.enqueue(viseme(0.5, 1));

    const flushed = batcher.flush({ now: 0, force: true });
    expect(flushed).toHaveLength(2);
    expect(dropped).toHaveLength(2);
    expect(batcher.stats()).toMatchObject({ dropped: 2, flushed: 2 });
    expect(batcher.pendingCount()).toBe(0);
  });

  it("reports due() only after the window elapsed and with pending work", () => {
    const batcher = createBridgeBatcher();
    expect(batcher.due(0)).toBe(false);
    batcher.enqueue(viseme(0.2, 1));
    expect(batcher.due(0)).toBe(true);
    batcher.flush({ now: 0 });
    expect(batcher.due(5)).toBe(false);
    batcher.enqueue(viseme(0.2, 2));
    expect(batcher.due(20)).toBe(true);
  });

  it("orders control before telemetry", () => {
    const batcher = createBridgeBatcher();
    batcher.enqueue(viseme(0.5, 1));
    batcher.enqueue(hostClockHandshake(10));
    const flushed = batcher.flush({ now: 0, force: true });
    expect(flushed.map((envelope) => envelope.type)).toEqual(["host/clock", "stage/event"]);
  });

  it("preserves every state-channel lifecycle event in order (stop then listen)", () => {
    const batcher = createBridgeBatcher();
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "host/playback", payload: { active: false }, t: 4000 },
    });
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "STT_SPEECH_STARTED", payload: {}, t: 4000 },
    });

    const flushed = batcher.flush({ now: 4000, force: true });
    expect(flushed.map((envelope) => (envelope as StageEventEnvelope).event.type)).toEqual([
      "host/playback",
      "STT_SPEECH_STARTED",
    ]);
    expect(batcher.stats()).toMatchObject({ enqueued: 2, flushed: 2, coalesced: 0, dropped: 0 });

    // The regression captured on device: speak -> stop (in the same flush
    // window as listen) must close the mouth while listening turns on.
    let state = createInitialState();
    state = reduce(state, {
      type: "ENTITY_UTTERANCE",
      payload: { ...entityUtteranceForCase, audio_duration: 8 },
      t: 1000,
    });
    state = reduce(state, {
      type: "host/viseme",
      payload: { viseme: "aa", amplitude: 1 },
      t: 1000,
    });
    for (const envelope of flushed) {
      state = reduce(state, (envelope as StageEventEnvelope).event);
    }
    expect(state.speaking).toMatchObject({ active: false, viseme: null, until: null });
    expect(state.listening).toBe(true);
  });

  it("preserves reverse order too (listen then stop)", () => {
    const batcher = createBridgeBatcher();
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "STT_SPEECH_STARTED", payload: {}, t: 4000 },
    });
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "host/playback", payload: { active: false }, t: 4000 },
    });
    const flushed = batcher.flush({ now: 4000, force: true });
    expect(flushed.map((envelope) => (envelope as StageEventEnvelope).event.type)).toEqual([
      "STT_SPEECH_STARTED",
      "host/playback",
    ]);
    let state = createInitialState();
    for (const envelope of flushed) {
      state = reduce(state, (envelope as StageEventEnvelope).event);
    }
    expect(state.speaking.active).toBe(false);
    expect(state.listening).toBe(true);
  });

  it("preserves stop followed by think in the same window", () => {
    const batcher = createBridgeBatcher();
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "host/playback", payload: { active: false }, t: 4000 },
    });
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "TYPING_INDICATOR", payload: typingIndicator, t: 4000 },
    });
    const flushed = batcher.flush({ now: 4000, force: true });
    expect(flushed.map((envelope) => (envelope as StageEventEnvelope).event.type)).toEqual([
      "host/playback",
      "TYPING_INDICATOR",
    ]);
  });
});

describe("shared clock", () => {
  it("computes offset = hostNow - stageNow at handshake", () => {
    const clock = createHostClock({ now: () => 1000 });
    expect(clock.synced).toBe(false);
    expect(clock.toHostClock(1500)).toBeNull();

    const offset = clock.apply(hostClockHandshake(5000));
    expect(offset).toBe(4000);
    expect(clock.offsetMs).toBe(4000);
    expect(clock.synced).toBe(true);
    expect(clock.toHostClock(1500)).toBe(5500);
    expect(clock.toStageClock(5500)).toBe(1500);
  });

  it("compensates one-way latency with half the round trip", () => {
    const clock = createHostClock({ now: () => 1000 });
    const envelope: HostClockEnvelope = {
      v: BRIDGE_ENVELOPE_VERSION,
      type: BRIDGE_MESSAGE_TYPE.HOST_CLOCK,
      t: 5000,
      roundTripMs: 100,
      replyTo: "req-1",
    };
    expect(clock.apply(envelope)).toBe(4050);
    expect(clock.toHostClock(0)).toBe(4050);
  });

  it("ignores a clock query (no host reading) and can reset", () => {
    const clock = createHostClock({ now: () => 10 });
    expect(clock.apply(clock.request("req-2"))).toBeNull();
    clock.apply(hostClockHandshake(20));
    expect(clock.offsetMs).toBe(10);
    clock.reset();
    expect(clock.synced).toBe(false);
  });

  it("builds a stage->host query carrying the request id and no host t", () => {
    const clock = createHostClock({ now: () => 10 });
    expect(clock.request("abc")).toEqual({
      v: 1,
      type: "host/clock",
      requestId: "abc",
    });
  });

  it("builds the host handshake envelope (with optional replyTo)", () => {
    expect(hostClockHandshake(777)).toEqual({ v: 1, type: "host/clock", t: 777 });
    expect(hostClockHandshake(777, "req-9")).toEqual({
      v: 1,
      type: "host/clock",
      t: 777,
      replyTo: "req-9",
    });
  });
});

describe("view_change on the bridge (0.2.0)", () => {
  it("rides the STATE channel in FIFO order with lifecycle events (record 3-4)", () => {
    const viewEvent: BridgeEnvelope = {
      v: 1,
      type: "stage/event",
      event: {
        type: "view_change",
        payload: { view: { center: [0.5, 0.5], scale: 2 }, source: "gesture", override: true, durationMs: 0 },
        t: 10,
      },
    };
    expect(channelOf(viewEvent)).toBe(BRIDGE_CHANNEL.STATE);

    const batcher = createBridgeBatcher();
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "host/playback", payload: { active: false }, t: 10 },
    });
    batcher.enqueue(viewEvent);
    batcher.enqueue({
      v: 1,
      type: "stage/event",
      event: { type: "STT_SPEECH_STARTED", payload: {}, t: 10 },
    });
    const flushed = batcher.flush({ now: 10, force: true });
    expect(flushed.map((envelope) => (envelope as StageEventEnvelope).event.type)).toEqual([
      "host/playback",
      "view_change",
      "STT_SPEECH_STARTED",
    ]);
    expect(batcher.stats()).toMatchObject({ enqueued: 3, flushed: 3, coalesced: 0, dropped: 0 });
  });

  it("round-trips a stage/view_change envelope", () => {
    const envelope: BridgeEnvelope = {
      v: 1,
      type: "stage/event",
      event: { type: "view_change", payload: { view: "face", source: "host", durationMs: 500 }, t: 5 },
    };
    const decoded = decodeEnvelope(encodeEnvelope(envelope));
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.envelope).toEqual(envelope);
  });
});

describe("toWireState", () => {
  it("projects state with snake_case keys and a warning count", () => {
    let state = createInitialState({ entityId: "e1" });
    state = reduce(state, { type: "stage/snapshot", payload: avatarStateSnapshot, t: 5 });
    state = reduce(state, {
      type: "host/viseme",
      payload: { viseme: "aa", amplitude: 0.5 },
      t: 6,
    });
    const wire = toWireState(state);
    expect(Object.keys(wire).sort()).toEqual(
      [
        "appearance_binding_id",
        "built_in_style",
        "entity_id",
        "expression_key",
        "expression_set",
        "expression_source",
        "gaze",
        "last_event_at",
        "listening",
        "speaking",
        "stance_key",
        "thinking",
        "view",
        "warnings",
      ].sort(),
    );
    expect(wire).toMatchObject({
      entity_id: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
      expression_key: "joy",
      expression_source: "turn",
      stance_key: "relaxed",
      appearance_binding_id: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6081",
      listening: false,
      thinking: false,
      last_event_at: 6,
      warnings: 0,
      built_in_style: null,
      speaking: { active: false, amplitude: 0.5, viseme: "aa" },
      view: {
        current: { center: [0.5, 0.5], scale: 1 },
        target: { center: [0.5, 0.5], scale: 1 },
        name: "body",
        source: "default",
        override: false,
      },
    });
  });
});
