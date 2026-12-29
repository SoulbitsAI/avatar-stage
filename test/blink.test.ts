import { describe, expect, it } from "vitest";

import {
  BLINK_CLOSE_MS,
  BLINK_DOUBLE_GAP_MAX_MS,
  BLINK_DOUBLE_GAP_MIN_MS,
  BLINK_DOUBLE_PROBABILITY,
  BLINK_DURATION_MS,
  BLINK_FIRST_MAX_MS,
  BLINK_FIRST_MIN_MS,
  BLINK_HOLD_MS,
  BLINK_INTERVAL_MAX_MS,
  BLINK_INTERVAL_MIN_MS,
  BLINK_OPEN_MS,
  BlinkScheduler,
} from "../src/blink.js";

/** Deterministic LCG uniform in [0, 1). */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function sequence(values: number[], fallback = 0.5): () => number {
  let index = 0;
  return () => (index < values.length ? values[index++]! : fallback);
}

describe("blink scheduler constants", () => {
  it("pins the shared durations and bounds", () => {
    expect(BLINK_CLOSE_MS).toBe(80);
    expect(BLINK_HOLD_MS).toBe(70);
    expect(BLINK_OPEN_MS).toBe(170);
    expect(BLINK_DURATION_MS).toBe(320);
    expect(BLINK_FIRST_MIN_MS).toBe(1500);
    expect(BLINK_FIRST_MAX_MS).toBe(4000);
    expect(BLINK_INTERVAL_MIN_MS).toBe(2500);
    expect(BLINK_INTERVAL_MAX_MS).toBe(6000);
    expect(BLINK_DOUBLE_PROBABILITY).toBe(0.12);
    expect(BLINK_DOUBLE_GAP_MIN_MS).toBe(280);
    expect(BLINK_DOUBLE_GAP_MAX_MS).toBe(420);
  });
});

describe("BlinkScheduler timing", () => {
  it("honours the first-delay and regular-interval bounds", () => {
    const collect = (random: () => number, toneMs: number) => {
      const scheduler = new BlinkScheduler({ random });
      const times: number[] = [];
      for (let t = 0; t < toneMs; t += 10) {
        const update = scheduler.update(10);
        if (update.trigger && update.triggerAt !== null) times.push(update.triggerAt);
      }
      return times;
    };
    const starts = collect(lcg(42), 30 * 60 * 1000);
    expect(starts.length).toBeGreaterThan(100);
    expect(starts[0]).toBeGreaterThanOrEqual(BLINK_FIRST_MIN_MS);
    expect(starts[0]).toBeLessThanOrEqual(BLINK_FIRST_MAX_MS);
    for (let index = 1; index < starts.length; index += 1) {
      const gap = starts[index]! - starts[index - 1]!;
      const isDouble = gap >= BLINK_DOUBLE_GAP_MIN_MS && gap <= BLINK_DOUBLE_GAP_MAX_MS;
      const isRegular = gap >= BLINK_INTERVAL_MIN_MS && gap <= BLINK_INTERVAL_MAX_MS;
      expect(isDouble || isRegular, `gap ${gap} ms at blink ${index}`).toBe(true);
    }
  });

  it("clamps the endpoints of each random draw", () => {
    const low = new BlinkScheduler({ random: () => -5 });
    expect(low.update(1499).trigger).toBe(false);
    const firstLow = low.update(1);
    expect(firstLow.trigger).toBe(true);
    expect(firstLow.triggerAt).toBe(BLINK_FIRST_MIN_MS);

    const high = new BlinkScheduler({ random: () => 5 });
    expect(high.update(3999).trigger).toBe(false);
    const firstHigh = high.update(1);
    expect(firstHigh.trigger).toBe(true);
    expect(firstHigh.triggerAt).toBe(BLINK_FIRST_MAX_MS);
  });

  it("rolls a double blink at the decided rate and gap", () => {
    const scheduler = new BlinkScheduler({ random: lcg(7) });
    const starts: number[] = [];
    for (let t = 0; t < 30 * 60 * 1000; t += 10) {
      const update = scheduler.update(10);
      if (update.trigger && update.triggerAt !== null) starts.push(update.triggerAt);
    }
    let doubles = 0;
    for (let index = 1; index < starts.length; index += 1) {
      const gap = starts[index]! - starts[index - 1]!;
      if (gap >= BLINK_DOUBLE_GAP_MIN_MS && gap <= BLINK_DOUBLE_GAP_MAX_MS) doubles += 1;
    }
    const primaries = starts.length - doubles;
    expect(primaries).toBeGreaterThan(100);
    const rate = doubles / primaries;
    expect(rate).toBeGreaterThan(0.07);
    expect(rate).toBeLessThan(0.18);
  });

  it("fires the double blink 280 to 420 ms after the first", () => {
    const starts: number[] = [];
    const scheduler = new BlinkScheduler({ random: () => 0 });
    for (let t = 0; t < 5000; t += 10) {
      const update = scheduler.update(10);
      if (update.trigger && update.triggerAt !== null) starts.push(update.triggerAt);
    }
    // random 0: first delay 1500, double gap 280, interval 2500, double gap 280...
    expect(starts[0]).toBe(1500);
    expect(starts[1]! - starts[0]!).toBe(280);
    expect(starts[2]! - starts[1]!).toBe(2500);
    expect(starts[3]! - starts[2]!).toBe(280);
  });

  it("never doubles with a random draw at or above the probability", () => {
    const starts: number[] = [];
    const scheduler = new BlinkScheduler({ random: () => 1 });
    for (let t = 0; t < 20000; t += 10) {
      const update = scheduler.update(10);
      if (update.trigger && update.triggerAt !== null) starts.push(update.triggerAt);
    }
    expect(starts[0]).toBe(4000);
    for (let index = 1; index < starts.length; index += 1) {
      expect(starts[index]! - starts[index - 1]!).toBe(6000);
    }
  });

  it("falls back to 1500 ms when the random source throws", () => {
    const scheduler = new BlinkScheduler({
      random: () => {
        throw new Error("nope");
      },
    });
    expect(scheduler.update(1499).trigger).toBe(false);
    expect(scheduler.update(1).triggerAt).toBe(1500);
  });

  it("takes custom interval bounds and a custom duration", () => {
    let call = 0;
    const scheduler = new BlinkScheduler({
      random: () => (call++ === 0 ? 0.5 : 1),
      intervalMs: [2000, 4000],
      durationMs: 160,
    });
    expect(scheduler.update(2999).trigger).toBe(false);
    // First delay uses the custom bounds: 2000 + 0.5 * 2000 = 3000 ms.
    expect(scheduler.update(1)).toMatchObject({ trigger: true, triggerAt: 3000 });
    // Duration 160 scales 80:70:170 to 40:35:85.
    expect(scheduler.update(20).weight).toBeCloseTo(0.5, 9);
    expect(scheduler.update(20).weight).toBe(1);
    expect(scheduler.update(35).weight).toBe(1);
    expect(scheduler.update(42.5).weight).toBeCloseTo(0.5, 9);
    expect(scheduler.update(42.5).weight).toBe(0);
    // random 1: regular interval uses the custom max (4000).
    let nextTrigger: number | null = null;
    for (let t = 0; t < 4100; t += 10) {
      const step = scheduler.update(10);
      if (step.trigger) nextTrigger = step.triggerAt;
    }
    expect(nextTrigger).toBe(7000);
  });
});

