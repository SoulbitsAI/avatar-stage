import { describe, expect, it } from "vitest";

import {
  createInitialState,
  parseKeyList,
  reduce,
  type AvatarStageState,
} from "../src/reducer.js";
import type { StageEvent } from "../src/events.js";
import {
  aiExpressionUpdateFull,
  appearanceUpdate,
  avatarStateSnapshot,
  avatarStateSnapshotEmpty,
  entityUtterance,
  expressionSet,
  presenceRejected,
  typingIndicator,
} from "./fixtures/engine-payloads.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";
const OTHER_ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6fff";

function initial(): AvatarStageState {
  return createInitialState({ entityId: ENTITY });
}

function withVocabulary(state = initial()): AvatarStageState {
  return reduce(state, { type: "EXPRESSION_SET", payload: expressionSet, t: 1 });
}

function codes(state: AvatarStageState): string[] {
  return state.warnings.map((warning) => warning.code);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

describe("createInitialState", () => {
  it("starts neutral, idle and quiet", () => {
    const state = initial();
    expect(state.expression.key).toBe("neutral");
    expect(state.expression.intensity).toBe(1);
    expect(state.expression.dominantEmotion).toBeNull();
    expect(state.stance).toBeNull();
    expect(state.appearance).toBeNull();
    expect(state.speaking).toEqual({
      active: false,
      amplitude: 0,
      viseme: null,
      startedAt: null,
      until: null,
    });
    expect(state.listening).toBe(false);
    expect(state.thinking).toBe(false);
    expect(state.lastEventAt).toBeNull();
    expect(state.warnings).toEqual([]);
    expect(state.vocabulary).toBeNull();
  });
});

describe("AI_EXPRESSION_UPDATE", () => {
  it("applies expression key, set, stance, source and attribution", () => {
    const state = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: aiExpressionUpdateFull,
      t: 1000,
    });
    expect(state.expression).toEqual({
      key: "joy",
      set: "character",
      source: "turn",
      intensity: 0.72,
      dominantEmotion: "joy",
      entityId: ENTITY,
      messageId: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6072",
    });
    expect(state.stance).toBe("relaxed");
    expect(state.lastEventAt).toBe(1000);
    expect(state.warnings).toEqual([]);
  });

  it("keeps intensity on the 0..1 scale (D303) and dominantEmotion", () => {
    const state = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: aiExpressionUpdateFull,
      t: 1,
    });
    expect(state.expression.intensity).toBeCloseTo(0.72, 9);
    expect(state.expression.dominantEmotion).toBe("joy");

    const low = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, dominant_intensity: 0 },
      t: 2,
    });
    expect(low.expression.intensity).toBe(0);
    const high = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, dominant_intensity: 42 },
      t: 3,
    });
    expect(high.expression.intensity).toBe(1);
    const { dominant_intensity: _i, dominant_emotion: _e, ...legacy } = aiExpressionUpdateFull;
    const absent = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: legacy,
      t: 4,
    });
    expect(absent.expression.intensity).toBe(1);
    expect(absent.expression.dominantEmotion).toBeNull();
  });

  it("degrades an unknown expression key to neutral with one warning", () => {
    const known = withVocabulary();
    const event: StageEvent = {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, expression_key: "not_in_the_registry" },
      t: 5,
    };
    const state = reduce(known, event);
    expect(state.expression.key).toBe("neutral");
    expect(state.warnings).toEqual([
      { code: "unknown_expression_key", detail: "not_in_the_registry", at: 5 },
    ]);
    // Re-applying does not duplicate the warning (idempotent replay).
    const again = reduce(state, event);
    expect(again.warnings).toHaveLength(1);
  });

  it("degrades an unknown stance key to no stance with a warning", () => {
    const known = withVocabulary();
    const state = reduce(known, {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, stance_key: "levitating" },
      t: 6,
    });
    expect(state.stance).toBeNull();
    expect(codes(state)).toContain("unknown_stance_key");
  });

  it("accepts any key while no vocabulary is known", () => {
    const state = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: { emotional_state: "happy", facial_expression: "normal", expression_key: "mystery" },
      t: 7,
    });
    expect(state.expression.key).toBe("mystery");
    expect(state.warnings).toEqual([]);
  });

  it("holds the last key when the engine sent no expression_key (legacy payload)", () => {
    const seeded = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, expression_key: "joy" },
      t: 1,
    });
    const legacy = reduce(seeded, {
      type: "AI_EXPRESSION_UPDATE",
      payload: { emotional_state: "sad", facial_expression: "sad", expression_key: "" },
      t: 2,
    });
    expect(legacy.expression.key).toBe("joy");
    expect(legacy.lastEventAt).toBe(2);
    expect(legacy.warnings).toEqual([]);
  });

  it("clears the stance on an explicit empty stance_key", () => {
    const seeded = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, stance_key: "relaxed" },
      t: 1,
    });
    const cleared = reduce(seeded, {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, stance_key: "" },
      t: 2,
    });
    expect(cleared.stance).toBeNull();
  });

  it("ignores an expression update for another entity", () => {
    const state = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, entity_id: OTHER_ENTITY, expression_key: "rage" },
      t: 9,
    });
    expect(state.expression.key).toBe("neutral");
    expect(state.warnings).toEqual([
      { code: "foreign_entity", detail: OTHER_ENTITY, at: 9 },
    ]);
  });

  it("keeps the previous timestamp when the event carries none", () => {
    const first = reduce(initial(), {
      type: "AI_EXPRESSION_UPDATE",
      payload: aiExpressionUpdateFull,
      t: 42,
    });
    const second = reduce(first, {
      type: "AI_EXPRESSION_UPDATE",
      payload: aiExpressionUpdateFull,
    });
    expect(second.lastEventAt).toBe(42);
  });
});

