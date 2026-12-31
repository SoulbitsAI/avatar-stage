/**
 * One blink scheduler for every avatar (0.6.0): the stage decides when an
 * avatar blinks, the same for Rive and VRM.
 *
 * Timing (ms):
 *
 *   - first blink: 1.5 to 4 s after the scheduler starts;
 *   - after a single blink: uniform 2.5 to 6 s;
 *   - double blink: probability 0.12, the second blink 280 to 420 ms after the
 *     first (after the second, the next regular interval starts);
 *   - the blink curve: close 80 ms, hold 70 ms, open 170 ms (320 ms total).
 *
 * Nothing fires while the scheduler is disabled, paused or hidden. The random
 * source is injectable (`options.random`, default `Math.random`). This module
 * is pure (no host APIs, no clock): time advances only through `update(dtMs)`.
 */

/** Blink curve: close duration in ms (weight 0 -> 1). */
export const BLINK_CLOSE_MS = 80;
/** Blink curve: closed hold duration in ms (weight 1). */
export const BLINK_HOLD_MS = 70;
/** Blink curve: open duration in ms (weight 1 -> 0). */
export const BLINK_OPEN_MS = 170;
/** Whole blink curve in ms (`BLINK_CLOSE_MS + BLINK_HOLD_MS + BLINK_OPEN_MS`). */
export const BLINK_DURATION_MS = BLINK_CLOSE_MS + BLINK_HOLD_MS + BLINK_OPEN_MS;

/** First blink delay bounds after start/mount, in ms. */
export const BLINK_FIRST_MIN_MS = 1500;
export const BLINK_FIRST_MAX_MS = 4000;
/** Regular interval bounds between blinks, in ms. */
export const BLINK_INTERVAL_MIN_MS = 2500;
export const BLINK_INTERVAL_MAX_MS = 6000;
/** Probability that a blink is followed by a second one. */
export const BLINK_DOUBLE_PROBABILITY = 0.12;
/** Delay bounds of a double blink's second blink, in ms after the first. */
export const BLINK_DOUBLE_GAP_MIN_MS = 280;
export const BLINK_DOUBLE_GAP_MAX_MS = 420;

/** Options for `BlinkScheduler`. */
export interface BlinkSchedulerOptions {
  /** Uniform random source in `[0, 1]` (default `Math.random`). */
  random?: () => number;
  /** Initial switch state (default `true`). */
  enabled?: boolean;
  /**
   * Optional regular blink interval bounds in ms (`[min, max]`, 0.11.0);
   * when set they also bound the first blink delay. Omitted: the shared
   * defaults (first 1.5-4 s, after a blink 2.5-6 s).
   */
  intervalMs?: readonly [number, number];
  /**
   * Optional whole blink curve duration in ms (0.11.0). The three phases keep
   * the shared 80:70:170 proportions. Omitted: `BLINK_DURATION_MS` (320 ms).
   */
  durationMs?: number;
  /**
   * Optional double-blink probability (0.15.0), in 0..1. Omitted: the shared
   * 0.12. The VRM rig sets it per state (0.2 while speaking).
   */
  doubleProbability?: number;
}

/** Per-step state facts for the stage/adapters. */
export interface BlinkUpdateOptions {
  /** Paused stage: nothing advances and nothing fires. */
  paused?: boolean;
  /** Hidden stage/view: nothing advances and nothing fires. */
  hidden?: boolean;
}

/** What one `update()` step produced. */
export interface BlinkUpdate {
  /** Blink weight at the end of the step: 0 open, 1 closed. */
  weight: number;
  /** True on the step a blink starts (fire the Rive trigger). */
  trigger: boolean;
  /** Scheduler time (ms) the started blink was scheduled for, else `null`. */
  triggerAt: number | null;
}

/** Options for `BlinkScheduler.setEnabled` (0.12.2). */
export interface BlinkEnableOptions {
  /**
   * When re-enabling, schedule a fresh first delay (the 1.5 to 4 s first-delay
   * bounds, or the manifest interval bounds) as after a start, instead of a
   * regular interval.
   */
  freshFirstDelay?: boolean;
}

