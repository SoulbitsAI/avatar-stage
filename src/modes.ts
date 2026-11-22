/**
 * The shared **mode contract**: which of the three view modes an entity is in,
 * what that implies for the stage instance, and which capability controls are
 * reserved (⚑) rather than live.
 *
 * Both hosts (desktop Wails webview, RN app) consume THIS module — the
 * resolution rules are not re-implemented per host, so conformance is
 * structural instead of table-copied. The normative prose lives in
 * `docs/mode-contract.md`; the case tables both hosts assert against live in
 * `@soulbitsai/avatar-stage/testdata`.
 *
 * Nothing here touches host APIs or rendering: it is plain data + pure
 * functions, safe in a module, a WebView, and Node tests.
 *
 * ## The one-line rule
 *
 *   no appearances **or** user-level `avatarsOff` ⇒ `chat-only`, always.
 *   Otherwise the per-entity stored preference applies. Never auto-enter.
 */

import type { StageEvent } from "./events.js";
import type { AvatarStageState } from "./reducer.js";

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

/** The three view modes. `chat-only` is the zero-rendering baseline. */
export const STAGE_MODES = ["chat-only", "side-by-side", "fullscreen"] as const;

/** One view mode. */
export type StageMode = (typeof STAGE_MODES)[number];

/** The modes that require a live stage instance (a WebView / stage object). */
export const STAGE_MODE_ENTRIES = ["side-by-side", "fullscreen"] as const;

/** A stage mode, i.e. everything except `chat-only`. */
export type StageModeEntry = (typeof STAGE_MODE_ENTRIES)[number];

/**
 * The resolution default. `chat-only` even when appearances exist: the mode is
 * a user choice, never inferred from data (see `resolveStageMode`).
 */
export const DEFAULT_STAGE_MODE: StageMode = "chat-only";

/** Narrowing guard for untrusted input (storage, bridge, settings JSON). */
export function isStageMode(value: unknown): value is StageMode {
  return typeof value === "string" && (STAGE_MODES as readonly string[]).includes(value);
}

/** Did this mode switch the stage on (mount + decode) or off (teardown)? */
export function requiresStageInstance(mode: StageMode): mode is StageModeEntry {
  return mode !== "chat-only";
}

// ---------------------------------------------------------------------------
// Preferences + resolution
// ---------------------------------------------------------------------------

/**
 * The user-level preference bag. Only `avatarsOff` is global; every other mode
 * decision is per entity. Hosts persist it (desktop settings/local storage, app
 * AsyncStorage) — the engine never stores view-mode state.
 */
export interface AvatarUserPreferences {
  /** Global "avatars off": forces `chat-only` for every entity, always. */
  readonly avatarsOff: boolean;
}

/**
 * A per-entity stored preference as read back from host storage.
 *
 * `null`/`undefined` = no preference stored yet (first visit). The value is
 * untrusted: an older/newer build or a hand-edited store may hold anything, so
 * `resolveStageMode` validates it instead of trusting its type.
 */
export interface StoredStageModePreference {
  readonly mode?: StageMode | null;
}

/** Inputs to the reference resolver — the exact shape the shared tables use. */
export interface StageModeInputs {
  /** Number of appearance bindings the entity has (`available_appearances.length`). */
  appearanceCount: number;
  /** The user-level "avatars off" flag. */
  avatarsOff: boolean;
  /** The per-entity stored preference; omit or `null` when nothing is stored. */
  storedPreference?: StageMode | null;
}

/** Why the resolver answered the way it did (telemetry + debugging). */
export type StageModeResolutionReason =
  | "avatars-off"
  | "no-appearances"
  | "stored-preference"
  | "never-auto-enter"
  | "invalid-preference";

/** A resolution with its justification. */
export interface StageModeResolution {
  readonly mode: StageMode;
  readonly reason: StageModeResolutionReason;
}

/** Appearance counts are non-negative integers; anything else means "none". */
function normalizeAppearanceCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

/**
 * Resolve a mode from data + preferences. Precedence, highest first:
 *
 *   1. `avatarsOff`                      ⇒ chat-only (wins over everything)
 *   2. no appearances                    ⇒ chat-only
 *   3. stored preference (valid)         ⇒ that preference (including chat-only)
 *   4. nothing stored / unreadable value ⇒ chat-only ("never auto-enter")
 *
 * Pure and total: every input combination yields a mode; nothing throws.
 */