describe("APPEARANCE_UPDATE", () => {
  it("stores the binding, preview and reason", () => {
    const state = reduce(initial(), { type: "APPEARANCE_UPDATE", payload: appearanceUpdate, t: 3 });
    expect(state.appearance).toEqual({
      bindingId: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6081",
      libraryItemId: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6080",
      label: "",
      visibility: "",
      expressionKeys: [],
      stanceKeys: [],
      preview: {
        posterUrl:
          "https://engine.local/api/avatar/assets/0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6090",
        generatedImageRef: null,
      },
      reason: "reveal",
    });
    expect(state.lastEventAt).toBe(3);
  });

  it("warns and keeps state on an update without an appearance id", () => {
    const state = reduce(initial(), {
      type: "APPEARANCE_UPDATE",
      payload: { entity_id: ENTITY, appearance_id: "" },
      t: 4,
    });
    expect(state.appearance).toBeNull();
    expect(codes(state)).toEqual(["unhandled_event"]);
  });

  it("ignores an appearance update for another entity", () => {
    const state = reduce(initial(), {
      type: "APPEARANCE_UPDATE",
      payload: { ...appearanceUpdate, entity_id: OTHER_ENTITY },
      t: 5,
    });
    expect(state.appearance).toBeNull();
    expect(codes(state)).toEqual(["foreign_entity"]);
  });
});

describe("EXPRESSION_SET", () => {
  it("records the effective vocabulary and plugin stamp", () => {
    const state = withVocabulary();
    expect(state.vocabulary).toEqual({
      set: "plugin:soulbits.desktop.ui",
      pluginId: "soulbits.desktop.ui",
      expressions: ["neutral", "joy", "smirk"],
      stances: ["relaxed"],
      mergeNote: ["plugin entry 'smirk' overrides the profile entry"],
    });
  });

  it("accepts a null merge_note (Go nil slice)", () => {
    const state = reduce(initial(), {
      type: "EXPRESSION_SET",
      payload: { ...expressionSet, merge_note: null, plugin_id: "" },
      t: 1,
    });
    expect(state.vocabulary?.mergeNote).toEqual([]);
    expect(state.vocabulary?.set).toBe("character");
  });
});

