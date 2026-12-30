/**
 * Engine event model for the avatar stage.
 *
 * Every payload interface below mirrors the JSON tags of the Go engine struct
 * that produces the event. The tags are **snake_case** and are copied verbatim;
 * the checklist to diff against is
 *
 *   - `modules/cognition/base.go`  -> `CharacterExpression`
 *   - `events/events.go`          -> `EVENT_TYPE_*` constants, `Utterance`
 *   - `avatar/handlers.go`        -> `EXPRESSION_SET` preload, presence rejection
 *   - `avatar/handlers.go`        -> `AvatarState`, `ExpressionSetRef`
 *     (+ `management/routes_avatar_state.go` for the REST snapshot)
 *   - `database/models/avatar.go` -> `CharacterAppearanceSync`
 *   - `modules/cognition.go`      -> `TYPING_INDICATOR` payload
 *
 * Stance: additive `omitempty` fields are optional here; fields without
 * `omitempty` are required. Unknown extra fields on the wire are tolerated
 * (they are simply not read) so the engine can extend payloads without
 * breaking a shipped stage bundle.
 *
 * Direction is documented per event: `in` = engine -> stage, `out` = stage/host
 * -> engine (the register handshake). The stage never invents engine events.
 */

/** Bridge protocol version carried by every bridge envelope (`{v: 1}`). */
export const BRIDGE_ENVELOPE_VERSION = 1 as const;

import type { RenderIssue, RenderSettings } from "./render.js";
import { validateRenderSettings } from "./render.js";
import type { ViewPreset } from "./view.js";

/**
 * Engine event type strings, copied verbatim from `events/events.go`.
 *
 * | Go constant                                   | wire string                        |
 * | --------------------------------------------- | ---------------------------------- |
 * | `EVENT_TYPE_AI_EXPRESSION_UPDATE`             | `AI_EXPRESSION_UPDATE`             |
 * | `EVENT_TYPE_APPEARANCE_UPDATE`                | `APPEARANCE_UPDATE`                |
 * | `EVENT_TYPE_EXPRESSION_SET`                   | `EXPRESSION_SET`                   |
 * | `EVENT_TYPE_ENTITY_UTTERANCE`                 | `ENTITY_UTTERANCE`                 |
 * | `EVENT_TYPE_ENTITY_UTTERANCE_EDIT`            | `ENTITY_UTTERANCE_EDIT`            |
 * | `EVENT_TYPE_STT_SPEECH_STARTED`               | `STT_SPEECH_STARTED`               |
 * | `EVENT_TYPE_STT_SPEECH_STOPPED`               | `STT_SPEECH_STOPPED`               |
 * | `EVENT_TYPE_STT_START_LISTEN`                 | `STT_START_LISTEN`                 |
 * | `EVENT_TYPE_STT_STOP_LISTEN`                  | `STT_STOP_LISTEN`                  |
 * | `EVENT_TYPE_TYPING_INDICATOR`                 | `TYPING_INDICATOR`                 |
 * | `EVENT_TYPE_AVATAR_V1_REQUEST_CAPABILITIES`   | `AVATAR_V1_REQUEST_CAPABILITIES`   |
 * | `EVENT_TYPE_AVATAR_V1_REGISTER_EXPRESSIONS`   | `AVATAR_V1_REGISTER_EXPRESSIONS`   |
 * | `EVENT_TYPE_AVATAR_V1_REGISTER_STANCES`       | `AVATAR_V1_REGISTER_STANCES`       |
 * | `EVENT_TYPE_AVATAR_V1_PRESENCE_REJECTED`      | `AVATAR_V1_PRESENCE_REJECTED`      |
 */