/** The blink scheduler: timing, double blinks, weight curve and the switch. */
export class BlinkScheduler {
  private readonly random: () => number;
  private enabled: boolean;

  private readonly firstMinMs: number;
  private readonly firstMaxMs: number;
  private intervalMinMs: number;
  private intervalMaxMs: number;
  private doubleProbability: number;
  private readonly durationMs: number;
  private readonly closeMs: number;
  private readonly holdMs: number;
  private readonly openMs: number;

  /** Scheduler time in ms (advanced only by `update` while active). */
  private nowMs = 0;
  /** Next scheduled blink start (ms), or null while disabled. */
  private nextBlinkAtMs: number | null = null;
  /** Start of the blink currently being rendered, or null. */
  private activeStartMs: number | null = null;
  /** The next scheduled blink is the second blink of a double blink. */
  private secondOfDouble = false;

  constructor(options: BlinkSchedulerOptions = {}) {
    this.random =
      typeof options.random === "function" ? options.random : () => Math.random();
    this.enabled = options.enabled !== false;

    const interval = options.intervalMs;
    const hasInterval =
      Array.isArray(interval) &&
      interval.length >= 2 &&
      typeof interval[0] === "number" &&
      typeof interval[1] === "number" &&
      Number.isFinite(interval[0]) &&
      Number.isFinite(interval[1]) &&
      interval[0] >= 0 &&
      interval[1] >= interval[0];
    this.intervalMinMs = hasInterval ? interval[0] : BLINK_INTERVAL_MIN_MS;
    this.intervalMaxMs = hasInterval ? interval[1] : BLINK_INTERVAL_MAX_MS;
    this.firstMinMs = hasInterval ? interval[0] : BLINK_FIRST_MIN_MS;
    this.firstMaxMs = hasInterval ? interval[1] : BLINK_FIRST_MAX_MS;
    const doubleProbability = options.doubleProbability;
    this.doubleProbability =
      typeof doubleProbability === "number" &&
      Number.isFinite(doubleProbability)
        ? Math.min(1, Math.max(0, doubleProbability))
        : BLINK_DOUBLE_PROBABILITY;

    const duration =
      typeof options.durationMs === "number" &&
      Number.isFinite(options.durationMs) &&
      options.durationMs > 0
        ? options.durationMs
        : BLINK_DURATION_MS;
    this.durationMs = duration;
    if (duration === BLINK_DURATION_MS) {
      this.closeMs = BLINK_CLOSE_MS;
      this.holdMs = BLINK_HOLD_MS;
      this.openMs = BLINK_OPEN_MS;
    } else {
      const scale = duration / BLINK_DURATION_MS;
      this.closeMs = BLINK_CLOSE_MS * scale;
      this.holdMs = BLINK_HOLD_MS * scale;
      this.openMs = Math.max(0, duration - this.closeMs - this.holdMs);
    }

    if (this.enabled) this.nextBlinkAtMs = this.sampleFirstDelay();
  }

  /**
   * Advance by `dtMs`. Returns the blink weight at the end of the step and
   * whether a blink starts in this step. While disabled, paused or hidden no
   * time advances and nothing fires.
   */
  update(dtMs: number, options: BlinkUpdateOptions = {}): BlinkUpdate {
    if (!this.enabled || options.paused === true || options.hidden === true) {
      return { weight: 0, trigger: false, triggerAt: null };
    }
    const dt = typeof dtMs === "number" && Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
    this.nowMs += dt;

    let trigger = false;
    let triggerAt: number | null = null;
    if (this.nextBlinkAtMs !== null && this.nowMs >= this.nextBlinkAtMs) {
      let startAt = this.nextBlinkAtMs;
      if (this.nowMs - startAt > this.intervalMaxMs) {
        // A long gap (e.g. a hidden period without a flag): do not replay the
        // missed blinks; start one blink now.
        startAt = this.nowMs;
      }
      this.activeStartMs = startAt;
      trigger = true;
      triggerAt = startAt;

      if (this.secondOfDouble) {
        this.secondOfDouble = false;
        this.nextBlinkAtMs = startAt + this.sampleInterval();
      } else if (this.random01() < this.doubleProbability) {
        this.secondOfDouble = true;
        this.nextBlinkAtMs = startAt + this.sampleDoubleGap();
      } else {
        this.nextBlinkAtMs = startAt + this.sampleInterval();
      }
    }

    return { weight: this.weightAt(this.nowMs), trigger, triggerAt };
  }

