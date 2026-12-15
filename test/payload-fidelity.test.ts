import { describe, expect, it } from "vitest";

import {
  ENGINE_EVENT_TYPE,
  STAGE_EVENT_TYPES,
  STAGE_LOCAL_EVENT_TYPE,
  type AppearanceUpdatePayload,
  type AvatarStateSnapshot,
  type CharacterAppearanceSync,
  type CharacterExpressionPayload,
  type ExpressionSetPayload,
  type TypingIndicatorPayload,
  type UtterancePayload,
} from "../src/events.js";
import { BRIDGE_ENVELOPE_VERSION } from "../src/events.js";
import { BRIDGE_MESSAGE_TYPE, encodeEnvelope } from "../src/bridge.js";
import {
  AI_EXPRESSION_UPDATE_KEYS,
  APPEARANCE_UPDATE_KEYS,
  AVATAR_STATE_SNAPSHOT_KEYS,
  ENTITY_UTTERANCE_KEYS,
  EXPRESSION_SET_KEYS,
  PRESENCE_REJECTED_KEYS,
  REGISTER_EXPRESSIONS_KEYS,
  TYPING_INDICATOR_KEYS,
  aiExpressionUpdateFull,
  appearanceUpdate,
  avatarStateSnapshot,
  expressionSet,
  presenceRejected,
  registerExpressions,
  typingIndicator,
  entityUtterance,
} from "./fixtures/engine-payloads.js";

// ---------------------------------------------------------------------------
// type-level fidelity checks
// ---------------------------------------------------------------------------

type Expect<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? true
  : false;

type ExpressionKeyIsOptionalString = Expect<
  Equal<CharacterExpressionPayload["expression_key"], string | undefined>
>;
type ExpressionSetIsOptionalString = Expect<
  Equal<CharacterExpressionPayload["expression_set"], string | undefined>
>;
type StanceKeyIsOptionalString = Expect<
  Equal<CharacterExpressionPayload["stance_key"], string | undefined>
>;
type SourceIsOptionalString = Expect<Equal<CharacterExpressionPayload["source"], string | undefined>>;
type EntityIdIsOptionalString = Expect<
  Equal<CharacterExpressionPayload["entity_id"], string | undefined>
>;
type MessageIdIsOptionalString = Expect<
  Equal<CharacterExpressionPayload["message_id"], string | undefined>
>;
type UtteranceContentIsRequired = Expect<Equal<UtterancePayload["content"], string>>;
type UtteranceTypeIsRequired = Expect<Equal<UtterancePayload["type"], string>>;
type UtteranceAudioDurationIsNumber = Expect<
  Equal<UtterancePayload["audio_duration"], number | undefined>
>;
type AppearanceReasonIsOptionalString = Expect<
  Equal<AppearanceUpdatePayload["reason"], string | undefined>
>;
type ExpressionSetNoteIsNullable = Expect<
  Equal<ExpressionSetPayload["merge_note"], string[] | null>
>;
type TypingFlagIsBoolean = Expect<Equal<TypingIndicatorPayload["is_typing"], boolean>>;
type SnapshotAnchorIsNullable = Expect<
  Equal<AvatarStateSnapshot["current_expression"], CharacterExpressionPayload | null>
>;
type SnapshotAppearanceIsNullable = Expect<
  Equal<AvatarStateSnapshot["active_appearance"], CharacterAppearanceSync | null>
>;

/** Referenced so `noUnusedLocals` stays quiet about the compile-time assertions. */
export type PayloadFidelityChecks = [
  ExpressionKeyIsOptionalString,
  ExpressionSetIsOptionalString,
  StanceKeyIsOptionalString,
  SourceIsOptionalString,
  EntityIdIsOptionalString,
  MessageIdIsOptionalString,
  UtteranceContentIsRequired,
  UtteranceTypeIsRequired,
  UtteranceAudioDurationIsNumber,
  AppearanceReasonIsOptionalString,
  ExpressionSetNoteIsNullable,
  TypingFlagIsBoolean,
  SnapshotAnchorIsNullable,
  SnapshotAppearanceIsNullable,
];

// ---------------------------------------------------------------------------
// runtime key-set fidelity
// ---------------------------------------------------------------------------

function keysOf(value: object): string[] {
  return Object.keys(value).sort();
}

function expectKeys(value: object, expected: readonly string[]): void {
  expect(keysOf(value)).toEqual([...expected].sort());
}

