/**
 * RN <-> WebView bridge protocol.
 *
 * Both directions use `window.postMessage` JSON envelopes:
 *
 *   host  -> stage : `stage/event` (engine events, host viseme/playback), `host/clock`
 *   stage -> host  : `stage/ready`, `stage/state`, `host/clock` (clock request)
 *
 * Envelope invariants:
 *   - `v: 1` on every envelope (forward compatibility; unknown versions are
 *     rejected by the decoder, never crashed on).
 *   - Events keep the engine's snake_case payload tags verbatim; envelope-level
 *     fields are camelCase (`requestId`, `replyTo`) and `t` is host-clock ms.
 *   - Batching flushes at most 60 Hz. Pose channels keep one envelope per
 *     channel (latest-wins); the viseme channel coalesces into a single
 *     envelope whose amplitude is the window peak; the state channel preserves
 *     every lifecycle envelope in FIFO order because its events are not
 *     interchangeable (e.g. `host/playback {active:false}` immediately followed
 *     by `STT_SPEECH_STARTED` must both reach the reducer).
 */

import {
  BRIDGE_ENVELOPE_VERSION,
  STAGE_EVENT_TYPES,
  STAGE_LOCAL_EVENT_TYPE,
  type StageEvent,
} from "./events.js";
import type { AvatarStageState } from "./reducer.js";
import type { RenderStyle } from "./render.js";
import type { Viseme } from "./viseme.js";
import type { ViewPreset, ViewSource } from "./view.js";

/** Envelope discriminator values. */
export const BRIDGE_MESSAGE_TYPE = {
  /** host -> stage: one stage/engine event. */
  STAGE_EVENT: "stage/event",
  /** stage -> host: render telemetry projection. */
  STAGE_STATE: "stage/state",
  /** stage -> host: handshake, adapter mounted and first frame rendered. */
  STAGE_READY: "stage/ready",
  /** host -> stage (and stage -> host as a query) shared-clock message. */
  HOST_CLOCK: "host/clock",
} as const;

export type BridgeMessageType = (typeof BRIDGE_MESSAGE_TYPE)[keyof typeof BRIDGE_MESSAGE_TYPE];

interface EnvelopeBase {
  v: typeof BRIDGE_ENVELOPE_VERSION;
  /** Monotonic sequence number, set by the batcher. */
  seq?: number;
  /** Host-clock ms attached by whoever sent the envelope. */
  t?: number;
}

/** `stage/event` — one event for the reducer. */
export interface StageEventEnvelope extends EnvelopeBase {
  type: "stage/event";
  event: StageEvent;
}

/**
 * The wire projection of `AvatarStageState`. Stage -> host only (one-way
 * telemetry); the host rebuilds real state by replaying events/snapshots.
 */
export interface WireStageState {
  entity_id: string | null;
  expression_key: string;
  expression_set: string | null;
  expression_source: string | null;
  stance_key: string | null;
  appearance_binding_id: string | null;
  speaking: {
    active: boolean;
    amplitude: number;
    viseme: Viseme | null;
  };
  listening: boolean;
  thinking: boolean;
  /**
   * Applied gaze (0.15.0, additive): the target kind, the applied yaw/pitch
   * relative to the user in degrees, and the share the head follows.
   */
  gaze: {
    kind: "user" | "glance" | "thinking" | "expression" | "none";
    yaw: number;
    pitch: number;
    headShare: number;
  };
  last_event_at: number | null;
  warnings: number;
  /** View projection (0.2.0, additive): eased current + target + override. */
  view: {
    current: ViewPreset;
    target: ViewPreset;
    name: string | null;
    source: ViewSource;
    override: boolean;
  };
  /**
   * Effective built-in render style (0.12.1, D309): `"anime"` for a model with
   * at least one toon material, else `"pbr"`, or `null` when the variant
   * reports none.
   */
  built_in_style: RenderStyle | null;
}

/** `stage/state` — render telemetry. */
export interface StageStateEnvelope extends EnvelopeBase {
  type: "stage/state";
  state: WireStageState;
}

