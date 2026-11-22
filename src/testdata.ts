/**
 * Shared conformance data for the mode contract (`docs/mode-contract.md`).
 *
 * Hosts (desktop + app) import these tables into their own test suites instead
 * of re-typing them, so "the hosts agree" is checkable rather than asserted:
 *
 * ```ts
 * import { MODE_RESOLUTION_CASES } from "@soulbitsai/avatar-stage/testdata";
 * ```
 *
 * This module is **dependency-free and side-effect-free**: it imports types
 * only, allocates plain arrays/objects, and never reads a clock, storage or any
 * host API. Safe to bundle into a WebView, a Wails SPA or a Node test runner.
 *
 * The expected values below are the normative contract; if a table and the docs
 * disagree, the docs win and both are corrected in one commit.
 */

import type {
  CapabilityFlag,
  CapabilityFlagPhase,
  ModeSwitcherContext,
  StageMode,
  StageModeResolutionReason,
  StageTransitionAction,
} from "./modes.js";

// ---------------------------------------------------------------------------
// 1. Mode resolution matrix
// ---------------------------------------------------------------------------

/** One row of the resolution table. */
export interface ModeResolutionCase {
  /** Stable row id (handy as a test name). */
  readonly id: string;
  /** Appearance bindings the entity has. */
  readonly appearanceCount: number;
  /** User-level "avatars off". */
  readonly avatarsOff: boolean;
  /** Per-entity stored preference; `null` = nothing stored. */
  readonly storedPreference: StageMode | null;
  /** The mode `resolveStageMode()` must return. */
  readonly expected: StageMode;
  /** Why — lets a host assert precedence, not just the outcome. */
  readonly reason: StageModeResolutionReason;
  /** Free-form rationale for readers. */
  readonly note?: string;
}

/**
 * The full matrix the plan pins: appearanceCount 0/1/3 × avatarsOff
 * true/false × stored preference unset/chat-only/side-by-side/fullscreen,
 * plus an explicit "never auto-enter" row.
 *
 * Read it as three rules:
 *   - rows with `avatarsOff: true` are chat-only no matter what;
 *   - rows with `appearanceCount: 0` are chat-only no matter what;
 *   - otherwise the stored preference is honoured verbatim — including
 *     `chat-only`, which is a real user choice, not "unset".
 */
