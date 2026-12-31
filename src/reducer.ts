/**
 * Pure event reducer: `(state, event) => state`.
 *
 * Design rules (from the phase 2-1 spec):
 *   - No host APIs, no clock, no randomness. The only time source is the
 *     optional `t` on the event (host-clock ms), so replaying the same event
 *     stream always converges to the same state.
 *   - Unknown expression keys never crash: they degrade to `neutral` and push a
 *     warning. Warnings are deduplicated by (code, detail) so re-applying an
 *     event is idempotent.
 *   - Snapshot replay on stage re-creation converges: applying the snapshot
 *     twice, or the snapshot followed by the live stream twice, yields the same
 *     state (tested in `test/replay.test.ts`).
 *   - Foreign-entity events (the engine broadcasts expression updates to every
 *     session of an entity's owner) are ignored with a one-time warning.
 */

import {
  STAGE_LOCAL_EVENT_TYPE,
  parseSetBlinkPayload,
  parseSetGarmentsPayload,
  parseSetPoseProbePayload,
  parseSetRenderPayload,
  type AvatarStateSnapshot,
  type CharacterAppearanceSync,
  type CharacterExpressionPayload,
  type EffectiveSetEntry,
  type ExpressionSetPayload,
  type PoseProbeAngles,
  type PoseProbeIssue,
  type StageEvent,
  type UtterancePayload,
  type ViewChangePayload,
} from "./events.js";
import { documentLookId, parseAppearanceDocument } from "./document.js";
import type { RenderStyle } from "./render.js";
import { normalizeViseme, type Viseme } from "./viseme.js";
import {
  VIEW_BODY_NAME,
  VIEW_DEFAULTS,
  VIEW_FACE_NAME,
  cloneViewPreset,
  resolveViewTarget,
  viewsEqual,
  type StageViewState,
  type ViewPreset,
  type ViewSource,
} from "./view.js";

/** `neutral` is the only key every appearance must implement (decision #4). */
export const NEUTRAL_EXPRESSION_KEY = "neutral";

/** Warning codes surfaced through `state.warnings` (the host may log them). */
export type StageWarningCode =
  | "unknown_expression_key"
  | "unknown_stance_key"
  | "malformed_expression_keys"
  | "malformed_stance_keys"
  | "foreign_entity"
  | "invalid_amplitude"
  | "unknown_viseme"
  | "unknown_view"
  | "invalid_view"
  | "invalid_render"
  | "invalid_pose_probe"
  | "unhandled_event";

/** One warning. `count` is intentionally absent: dedupe keeps replay idempotent. */
export interface StageWarning {
  code: StageWarningCode;
  /** The offending value, or `null` when there is nothing useful to report. */
  detail: string | null;
  /** Host-clock ms of the event that raised it (null when the event had no `t`). */
  at: number | null;
}

/** The expression half of the state. */
export interface StageExpressionState {
  /** Active expression key. Always a non-empty string; defaults to `neutral`. */
  key: string;
  /** The vocabulary the key was validated against (`"character"` / `"plugin:{id}"`). */
  set: string | null;
  /** `"turn"` | `"idle"` | null when the engine did not attribute the selection. */
  source: string | null;
  /**
   * Engine intensity on the stage's 0..1 scale (0.11.0, D303): the engine's
   * `dominant_intensity` (0..10) divided by 10 and clamped; `1` when absent.
   */
  intensity: number;
  /** Engine `dominant_emotion` telemetry, when present (0.11.0). */
  dominantEmotion: string | null;
  /** Attribution pass-through (empty when the engine omitted it). */
  entityId: string | null;
  messageId: string | null;
}

/** The speaking half of the state (visemes come from the host lip-sync path). */
export interface StageSpeakingState {
  active: boolean;
  /** 0..1, clamped. */
  amplitude: number;
  viseme: Viseme | null;
  /** Host-clock ms when the current speaking window was opened. */
  startedAt: number | null;
  /**
   * Host-clock ms after which the window is stale (derived from the utterance's
   * `audio_duration`). The stage closes the window itself when the tick passes
   * it, so a lost playback-end message cannot leave the mouth open.
   */
  until: number | null;
}

