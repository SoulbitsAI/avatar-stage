/**
 * Engine payload fixtures — copied by hand from the Go engine's shapes.
 *
 * These are the *contract sample* the type definitions in `src/events.ts` are
 * checked against (see `test/payload-fidelity.test.ts`). They are **manually
 * synced** until an auto-generated schema exists (backlog item; the plan calls it
 * a nice-to-have for a later slice).
 *
 * When the engine changes a JSON tag, change it here **and** in `src/events.ts`
 * in the same commit — the fidelity test diffs the exact key sets, so a rename
 * fails loudly.
 *
 * Sources:
 *   - `modules/cognition/base.go`            `CharacterExpression`
 *   - `events/events.go`                     `Utterance`, `EVENT_TYPE_*`
 *   - `avatar/handlers.go`                   `EXPRESSION_SET`, `PRESENCE_REJECTED`
 *   - `avatar/handlers.go` + `management/routes_avatar_state.go`  avatar state
 *   - `database/models/avatar.go`            `CharacterAppearanceSync`
 *   - `modules/cognition.go`                 `TYPING_INDICATOR`
 */

import type {
  AppearanceUpdatePayload,
  AvatarStateSnapshot,
  CharacterExpressionPayload,
  ExpressionSetPayload,
  PresenceRejectedPayload,
  RegisterPayload,
  RequestCapabilitiesPayload,
  TypingIndicatorPayload,
  UtterancePayload,
} from "../../src/events.js";

function parse<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

/**
 * `AI_EXPRESSION_UPDATE` — every field populated (a turn where the emotion
 * engine is available and the entity spoke).
 */
export const AI_EXPRESSION_UPDATE_FULL_JSON = `{
  "emotional_state": "happy",
  "facial_expression": "happy_smile",
  "expression_key": "joy",
  "expression_set": "character",
  "stance_key": "relaxed",
  "source": "turn",
  "dominant_emotion": "joy",
  "dominant_intensity": 7.2,
  "intensity_label": "strong",
  "emotion_intensities": { "joy": 0.72, "trust": 0.31 },
  "emotion_baselines": { "joy": 0.4 },
  "active_dyads": [
    {
      "keyword": "affection",
      "type": "primary",
      "source_emotions": ["joy", "trust"],
      "source_intensities": [0.72, 0.31],
      "combined_intensity": 1.03,
      "description": "a warm sense of affection blooms in your heart"
    }
  ],
  "top_emotions": [{ "emotion": "joy", "intensity": 7.2, "label": "strong" }],
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "message_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6072"
}`;

/**
 * `AI_EXPRESSION_UPDATE` — the idle path with no message (the entity did not
 * speak) and the legacy pair only (an older engine build).
 */
export const AI_EXPRESSION_UPDATE_LEGACY_JSON = `{
  "emotional_state": "neutral",
  "facial_expression": "normal",
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071"
}`;

/** `AI_EXPRESSION_UPDATE` keys as they appear on the wire (full sample). */
export const AI_EXPRESSION_UPDATE_KEYS = [
  "active_dyads",
  "dominant_emotion",
  "dominant_intensity",
  "emotion_baselines",
  "emotion_intensities",
  "emotional_state",
  "entity_id",
  "expression_key",
  "expression_set",
  "facial_expression",
  "intensity_label",
  "message_id",
  "source",
  "stance_key",
  "top_emotions",
] as const;

export const aiExpressionUpdateFull = parse<CharacterExpressionPayload>(
  AI_EXPRESSION_UPDATE_FULL_JSON,
);
export const aiExpressionUpdateLegacy = parse<CharacterExpressionPayload>(
  AI_EXPRESSION_UPDATE_LEGACY_JSON,
);

/** `APPEARANCE_UPDATE` — the reveal payload (phase 8; defined in phase 1-4). */
export const APPEARANCE_UPDATE_JSON = `{
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "appearance_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6080",
  "binding_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6081",
  "preview": { "poster_url": "https://engine.local/api/avatar/assets/0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6090" },
  "reason": "reveal"
}`;

export const APPEARANCE_UPDATE_KEYS = [
  "appearance_id",
  "binding_id",
  "entity_id",
  "preview",
  "reason",
] as const;

export const appearanceUpdate = parse<AppearanceUpdatePayload>(APPEARANCE_UPDATE_JSON);

/** `EXPRESSION_SET` — the effective-set preload for one presence. */
export const EXPRESSION_SET_JSON = `{
  "plugin_id": "soulbits.desktop.ui",
  "effective_set": {
    "expressions": [
      { "key": "neutral", "description": "calm baseline", "source": "core" },
      { "key": "joy", "description": "warm delight", "source": "custom" },
      { "key": "smirk", "description": "plugin override", "source": "plugin", "plugin_id": "soulbits.desktop.ui" }
    ],
    "stances": [{ "key": "relaxed", "description": "loose shoulders", "source": "core" }]
  },
  "merge_note": ["plugin entry 'smirk' overrides the profile entry"]
}`;

/**
 * `EXPRESSION_SET` with `merge_note: null` — a Go nil slice marshals to `null`,
 * so the stage must accept it.
 */