export const ENGINE_EVENT_TYPE = {
  AI_EXPRESSION_UPDATE: "AI_EXPRESSION_UPDATE",
  APPEARANCE_UPDATE: "APPEARANCE_UPDATE",
  EXPRESSION_SET: "EXPRESSION_SET",
  ENTITY_UTTERANCE: "ENTITY_UTTERANCE",
  ENTITY_UTTERANCE_EDIT: "ENTITY_UTTERANCE_EDIT",
  STT_SPEECH_STARTED: "STT_SPEECH_STARTED",
  STT_SPEECH_STOPPED: "STT_SPEECH_STOPPED",
  STT_START_LISTEN: "STT_START_LISTEN",
  STT_STOP_LISTEN: "STT_STOP_LISTEN",
  TYPING_INDICATOR: "TYPING_INDICATOR",
  AVATAR_V1_REQUEST_CAPABILITIES: "AVATAR_V1_REQUEST_CAPABILITIES",
  AVATAR_V1_REGISTER_EXPRESSIONS: "AVATAR_V1_REGISTER_EXPRESSIONS",
  AVATAR_V1_REGISTER_STANCES: "AVATAR_V1_REGISTER_STANCES",
  AVATAR_V1_PRESENCE_REJECTED: "AVATAR_V1_PRESENCE_REJECTED",
} as const;

export type EngineEventType = (typeof ENGINE_EVENT_TYPE)[keyof typeof ENGINE_EVENT_TYPE];

/**
 * Stage-local event types (host -> stage, and the snapshot replay seed).
 * These never travel to the engine; they only cross the RN <-> WebView bridge.
 */
export const STAGE_LOCAL_EVENT_TYPE = {
  /** Replay seed: the `avatar/state` snapshot from the engine REST surface. */
  SNAPSHOT: "stage/snapshot",
  /** Host lip-sync path: one canonical viseme + amplitude for this frame. */
  HOST_VISEME: "host/viseme",
  /** Host audio playback lifecycle (playback start/end of the TTS utterance). */
  HOST_PLAYBACK: "host/playback",
  /** Stage-local view selection: named preset / explicit geometry / gesture (0.2.0). */
  VIEW_CHANGE: "view_change",
  /** Host garment switch on the mounted form B outfit, without a remount (0.5.0). */
  SET_GARMENTS: "setGarments",
  /** Host blink switch: enables or disables the stage blink scheduler (0.6.0). */
  SET_BLINK: "setBlink",
  /** Host render settings: style, outline, shading, light and tone (0.7.0). */
  SET_RENDER: "setRender",
  /** Host pose probe for the emulator run (0.14.0; test aid, not persisted). */
  SET_POSE_PROBE: "setPoseProbe",
} as const;

export type StageLocalEventType =
  (typeof STAGE_LOCAL_EVENT_TYPE)[keyof typeof STAGE_LOCAL_EVENT_TYPE];

// ---------------------------------------------------------------------------
// Payloads mirrored from Go
// ---------------------------------------------------------------------------

/** `cognition.ActiveDyad` (one active Plutchik dyad). */
export interface ActiveDyad {
  keyword: string;
  /** `"primary"` or `"secondary"`. */
  type: string;
  source_emotions: string[];
  source_intensities: number[];
  combined_intensity: number;
  description: string;
}

/** `cognition.TopEmotionEntry` (one of the top-3 Ekman8 emotions). */
export interface TopEmotionEntry {
  emotion: string;
  intensity: number;
  label: string;
}

/**
 * `cognition.CharacterExpression` — the `AI_EXPRESSION_UPDATE` payload
 * (`modules/cognition/base.go`). Attribution (`entity_id`, `message_id`) is
 * additive; `message_id` is empty for turns where the entity did not speak.
 */
export interface CharacterExpressionPayload {
  // Legacy, always populated pair.
  emotional_state: string;
  facial_expression: string;
  // Avatar expression-registry selection (phase 1-4).
  /** Validated against the presence's EFFECTIVE set; unknown resolves to `neutral`. */
  expression_key?: string;
  /** `"character"` or `"plugin:{pluginID}"`. */
  expression_set?: string;
  /** Optional stance-registry key; empty = no stance. */
  stance_key?: string;
  /** `"turn"` for the per-turn classifier, `"idle"` for a registry when-rule. */
  source?: string;
  // Ekman8 telemetry (populated when the emotion engine is available).
  /** Dominant emotion name; the core keeps it as `expression.dominantEmotion`. */
  dominant_emotion?: string;
  /**
   * Dominant emotion intensity on the engine's 0..10 scale (D303); the core
   * keeps `dominant_intensity / 10` clamped to 0..1 as `expression.intensity`
   * (1 when absent).
   */
  dominant_intensity?: number;
  intensity_label?: string;
  emotion_intensities?: Record<string, number>;
  emotion_baselines?: Record<string, number>;
  active_dyads?: ActiveDyad[];
  top_emotions?: TopEmotionEntry[];
  // Attribution.
  entity_id?: string;
  message_id?: string;
}