/** `stage/ready` — handshake after mount + first frame. */
export interface StageReadyEnvelope extends EnvelopeBase {
  type: "stage/ready";
  variant: string;
  manifestId: string | null;
  transitionMs: number;
}

/**
 * `host/clock` — the shared clock.
 *
 * The host sends `{v, type: "host/clock", t: hostNow}` on init and on request.
 * The stage answers by computing `offset = hostNow - now()`, so stage events can
 * be timestamped in the host's clock domain. A stage->host query carries a
 * `requestId` and no `t`; the host should reply with `replyTo: requestId`.
 */
export interface HostClockEnvelope extends EnvelopeBase {
  type: "host/clock";
  /** Host clock reading. Required on host -> stage messages. */
  t?: number;
  /** Stage -> host query id. */
  requestId?: string;
  /** Host -> stage: answers `requestId`. */
  replyTo?: string;
  /** Optional measured round trip; half of it compensates the offset. */
  roundTripMs?: number;
}

/** Every bridge envelope. */
export type BridgeEnvelope =
  | StageEventEnvelope
  | StageStateEnvelope
  | StageReadyEnvelope
  | HostClockEnvelope;

export type BridgeEnvelopeType = BridgeEnvelope["type"];

/** Result of decoding an inbound frame. */
export type DecodeResult =
  | { ok: true; envelope: BridgeEnvelope }
  | { ok: false; error: string };

/** Serialize an envelope (`window.postMessage` takes a string in both hosts). */
export function encodeEnvelope(envelope: BridgeEnvelope): string {
  return JSON.stringify(envelope);
}

const KNOWN_MESSAGE_TYPES: readonly string[] = Object.values(BRIDGE_MESSAGE_TYPE);

/**
 * Decode one inbound frame. Never throws: malformed JSON, an unknown version or
 * an unknown `type` returns `{ok: false, error}` so the host can log-and-drop.
 */
export function decodeEnvelope(raw: string | unknown): DecodeResult {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return { ok: false, error: "malformed JSON" };
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "envelope must be an object" };
  }
  const candidate = value as { v?: unknown; type?: unknown };
  if (candidate.v !== BRIDGE_ENVELOPE_VERSION) {
    return { ok: false, error: `unsupported envelope version: ${String(candidate.v)}` };
  }
  if (typeof candidate.type !== "string" || !KNOWN_MESSAGE_TYPES.includes(candidate.type)) {
    return { ok: false, error: `unknown envelope type: ${String(candidate.type)}` };
  }
  const envelope = value as BridgeEnvelope;
  if (envelope.type === BRIDGE_MESSAGE_TYPE.STAGE_EVENT) {
    const event = (envelope as StageEventEnvelope).event as { type?: unknown } | undefined;
    if (
      !event ||
      typeof event.type !== "string" ||
      !(STAGE_EVENT_TYPES as readonly string[]).includes(event.type)
    ) {
      return { ok: false, error: "stage/event carries no known event type" };
    }
  }
  if (envelope.type === BRIDGE_MESSAGE_TYPE.STAGE_STATE && !(envelope as StageStateEnvelope).state) {
    return { ok: false, error: "stage/state carries no state" };
  }
  return { ok: true, envelope };
}

/**
 * Project state for the wire. Warnings collapse to a count: the host already
 * received each one through `onWarning`.
 */
export function toWireState(state: AvatarStageState): WireStageState {
  return {
    entity_id: state.entityId,
    expression_key: state.expression.key,
    expression_set: state.expression.set,
    expression_source: state.expression.source,
    stance_key: state.stance,
    appearance_binding_id: state.appearance?.bindingId ?? null,
    speaking: {
      active: state.speaking.active,
      amplitude: state.speaking.amplitude,
      viseme: state.speaking.viseme,
    },
    listening: state.listening,
    thinking: state.thinking,
    gaze: {
      kind: state.gaze.kind,
      yaw: state.gaze.yaw,
      pitch: state.gaze.pitch,
      headShare: state.gaze.headShare,
    },
    last_event_at: state.lastEventAt,
    warnings: state.warnings.length,
    view: {
      current: {
        center: [state.view.current.center[0], state.view.current.center[1]],
        scale: state.view.current.scale,
      },
      target: {
        center: [state.view.target.center[0], state.view.target.center[1]],
        scale: state.view.target.scale,
      },
      name: state.view.name,
      source: state.view.source,
      override: state.view.override,
    },
    built_in_style: state.builtInStyle,
  };
}