export const EXPRESSION_SET_NULL_NOTE_JSON = `{
  "plugin_id": "",
  "effective_set": { "expressions": [], "stances": [] },
  "merge_note": null
}`;

export const EXPRESSION_SET_KEYS = ["effective_set", "merge_note", "plugin_id"] as const;

export const expressionSet = parse<ExpressionSetPayload>(EXPRESSION_SET_JSON);
export const expressionSetNullNote = parse<ExpressionSetPayload>(EXPRESSION_SET_NULL_NOTE_JSON);

/** `ENTITY_UTTERANCE` — a TTS-generated line with audio attached. */
export const ENTITY_UTTERANCE_JSON = `{
  "message_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6072",
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "type": "UTTERANCE_VERBAL",
  "content": "Good evening. I was hoping you would come by.",
  "audio": "UklGRiQAAABXQVZFZm10IBAAAAABAAEA",
  "audio_file": "/cache/tts/0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6072.wav",
  "audio_type": "audio/wav",
  "audio_duration": 3.4
}`;

export const ENTITY_UTTERANCE_KEYS = [
  "audio",
  "audio_duration",
  "audio_file",
  "audio_type",
  "content",
  "entity_id",
  "message_id",
  "type",
] as const;

export const entityUtterance = parse<UtterancePayload>(ENTITY_UTTERANCE_JSON);

/** `TYPING_INDICATOR` (`sendIndicatorEvent`). */
export const TYPING_INDICATOR_JSON = `{
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "is_typing": true
}`;

export const TYPING_INDICATOR_KEYS = ["entity_id", "is_typing"] as const;

export const typingIndicator = parse<TypingIndicatorPayload>(TYPING_INDICATOR_JSON);

/** `AVATAR_V1_REQUEST_CAPABILITIES` (`RequestCapabilitiesEvent`). */
export const REQUEST_CAPABILITIES_JSON = `{
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071"
}`;

export const requestCapabilities = parse<RequestCapabilitiesPayload>(REQUEST_CAPABILITIES_JSON);

/** `AVATAR_V1_PRESENCE_REJECTED` (`claimPresence`). */
export const PRESENCE_REJECTED_JSON = `{
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "plugin_id": "soulbits.desktop.ui",
  "reason": "a newer session claimed this plugin id"
}`;

export const PRESENCE_REJECTED_KEYS = ["entity_id", "plugin_id", "reason"] as const;

export const presenceRejected = parse<PresenceRejectedPayload>(PRESENCE_REJECTED_JSON);

/** Outbound `AVATAR_V1_REGISTER_EXPRESSIONS` / `..._REGISTER_STANCES` payload. */
export const REGISTER_EXPRESSIONS_JSON = `{
  "plugin_id": "soulbits.desktop.ui",
  "entries": [
    { "key": "smirk", "description": "one-sided smile" },
    { "key": "wink" }
  ]
}`;

export const REGISTER_EXPRESSIONS_KEYS = ["entries", "plugin_id"] as const;

export const registerExpressions = parse<RegisterPayload>(REGISTER_EXPRESSIONS_JSON);

/**
 * `GET /api/avatar/entities/:id/state` — the stage snapshot.
 *
 * `current_expression` is the `CharacterExpression` anchor; `null` means no
 * selection has ever been made and the host defaults to `neutral`.
 */
export const AVATAR_STATE_SNAPSHOT_JSON = `{
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "current_expression": {
    "emotional_state": "happy",
    "facial_expression": "happy_smile",
    "expression_key": "joy",
    "expression_set": "character",
    "stance_key": "relaxed",
    "source": "turn",
    "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
    "message_id": ""
  },
  "active_appearance": {
    "id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6081",
    "character_profile_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6001",
    "library_item_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6080",
    "label": "Evening dress",
    "gating_text": "",
    "visibility": "visible",
    "expression_keys_json": "[\\"neutral\\",\\"joy\\"]",
    "stance_keys_json": "[\\"relaxed\\"]",
    "is_active": 1,
    "sort_order": 0,
    "created_at": "2026-11-22T10:00:00Z",
    "updated_at": "2026-11-22T10:00:00Z",
    "deleted_at": null
  },
  "available_appearances": [],
  "expression_set_ref": {
    "set": "character",
    "registry": true,
    "presences": [{ "plugin_id": "soulbits.desktop.ui", "expressions": 9, "stances": 3 }]
  }
}`;

/** The snapshot with no expression anchor and no active appearance. */
export const AVATAR_STATE_SNAPSHOT_EMPTY_JSON = `{
  "entity_id": "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071",
  "current_expression": null,
  "active_appearance": null,
  "available_appearances": [],
  "expression_set_ref": {
    "set": "character",
    "registry": false,
    "presences": []
  }
}`;

export const AVATAR_STATE_SNAPSHOT_KEYS = [
  "active_appearance",
  "available_appearances",
  "current_expression",
  "entity_id",
  "expression_set_ref",
] as const;

export const avatarStateSnapshot = parse<AvatarStateSnapshot>(AVATAR_STATE_SNAPSHOT_JSON);
export const avatarStateSnapshotEmpty = parse<AvatarStateSnapshot>(
  AVATAR_STATE_SNAPSHOT_EMPTY_JSON,
);