/** The appearance half of the state, projected from an appearance binding. */
export interface StageAppearanceState {
  /** Appearance binding id (`CharacterAppearanceSync.id`). */
  bindingId: string;
  libraryItemId: string;
  label: string;
  visibility: string;
  /** Parsed `expression_keys_json` (empty when absent/malformed). */
  expressionKeys: string[];
  /** Parsed `stance_keys_json` (empty when absent/malformed). */
  stanceKeys: string[];
  /** Last `APPEARANCE_UPDATE` preview, if the update carried one. */
  preview: { posterUrl: string | null; generatedImageRef: string | null } | null;
  /** `"reveal"` when the last update came from the reveal flow. */
  reason: string | null;
}

/** The kind of gaze target the rig is following (0.15.0). */
export type GazeTargetKind = "user" | "glance" | "thinking" | "expression" | "none";

/**
 * The applied gaze, reported by the adapter (0.15.0): the target kind, the
 * gaze angle relative to the user in degrees (yaw, pitch), and the share of it
 * the head follows.
 */
export interface StageGazeState {
  kind: GazeTargetKind;
  /** Degrees relative to the user (positive yaw is her right, positive pitch up). */
  yaw: number;
  pitch: number;
  /** Share of the gaze pose the neck and head follow (0..1). */
  headShare: number;
}

/** The idle mode the adapter is running (0.15.0): the life layer, the 0.14.0 sines, or none. */
export type LifeIdleMode = "life" | "sine" | "none";

/** The life-layer report the stage mirrors into the snapshot (0.15.0). */
export interface StageLifeState {
  idle: LifeIdleMode;
}

/** Effective vocabulary learned from `EXPRESSION_SET` / the snapshot ref. */
export interface StageVocabulary {
  set: string;
  pluginId: string | null;
  expressions: string[];
  stances: string[];
  /** Merge notes from the engine (informational). */
  mergeNote: string[];
}

/** The single state the stage renders. */
export interface AvatarStageState {
  /** Entity this stage belongs to (set by the snapshot). */
  entityId: string | null;
  expression: StageExpressionState;
  stance: string | null;
  appearance: StageAppearanceState | null;
  speaking: StageSpeakingState;
  listening: boolean;
  thinking: boolean;
  /** Host-clock ms of the last applied event (null before the first one). */
  lastEventAt: number | null;
  /** Deduplicated warnings; the host may log or display them. */
  warnings: StageWarning[];
  /** Effective vocabulary, when known. Drives unknown-key degradation. */
  vocabulary: StageVocabulary | null;
  /** Zoom/view state (0.2.0): eased current view, target and gesture override. */
  view: StageViewState;
  /**
   * Effective built-in render style reported by the mounted adapter (0.12.1,
   * D309): `"anime"` when the loaded model has at least one toon material,
   * else `"pbr"`; `null` when the adapter reports none (Rive, sheet, before a
   * model load). The host reads it as the avatar's own default style.
   */
  builtInStyle: RenderStyle | null;
  /**
   * Applied pose probe (0.14.0): the smoothed additive head/hips rotations in
   * degrees reported by the adapter, all 0 when unset. A test aid for the
   * emulator run; not persisted and not part of any manifest.
   */
  poseProbe: PoseProbeAngles;
  /**
   * Applied gaze (0.15.0): the target kind, the applied yaw/pitch relative to
   * the user in degrees and the head share, mirrored from the adapter.
   */
  gaze: StageGazeState;
  /** Life layer report (0.15.0): the idle mode the adapter runs. */
  life: StageLifeState;
}

/** State shape alias used by the spec (`{expression, stance, appearance, ...}`). */
export type StageState = AvatarStageState;

/** Options for `createInitialState`. */
export interface InitialStateOptions {
  entityId?: string | null;
  /** Seed the vocabulary without an `EXPRESSION_SET` event (e.g. REST fallback). */
  vocabulary?: StageVocabulary | null;
}