/** Preview media a reveal may carry (`8-2` payload sketch). */
export interface AppearancePreview {
  /** Dependency-free poster/thumbnail URL. */
  poster_url?: string;
  /** Imagination-module generated image reference. */
  generated_image_ref?: string;
}

/**
 * `APPEARANCE_UPDATE` payload — payload sibling of `AI_EXPRESSION_UPDATE`
 * (`avatar feature phase 1-4` defines the type, phase 8 emits it).
 */
export interface AppearanceUpdatePayload {
  entity_id: string;
  appearance_id: string;
  binding_id?: string;
  preview?: AppearancePreview;
  /** `"reveal"` for the cognition-mediated reveal flow. */
  reason?: string;
}

/** `avatar.EffectiveSetEntry` — one entry of the effective vocabulary. */
export interface EffectiveSetEntry {
  key: string;
  description?: string;
  /** `"core"`, `"custom"` or `"plugin"`. */
  source?: string;
  plugin_id?: string;
}

/** `avatar/handlers.go` `expressionSetPayload.effective_set`. */
export interface EffectiveSet {
  expressions: EffectiveSetEntry[];
  stances: EffectiveSetEntry[];
}

/**
 * `EXPRESSION_SET` preload payload — the effective expression/stance set for
 * one presence (the engine's answer to a register event; REST fallback is
 * `GET /api/avatar/entities/:id/expression-set`).
 */
export interface ExpressionSetPayload {
  plugin_id: string;
  effective_set: EffectiveSet;
  /** `merge_note` is a Go slice without `omitempty`, so `null` is possible. */
  merge_note: string[] | null;
}

/**
 * `events.Utterance` — the `ENTITY_UTTERANCE` / `ENTITY_UTTERANCE_EDIT`
 * payload. Only the fields the stage reads are typed strictly; the rest are
 * carried through so hosts can forward the raw payload without loss.
 *
 * `type`, `content`, `audio`, `audio_file` and `audio_type` have no
 * `omitempty` in Go and are therefore required.
 */
export interface UtterancePayload {
  message_id?: string;
  entity_id?: string;
  type: string;
  content: string;
  audio: string;
  audio_file: string;
  audio_type: string;
  audio_duration?: number;
  image_data?: string;
  image_mime_type?: string;
  image_interpretation?: string;
  image_ingested?: boolean;
  message_type?: string;
  is_recon_followup?: boolean;
  is_edited?: boolean;
  edit_of_message_id?: string;
}

/** `TYPING_INDICATOR` payload (`modules/cognition.go` `sendIndicatorEvent`). */
export interface TypingIndicatorPayload {
  entity_id: string;
  is_typing: boolean;
}

/** `AVATAR_V1_REQUEST_CAPABILITIES` payload (`avatar/handlers.go`). */
export interface RequestCapabilitiesPayload {
  entity_id: string;
}

/** `AVATAR_V1_PRESENCE_REJECTED` payload (`avatar/handlers.go` `claimPresence`). */
export interface PresenceRejectedPayload {
  entity_id: string;
  plugin_id: string;
  reason: string;
}

/** One entry of an outbound register payload (`avatar.RegisterEntry`). */
export interface RegisterEntryPayload {
  key: string;
  description?: string;
}

/**
 * Outbound `AVATAR_V1_REGISTER_EXPRESSIONS` / `..._REGISTER_STANCES` payload
 * (`avatar/handlers.go` `registerPayload`). Plugins register on connect; the
 * engine answers with `EXPRESSION_SET`.
 */
export interface RegisterPayload {
  plugin_id: string;
  entries: RegisterEntryPayload[];
}