describe("utterance / speaking window", () => {
  it("opens the speaking window for a self utterance with a duration", () => {
    const state = reduce(initial(), { type: "ENTITY_UTTERANCE", payload: entityUtterance, t: 1000 });
    expect(state.speaking.active).toBe(true);
    expect(state.speaking.startedAt).toBe(1000);
    expect(state.speaking.until).toBe(1000 + 3400);
  });

  it("ignores another entity's utterance", () => {
    const state = reduce(initial(), {
      type: "ENTITY_UTTERANCE",
      payload: { ...entityUtterance, entity_id: OTHER_ENTITY },
      t: 1000,
    });
    expect(state.speaking.active).toBe(false);
  });

  it("closes the window on playback end and resets the mouth", () => {
    const speaking = reduce(initial(), {
      type: "ENTITY_UTTERANCE",
      payload: entityUtterance,
      t: 0,
    });
    const shouted = reduce(speaking, {
      type: "host/viseme",
      payload: { viseme: "aa", amplitude: 0.8 },
      t: 10,
    });
    const stopped = reduce(shouted, { type: "host/playback", payload: { active: false }, t: 20 });
    expect(stopped.speaking).toEqual({
      active: false,
      amplitude: 0,
      viseme: null,
      startedAt: null,
      until: null,
    });
  });

  it("opens the window on playback start with a duration", () => {
    const state = reduce(initial(), {
      type: "host/playback",
      payload: { active: true, duration_ms: 2500 },
      t: 500,
    });
    expect(state.speaking.active).toBe(true);
    expect(state.speaking.until).toBe(3000);
  });
});

describe("listening / thinking", () => {
  it.each([
    ["STT_SPEECH_STARTED", true],
    ["STT_START_LISTEN", true],
    ["STT_SPEECH_STOPPED", false],
    ["STT_STOP_LISTEN", false],
  ] as const)("%s sets listening=%s", (type, listening) => {
    const seeded = reduce(initial(), { type: "STT_SPEECH_STARTED" } as StageEvent);
    expect(seeded.listening).toBe(true);
    const next = reduce(seeded, { type } as StageEvent);
    expect(next.listening).toBe(listening);
  });

  it("tracks the typing indicator", () => {
    const typing = reduce(initial(), { type: "TYPING_INDICATOR", payload: typingIndicator, t: 1 });
    expect(typing.thinking).toBe(true);
    const done = reduce(typing, {
      type: "TYPING_INDICATOR",
      payload: { entity_id: ENTITY, is_typing: false },
      t: 2,
    });
    expect(done.thinking).toBe(false);
  });

  it("ignores another entity's typing indicator", () => {
    const state = reduce(initial(), {
      type: "TYPING_INDICATOR",
      payload: { entity_id: OTHER_ENTITY, is_typing: true },
      t: 1,
    });
    expect(state.thinking).toBe(false);
    expect(codes(state)).toEqual(["foreign_entity"]);
  });
});

describe("host/viseme", () => {
  it("normalizes aliases onto the canonical set", () => {
    const state = reduce(initial(), {
      type: "host/viseme",
      payload: { viseme: "PP", amplitude: 0.4 },
      t: 1,
    });
    expect(state.speaking.viseme).toBe("MB");
    expect(state.speaking.amplitude).toBe(0.4);
  });

  it("clamps the amplitude into 0..1", () => {
    const loud = reduce(initial(), {
      type: "host/viseme",
      payload: { viseme: "aa", amplitude: 7 },
      t: 1,
    });
    expect(loud.speaking.amplitude).toBe(1);
    const silent = reduce(loud, { type: "host/viseme", payload: { viseme: null, amplitude: -3 } });
    expect(silent.speaking.amplitude).toBe(0);
    expect(silent.speaking.viseme).toBeNull();
  });

  it("warns on a non-finite amplitude and keeps the previous one", () => {
    const seeded = reduce(initial(), {
      type: "host/viseme",
      payload: { viseme: "aa", amplitude: 0.5 },
      t: 1,
    });
    const state = reduce(seeded, {
      type: "host/viseme",
      payload: { viseme: "aa", amplitude: Number.NaN },
      t: 2,
    });
    expect(state.speaking.amplitude).toBe(0.5);
    expect(codes(state)).toEqual(["invalid_amplitude"]);
  });

  it("drops an unknown viseme name to silence with a warning", () => {
    const state = reduce(initial(), {
      type: "host/viseme",
      payload: { viseme: "zzz", amplitude: 0.2 },
      t: 1,
    });
    expect(state.speaking.viseme).toBeNull();
    expect(codes(state)).toEqual(["unknown_viseme"]);
  });
});