export const MODE_RESOLUTION_CASES: readonly ModeResolutionCase[] = [
  // --- avatars off: the global override wins over appearances and prefs ----
  {
    id: "off-none-unset",
    appearanceCount: 0,
    avatarsOff: true,
    storedPreference: null,
    expected: "chat-only",
    reason: "avatars-off",
    note: "avatarsOff outranks the missing appearance too; the reason records which rule fired.",
  },
  {
    id: "off-none-chat-only",
    appearanceCount: 0,
    avatarsOff: true,
    storedPreference: "chat-only",
    expected: "chat-only",
    reason: "avatars-off",
    note: "avatarsOff wins over every stored preference.",
  },
  {
    id: "off-none-side-by-side",
    appearanceCount: 0,
    avatarsOff: true,
    storedPreference: "side-by-side",
    expected: "chat-only",
    reason: "avatars-off",
    note: "avatarsOff wins over every stored preference.",
  },
  {
    id: "off-none-fullscreen",
    appearanceCount: 0,
    avatarsOff: true,
    storedPreference: "fullscreen",
    expected: "chat-only",
    reason: "avatars-off",
    note: "avatarsOff wins over every stored preference.",
  },
  {
    id: "off-one-unset",
    appearanceCount: 1,
    avatarsOff: true,
    storedPreference: null,
    expected: "chat-only",
    reason: "avatars-off",
    note: "An appearance existing never overrides the user's global opt-out.",
  },
  {
    id: "off-one-chat-only",
    appearanceCount: 1,
    avatarsOff: true,
    storedPreference: "chat-only",
    expected: "chat-only",
    reason: "avatars-off",
    note: "An appearance existing never overrides the user's global opt-out.",
  },
  {
    id: "off-one-side-by-side",
    appearanceCount: 1,
    avatarsOff: true,
    storedPreference: "side-by-side",
    expected: "chat-only",
    reason: "avatars-off",
    note: "The stored stage preference is preserved but not applied while avatars are off.",
  },
  {
    id: "off-one-fullscreen",
    appearanceCount: 1,
    avatarsOff: true,
    storedPreference: "fullscreen",
    expected: "chat-only",
    reason: "avatars-off",
    note: "The stored stage preference is preserved but not applied while avatars are off.",
  },
  {
    id: "off-many-unset",
    appearanceCount: 3,
    avatarsOff: true,
    storedPreference: null,
    expected: "chat-only",
    reason: "avatars-off",
    note: "avatarsOff wins over every stored preference.",
  },
  {
    id: "off-many-chat-only",
    appearanceCount: 3,
    avatarsOff: true,
    storedPreference: "chat-only",
    expected: "chat-only",
    reason: "avatars-off",
    note: "avatarsOff wins over every stored preference.",
  },
  {
    id: "off-many-side-by-side",
    appearanceCount: 3,
    avatarsOff: true,
    storedPreference: "side-by-side",
    expected: "chat-only",
    reason: "avatars-off",
    note: "The stored stage preference is preserved but not applied while avatars are off.",
  },
  {
    id: "off-many-fullscreen",
    appearanceCount: 3,
    avatarsOff: true,
    storedPreference: "fullscreen",
    expected: "chat-only",
    reason: "avatars-off",
    note: "The stored stage preference is preserved but not applied while avatars are off.",
  },

  // --- avatars on, no appearance: chat-only, affordance only --------------
  {
    id: "on-none-unset",
    appearanceCount: 0,
    avatarsOff: false,
    storedPreference: null,
    expected: "chat-only",
    reason: "no-appearances",
    note: "Zero-rendering baseline: no stage is ever created without an appearance.",
  },
  {
    id: "on-none-chat-only",
    appearanceCount: 0,
    avatarsOff: false,
    storedPreference: "chat-only",
    expected: "chat-only",
    reason: "no-appearances",
    note: "An empty entity shows the quiet + Add appearance affordance, never a stage.",
  },
  {
    id: "on-none-side-by-side",
    appearanceCount: 0,
    avatarsOff: false,
    storedPreference: "side-by-side",
    expected: "chat-only",
    reason: "no-appearances",
    note: "A stale stored mode cannot resurrect a stage for an appearance-less entity.",
  },
  {
    id: "on-none-fullscreen",
    appearanceCount: 0,
    avatarsOff: false,
    storedPreference: "fullscreen",
    expected: "chat-only",
    reason: "no-appearances",
    note: "A stale stored mode cannot resurrect a stage for an appearance-less entity.",
  },

  // --- avatars on, one appearance: the stored preference applies ----------
  {
    id: "on-one-unset",
    appearanceCount: 1,
    avatarsOff: false,
    storedPreference: null,
    expected: "chat-only",
    reason: "never-auto-enter",
    note: "An appearance does not opt the entity into a stage; the default stays chat-only.",
  },
  {
    id: "on-one-chat-only",
    appearanceCount: 1,
    avatarsOff: false,
    storedPreference: "chat-only",
    expected: "chat-only",
    reason: "stored-preference",
    note: "Explicit chat-only is a real choice and is preserved.",
  },
  {
    id: "on-one-side-by-side",
    appearanceCount: 1,
    avatarsOff: false,
    storedPreference: "side-by-side",
    expected: "side-by-side",
    reason: "stored-preference",
  },
  {
    id: "on-one-fullscreen",
    appearanceCount: 1,
    avatarsOff: false,
    storedPreference: "fullscreen",
    expected: "fullscreen",
    reason: "stored-preference",
  },

  // --- avatars on, several appearances: identical rules -------------------
  {
    id: "on-many-unset",
    appearanceCount: 3,
    avatarsOff: false,
    storedPreference: null,
    expected: "chat-only",
    reason: "never-auto-enter",
    note: "Count changes what is allowed, never what is chosen.",
  },
  {
    id: "on-many-chat-only",
    appearanceCount: 3,
    avatarsOff: false,
    storedPreference: "chat-only",
    expected: "chat-only",
    reason: "stored-preference",
  },
  {
    id: "on-many-side-by-side",
    appearanceCount: 3,
    avatarsOff: false,
    storedPreference: "side-by-side",
    expected: "side-by-side",
    reason: "stored-preference",
  },
  {
    id: "on-many-fullscreen",
    appearanceCount: 3,
    avatarsOff: false,
    storedPreference: "fullscreen",
    expected: "fullscreen",
    reason: "stored-preference",
  },

  // --- the pinned "never auto-enter" row (readable on its own) ------------
  {
    id: "never-auto-enter",
    appearanceCount: 3,
    avatarsOff: false,
    storedPreference: null,
    expected: "chat-only",
    reason: "never-auto-enter",
    note: "First visit with appearances available: the user must pick a stage mode. Nothing opts them in.",
  },
];

// ---------------------------------------------------------------------------
// 2. Transition / lifecycle matrix
// ---------------------------------------------------------------------------

/** One row of the from × to transition table. */
export interface StageTransitionCase {
  readonly id: string;
  readonly from: StageMode;
  readonly to: StageMode;
  /** What the host does to the stage instance for this change. */
  readonly expected: StageTransitionAction;
  readonly note?: string;
}

/**
 * Every from × to pair. `create` = instantiate the stage and seed it from
 * `GET /api/avatar/entities/:id/state`; `teardown` = `destroy()` (adapter,
 * decoders, GL); `none` = keep the instance (a layout/chrome change only).
 */