/** `database/models.CharacterAppearanceSync` — the appearance binding wire twin. */
export interface CharacterAppearanceSync {
  id: string;
  character_profile_id: string;
  library_item_id: string;
  label: string;
  gating_text: string;
  visibility: string;
  /** JSON-encoded string array (e.g. `'["neutral","joy"]'`). */
  expression_keys_json: string;
  /** JSON-encoded string array. */
  stance_keys_json: string;
  /** `0`/`1` — the wire pins the JSON-number convention. */
  is_active: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** `avatar.PresenceSummary` — one registered presence inside `ExpressionSetRef`. */
export interface PresenceSummary {
  plugin_id: string;
  expressions: number;
  stances: number;
}

/** `avatar.ExpressionSetRef` — the vocabulary the snapshot expression was validated against. */
export interface ExpressionSetRef {
  set: string;
  plugin_id?: string;
  registry: boolean;
  presences: PresenceSummary[];
}

/**
 * `GET /api/avatar/entities/:id/state` — the stage snapshot / replay source
 * (`management/routes_avatar_state.go` `avatarStateResponse`).
 */
export interface AvatarStateSnapshot {
  entity_id: string;
  /** `null` = no turn/idle selection yet; the stage defaults to `neutral`. */
  current_expression: CharacterExpressionPayload | null;
  active_appearance: CharacterAppearanceSync | null;
  available_appearances: CharacterAppearanceSync[];
  expression_set_ref: ExpressionSetRef;
}

// ---------------------------------------------------------------------------
// Discriminated event union
// ---------------------------------------------------------------------------

/**
 * `t` is the optional host-clock timestamp (ms) the host attaches when it
 * forwards an event. It is the only time source the reducer uses, which keeps
 * the reducer pure and replay-deterministic.
 */
export interface StageEventBase {
  t?: number;
}

/** `AI_EXPRESSION_UPDATE` (in). */
export interface AiExpressionUpdateEvent extends StageEventBase {
  type: "AI_EXPRESSION_UPDATE";
  payload: CharacterExpressionPayload;
}

/** `APPEARANCE_UPDATE` (in) — an appearance hot-swap / reveal. */
export interface AppearanceUpdateEvent extends StageEventBase {
  type: "APPEARANCE_UPDATE";
  payload: AppearanceUpdatePayload;
}

/** `EXPRESSION_SET` (in) — the effective vocabulary preload for this presence. */
export interface ExpressionSetEvent extends StageEventBase {
  type: "EXPRESSION_SET";
  payload: ExpressionSetPayload;
}

/** `ENTITY_UTTERANCE` (in) — self utterances open the speaking window. */
export interface EntityUtteranceEvent extends StageEventBase {
  type: "ENTITY_UTTERANCE";
  payload: UtterancePayload;
}

/** `ENTITY_UTTERANCE_EDIT` (in) — a recon edit; same payload shape. */
export interface EntityUtteranceEditEvent extends StageEventBase {
  type: "ENTITY_UTTERANCE_EDIT";
  payload: UtterancePayload;
}

/**
 * `STT_SPEECH_STARTED` / `STT_SPEECH_STOPPED` (VAD, empty payload) and
 * `STT_START_LISTEN` / `STT_STOP_LISTEN` (mic recording lifecycle). Both pairs
 * drive `listening`.
 */
export interface SttSpeechEvent extends StageEventBase {
  type: "STT_SPEECH_STARTED" | "STT_SPEECH_STOPPED" | "STT_START_LISTEN" | "STT_STOP_LISTEN";
  payload?: Record<string, never> | null;
}

/** `TYPING_INDICATOR` (in) — drives `thinking`. */
export interface TypingIndicatorEvent extends StageEventBase {
  type: "TYPING_INDICATOR";
  payload: TypingIndicatorPayload;
}

/** `AVATAR_V1_REQUEST_CAPABILITIES` (in) — the stage should answer with a register event. */
export interface AvatarRequestCapabilitiesEvent extends StageEventBase {
  type: "AVATAR_V1_REQUEST_CAPABILITIES";
  payload: RequestCapabilitiesPayload;
}

/** `AVATAR_V1_REGISTER_EXPRESSIONS` / `..._REGISTER_STANCES` (out). */
export interface AvatarRegisterEvent extends StageEventBase {
  type: "AVATAR_V1_REGISTER_EXPRESSIONS" | "AVATAR_V1_REGISTER_STANCES";
  payload: RegisterPayload;
}

/** `AVATAR_V1_PRESENCE_REJECTED` (in) — a newer session claimed this plugin ID. */
export interface AvatarPresenceRejectedEvent extends StageEventBase {
  type: "AVATAR_V1_PRESENCE_REJECTED";
  payload: PresenceRejectedPayload;
}

/** `stage/snapshot` (host) — replay seed for a re-created stage. */
export interface SnapshotEvent extends StageEventBase {
  type: "stage/snapshot";
  payload: AvatarStateSnapshot;
}

/**
 * `host/viseme` (host) — one canonical viseme + amplitude from the host
 * lip-sync path (RMS analysis in 4-3/5-3). `viseme: null` means silence.
 */
export interface HostVisemeEvent extends StageEventBase {
  type: "host/viseme";
  payload: {
    viseme: string | null;
    amplitude?: number;
  };
}

/** `host/playback` (host) — TTS audio playback started/ended. */
export interface HostPlaybackEvent extends StageEventBase {
  type: "host/playback";
  payload: {
    active: boolean;
    /** Optional media duration (ms) to bound the speaking window. */
    duration_ms?: number;
  };
}

/**
 * `view_change` (stage-local) — select the stage view (0.2.0).
 *
 * Explicit-set / hold semantics, mirroring `stance_key` on
 * `AI_EXPRESSION_UPDATE`:
 *   - `view` omitted (`undefined`)  -> hold: nothing changes (override included);
 *   - `view: null` or `""`         -> clear to the default `body` view (override off);
 *   - `view: "<name>"` / geometry  -> explicitly set (resolved against the
 *     manifest `views`; the reducer falls back to the built-in defaults).
 *
 * `source` defaults to `"host"`; `override` defaults to true for explicit
 * selections (`gesture`/`host`) and false for `auto`/`default` — an explicit
 * view (a pinch, double-tap or host command) wins over auto-zoom until the
 * next speaking or strong-expression event clears the override in the
 * reducer. Pass `override: false` to hand the view back to auto-zoom.
 * `durationMs` is a hint for the stage's easing (0 = snap); the reducer itself
 * never times it.
 */
export interface ViewChangePayload {
  view?: string | ViewPreset | null;
  /** Optional recorded name (set by the stage when resolving a named preset). */
  name?: string | null;
  source?: "default" | "auto" | "gesture" | "host";
  override?: boolean;
  durationMs?: number;
}

export interface ViewChangeEvent extends StageEventBase {
  type: "view_change";
  payload?: ViewChangePayload;
}

/**
 * The host garment switch action (0.5.0): which garments of the mounted form B
 * outfit are on and which are off, by library item id, for one appearance.
 *
 * The stage validates it, warns on a malformed action, and hands it to the
 * mounted adapter without remounting anything. Forms R and S ignore it. An
 * `appearance_id` that is not the mounted appearance is ignored with a warning
 * (the host re-seeds in that case); ids that belong to no loaded garment are
 * ignored with a warning.
 */
export interface SetGarmentsPayload {
  /** Appearance binding id the switch targets. */
  appearance_id: string;
  /** Library item ids of the garments that are on. */
  garments: string[];
  /** Library item ids of the garments that are off. */
  garments_off: string[];
}

/** `setGarments` (host, stage-local): switch garments without a remount. */
export interface SetGarmentsEvent extends StageEventBase {
  type: "setGarments";
  payload: SetGarmentsPayload;
}

/**
 * The host blink switch (0.6.0): `{ enabled: boolean }`, default enabled.
 * Disabled stops the blink scheduler at once and leaves the face as it is;
 * expression, visemes, stance and idle are untouched; no remount.
 */
export interface SetBlinkPayload {
  enabled: boolean;
}

/** `setBlink` (host, stage-local): turn the stage blink scheduler on or off. */
export interface SetBlinkEvent extends StageEventBase {
  type: "setBlink";
  payload: SetBlinkPayload;
}

/**
 * The host render settings action (0.7.0): `{ render: RenderSettings | null }`.
 * Latest wins, no remount; `null` (like `{}` or absent) means the built-in
 * defaults (today's Soft look). The host merges authored settings with the
 * user's choices and sends the result; the stage only applies.
 */
export interface SetRenderPayload {
  render: RenderSettings | null;
}

/** `setRender` (host, stage-local): apply render settings to the mounted adapter. */
export interface SetRenderEvent extends StageEventBase {
  type: "setRender";
  payload: SetRenderPayload;
}

/** Pose-probe clamp limits in degrees (0.14.0). */
export const POSE_PROBE_LIMITS = { head: 60, hips: 45 } as const;

/**
 * The host pose probe action (0.14.0, a test aid for the emulator run):
 * additive rotations in degrees on the humanoid `head` and `hips` bones.
 * Absent or `null` fields mean 0; head axes clamp to ±60°, `hipsYaw` to ±45°.
 */
export interface SetPoseProbePayload {
  headYaw?: number | null;
  headPitch?: number | null;
  headRoll?: number | null;
  hipsYaw?: number | null;
}

/** The four probe angles in degrees (applied or target). */
export interface PoseProbeAngles {
  headYaw: number;
  headPitch: number;
  headRoll: number;
  hipsYaw: number;
}

/** One dropped pose-probe field. */
export interface PoseProbeIssue {
  path: string;
  message: string;
}

/** `setPoseProbe` (host, stage-local): set the additive head/hips probe. */
export interface SetPoseProbeEvent extends StageEventBase {
  type: "setPoseProbe";
  payload: SetPoseProbePayload;
}

/** Every event the stage reducer consumes or the stage emits toward the engine. */
export type StageEvent =
  | AiExpressionUpdateEvent
  | AppearanceUpdateEvent
  | ExpressionSetEvent
  | EntityUtteranceEvent
  | EntityUtteranceEditEvent
  | SttSpeechEvent
  | TypingIndicatorEvent
  | AvatarRequestCapabilitiesEvent
  | AvatarRegisterEvent
  | AvatarPresenceRejectedEvent
  | SnapshotEvent
  | HostVisemeEvent
  | HostPlaybackEvent
  | ViewChangeEvent
  | SetGarmentsEvent
  | SetBlinkEvent
  | SetRenderEvent
  | SetPoseProbeEvent;

export type StageEventType = StageEvent["type"];

/** All event type strings the stage understands (engine + stage-local). */
export const STAGE_EVENT_TYPES: readonly StageEventType[] = [
  ENGINE_EVENT_TYPE.AI_EXPRESSION_UPDATE,
  ENGINE_EVENT_TYPE.APPEARANCE_UPDATE,
  ENGINE_EVENT_TYPE.EXPRESSION_SET,
  ENGINE_EVENT_TYPE.ENTITY_UTTERANCE,
  ENGINE_EVENT_TYPE.ENTITY_UTTERANCE_EDIT,
  ENGINE_EVENT_TYPE.STT_SPEECH_STARTED,
  ENGINE_EVENT_TYPE.STT_SPEECH_STOPPED,
  ENGINE_EVENT_TYPE.STT_START_LISTEN,
  ENGINE_EVENT_TYPE.STT_STOP_LISTEN,
  ENGINE_EVENT_TYPE.TYPING_INDICATOR,
  ENGINE_EVENT_TYPE.AVATAR_V1_REQUEST_CAPABILITIES,
  ENGINE_EVENT_TYPE.AVATAR_V1_REGISTER_EXPRESSIONS,
  ENGINE_EVENT_TYPE.AVATAR_V1_REGISTER_STANCES,
  ENGINE_EVENT_TYPE.AVATAR_V1_PRESENCE_REJECTED,
  STAGE_LOCAL_EVENT_TYPE.SNAPSHOT,
  STAGE_LOCAL_EVENT_TYPE.HOST_VISEME,
  STAGE_LOCAL_EVENT_TYPE.HOST_PLAYBACK,
  STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE,
  STAGE_LOCAL_EVENT_TYPE.SET_GARMENTS,
  STAGE_LOCAL_EVENT_TYPE.SET_BLINK,
  STAGE_LOCAL_EVENT_TYPE.SET_RENDER,
  STAGE_LOCAL_EVENT_TYPE.SET_POSE_PROBE,
];

/**
 * Validate a `setRender` action payload: an object carrying `render`, which is
 * `null` or a render-settings object. `null` means a malformed payload (the
 * reducer warns `unhandled_event`); fields of the wrong type or outside range
 * inside `render` are dropped and reported through `issues` (when given), and
 * the rest applies.
 */
export function parseSetRenderPayload(
  value: unknown,
  issues?: RenderIssue[],
): SetRenderPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as { render?: unknown };
  if (!Object.prototype.hasOwnProperty.call(record, "render")) return null;
  if (record.render === null) return { render: null };
  if (typeof record.render !== "object" || Array.isArray(record.render)) return null;
  const result = validateRenderSettings(record.render);
  if (issues) issues.push(...result.issues);
  return { render: result.settings };
}