// ---------------------------------------------------------------------------
// Channels + batching
// ---------------------------------------------------------------------------

/**
 * Batching channels. Pose channels are latest-wins; the viseme channel
 * coalesces (one envelope per flush window, carrying the window's peak
 * amplitude); the state channel is ordered FIFO (no envelope is dropped).
 */
export const BRIDGE_CHANNEL = {
  EXPRESSION: "expression",
  APPEARANCE: "appearance",
  VISEME: "viseme",
  STATE: "state",
  CONTROL: "control",
} as const;

export type BridgeChannel = (typeof BRIDGE_CHANNEL)[keyof typeof BRIDGE_CHANNEL];

/** Which channel an envelope belongs to. */
export function channelOf(envelope: BridgeEnvelope): BridgeChannel {
  if (envelope.type === BRIDGE_MESSAGE_TYPE.STAGE_EVENT) {
    switch (envelope.event.type) {
      case STAGE_LOCAL_EVENT_TYPE.HOST_VISEME:
        return BRIDGE_CHANNEL.VISEME;
      case "APPEARANCE_UPDATE":
      case STAGE_LOCAL_EVENT_TYPE.SET_GARMENTS:
      case STAGE_LOCAL_EVENT_TYPE.SET_BLINK:
      case STAGE_LOCAL_EVENT_TYPE.SET_RENDER:
        return BRIDGE_CHANNEL.APPEARANCE;
      case "AI_EXPRESSION_UPDATE":
      case "EXPRESSION_SET":
        return BRIDGE_CHANNEL.EXPRESSION;
      case STAGE_LOCAL_EVENT_TYPE.VIEW_CHANGE:
        // Stage-local view events keep FIFO order with the other lifecycle
        // events (the STATE channel never coalesces — record 3-4).
        return BRIDGE_CHANNEL.STATE;
      default:
        return BRIDGE_CHANNEL.STATE;
    }
  }
  if (envelope.type === BRIDGE_MESSAGE_TYPE.STAGE_STATE) return BRIDGE_CHANNEL.STATE;
  return BRIDGE_CHANNEL.CONTROL;
}

/** Drop policy applied when a channel already holds an envelope. */
export type DropPolicy = "latest-wins" | "coalesce-viseme" | "fifo-ordered";

/** Options for `createBridgeBatcher`. */
export interface BridgeBatcherOptions {
  /** Minimum gap between flushes. Default `1000/60` (≤60 Hz). */
  minIntervalMs?: number;
  /** Clock. Defaults to `Date.now`. */
  now?: () => number;
  /** Max envelopes emitted per flush. Default 16 (state FIFO can hold several). */
  maxEnvelopesPerFlush?: number;
  /** Called for every envelope discarded by the flush budget. */
  onDrop?: (envelope: BridgeEnvelope) => void;
}

/** Batcher statistics (`dropped` = discarded by the flush budget). */
export interface BridgeBatcherStats {
  enqueued: number;
  flushed: number;
  /** Envelopes replaced by the latest-wins/coalesce policy (state FIFO never coalesces). */
  coalesced: number;
  /** Envelopes discarded by `maxEnvelopesPerFlush`. */
  dropped: number;
}

/** The batching queue. */
export interface BridgeBatcher {
  enqueue(envelope: BridgeEnvelope): void;
  /** Flush if the rate window elapsed (or `force`). Returns what was emitted. */
  flush(options?: { now?: number; force?: boolean }): BridgeEnvelope[];
  /** Is a flush due at `now`? */
  due(now?: number): boolean;
  /** Pending envelopes by channel (in flush order). */
  pending(): BridgeEnvelope[];
  pendingCount(): number;
  stats(): BridgeBatcherStats;
  clear(): void;
}