/** A fresh idle state: neutral face, no appearance, not speaking. */
export function createInitialState(options: InitialStateOptions = {}): AvatarStageState {
  return {
    entityId: options.entityId ?? null,
    expression: {
      key: NEUTRAL_EXPRESSION_KEY,
      set: null,
      source: null,
      intensity: 1,
      dominantEmotion: null,
      entityId: null,
      messageId: null,
    },
    stance: null,
    appearance: null,
    speaking: { active: false, amplitude: 0, viseme: null, startedAt: null, until: null },
    listening: false,
    thinking: false,
    lastEventAt: null,
    warnings: [],
    vocabulary: options.vocabulary ?? null,
    view: initialViewState(),
    builtInStyle: null,
    poseProbe: { headYaw: 0, headPitch: 0, headRoll: 0, hipsYaw: 0 },
    gaze: { kind: "none", yaw: 0, pitch: 0, headShare: 0 },
    life: { idle: "none" },
  };
}

/** Fresh view state: the default `body` view, resting on itself. */
function initialViewState(): StageViewState {
  return {
    current: cloneViewPreset(VIEW_DEFAULTS.body),
    target: cloneViewPreset(VIEW_DEFAULTS.body),
    name: VIEW_BODY_NAME,
    source: "default",
    override: false,
  };
}

/**
 * Replace `state.view.current` with the eased value the stage tick computed
 * (pure; returns the same state when unchanged). `current` is the only field
 * that moves without an event — the reducer itself never reads a clock.
 */