/**
 * Validate and normalize a `setPoseProbe` action payload (0.14.0). Returns
 * `null` when the value is not an object; otherwise the valid provided fields
 * only (absent fields mean 0 at the rig). `null` means 0; finite numbers are
 * clamped to the head ±60 / hips ±45 limits; a non-number field is dropped
 * and reported through `issues` (when given). An empty object stays empty:
 * the rig treats it as an immediate zero.
 */
export function parseSetPoseProbePayload(
  value: unknown,
  issues?: PoseProbeIssue[],
): SetPoseProbePayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const result: SetPoseProbePayload = {};
  const fields: ReadonlyArray<{
    key: keyof SetPoseProbePayload;
    limit: number;
  }> = [
    { key: "headYaw", limit: POSE_PROBE_LIMITS.head },
    { key: "headPitch", limit: POSE_PROBE_LIMITS.head },
    { key: "headRoll", limit: POSE_PROBE_LIMITS.head },
    { key: "hipsYaw", limit: POSE_PROBE_LIMITS.hips },
  ];
  for (const { key, limit } of fields) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const raw = record[key];
    if (raw === undefined) continue;
    if (raw === null) {
      result[key] = 0;
      continue;
    }
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      issues?.push({ path: key, message: "expected a number; dropped" });
      continue;
    }
    result[key] = Math.min(limit, Math.max(-limit, raw));
  }
  return result;
}