describe("stage/snapshot replay seed", () => {
  it("adopts entity, expression anchor and active appearance", () => {
    const state = reduce(initial(), {
      type: "stage/snapshot",
      payload: avatarStateSnapshot,
      t: 10,
    });
    expect(state.entityId).toBe(ENTITY);
    expect(state.expression.key).toBe("joy");
    expect(state.expression.intensity).toBe(1);
    expect(state.expression.dominantEmotion).toBeNull();
    expect(state.stance).toBe("relaxed");
    expect(state.appearance).toEqual({
      bindingId: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6081",
      libraryItemId: "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6080",
      label: "Evening dress",
      visibility: "visible",
      expressionKeys: ["neutral", "joy"],
      stanceKeys: ["relaxed"],
      preview: null,
      reason: null,
    });
    expect(state.lastEventAt).toBe(10);
  });

  it("carries the anchor's intensity and dominantEmotion", () => {
    const state = reduce(initial(), {
      type: "stage/snapshot",
      payload: {
        ...avatarStateSnapshot,
        current_expression: {
          ...avatarStateSnapshot.current_expression!,
          dominant_emotion: "joy",
          dominant_intensity: 4,
        },
      },
      t: 10,
    });
    expect(state.expression.key).toBe("joy");
    expect(state.expression.intensity).toBe(0.4);
    expect(state.expression.dominantEmotion).toBe("joy");
  });

  it("keeps neutral when the anchor is null", () => {
    const state = reduce(initial(), {
      type: "stage/snapshot",
      payload: avatarStateSnapshotEmpty,
      t: 11,
    });
    expect(state.expression.key).toBe("neutral");
    expect(state.stance).toBeNull();
    expect(state.appearance).toBeNull();
  });

  it("warns on malformed key JSON but still adopts the binding", () => {
    const snapshot = {
      ...avatarStateSnapshot,
      active_appearance: {
        ...avatarStateSnapshot.active_appearance!,
        expression_keys_json: "not json",
      },
    };
    const state = reduce(initial(), { type: "stage/snapshot", payload: snapshot, t: 12 });
    expect(state.appearance?.bindingId).toBe("0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6081");
    expect(state.appearance?.expressionKeys).toEqual([]);
    expect(codes(state)).toEqual(["malformed_expression_keys"]);
  });

  it("degrades an unknown snapshot key once the vocabulary is known", () => {
    const known = withVocabulary();
    const snapshot = {
      ...avatarStateSnapshot,
      current_expression: { ...avatarStateSnapshot.current_expression!, expression_key: "gone" },
    };
    const state = reduce(known, { type: "stage/snapshot", payload: snapshot, t: 13 });
    expect(state.expression.key).toBe("neutral");
    expect(codes(state)).toContain("unknown_expression_key");
  });
});

describe("purity", () => {
  it("never mutates the input state or the event", () => {
    const state = deepFreeze({
      ...withVocabulary(),
      appearance: null,
    });
    const event = deepFreeze({
      type: "AI_EXPRESSION_UPDATE",
      payload: { ...aiExpressionUpdateFull, expression_key: "nope" },
      t: 99,
    } satisfies StageEvent);
    const next = reduce(state, event);
    expect(next).not.toBe(state);
    expect(next.expression.key).toBe("neutral");
  });
});

describe("unhandled engine admin events", () => {
  it("records the presence rejection without touching the face", () => {
    const state = reduce(initial(), {
      type: "AVATAR_V1_PRESENCE_REJECTED",
      payload: presenceRejected,
      t: 1,
    });
    expect(state.expression.key).toBe("neutral");
    expect(state.lastEventAt).toBe(1);
  });
});

describe("parseKeyList", () => {
  it("parses arrays, tolerates junk", () => {
    expect(parseKeyList('["a","b",3]')).toEqual(["a", "b"]);
    expect(parseKeyList("")).toEqual([]);
    expect(parseKeyList(null)).toEqual([]);
    expect(parseKeyList("nope")).toBeNull();
    expect(parseKeyList('{"a":1}')).toBeNull();
  });

  it("treats the JSON literal null as not set (engine default stance_keys_json)", () => {
    expect(parseKeyList("null")).toEqual([]);
    expect(parseKeyList("  null  ")).toEqual([]);
    expect(parseKeyList("[]")).toEqual([]);
  });
});