export function setViewCurrent(state: AvatarStageState, current: ViewPreset): AvatarStageState {
  if (viewsEqual(state.view.current, current)) return state;
  return {
    ...state,
    view: {
      ...state.view,
      current: { center: [current.center[0], current.center[1]], scale: current.scale },
    },
  };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function clampAmplitude(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Engine `dominant_intensity` (0..10, D303) on the stage's 0..1 scale.
 * Absent or malformed values mean full strength (`1`) for 0.4.0 compatibility.
 */
function expressionIntensity(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  if (value <= 0) return 0;
  if (value >= 10) return 1;
  return value / 10;
}

function dominantEmotionOf(payload: CharacterExpressionPayload): string | null {
  return typeof payload.dominant_emotion === "string" && payload.dominant_emotion.trim() !== ""
    ? payload.dominant_emotion.trim()
    : null;
}

function addWarning(
  list: readonly StageWarning[],
  code: StageWarningCode,
  detail: string | null,
  at: number | null,
): StageWarning[] {
  if (list.some((warning) => warning.code === code && warning.detail === detail)) {
    return list as StageWarning[];
  }
  return [...list, { code, detail, at }];
}

function keysOf(entries: readonly EffectiveSetEntry[] | undefined | null): string[] {
  if (!Array.isArray(entries)) return [];
  const keys: string[] = [];
  for (const entry of entries) {
    if (entry && typeof entry.key === "string" && entry.key !== "") keys.push(entry.key);
  }
  return keys;
}

/** Parse a JSON string array field (`expression_keys_json`), tolerating junk. */
export function parseKeyList(raw: string | null | undefined): string[] | null {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    // The engine's default for an unset key list is the JSON literal `null`
    // (Go's `nil` slice marshals to `null`): treat it as "not set", not as a
    // malformed value (fixes the false `malformed_stance_keys` warning).
    if (parsed === null) return [];
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return null;
  }
}

function vocabularyFromExpressionSet(payload: ExpressionSetPayload): StageVocabulary {
  const expressions = keysOf(payload.effective_set?.expressions);
  const stances = keysOf(payload.effective_set?.stances);
  return {
    set: payload.plugin_id ? `plugin:${payload.plugin_id}` : "character",
    pluginId: payload.plugin_id ?? null,
    expressions,
    stances,
    mergeNote: Array.isArray(payload.merge_note) ? payload.merge_note : [],
  };
}

/**
 * `EXPRESSION_SET` only advertises the presence's set; the snapshot ref tells us
 * which stamp the engine used. Keep the engine's own stamp when it is available.
 */
function applyVocabularyStamp(
  vocabulary: StageVocabulary,
  ref: AvatarStateSnapshot["expression_set_ref"] | undefined,
): StageVocabulary {
  if (!ref || typeof ref.set !== "string" || ref.set === "") return vocabulary;
  return { ...vocabulary, set: ref.set };
}

/**
 * Resolve the expression key against the known vocabulary.
 *
 * - Empty key: the engine did not select anything (legacy event / no turn). The
 *   face holds its last key — decision #4: "the stage holds the last key between
 *   events".
 * - No vocabulary known: accept the key (nothing to validate against).
 * - Key not in the effective set: degrade to `neutral` + warning.
 */
function resolveExpressionKey(
  key: string,
  vocabulary: StageVocabulary | null,
): { key: string; warning: StageWarningCode | null } {
  if (key === "") return { key: "", warning: null };
  if (!vocabulary || vocabulary.expressions.length === 0) return { key, warning: null };
  if (vocabulary.expressions.includes(key)) return { key, warning: null };
  return { key: NEUTRAL_EXPRESSION_KEY, warning: "unknown_expression_key" };
}

function resolveStanceKey(
  key: string,
  vocabulary: StageVocabulary | null,
): { key: string | null; warning: StageWarningCode | null } {
  if (key === "") return { key: null, warning: null };
  if (!vocabulary || vocabulary.stances.length === 0) return { key, warning: null };
  if (vocabulary.stances.includes(key)) return { key, warning: null };
  return { key: null, warning: "unknown_stance_key" };
}

function appearanceFromBinding(
  binding: CharacterAppearanceSync,
  warnings: StageWarning[],
  at: number | null,
): { appearance: StageAppearanceState | null; warnings: StageWarning[] } {
  if (!binding || typeof binding.id !== "string") {
    return { appearance: null, warnings };
  }
  const expressionKeys = parseKeyList(binding.expression_keys_json);
  const stanceKeys = parseKeyList(binding.stance_keys_json);
  if (expressionKeys === null) {
    warnings = addWarning(warnings, "malformed_expression_keys", binding.id, at);
  }
  if (stanceKeys === null) {
    warnings = addWarning(warnings, "malformed_stance_keys", binding.id, at);
  }
  return {
    appearance: {
      bindingId: binding.id,
      libraryItemId: binding.library_item_id ?? "",
      label: binding.label ?? "",
      visibility: binding.visibility ?? "",
      expressionKeys: expressionKeys ?? [],
      stanceKeys: stanceKeys ?? [],
      preview: null,
      reason: null,
    },
    warnings,
  };
}

function isPerceptionUtterance(payload: UtterancePayload | undefined): boolean {
  return payload?.type === "UTTERANCE_PERCEPTION";
}

/** Speaking window length from an utterance payload, in ms (0 = unknown). */
function speakingDurationMs(payload: UtterancePayload | undefined): number {
  const seconds = payload?.audio_duration;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.round(seconds * 1000);
}

// ---------------------------------------------------------------------------
// reducer
// ---------------------------------------------------------------------------

/**
 * Apply one event. Pure: the input state is never mutated, the returned state
 * may share untouched sub-objects.
 */
export function reduce(state: AvatarStageState, event: StageEvent): AvatarStageState {
  const at = event.t ?? state.lastEventAt;

  switch (event.type) {
    case "AI_EXPRESSION_UPDATE": {
      const payload: CharacterExpressionPayload = event.payload ?? {};
      if (!acceptsEntity(state, payload.entity_id)) {
        return warn(state, "foreign_entity", payload.entity_id ?? null, at);
      }

      const requestedKey = typeof payload.expression_key === "string" ? payload.expression_key : "";
      const resolved = resolveExpressionKey(requestedKey, state.vocabulary);
      const stance = resolveStanceKey(
        typeof payload.stance_key === "string" ? payload.stance_key : "",
        state.vocabulary,
      );

      let warnings = state.warnings;
      if (resolved.warning) {
        warnings = addWarning(warnings, resolved.warning, requestedKey, at);
      }
      if (stance.warning) {
        warnings = addWarning(warnings, stance.warning, payload.stance_key ?? null, at);
      }

      const expression = {
        key: resolved.key === "" ? state.expression.key : resolved.key,
        set: typeof payload.expression_set === "string" && payload.expression_set !== ""
          ? payload.expression_set
          : state.expression.set,
        source: typeof payload.source === "string" && payload.source !== ""
          ? payload.source
          : state.expression.source,
        intensity: expressionIntensity(payload.dominant_intensity),
        dominantEmotion: dominantEmotionOf(payload),
        entityId: typeof payload.entity_id === "string" && payload.entity_id !== ""
          ? payload.entity_id
          : state.expression.entityId,
        messageId: typeof payload.message_id === "string" && payload.message_id !== ""
          ? payload.message_id
          : state.expression.messageId,
      };

      // Stance: an omitted stance_key leaves the stance alone; an explicit empty
      // string clears it (the engine always populates it, so this only matters
      // for hand-built payloads).
      const nextStance = typeof payload.stance_key === "string"
        ? stance.key
        : state.stance;

      // A strong-expression event (a new non-neutral key) ends a gesture
      // override, so auto-zoom can take over again (view contract).
      const nextKey = resolved.key === "" ? state.expression.key : resolved.key;
      const strongChange =
        nextKey !== state.expression.key && nextKey !== NEUTRAL_EXPRESSION_KEY;

      return {
        ...state,
        expression,
        stance: nextStance,
        view:
          strongChange && state.view.override
            ? { ...state.view, override: false }
            : state.view,
        lastEventAt: at,
        warnings,
      };
    }

    case "APPEARANCE_UPDATE": {
      const payload = event.payload;
      if (!acceptsEntity(state, payload?.entity_id)) {
        return warn(state, "foreign_entity", payload?.entity_id ?? null, at);
      }
      const appearanceId = payload?.appearance_id;
      if (typeof appearanceId !== "string" || appearanceId === "") {
        return warn(state, "unhandled_event", "APPEARANCE_UPDATE without appearance_id", at);
      }
      const preview = payload.preview
        ? {
            posterUrl: payload.preview.poster_url ?? null,
            generatedImageRef: payload.preview.generated_image_ref ?? null,
          }
        : null;
      // Re-seed path (AvatarBundleSpec.md §10): a stance that resolves to
      // another look re-seeds the stage with that look's document before the
      // stance is dispatched. When the payload carries the appearance-level
      // document (`look`/`body`), its `appearance_id` is the appearance row and
      // the mounted look is `look.library_item_id` (or `body.library_item_id`
      // in form B). The legacy payload has no document and keeps its shape:
      // `appearance_id` is the design (library item) id.
      const document = parseAppearanceDocument(payload as unknown);
      const documentLookIdValue = document ? documentLookId(document) : null;
      const next: StageAppearanceState = {
        bindingId: payload.binding_id ?? appearanceId,
        libraryItemId: documentLookIdValue ?? appearanceId,
        label: state.appearance?.label ?? "",
        visibility: state.appearance?.visibility ?? "",
        expressionKeys: state.appearance?.expressionKeys ?? [],
        stanceKeys: state.appearance?.stanceKeys ?? [],
        preview,
        reason: payload.reason ?? null,
      };
      return { ...state, appearance: next, lastEventAt: at };
    }

    case "EXPRESSION_SET": {
      const vocabulary = applyVocabularyStamp(
        vocabularyFromExpressionSet(event.payload),
        undefined,
      );
      return { ...state, vocabulary, lastEventAt: at };
    }

    case "ENTITY_UTTERANCE":
    case "ENTITY_UTTERANCE_EDIT": {
      const payload = event.payload;
      if (!payload) return { ...state, lastEventAt: at };
      if (isPerceptionUtterance(payload)) return { ...state, lastEventAt: at };
      if (!isSelfUtterance(state, payload.entity_id)) return { ...state, lastEventAt: at };

      const durationMs = speakingDurationMs(payload);
      const until = durationMs > 0 && at !== null ? at + durationMs : state.speaking.until;
      const opensSpeaking = state.speaking.active !== true;
      return {
        ...state,
        speaking: {
          active: true,
          amplitude: state.speaking.amplitude,
          viseme: state.speaking.viseme,
          startedAt: at,
          until,
        },
        // Speaking starting is an activity event: it ends a gesture override.
        view:
          opensSpeaking && state.view.override
            ? { ...state.view, override: false }
            : state.view,
        lastEventAt: at,
      };
    }

    case "STT_SPEECH_STARTED":
    case "STT_START_LISTEN":
      return { ...state, listening: true, lastEventAt: at };

    case "STT_SPEECH_STOPPED":
    case "STT_STOP_LISTEN":
      return { ...state, listening: false, lastEventAt: at };

    case "TYPING_INDICATOR": {
      const payload = event.payload;
      if (!acceptsEntity(state, payload?.entity_id)) {
        return warn(state, "foreign_entity", payload?.entity_id ?? null, at);
      }
      return { ...state, thinking: payload?.is_typing === true, lastEventAt: at };
    }

    case "AVATAR_V1_REQUEST_CAPABILITIES": {
      if (!acceptsEntity(state, event.payload?.entity_id)) {
        return warn(state, "foreign_entity", event.payload?.entity_id ?? null, at);
      }
      return { ...state, lastEventAt: at };
    }

    case "AVATAR_V1_PRESENCE_REJECTED": {
      if (!acceptsEntity(state, event.payload?.entity_id)) {
        return warn(state, "foreign_entity", event.payload?.entity_id ?? null, at);
      }
      return { ...state, lastEventAt: at };
    }

    case "AVATAR_V1_REGISTER_EXPRESSIONS":
    case "AVATAR_V1_REGISTER_STANCES":
      // Outbound registration: state-neutral, kept in the union for the stage's
      // `dispatch` path so hosts can route it through the same channel.
      return { ...state, lastEventAt: at };

    case STAGE_LOCAL_EVENT_TYPE.SNAPSHOT:
      return applySnapshot(state, event.payload, at);

    case STAGE_LOCAL_EVENT_TYPE.HOST_VISEME: {
      const payload = event.payload;
      const viseme = payload?.viseme == null ? null : normalizeViseme(payload.viseme);
      let warnings = state.warnings;
      if (payload?.viseme != null && viseme === null) {
        warnings = addWarning(warnings, "unknown_viseme", String(payload.viseme), at);
      }
      let amplitude = state.speaking.amplitude;
      if (payload?.amplitude !== undefined) {
        const clamped = clampAmplitude(payload.amplitude);
        if (clamped === null) {
          warnings = addWarning(warnings, "invalid_amplitude", String(payload.amplitude), at);
        } else {
          amplitude = clamped;
        }
      }
      return {
        ...state,
        speaking: { ...state.speaking, viseme, amplitude },
        lastEventAt: at,
        warnings,
      };
    }

    case STAGE_LOCAL_EVENT_TYPE.HOST_PLAYBACK: {
      const active = event.payload?.active === true;
      if (active) {
        const durationMs = event.payload?.duration_ms;
        const until =
          typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0 && at !== null
            ? at + durationMs
            : state.speaking.until;
        const opensSpeaking = state.speaking.active !== true;
        return {
          ...state,
          speaking: { ...state.speaking, active: true, startedAt: at, until },
          view:
            opensSpeaking && state.view.override
              ? { ...state.view, override: false }
              : state.view,
          lastEventAt: at,
        };
      }
      return {
        ...state,
        speaking: { active: false, amplitude: 0, viseme: null, startedAt: null, until: null },
        lastEventAt: at,
      };
    }

    case STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE:
      return applyViewChange(state, event.payload, at);

    case STAGE_LOCAL_EVENT_TYPE.SET_GARMENTS: {
      // A garment switch changes which garments are visible on the mounted
      // form B outfit; the stage hands the validated action to the adapter.
      // The reducer only validates it (a malformed action warns) and leaves
      // expression, speaking, listening, thinking and the view untouched.
      const action = parseSetGarmentsPayload(event.payload);
      if (!action) {
        return warn(state, "unhandled_event", "setGarments without a valid payload", at);
      }
      return { ...state, lastEventAt: at };
    }

    case STAGE_LOCAL_EVENT_TYPE.SET_BLINK: {
      // The blink switch only toggles the adapters' blink scheduler; the
      // reducer validates it and leaves expression, speaking, listening,
      // thinking, the view and the appearance untouched.
      const action = parseSetBlinkPayload(event.payload);
      if (!action) {
        return warn(state, "unhandled_event", "setBlink without a valid payload", at);
      }
      return { ...state, lastEventAt: at };
    }

    case STAGE_LOCAL_EVENT_TYPE.SET_RENDER: {
      // Render settings apply to the mounted adapter without a remount. The
      // reducer validates the payload; a malformed payload is an
      // `unhandled_event` warning, a field of the wrong type/range is dropped
      // with an `invalid_render` warning and the rest still applies.
      const issues: Array<{ path: string; message: string }> = [];
      const action = parseSetRenderPayload(event.payload, issues);
      if (!action) {
        return warn(state, "unhandled_event", "setRender without a valid payload", at);
      }
      let warnings = state.warnings;
      for (const issue of issues) {
        warnings = addWarning(
          warnings,
          "invalid_render",
          `${issue.path}: ${issue.message}`,
          at,
        );
      }
      return { ...state, warnings, lastEventAt: at };
    }

    case STAGE_LOCAL_EVENT_TYPE.SET_POSE_PROBE: {
      // The pose probe is a test aid: the reducer validates the action, drops
      // non-number fields with an `invalid_pose_probe` warning (once per
      // distinct field), and the stage hands the valid action to the adapter.
      // The applied probe is mirrored from the adapter into `state.poseProbe`.
      const issues: PoseProbeIssue[] = [];
      const action = parseSetPoseProbePayload(event.payload, issues);
      if (!action) {
        return warn(state, "unhandled_event", "setPoseProbe without a valid payload", at);
      }
      let warnings = state.warnings;
      for (const issue of issues) {
        warnings = addWarning(
          warnings,
          "invalid_pose_probe",
          `${issue.path}: ${issue.message}`,
          at,
        );
      }
      return { ...state, warnings, lastEventAt: at };
    }

    default: {
      // Exhaustiveness: a new StageEvent member must be handled above.
      const exhaustive: never = event;
      void exhaustive;
      return state;
    }
  }
}

/** Apply a batch in order. */
export function reduceAll(
  state: AvatarStageState,
  events: readonly StageEvent[],
): AvatarStageState {
  let next = state;
  for (const event of events) next = reduce(next, event);
  return next;
}

/**
 * `view_change` semantics (explicit-set / hold, mirroring `stance_key`):
 *
 *   - payload or `view` omitted: hold — the view (and its override) is unchanged;
 *   - `view: null` / `""`: clear to the default `body` view, override off;
 *   - `view: "<name>"`: resolve against the built-in presets (`body`, `face` —
 *     the stage resolves manifest-declared names before reducing); unknown
 *     names hold with an `unknown_view` warning;
 *   - `view: {center, scale}`: explicit geometry (validated/clamped); junk
 *     holds with an `invalid_view` warning.
 *
 * `override` defaults to true for explicit `gesture`/`host` selections and
 * false for `auto`/`default`; it is cleared again by the next speaking start
 * or strong (non-neutral) expression change.
 */
function applyViewChange(
  state: AvatarStageState,
  payload: ViewChangePayload | undefined,
  at: number | null,
): AvatarStageState {
  if (!payload || payload.view === undefined) {
    return { ...state, lastEventAt: at };
  }
  if (payload.view === null || payload.view === "") {
    return {
      ...state,
      view: {
        current: state.view.current,
        target: cloneViewPreset(VIEW_DEFAULTS.body),
        name: VIEW_BODY_NAME,
        source: "default",
        override: false,
      },
      lastEventAt: at,
    };
  }
  const source: ViewSource =
    payload.source === "default" ||
    payload.source === "auto" ||
    payload.source === "gesture" ||
    payload.source === "host"
      ? payload.source
      : "host";
  const override =
    typeof payload.override === "boolean"
      ? payload.override
      : source !== "auto" && source !== "default";

  if (typeof payload.view === "string") {
    const name = payload.view.trim();
    const builtin =
      name === VIEW_BODY_NAME
        ? VIEW_DEFAULTS.body
        : name === VIEW_FACE_NAME
          ? VIEW_DEFAULTS.face
          : undefined;
    if (!builtin) {
      return warn(state, "unknown_view", name, at);
    }
    return {
      ...state,
      view: {
        current: state.view.current,
        target: cloneViewPreset(builtin),
        name,
        source,
        override,
      },
      lastEventAt: at,
    };
  }

  const resolved = resolveViewTarget({}, payload.view);
  if (!resolved) {
    return warn(state, "invalid_view", null, at);
  }
  const recordedName =
    typeof payload.name === "string" && payload.name.trim() !== ""
      ? payload.name.trim()
      : null;
  return {
    ...state,
    view: {
      current: state.view.current,
      target: resolved,
      name: recordedName,
      source,
      override,
    },
    lastEventAt: at,
  };
}

function warn(
  state: AvatarStageState,
  code: StageWarningCode,
  detail: string | null,
  at: number | null,
): AvatarStageState {
  return {
    ...state,
    lastEventAt: at,
    warnings: addWarning(state.warnings, code, detail, at),
  };
}

/** Entity scoping: unset state/entity accepts everything (stage not yet bound). */
function acceptsEntity(state: AvatarStageState, entityId: string | undefined): boolean {
  if (typeof entityId !== "string" || entityId === "") return true;
  if (state.entityId === null || state.entityId === "") return true;
  return state.entityId === entityId;
}

function isSelfUtterance(state: AvatarStageState, entityId: string | undefined): boolean {
  if (typeof entityId !== "string" || entityId === "") return true;
  if (state.entityId === null || state.entityId === "") return true;
  return state.entityId === entityId;
}

/**
 * Apply the `avatar/state` snapshot. Idempotent by construction: it only reads
 * the snapshot (no accumulation), warnings dedupe, and a `null`
 * `current_expression` leaves the neutral default in place.
 */
export function applySnapshot(
  state: AvatarStageState,
  snapshot: AvatarStateSnapshot | undefined | null,
  at: number | null,
): AvatarStageState {
  if (!snapshot || typeof snapshot !== "object") {
    return warn(state, "unhandled_event", "stage/snapshot without payload", at);
  }

  const entityId =
    typeof snapshot.entity_id === "string" && snapshot.entity_id !== ""
      ? snapshot.entity_id
      : state.entityId;

  let next: AvatarStageState = { ...state, entityId };

  // Vocabulary: the ref names the set; EXPRESSION_SET (when it arrives) carries
  // the keys. Only adopt the stamp here.
  if (next.vocabulary) {
    next = {
      ...next,
      vocabulary: applyVocabularyStamp(next.vocabulary, snapshot.expression_set_ref),
    };
  }

  // Expression anchor.
  const anchor = snapshot.current_expression;
  if (anchor && typeof anchor === "object") {
    const requestedKey = typeof anchor.expression_key === "string" ? anchor.expression_key : "";
    const resolved = resolveExpressionKey(requestedKey, next.vocabulary);
    const stance = resolveStanceKey(
      typeof anchor.stance_key === "string" ? anchor.stance_key : "",
      next.vocabulary,
    );
    let warnings = next.warnings;
    if (resolved.warning) {
      warnings = addWarning(warnings, resolved.warning, requestedKey, at);
    }
    if (stance.warning) {
      warnings = addWarning(warnings, stance.warning, anchor.stance_key ?? null, at);
    }
    next = {
      ...next,
      warnings,
      expression: {
        key: resolved.key === "" ? next.expression.key : resolved.key,
        set: anchor.expression_set ?? next.expression.set,
        source: anchor.source ?? next.expression.source,
        intensity: expressionIntensity(anchor.dominant_intensity),
        dominantEmotion: dominantEmotionOf(anchor),
        entityId: anchor.entity_id ?? next.expression.entityId,
        messageId: anchor.message_id ?? next.expression.messageId,
      },
      stance: typeof anchor.stance_key === "string" ? stance.key : next.stance,
    };
  }
  // `null` anchor ⇒ the host defaults to neutral: leave `state.expression` alone
  // (a re-created stage starts neutral; a replay over a live stage keeps the
  // face it already had, which is the convergence-safe choice).

  // Active appearance.
  if (snapshot.active_appearance === null) {
    next = { ...next, appearance: null };
  } else if (snapshot.active_appearance) {
    const projected = appearanceFromBinding(snapshot.active_appearance, next.warnings, at);
    next = { ...next, appearance: projected.appearance, warnings: projected.warnings };
  }

  return { ...next, lastEventAt: at };
}