  /** Turn the scheduler on or off. Disabling stops it at once (no blink). */
  setEnabled(enabled: boolean, options: BlinkEnableOptions = {}): void {
    const next = enabled === true;
    if (next === this.enabled) return;
    this.enabled = next;
    this.activeStartMs = null;
    this.secondOfDouble = false;
    if (next) {
      // A fresh first delay resumes as after a start (0.12.2); the default
      // keeps the existing regular-interval reschedule.
      this.nextBlinkAtMs =
        this.nowMs +
        (options.freshFirstDelay === true ? this.sampleFirstDelay() : this.sampleInterval());
    } else {
      this.nextBlinkAtMs = null;
    }
  }

  /**
   * Change the regular interval bounds and double-blink probability (0.15.0).
   * A state change reschedules the next regular blink from now; a pending
   * second blink of a double blink keeps its short gap. Returns whether the
   * schedule changed.
   */
  setSchedule(
    minMs: number,
    maxMs: number,
    doubleProbability?: number,
  ): boolean {
    const valid =
      typeof minMs === "number" &&
      typeof maxMs === "number" &&
      Number.isFinite(minMs) &&
      Number.isFinite(maxMs) &&
      minMs >= 0 &&
      maxMs >= minMs;
    if (!valid) return false;
    const probability =
      typeof doubleProbability === "number" && Number.isFinite(doubleProbability)
        ? Math.min(1, Math.max(0, doubleProbability))
        : this.doubleProbability;
    if (
      this.intervalMinMs === minMs &&
      this.intervalMaxMs === maxMs &&
      this.doubleProbability === probability
    ) {
      return false;
    }
    this.intervalMinMs = minMs;
    this.intervalMaxMs = maxMs;
    this.doubleProbability = probability;
    if (this.enabled && !this.secondOfDouble) {
      this.nextBlinkAtMs = this.nowMs + this.sampleInterval();
    }
    return true;
  }

  /** Current regular interval bounds in ms (for diagnostics/tests). */
  getIntervalMs(): [number, number] {
    return [this.intervalMinMs, this.intervalMaxMs];
  }

  /** Is the scheduler enabled? */
  isEnabled(): boolean {
    return this.enabled;
  }

  /** Scheduler time in ms (for diagnostics/tests). */
  getTimeMs(): number {
    return this.nowMs;
  }

  /** Weight at the current scheduler time (0 when no blink is running). */
  getWeight(): number {
    return this.weightAt(this.nowMs);
  }

  private weightAt(timeMs: number): number {
    if (this.activeStartMs === null) return 0;
    const elapsed = timeMs - this.activeStartMs;
    if (elapsed >= this.durationMs) {
      this.activeStartMs = null;
      return 0;
    }
    if (elapsed < 0) return 0;
    if (this.closeMs > 0 && elapsed < this.closeMs) return elapsed / this.closeMs;
    if (elapsed < this.closeMs + this.holdMs) return 1;
    const open = elapsed - (this.closeMs + this.holdMs);
    return Math.max(0, 1 - open / this.openMs);
  }

  private random01(): number {
    let sample = 0;
    try {
      sample = this.random();
    } catch {
      sample = 0;
    }
    if (typeof sample !== "number" || !Number.isFinite(sample)) sample = 0;
    if (sample < 0) return 0;
    if (sample > 1) return 1;
    return sample;
  }

  private sampleFirstDelay(): number {
    return this.firstMinMs + this.random01() * (this.firstMaxMs - this.firstMinMs);
  }

  private sampleInterval(): number {
    return this.intervalMinMs + this.random01() * (this.intervalMaxMs - this.intervalMinMs);
  }

  private sampleDoubleGap(): number {
    return (
      BLINK_DOUBLE_GAP_MIN_MS +
      this.random01() * (BLINK_DOUBLE_GAP_MAX_MS - BLINK_DOUBLE_GAP_MIN_MS)
    );
  }
}