/** Default flush interval: 60 Hz. */
export const DEFAULT_BRIDGE_INTERVAL_MS = 1000 / 60;

/** Channel flush order (control first: handshake beats telemetry). */
const CHANNEL_ORDER: readonly BridgeChannel[] = [
  BRIDGE_CHANNEL.CONTROL,
  BRIDGE_CHANNEL.EXPRESSION,
  BRIDGE_CHANNEL.APPEARANCE,
  BRIDGE_CHANNEL.STATE,
  BRIDGE_CHANNEL.VISEME,
];

/**
 * Create a batching queue.
 *
 * Backpressure model: a pose channel holds at most one envelope. A newer
 * envelope replaces the pending one (`coalesced++`), which is the designed drop
 * policy — a stage that cannot keep up renders the newest pose, never a
 * backlog. The viseme channel additionally merges amplitude as the window
 * peak, so a fast lip-sync source never loses a syllable's loudest frame.
 *
 * Exception: the state channel carries ordered lifecycle/activity events
 * (`host/playback`, `STT_*`, `TYPING_INDICATOR`, `ENTITY_UTTERANCE`, …) whose
 * effects are not interchangeable, so it keeps a FIFO queue instead of
 * coalescing; a later event can never erase an earlier stop.
 */
export function createBridgeBatcher(options: BridgeBatcherOptions = {}): BridgeBatcher {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_BRIDGE_INTERVAL_MS;
  const clock = options.now ?? (() => Date.now());
  const maxPerFlush = options.maxEnvelopesPerFlush ?? 16;

  const pending = new Map<BridgeChannel, BridgeEnvelope[]>();
  const counters: BridgeBatcherStats = { enqueued: 0, flushed: 0, coalesced: 0, dropped: 0 };
  let lastFlushAt: number | null = null;

  const orderedPending = (): BridgeEnvelope[] => {
    const ordered: BridgeEnvelope[] = [];
    for (const channel of CHANNEL_ORDER) {
      const queued = pending.get(channel);
      if (queued) ordered.push(...queued);
    }
    return ordered;
  };

  return {
    enqueue(envelope) {
      const channel = channelOf(envelope);
      const existing = pending.get(channel);
      counters.enqueued += 1;
      if (!existing) {
        pending.set(channel, [envelope]);
        return;
      }
      if (channel === BRIDGE_CHANNEL.STATE) {
        // Lifecycle/activity events are ordered, not interchangeable.
        existing.push(envelope);
        return;
      }
      counters.coalesced += 1;
      pending.set(channel, [mergeEnvelopes(existing[0]!, envelope)]);
    },

    flush(flushOptions = {}) {
      const now = flushOptions.now ?? clock();
      if (flushOptions.force !== true) {
        if (lastFlushAt !== null && now - lastFlushAt < minIntervalMs) return [];
      }
      if (pending.size === 0) {
        lastFlushAt = now;
        return [];
      }

      const ordered = orderedPending();
      pending.clear();
      lastFlushAt = now;

      const emitted = ordered.slice(0, Math.max(1, maxPerFlush));
      for (const dropped of ordered.slice(emitted.length)) {
        counters.dropped += 1;
        options.onDrop?.(dropped);
      }
      counters.flushed += emitted.length;
      return emitted;
    },

    due(now = clock()) {
      if (pending.size === 0) return false;
      return lastFlushAt === null || now - lastFlushAt >= minIntervalMs;
    },

    pending() {
      return orderedPending();
    },

    pendingCount() {
      let count = 0;
      for (const queued of pending.values()) count += queued.length;
      return count;
    },

    stats() {
      return { ...counters };
    },

    clear() {
      pending.clear();
    },
  };
}

/**
 * Merge a newer envelope into a pending one on the same channel.
 *
 * Viseme: keep the newest viseme but the **peak** amplitude of the window.
 * Everything else: the newer envelope wins outright (latest-wins).
 */