describe("event type strings mirror events/events.go", () => {
  it("uses the exact engine strings", () => {
    expect(ENGINE_EVENT_TYPE.AI_EXPRESSION_UPDATE).toBe("AI_EXPRESSION_UPDATE");
    expect(ENGINE_EVENT_TYPE.APPEARANCE_UPDATE).toBe("APPEARANCE_UPDATE");
    expect(ENGINE_EVENT_TYPE.EXPRESSION_SET).toBe("EXPRESSION_SET");
    expect(ENGINE_EVENT_TYPE.ENTITY_UTTERANCE).toBe("ENTITY_UTTERANCE");
    expect(ENGINE_EVENT_TYPE.ENTITY_UTTERANCE_EDIT).toBe("ENTITY_UTTERANCE_EDIT");
    expect(ENGINE_EVENT_TYPE.STT_SPEECH_STARTED).toBe("STT_SPEECH_STARTED");
    expect(ENGINE_EVENT_TYPE.STT_SPEECH_STOPPED).toBe("STT_SPEECH_STOPPED");
    expect(ENGINE_EVENT_TYPE.STT_START_LISTEN).toBe("STT_START_LISTEN");
    expect(ENGINE_EVENT_TYPE.STT_STOP_LISTEN).toBe("STT_STOP_LISTEN");
    expect(ENGINE_EVENT_TYPE.TYPING_INDICATOR).toBe("TYPING_INDICATOR");
    expect(ENGINE_EVENT_TYPE.AVATAR_V1_REQUEST_CAPABILITIES).toBe(
      "AVATAR_V1_REQUEST_CAPABILITIES",
    );
    expect(ENGINE_EVENT_TYPE.AVATAR_V1_REGISTER_EXPRESSIONS).toBe(
      "AVATAR_V1_REGISTER_EXPRESSIONS",
    );
    expect(ENGINE_EVENT_TYPE.AVATAR_V1_REGISTER_STANCES).toBe("AVATAR_V1_REGISTER_STANCES");
    expect(ENGINE_EVENT_TYPE.AVATAR_V1_PRESENCE_REJECTED).toBe("AVATAR_V1_PRESENCE_REJECTED");
  });

  it("keeps the engine strings inside the stage event type list", () => {
    for (const type of Object.values(ENGINE_EVENT_TYPE)) {
      expect(STAGE_EVENT_TYPES).toContain(type);
    }
    expect(STAGE_EVENT_TYPES).toContain(STAGE_LOCAL_EVENT_TYPE.SNAPSHOT);
    expect(STAGE_EVENT_TYPES).toContain(STAGE_LOCAL_EVENT_TYPE.HOST_VISEME);
    expect(STAGE_EVENT_TYPES).toContain(STAGE_LOCAL_EVENT_TYPE.HOST_PLAYBACK);
  expect(STAGE_EVENT_TYPES).toContain(STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE);
  });
});

describe("payload key sets mirror the Go JSON tags", () => {
  it("CharacterExpression", () => {
    expectKeys(aiExpressionUpdateFull, AI_EXPRESSION_UPDATE_KEYS);
    const dyad = aiExpressionUpdateFull.active_dyads?.[0];
    expect(dyad).toBeDefined();
    expectKeys(dyad ?? {}, [
      "keyword",
      "type",
      "source_emotions",
      "source_intensities",
      "combined_intensity",
      "description",
    ]);
    expectKeys(aiExpressionUpdateFull.top_emotions?.[0] ?? {}, [
      "emotion",
      "intensity",
      "label",
    ]);
  });

  it("APPEARANCE_UPDATE", () => {
    expectKeys(appearanceUpdate, APPEARANCE_UPDATE_KEYS);
    expectKeys(appearanceUpdate.preview ?? {}, ["poster_url"]);
  });

  it("EXPRESSION_SET", () => {
    expectKeys(expressionSet, EXPRESSION_SET_KEYS);
    expectKeys(expressionSet.effective_set, ["expressions", "stances"]);
    expectKeys(expressionSet.effective_set.expressions[0] ?? {}, [
      "key",
      "description",
      "source",
    ]);
    expectKeys(expressionSet.effective_set.expressions[2] ?? {}, [
      "key",
      "description",
      "source",
      "plugin_id",
    ]);
  });

  it("ENTITY_UTTERANCE", () => {
    expectKeys(entityUtterance, ENTITY_UTTERANCE_KEYS);
  });

  it("TYPING_INDICATOR", () => {
    expectKeys(typingIndicator, TYPING_INDICATOR_KEYS);
  });

  it("AVATAR_V1_PRESENCE_REJECTED", () => {
    expectKeys(presenceRejected, PRESENCE_REJECTED_KEYS);
  });

  it("register payload", () => {
    expectKeys(registerExpressions, REGISTER_EXPRESSIONS_KEYS);
    expectKeys(registerExpressions.entries[0] ?? {}, ["key", "description"]);
  });

  it("avatar state snapshot", () => {
    expectKeys(avatarStateSnapshot, AVATAR_STATE_SNAPSHOT_KEYS);
    expectKeys(avatarStateSnapshot.expression_set_ref, [
      "set",
      "registry",
      "presences",
    ]);
    expectKeys(avatarStateSnapshot.expression_set_ref.presences[0] ?? {}, [
      "plugin_id",
      "expressions",
      "stances",
    ]);
    expectKeys(avatarStateSnapshot.active_appearance ?? {}, [
      "id",
      "character_profile_id",
      "library_item_id",
      "label",
      "gating_text",
      "visibility",
      "expression_keys_json",
      "stance_keys_json",
      "is_active",
      "sort_order",
      "created_at",
      "updated_at",
      "deleted_at",
    ]);
  });
});

describe("bridge envelope versioning", () => {
  it("stamps v: 1 on every envelope", () => {
    expect(BRIDGE_ENVELOPE_VERSION).toBe(1);
    const encoded = encodeEnvelope({
      v: BRIDGE_ENVELOPE_VERSION,
      type: BRIDGE_MESSAGE_TYPE.STAGE_EVENT,
      event: { type: "TYPING_INDICATOR", payload: typingIndicator },
    });
    expect(JSON.parse(encoded)).toMatchObject({ v: 1, type: "stage/event" });
  });
});