describe("view state and view_change (0.2.0)", () => {
  it("starts at the default body view", () => {
    expect(initial().view).toEqual({
      current: { center: [0.5, 0.5], scale: 1 },
      target: { center: [0.5, 0.5], scale: 1 },
      name: "body",
      source: "default",
      override: false,
    });
  });

  it("explicitly sets a named view (built-in) with hold semantics", () => {
    const face = reduce(initial(), {
      type: "view_change",
      payload: { view: "face" },
      t: 10,
    });
    expect(face.view.name).toBe("face");
    expect(face.view.target).toEqual({ center: [0.5, 0.22], scale: 2 });
    expect(face.view.source).toBe("host");
    // Explicit host selection holds like a gesture override by default.
    expect(face.view.override).toBe(true);
    expect(face.lastEventAt).toBe(10);

    // Omitted view holds (nothing changes, not even override).
    const held = reduce(face, { type: "view_change", payload: {}, t: 11 });
    expect(held.view).toEqual(face.view);
    expect(held.lastEventAt).toBe(11);
    const noPayload = reduce(face, { type: "view_change", t: 12 });
    expect(noPayload.view).toEqual(face.view);
  });

  it("accepts explicit geometry with a recorded name and clamps it", () => {
    const state = reduce(initial(), {
      type: "view_change",
      payload: {
        view: { center: [-2, 3], scale: 9 },
        name: "custom",
        source: "host",
        override: true,
      },
      t: 1,
    });
    expect(state.view).toEqual({
      current: { center: [0.5, 0.5], scale: 1 },
      target: { center: [0, 1], scale: 4 },
      name: "custom",
      source: "host",
      override: true,
    });
  });

  it("clears to the default body view on null or empty view", () => {
    const face = reduce(initial(), {
      type: "view_change",
      payload: { view: "face", source: "gesture", override: true },
      t: 1,
    });
    const clearedNull = reduce(face, { type: "view_change", payload: { view: null }, t: 2 });
    expect(clearedNull.view.name).toBe("body");
    expect(clearedNull.view.target).toEqual({ center: [0.5, 0.5], scale: 1 });
    expect(clearedNull.view.override).toBe(false);
    expect(clearedNull.view.source).toBe("default");

    const clearedEmpty = reduce(face, { type: "view_change", payload: { view: "" }, t: 3 });
    expect(clearedEmpty.view.name).toBe("body");
    expect(clearedEmpty.view.override).toBe(false);
  });

  it("defaults override to true for explicit sources and false for auto/default", () => {
    const gesture = reduce(initial(), {
      type: "view_change",
      payload: { view: "face", source: "gesture" },
      t: 1,
    });
    expect(gesture.view.override).toBe(true);
    const host = reduce(initial(), {
      type: "view_change",
      payload: { view: "face", source: "host" },
      t: 1,
    });
    expect(host.view.override).toBe(true);
    const auto = reduce(initial(), {
      type: "view_change",
      payload: { view: "face", source: "auto" },
      t: 1,
    });
    expect(auto.view.override).toBe(false);
    const explicitFalse = reduce(initial(), {
      type: "view_change",
      payload: { view: "face", source: "host", override: false },
      t: 1,
    });
    expect(explicitFalse.view.override).toBe(false);
  });

  it("holds with a warning for unknown names and invalid geometry", () => {
    const unknown = reduce(initial(), {
      type: "view_change",
      payload: { view: "nope" },
      t: 1,
    });
    expect(unknown.view).toEqual(initial().view);
    expect(codes(unknown)).toEqual(["unknown_view"]);
    expect(unknown.warnings[0]?.detail).toBe("nope");

    const invalid = reduce(initial(), {
      type: "view_change",
      payload: { view: { center: [0.5], scale: 2 } as never },
      t: 2,
    });
    expect(invalid.view).toEqual(initial().view);
    expect(codes(invalid)).toEqual(["invalid_view"]);
  });

  it("is idempotent per view_change event (replay convergence)", () => {
    const event: StageEvent = {
      type: "view_change",
      payload: { view: "face", source: "gesture", override: true },
      t: 5,
    };
    const once = reduce(initial(), event);
    expect(reduce(once, event)).toEqual(once);
  });

  it("clears a gesture override when speaking opens (not when it stops)", () => {
    const gesture = reduce(initial(), {
      type: "view_change",
      payload: { view: { center: [0.3, 0.4], scale: 2.5 }, source: "gesture" },
      t: 1,
    });
    expect(gesture.view.override).toBe(true);

    // Speaking already active -> a further utterance does not clear override.
    const active = reduce(initial(), {
      type: "host/playback",
      payload: { active: true },
      t: 1,
    });
    const gestureDuringSpeech = reduce(active, {
      type: "view_change",
      payload: { view: { center: [0.3, 0.4], scale: 2.5 }, source: "gesture" },
      t: 2,
    });
    const edited = reduce(gestureDuringSpeech, {
      type: "ENTITY_UTTERANCE",
      payload: entityUtterance,
      t: 3,
    });
    expect(edited.view.override).toBe(true);

    // Stopping does not clear the override either.
    const stopped = reduce(gestureDuringSpeech, {
      type: "host/playback",
      payload: { active: false },
      t: 4,
    });
    expect(stopped.view.override).toBe(true);

    // Opening speech clears it.
    const speaking = reduce(gesture, {
      type: "ENTITY_UTTERANCE",
      payload: entityUtterance,
      t: 5,
    });
    expect(speaking.view.override).toBe(false);
    expect(speaking.view.target).toEqual({ center: [0.3, 0.4], scale: 2.5 });

    const playback = reduce(gesture, {
      type: "host/playback",
      payload: { active: true },
      t: 6,
    });
    expect(playback.view.override).toBe(false);
  });

  it("clears a gesture override on a strong expression change only", () => {
    const gesture = reduce(initial(), {
      type: "view_change",
      payload: { view: { center: [0.3, 0.4], scale: 2.5 }, source: "gesture" },
      t: 1,
    });
    const expression = (key: string): AvatarStageState =>
      reduce(gesture, {
        type: "AI_EXPRESSION_UPDATE",
        payload: {
          entity_id: ENTITY,
          emotional_state: "x",
          facial_expression: "x",
          expression_key: key,
        },
        t: 2,
      });

    // Change to neutral is not strong.
    expect(expression("neutral").view.override).toBe(true);
    // Change to a non-neutral key is strong: override cleared.
    const strong = expression("joy");
    expect(strong.view.override).toBe(false);
    expect(strong.view.target).toEqual({ center: [0.3, 0.4], scale: 2.5 });

    // A repeated identical non-neutral key is not a change.
    const repeated = reduce(strong, {
      type: "view_change",
      payload: { view: { center: [0.3, 0.4], scale: 2.5 }, source: "gesture" },
      t: 3,
    });
    const sameKey = reduce(repeated, {
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        entity_id: ENTITY,
        emotional_state: "x",
        facial_expression: "x",
        expression_key: "joy",
      },
      t: 4,
    });
    expect(sameKey.view.override).toBe(true);
  });
});