function mergeEnvelopes(existing: BridgeEnvelope, next: BridgeEnvelope): BridgeEnvelope {
  if (
    existing.type === BRIDGE_MESSAGE_TYPE.STAGE_EVENT &&
    next.type === BRIDGE_MESSAGE_TYPE.STAGE_EVENT &&
    existing.event.type === STAGE_LOCAL_EVENT_TYPE.HOST_VISEME &&
    next.event.type === STAGE_LOCAL_EVENT_TYPE.HOST_VISEME
  ) {
    const previousAmplitude = existing.event.payload.amplitude ?? 0;
    const nextAmplitude = next.event.payload.amplitude ?? 0;
    return {
      ...next,
      event: {
        ...next.event,
        payload: {
          viseme: next.event.payload.viseme,
          amplitude: Math.max(previousAmplitude, nextAmplitude),
        },
      },
    };
  }
  return next;
}

// ---------------------------------------------------------------------------
// Shared clock
// ---------------------------------------------------------------------------

/** Stage-side clock handshake state. */
export interface HostClock {
  /** `hostNow - stageNow` in ms; `null` before the handshake. */
  offsetMs: number | null;
  /** Has a handshake been applied? */
  synced: boolean;
  /**
   * Apply an inbound `host/clock`. Returns the resulting offset (or `null` when
   * the envelope carries no host reading, i.e. it is a query, not a handshake).
   */
  apply(envelope: HostClockEnvelope): number | null;
  /** Stage timestamp -> host clock domain (null before the handshake). */
  toHostClock(stageMs: number): number | null;
  /** Host timestamp -> stage clock domain (null before the handshake). */
  toStageClock(hostMs: number): number | null;
  /** Build the stage -> host query (`{v, type:"host/clock", requestId}`). */
  request(requestId?: string): HostClockEnvelope;
  /** Reset (stage teardown). */
  reset(): void;
}

/** Options for `createHostClock`. */
export interface HostClockOptions {
  /** Stage clock (performance.now / Date.now). Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Create the stage side of the shared clock.
 *
 * `offset = hostNow - stageNow` at handshake (the plan's formula). When the host
 * reports a measured round trip, half of it is added to compensate one-way
 * latency: `offset = hostNow + rtt/2 - stageNow`.
 */
export function createHostClock(options: HostClockOptions = {}): HostClock {
  const clock = options.now ?? (() => Date.now());
  let offsetMs: number | null = null;

  return {
    get offsetMs() {
      return offsetMs;
    },
    get synced() {
      return offsetMs !== null;
    },
    apply(envelope) {
      if (!envelope || typeof envelope.t !== "number" || !Number.isFinite(envelope.t)) {
        return null;
      }
      const rtt = typeof envelope.roundTripMs === "number" && Number.isFinite(envelope.roundTripMs)
        ? Math.max(0, envelope.roundTripMs)
        : 0;
      offsetMs = envelope.t + rtt / 2 - clock();
      return offsetMs;
    },
    toHostClock(stageMs) {
      return offsetMs === null ? null : stageMs + offsetMs;
    },
    toStageClock(hostMs) {
      return offsetMs === null ? null : hostMs - offsetMs;
    },
    request(requestId) {
      const envelope: HostClockEnvelope = {
        v: BRIDGE_ENVELOPE_VERSION,
        type: BRIDGE_MESSAGE_TYPE.HOST_CLOCK,
      };
      if (requestId !== undefined) envelope.requestId = requestId;
      return envelope;
    },
    reset() {
      offsetMs = null;
    },
  };
}

/** Build a `host/clock` handshake envelope (host side). */
export function hostClockHandshake(hostNow: number, replyTo?: string): HostClockEnvelope {
  const envelope: HostClockEnvelope = {
    v: BRIDGE_ENVELOPE_VERSION,
    type: BRIDGE_MESSAGE_TYPE.HOST_CLOCK,
    t: hostNow,
  };
  if (replyTo !== undefined) envelope.replyTo = replyTo;
  return envelope;
}
