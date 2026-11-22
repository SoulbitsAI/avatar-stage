import { describe, expect, it } from "vitest";

import { createInitialState, reduce, reduceAll, type AvatarStageState } from "../src/reducer.js";
import type { StageEvent } from "../src/events.js";
import {
  aiExpressionUpdateFull,
  appearanceUpdate,
  avatarStateSnapshot,
  entityUtterance,
  expressionSet,
  typingIndicator,
} from "./fixtures/engine-payloads.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";

function initial(): AvatarStageState {
  return createInitialState({ entityId: ENTITY });
}

/** A realistic session stream: snapshot, vocabulary, then live traffic. */
function liveStream(): StageEvent[] {
  return [
    { type: "stage/snapshot", payload: avatarStateSnapshot, t: 100 },
    { type: "EXPRESSION_SET", payload: expressionSet, t: 101 },
    { type: "AI_EXPRESSION_UPDATE", payload: aiExpressionUpdateFull, t: 200 },
    { type: "TYPING_INDICATOR", payload: typingIndicator, t: 210 },
    { type: "ENTITY_UTTERANCE", payload: entityUtterance, t: 300 },
    { type: "host/viseme", payload: { viseme: "aa", amplitude: 0.6 }, t: 310 },
    { type: "host/viseme", payload: { viseme: "PP", amplitude: 0.9 }, t: 320 },
    { type: "STT_SPEECH_STARTED", t: 400 },
    { type: "STT_SPEECH_STOPPED", t: 410 },
    { type: "APPEARANCE_UPDATE", payload: appearanceUpdate, t: 500 },
    { type: "TYPING_INDICATOR", payload: { entity_id: ENTITY, is_typing: false }, t: 510 },
    { type: "host/playback", payload: { active: false }, t: 600 },
    {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, expression_key: "unknown_key" },
      t: 700,
    },
  ];
}

const EVENT_SAMPLES: StageEvent[] = [
  { type: "stage/snapshot", payload: avatarStateSnapshot, t: 1 },
  { type: "EXPRESSION_SET", payload: expressionSet, t: 2 },
  { type: "AI_EXPRESSION_UPDATE", payload: aiExpressionUpdateFull, t: 3 },
  {
    type: "AI_EXPRESSION_UPDATE",
    payload: { ...aiExpressionUpdateFull, expression_key: "not_known" },
    t: 4,
  },
  { type: "APPEARANCE_UPDATE", payload: appearanceUpdate, t: 5 },
  { type: "ENTITY_UTTERANCE", payload: entityUtterance, t: 6 },
  { type: "TYPING_INDICATOR", payload: typingIndicator, t: 7 },
  { type: "STT_SPEECH_STARTED", t: 8 },
  { type: "STT_SPEECH_STOPPED", t: 9 },
  { type: "host/viseme", payload: { viseme: "E", amplitude: 0.4 }, t: 10 },
  { type: "host/viseme", payload: { viseme: "nonsense", amplitude: 1.5 }, t: 11 },
  { type: "host/playback", payload: { active: true, duration_ms: 1000 }, t: 12 },
  { type: "host/playback", payload: { active: false }, t: 13 },
];

describe("snapshot replay convergence", () => {
  it("converges when the same live stream is replayed twice", () => {
    const once = reduceAll(initial(), liveStream());
    const twice = reduceAll(once, liveStream());
    expect(twice).toEqual(once);
  });

  it("converges when a re-created stage replays snapshot + stream", () => {
    // Stage A: created early, received the snapshot then live traffic.
    const stageA = reduceAll(initial(), liveStream());

    // Stage B: destroyed mid-session, re-created later. It replays the snapshot
    // again (twice, because a host may double-apply it) and then catches up on
    // the same live stream.
    let stageB = initial();
    stageB = reduce(stageB, { type: "stage/snapshot", payload: avatarStateSnapshot, t: 100 });
    stageB = reduce(stageB, { type: "stage/snapshot", payload: avatarStateSnapshot, t: 100 });
    stageB = reduceAll(stageB, liveStream().slice(1));

    expect(stageB).toEqual(stageA);
  });

  it("is idempotent per event (apply twice === apply once)", () => {
    for (const event of EVENT_SAMPLES) {
      const base = createInitialState({ entityId: ENTITY });
      const once = reduce(base, event);
      const twice = reduce(once, event);
      expect(twice, `event ${event.type}`).toEqual(once);
    }
  });

  it("keeps warning order and identity stable across replay", () => {
    const once = reduceAll(initial(), liveStream());
    const twice = reduceAll(once, liveStream());
    expect(twice.warnings.map((warning) => warning.code)).toEqual(
      once.warnings.map((warning) => warning.code),
    );
    expect(once.warnings.length).toBeGreaterThan(0);
  });
});