describe("unset stance_keys_json (null sentinel fix)", () => {
  it("does not warn malformed_stance_keys for the literal null default", () => {
    const snapshot = {
      ...avatarStateSnapshot,
      active_appearance: {
        ...avatarStateSnapshot.active_appearance!,
        expression_keys_json: "null",
        stance_keys_json: "null",
      },
    };
    const state = reduce(initial(), { type: "stage/snapshot", payload: snapshot, t: 1 });
    expect(codes(state)).toEqual([]);
    expect(state.appearance?.expressionKeys).toEqual([]);
    expect(state.appearance?.stanceKeys).toEqual([]);
  });

  it("does not warn for an empty stance_keys_json, but still warns malformed JSON", () => {
    const emptySnapshot = {
      ...avatarStateSnapshot,
      active_appearance: {
        ...avatarStateSnapshot.active_appearance!,
        stance_keys_json: "",
      },
    };
    expect(codes(reduce(initial(), { type: "stage/snapshot", payload: emptySnapshot, t: 1 }))).toEqual(
      [],
    );

    const broken = {
      ...avatarStateSnapshot,
      active_appearance: {
        ...avatarStateSnapshot.active_appearance!,
        stance_keys_json: "{not json",
      },
    };
    const state = reduce(initial(), { type: "stage/snapshot", payload: broken, t: 1 });
    expect(codes(state)).toEqual(["malformed_stance_keys"]);
  });
});