export function resolveStageMode(inputs: StageModeInputs): StageMode {
  return resolveStageModeDetailed(inputs).mode;
}

/** `resolveStageMode` plus the reason, for hosts that surface/telemetry it. */
export function resolveStageModeDetailed(inputs: StageModeInputs): StageModeResolution {
  if (inputs.avatarsOff) return { mode: "chat-only", reason: "avatars-off" };
  if (normalizeAppearanceCount(inputs.appearanceCount) === 0) {
    return { mode: "chat-only", reason: "no-appearances" };
  }

  const stored = inputs.storedPreference;
  if (stored === undefined || stored === null) {
    return { mode: "chat-only", reason: "never-auto-enter" };
  }
  if (!isStageMode(stored)) {
    return { mode: "chat-only", reason: "invalid-preference" };
  }
  return { mode: stored, reason: "stored-preference" };
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** What a mode change does to the stage instance. */
export const STAGE_TRANSITION_ACTIONS = ["create", "teardown", "none"] as const;

/** One stage action. `none` = the instance (and its decoders) survives. */
export type StageTransitionAction = (typeof STAGE_TRANSITION_ACTIONS)[number];

/**
 * Map a mode change to a stage action:
 *
 *   chat-only → stage mode   ⇒ `create`   (create stage, seed from snapshot)
 *   stage mode → chat-only   ⇒ `teardown` (destroy; release decoders/GL)
 *   stage mode → stage mode  ⇒ `none`     (layout/chrome change only)
 *   same mode → same mode    ⇒ `none`
 */
export function stageTransitionAction(
  from: StageMode,
  to: StageMode,
): StageTransitionAction {
  const leavesStage = requiresStageInstance(from) && !requiresStageInstance(to);
  if (leavesStage) return "teardown";
  const entersStage = !requiresStageInstance(from) && requiresStageInstance(to);
  if (entersStage) return "create";
  return "none";
}

// ---------------------------------------------------------------------------
// Mode-switcher dock
// ---------------------------------------------------------------------------

/** Where the dock would render; host layouts decide the visuals. */
export const MODE_SWITCHER_CONTEXTS = ["chat", "floating-chat", "chat-only-locked"] as const;

/** A dock context. `chat-only-locked` = the host has locked the surface (e.g. compact preview). */
export type ModeSwitcherContext = (typeof MODE_SWITCHER_CONTEXTS)[number];

/** Inputs for the dock visibility/enabled rules. */
export interface ModeSwitcherInputs {
  appearanceCount: number;
  avatarsOff: boolean;
  /** Omitted ⇒ `"chat"`. */
  context?: ModeSwitcherContext;
}

/** Dock state + reason. `visible: false` ⇒ render nothing, not a disabled pill. */
export interface ModeSwitcherState {
  readonly visible: boolean;
  readonly enabled: boolean;
  readonly reason:
    | "available"
    | "no-appearances"
    | "avatars-off"
    | "floating-chat"
    | "chat-only-locked";
}

/**
 * The dock is a three-state pill: visible in the main chat surface, enabled only
 * for entities with at least one appearance. It is hidden (not disabled) in
 * `FloatingChat` and in chat-only-locked contexts, and under `avatarsOff` —
 * in that last case the settings toggle is the only way back, so a pill that
 * cannot do anything must not be shown.
 */
export function resolveModeSwitcher(inputs: ModeSwitcherInputs): ModeSwitcherState {
  const context = inputs.context ?? "chat";
  if (context === "floating-chat") {
    return { visible: false, enabled: false, reason: "floating-chat" };
  }
  if (context === "chat-only-locked") {
    return { visible: false, enabled: false, reason: "chat-only-locked" };
  }
  if (inputs.avatarsOff) {
    return { visible: false, enabled: false, reason: "avatars-off" };
  }
  if (normalizeAppearanceCount(inputs.appearanceCount) === 0) {
    return { visible: true, enabled: false, reason: "no-appearances" };
  }
  return { visible: true, enabled: true, reason: "available" };
}

// ---------------------------------------------------------------------------
// Capability flags (⚑)
// ---------------------------------------------------------------------------

/**
 * Every reserved control. Control ids are declared here exactly once; hosts map
 * them onto their own UI kit (disabled control + tooltip), never invent
 * additional flags locally.
 */
export const CAPABILITY_FLAG_IDS = ["camera", "realtime-chat-in-fullscreen"] as const;

/** A reserved (⚑) capability. */
export type CapabilityFlag = (typeof CAPABILITY_FLAG_IDS)[number];

/** Which phase lights the flag up. `"later"` = not scheduled by this plan. */
export type CapabilityFlagPhase = "10" | "later";

/** One registry entry: identity, human copy, origin phase, and where it shows. */
export interface CapabilityFlagDefinition {
  readonly id: CapabilityFlag;
  /** Short control label (hosts may translate; the id stays the contract). */
  readonly label: string;
  /** One-line explanation of what the flag will do once lit. */
  readonly summary: string;
  /** Where the control comes from (`"10"` = Phase 10 perception, `"later"` = unscheduled). */
  readonly phase: CapabilityFlagPhase;
  /** Modes in which the control is present (always rendered disabled today). */
  readonly modes: readonly StageMode[];
  /** Every flag is reserved in v1: render disabled with a tooltip. */
  readonly status: "reserved";
}

/**
 * The single declared registry. Hosts render a flag from here and say why it is
 * unavailable (`phase`/`summary`), so "not built yet" is never a mystery button.
 *
 * Deliberately absent: the former `stream variant` flag — that delivery mode moved
 * to the soulbits-cloud plan and has no host-facing control here.
 */
export const CAPABILITY_FLAGS: readonly CapabilityFlagDefinition[] = [
  {
    id: "camera",
    label: "Camera",
    summary: "Camera streaming into entity perception is reserved for Phase 10.",
    phase: "10",
    modes: ["side-by-side", "fullscreen"],
    status: "reserved",
  },
  {
    id: "realtime-chat-in-fullscreen",
    label: "Realtime chat",
    summary: "Realtime (speech-to-speech) chat in fullscreen call mode is planned but unscheduled.",
    phase: "later",
    modes: ["fullscreen"],
    status: "reserved",
  },
];

/** Narrowing guard for untrusted input (host settings, i18n keys, bridge). */
export function isCapabilityFlag(value: unknown): value is CapabilityFlag {
  return typeof value === "string" && (CAPABILITY_FLAG_IDS as readonly string[]).includes(value);
}

/** Look one flag up by id. */
export function getCapabilityFlag(id: CapabilityFlag): CapabilityFlagDefinition | undefined {
  return CAPABILITY_FLAGS.find((flag) => flag.id === id);
}

/** The flags a given mode shows (call mode lights the most controls). */
export function capabilityFlagsForMode(mode: StageMode): readonly CapabilityFlagDefinition[] {
  return CAPABILITY_FLAGS.filter((flag) => flag.modes.includes(mode));
}

// ---------------------------------------------------------------------------
// Lazy lifecycle contract
// ---------------------------------------------------------------------------

/**
 * A live stage, as the mode layer sees it. Structurally satisfied by the
 * `Stage` returned from `createStage()` (see `stage.ts`) — the lifecycle type
 * only names the three calls the shell is allowed to make.
 */
export interface StageHandle {
  /** Queue an engine/host event (applied on the next tick). */
  dispatch(event: StageEvent): void;
  /** Current reduced state (snapshot-replay readback). */
  snapshot(): AvatarStageState;
  /** Stop, release the adapter, release decoders/GL. Idempotent. */
  destroy(): void;
}

/**
 * The lazy host seam: nothing stage-related exists until `mount()` is called.
 *
 *   - RN: the component's mount effect awaits `mount()`; unmount destroys.
 *   - Desktop: mode entry awaits `mount()`; leaving the stage modes destroys.
 *   - Both seed `dispatch({type:"stage/snapshot", payload})` from
 *     `GET /api/avatar/entities/:id/state` and then live events, so a re-created
 *     stage converges without any warm state from its predecessor.
 */
export interface StageHost {
  /** Create the stage instance, seed it from the state endpoint, start frames. */
  mount(): Promise<StageHandle>;
}