/** Validate a `setBlink` action payload: `{ enabled: boolean }`, else `null`. */
export function parseSetBlinkPayload(value: unknown): SetBlinkPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as { enabled?: unknown };
  if (typeof record.enabled !== "boolean") return null;
  return { enabled: record.enabled };
}

/**
 * Validate and normalize a `setGarments` action payload. Returns `null` when
 * the value is not an object, `appearance_id` is not a non-empty string, or
 * `garments` / `garments_off` is not an array of strings; empty arrays are
 * allowed. Ids are trimmed, empty ids skipped and duplicates collapsed while
 * keeping order.
 */
export function parseSetGarmentsPayload(value: unknown): SetGarmentsPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as { appearance_id?: unknown; garments?: unknown; garments_off?: unknown };
  if (typeof record.appearance_id !== "string" || record.appearance_id.trim() === "") return null;
  const readIds = (raw: unknown): string[] | null => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) return null;
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "string") return null;
      const id = item.trim();
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    return ids;
  };
  const garments = readIds(record.garments);
  if (garments === null) return null;
  const garmentsOff = readIds(record.garments_off);
  if (garmentsOff === null) return null;
  return {
    appearance_id: record.appearance_id.trim(),
    garments,
    garments_off: garmentsOff,
  };
}

/** Narrowing helper: is this string one of the stage's event types? */
export function isStageEventType(value: unknown): value is StageEventType {
  return typeof value === "string" && (STAGE_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Runtime guard for a raw engine event forwarded by a host. It only validates
 * the discriminator and the presence of a payload object; payload internals are
 * trusted (the engine owns them) and missing optional fields degrade.
 */
export function isStageEvent(value: unknown): value is StageEvent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { type?: unknown; payload?: unknown };
  if (!isStageEventType(candidate.type)) return false;
  const payload = candidate.payload;
  if (candidate.type === STAGE_LOCAL_EVENT_TYPE.HOST_PLAYBACK) {
    return typeof payload === "object" && payload !== null;
  }
  return typeof payload === "object" && payload !== null;
}

/**
 * Wrap a raw engine payload + event type into a `StageEvent` without losing
 * fields. Returns `null` for event types the stage does not consume so hosts can
 * keep their default logging for everything else.
 */
export function fromEngineEvent(
  type: string,
  payload: unknown,
  t?: number,
): StageEvent | null {
  if (!isStageEventType(type)) return null;
  const event = {
    type,
    payload: (payload ?? {}) as StageEvent["payload"],
  } as StageEvent;
  if (t !== undefined) {
    return { ...event, t };
  }
  return event;
}