describe("BlinkScheduler weight curve", () => {
  it("closes 80 ms, holds 70 ms and opens 170 ms", () => {
    const scheduler = new BlinkScheduler({
      random: sequence([0, 1, 0.5]),
    });
    expect(scheduler.update(1500)).toEqual({ weight: 0, trigger: true, triggerAt: 1500 });
    expect(scheduler.update(40).weight).toBeCloseTo(0.5, 9);
    expect(scheduler.update(40).weight).toBe(1); // 80 ms: closed
    expect(scheduler.update(70).weight).toBe(1); // 150 ms: hold done
    expect(scheduler.update(85).weight).toBeCloseTo(0.5, 9); // 235 ms: half open
    expect(scheduler.update(85).weight).toBe(0); // 320 ms: open
    expect(scheduler.update(0).weight).toBe(0);
  });
});

describe("BlinkScheduler paused, hidden and switch", () => {
  it("advances nothing and fires nothing while paused or hidden", () => {
    const scheduler = new BlinkScheduler({ random: () => 0 });
    scheduler.update(1000);
    for (let step = 0; step < 50; step += 1) {
      expect(scheduler.update(100, { paused: true })).toEqual({
        weight: 0,
        trigger: false,
        triggerAt: null,
      });
      expect(scheduler.update(100, { hidden: true })).toEqual({
        weight: 0,
        trigger: false,
        triggerAt: null,
      });
    }
    expect(scheduler.getTimeMs()).toBe(1000);
    for (let step = 0; step < 49; step += 1) {
      expect(scheduler.update(10).trigger).toBe(false);
    }
    const started = scheduler.update(10);
    expect(started.trigger).toBe(true);
    expect(started.triggerAt).toBe(1500);
  });

  it("stops at once when disabled and reschedules when enabled", () => {
    const scheduler = new BlinkScheduler({
      random: sequence([0, 1, 1]),
    });
    scheduler.update(1000);
    scheduler.setEnabled(false);
    expect(scheduler.isEnabled()).toBe(false);
    for (let step = 0; step < 100; step += 1) {
      expect(scheduler.update(100)).toEqual({ weight: 0, trigger: false, triggerAt: null });
    }
    expect(scheduler.getTimeMs()).toBe(1000);

    scheduler.setEnabled(true);
    expect(scheduler.isEnabled()).toBe(true);
    // Re-enabling schedules a regular interval (random 1 -> 6000 ms).
    for (let step = 0; step < 599; step += 1) {
      expect(scheduler.update(10).trigger).toBe(false);
    }
    const started = scheduler.update(10);
    expect(started.trigger).toBe(true);
    expect(started.triggerAt).toBe(7000);
  });

  it("can re-enable with a fresh first delay instead of a regular interval (0.12.2)", () => {
    // random 0.5: first delay 1500 + 0.5*2500 = 2750; regular 2500 + 0.5*3500 = 4250.
    const scheduler = new BlinkScheduler({ random: () => 0.5 });
    scheduler.update(1000);
    scheduler.setEnabled(false);
    scheduler.setEnabled(true, { freshFirstDelay: true });
    scheduler.update(2_749);
    expect(scheduler.getWeight()).toBe(0);
    const started = scheduler.update(1);
    expect(started.trigger).toBe(true);
    expect(started.triggerAt).toBe(3_750);
  });

  it("clears an in-flight blink when disabled", () => {
    const scheduler = new BlinkScheduler({ random: sequence([0, 1, 0.5]) });
    scheduler.update(1500);
    expect(scheduler.update(40).weight).toBeGreaterThan(0);
    scheduler.setEnabled(false);
    expect(scheduler.getWeight()).toBe(0);
    expect(scheduler.update(0).weight).toBe(0);
  });
});