export const STAGE_TRANSITION_CASES: readonly StageTransitionCase[] = [
  {
    id: "chat-only-to-chat-only",
    from: "chat-only",
    to: "chat-only",
    expected: "none",
    note: "No stage ever existed; still nothing.",
  },
  {
    id: "chat-only-to-side-by-side",
    from: "chat-only",
    to: "side-by-side",
    expected: "create",
    note: "First stage: mount, snapshot-replay, then frames.",
  },
  {
    id: "chat-only-to-fullscreen",
    from: "chat-only",
    to: "fullscreen",
    expected: "create",
    note: "Entering call mode directly creates the same single stage instance.",
  },
  {
    id: "side-by-side-to-chat-only",
    from: "side-by-side",
    to: "chat-only",
    expected: "teardown",
    note: "Zero-rendering baseline resumes: no WebGL/WASM/media element left alive.",
  },
  {
    id: "side-by-side-to-side-by-side",
    from: "side-by-side",
    to: "side-by-side",
    expected: "none",
  },
  {
    id: "side-by-side-to-fullscreen",
    from: "side-by-side",
    to: "fullscreen",
    expected: "none",
    note: "Same instance; only layout/chrome changes. Resizing must not re-seed.",
  },
  {
    id: "fullscreen-to-chat-only",
    from: "fullscreen",
    to: "chat-only",
    expected: "teardown",
    note: "Leaving call mode for chat-only releases the stage and its decoders.",
  },
  {
    id: "fullscreen-to-side-by-side",
    from: "fullscreen",
    to: "side-by-side",
    expected: "none",
    note: "Downgrade of chrome, same live instance.",
  },
  {
    id: "fullscreen-to-fullscreen",
    from: "fullscreen",
    to: "fullscreen",
    expected: "none",
  },
];

// ---------------------------------------------------------------------------
// 3. Mode-switcher dock rules
// ---------------------------------------------------------------------------

/** One row of the dock visibility/enabled table. */
export interface ModeSwitcherCase {
  readonly id: string;
  readonly appearanceCount: number;
  readonly avatarsOff: boolean;
  readonly context: ModeSwitcherContext;
  readonly expectedVisible: boolean;
  readonly expectedEnabled: boolean;
  readonly note?: string;
}

/** Dock behaviour is pinned; its visual design is host-owned. */
export const MODE_SWITCHER_CASES: readonly ModeSwitcherCase[] = [
  {
    id: "chat-with-appearance",
    appearanceCount: 1,
    avatarsOff: false,
    context: "chat",
    expectedVisible: true,
    expectedEnabled: true,
  },
  {
    id: "chat-without-appearance",
    appearanceCount: 0,
    avatarsOff: false,
    context: "chat",
    expectedVisible: true,
    expectedEnabled: false,
    note: "Shown disabled (the affordance advertises the feature); never silently hidden.",
  },
  {
    id: "chat-avatars-off",
    appearanceCount: 3,
    avatarsOff: true,
    context: "chat",
    expectedVisible: false,
    expectedEnabled: false,
    note: "Chat-only-locked by the global toggle; the settings switch is the way back.",
  },
  {
    id: "floating-chat-with-appearance",
    appearanceCount: 3,
    avatarsOff: false,
    context: "floating-chat",
    expectedVisible: false,
    expectedEnabled: false,
    note: "FloatingChat stays chat-only by default.",
  },
  {
    id: "chat-only-locked-with-appearance",
    appearanceCount: 3,
    avatarsOff: false,
    context: "chat-only-locked",
    expectedVisible: false,
    expectedEnabled: false,
  },
  {
    id: "floating-chat-without-appearance",
    appearanceCount: 0,
    avatarsOff: false,
    context: "floating-chat",
    expectedVisible: false,
    expectedEnabled: false,
  },
];

// ---------------------------------------------------------------------------
// 4. Capability-flag snapshot
// ---------------------------------------------------------------------------

/**
 * One row of the ⚑ registry snapshot. `summary` is intentionally not pinned:
 * hosts may re-word copy, but the id, phase, status and mode placement are
 * contract.
 */
export interface CapabilityFlagSnapshotCase {
  readonly id: CapabilityFlag;
  readonly label: string;
  readonly phase: CapabilityFlagPhase;
  readonly modes: readonly StageMode[];
  readonly status: "reserved";
}

/**
 * The declared flags, in registry order. Exactly two: `camera` (Phase 10) and
 * `realtime-chat-in-fullscreen` (later). The former `stream variant` flag is
 * gone with the soulbits-cloud split and must not reappear here.
 */
export const CAPABILITY_FLAG_SNAPSHOT: readonly CapabilityFlagSnapshotCase[] = [
  {
    id: "camera",
    label: "Camera",
    phase: "10",
    modes: ["side-by-side", "fullscreen"],
    status: "reserved",
  },
  {
    id: "realtime-chat-in-fullscreen",
    label: "Realtime chat",
    phase: "later",
    modes: ["fullscreen"],
    status: "reserved",
  },
];
