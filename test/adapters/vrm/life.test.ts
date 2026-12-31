/**
 * The pure VRM life layer (0.15.0, 7-4e): breathing, seeded noise
 * micro-movements, drift and accents, state profiles, listening lean/tilt,
 * nods and the breath before speaking. Bounds, determinism, envelopes and
 * refractory times on a fake clock and seeded random sources.
 */

import { describe, expect, it } from "vitest";

import {
  LIFE_ACCENT,
  LIFE_BREATH_BEFORE_SPEAKING,
  LIFE_BREATH_EXHALE_FRACTION,
  LIFE_BREATH_INHALE_FRACTION,
  LIFE_BREATH_MAX_RATE,
  LIFE_BREATH_MIN_RATE,
  LIFE_DEEP_BREATH_FACTOR,
  LIFE_DRIFT,
  LIFE_LISTENING,
  LIFE_LISTENING_HOLD_SECONDS,
  LIFE_MICRO,
  LIFE_NOD,
  LIFE_PROFILES,
  LIFE_PROFILE_IN_SECONDS,
  LIFE_PROFILE_OUT_SECONDS,
  VRM_DEFAULT_MOTION_SEED,
  VrmLife,
  createSeededRandom,
  criticallyDampedStep,
  valueNoise1D,
  type LifeAxisAngles,
  type LifePose,
  type LifeStateInput,
  type VrmLifeOptions,
} from "../../../src/adapters/vrm/life.js";

const IDLE: LifeStateInput = { speaking: false, listening: false, thinking: false };
const LISTENING: LifeStateInput = { speaking: false, listening: true, thinking: false };
const THINKING: LifeStateInput = { speaking: false, listening: false, thinking: true };
const SPEAKING: LifeStateInput = { speaking: true, listening: false, thinking: false };

function makeLife(options: {
  seed?: number;
  spec?: VrmLifeOptions["spec"];
} = {}): VrmLife {
  return new VrmLife({
    random: createSeededRandom(options.seed ?? 1),
    spec: options.spec ?? null,
  });
}

function maxAbs(pose: LifePose): number {
  let max = 0;
  for (const angles of [
    ...Object.values(pose.continuous),
    ...Object.values(pose.events),
  ] as LifeAxisAngles[]) {
    max = Math.max(max, Math.abs(angles.yaw), Math.abs(angles.pitch), Math.abs(angles.roll));
  }
  return max;
}

describe("life constants (0.15.0)", () => {
  it("exports the profiles and numbers of the 7-4e document", () => {
    expect(LIFE_PROFILES).toEqual({ idle: 1, listening: 0.5, thinking: 0.6, speaking: 1.3 });
    expect(LIFE_PROFILE_IN_SECONDS).toBe(1.6);
    expect(LIFE_PROFILE_OUT_SECONDS).toBe(3);
    expect(LIFE_BREATH_MIN_RATE).toBe(12);
    expect(LIFE_BREATH_MAX_RATE).toBe(20);
    expect(LIFE_BREATH_INHALE_FRACTION).toBe(0.4);
    expect(LIFE_BREATH_EXHALE_FRACTION).toBe(0.6);
    expect(LIFE_DEEP_BREATH_FACTOR).toBe(1.5);
    expect(LIFE_MICRO.headSlow).toMatchObject({ yaw: 1.5, pitch: 1, roll: 0.8 });
    expect(LIFE_MICRO.headFast.amplitude).toBe(0.6);
    expect(LIFE_MICRO.neck.amplitude).toBe(0.6);
    expect(LIFE_MICRO.upperChest.amplitude).toBe(0.5);
    expect(LIFE_MICRO.hips).toMatchObject({ roll: 0.8, yaw: 1.2 });
    expect(LIFE_DRIFT).toMatchObject({ minDegrees: 1, maxDegrees: 2.6, stiffness: 6 });
    expect(LIFE_ACCENT).toMatchObject({ minDegrees: 0.5, maxDegrees: 1.5, stiffness: 15 });
    expect(LIFE_LISTENING).toEqual({ spineLeanDegrees: 2, headTiltDegrees: 3 });
    expect(LIFE_LISTENING_HOLD_SECONDS).toBe(2);
    expect(LIFE_NOD).toMatchObject({
      chance: 1 / 3,
      minGapSeconds: 8,
      doubleChance: 0.2,
      degrees: 4,
      durationSeconds: 0.6,
      minListenSeconds: 1.5,
    });
    expect(LIFE_BREATH_BEFORE_SPEAKING).toMatchObject({
      chance: 1 / 3,
      minGapSeconds: 20,
      degrees: 1.5,
      attackSeconds: 0.35,
      releaseSeconds: 1.2,
    });
    expect(VRM_DEFAULT_MOTION_SEED).toBe(0x5eed15a7);
  });

  it("exposes the pure helpers: seeded random, value noise and critically damped step", () => {
    const a = createSeededRandom(123);
    const b = createSeededRandom(123);
    for (let i = 0; i < 10; i += 1) {
      const value = a();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
      expect(b()).toBe(value);
    }
    expect(createSeededRandom(124)()).not.toBe(createSeededRandom(123)());
    for (const t of [0, 0.5, 1.3, 10, 100.25]) {
      expect(valueNoise1D(7, t, 4)).toBe(valueNoise1D(7, t, 4));
      expect(Math.abs(valueNoise1D(7, t, 4))).toBeLessThanOrEqual(1);
      expect(Math.abs(valueNoise1D(7, t, 0))).toBeLessThanOrEqual(1);
      expect(Math.abs(valueNoise1D(7, t, -2))).toBeLessThanOrEqual(1);
    }
    const zeroStep = criticallyDampedStep(1, 2, 3, 0, 6);
    expect(zeroStep).toEqual({ x: 1, v: 2 });
    const step = criticallyDampedStep(0, 0, 1, 0.1, 6);
    expect(step.x).toBeGreaterThan(0);
    expect(step.x).toBeLessThan(1);
    expect(step.v).toBeGreaterThan(0);
  });
});

describe("VrmLife — bounds and determinism (0.15.0)", () => {
  it("keeps every channel within its limit across a representative state schedule", () => {
    const life = makeLife({ seed: 23 });
    const schedule: Array<[number, LifeStateInput]> = [
      [20, IDLE],
      [15, LISTENING],
      [10, THINKING],
      [15, SPEAKING],
      [10, IDLE],
      [15, LISTENING],
      [10, SPEAKING],
      [25, IDLE],
    ];
    let maxHeadYaw = 0;
    let maxHeadPitch = 0;
    let maxHeadRoll = 0;
    let maxNeck = 0;
    let maxChestPitch = 0;
    let maxShoulder = 0;
    let maxSpinePitch = 0;
    let maxHipsYaw = 0;
    let maxHipsRoll = 0;
    let maxUpperArm = 0;
    let maxLowerArm = 0;
    let minNod = 0;
    let maxInhale = 0;
    const dtMs = 50;
    for (const [seconds, state] of schedule) {
      const steps = Math.round((seconds * 1000) / dtMs);
      for (let i = 0; i < steps; i += 1) {
        const pose = life.update(dtMs, state);
        const c = pose.continuous;
        maxHeadYaw = Math.max(maxHeadYaw, Math.abs(c.head!.yaw));
        maxHeadPitch = Math.max(maxHeadPitch, Math.abs(c.head!.pitch));
        maxHeadRoll = Math.max(maxHeadRoll, Math.abs(c.head!.roll));
        maxNeck = Math.max(
          maxNeck,
          Math.abs(c.neck!.yaw),
          Math.abs(c.neck!.pitch),
          Math.abs(c.neck!.roll),
        );
        maxChestPitch = Math.max(maxChestPitch, Math.abs(c.upperChest!.pitch));
        maxShoulder = Math.max(
          maxShoulder,
          Math.abs(c.leftShoulder!.roll),
          Math.abs(c.rightShoulder!.roll),
        );
        maxSpinePitch = Math.max(maxSpinePitch, Math.abs(c.spine!.pitch));
        maxHipsYaw = Math.max(maxHipsYaw, Math.abs(c.hips!.yaw));
        maxHipsRoll = Math.max(maxHipsRoll, Math.abs(c.hips!.roll));
        maxUpperArm = Math.max(
          maxUpperArm,
          Math.abs(c.leftUpperArm!.roll),
          Math.abs(c.rightUpperArm!.roll),
        );
        maxLowerArm = Math.max(
          maxLowerArm,
          Math.abs(c.leftLowerArm!.yaw),
          Math.abs(c.rightLowerArm!.yaw),
        );
        minNod = Math.min(minNod, pose.events.head!.pitch);
        maxInhale = Math.max(maxInhale, pose.events.upperChest!.pitch);
        expect(pose.profile).toBeGreaterThanOrEqual(0.49);
        expect(pose.profile).toBeLessThanOrEqual(1.31);
        expect(maxAbs(pose)).toBeLessThan(8);
      }
    }
    expect(maxHeadYaw).toBeGreaterThan(0.5);
    expect(maxHeadYaw).toBeLessThanOrEqual(7);
    expect(maxHeadPitch).toBeLessThanOrEqual(7.5);
    expect(maxHeadRoll).toBeLessThanOrEqual(5.2);
    expect(maxHeadRoll).toBeGreaterThan(2.5); // the listening tilt was reached
    expect(maxNeck).toBeLessThanOrEqual(1);
    expect(maxChestPitch).toBeLessThanOrEqual(2.9);
    expect(maxShoulder).toBeLessThanOrEqual(1.5);
    expect(maxSpinePitch).toBeLessThanOrEqual(2.001);
    expect(maxSpinePitch).toBeGreaterThan(1.9);
    expect(maxHipsYaw).toBeLessThanOrEqual(1.8);
    expect(maxHipsRoll).toBeLessThanOrEqual(1.4);
    expect(maxUpperArm).toBeLessThanOrEqual(1.5);
    expect(maxLowerArm).toBeLessThanOrEqual(1.6);
    expect(minNod).toBeGreaterThanOrEqual(-4.001);
    expect(minNod).toBeLessThanOrEqual(0.001);
    expect(maxInhale).toBeGreaterThanOrEqual(-0.001);
    expect(maxInhale).toBeLessThanOrEqual(1.501);
  });

  it("is deterministic for the same seed and differs for another seed", () => {
    const run = (seed: number): string[] => {
      const life = makeLife({ seed });
      const states = [IDLE, LISTENING, SPEAKING, THINKING];
      const out: string[] = [];
      for (let i = 0; i < 200; i += 1) {
        const pose = life.update(50, states[Math.floor(i / 50)]!);
        out.push(JSON.stringify(pose));
      }
      return out;
    };
    const a = run(77);
    const b = run(77);
    const c = run(78);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("functions without a spec and with the fixed default seed", () => {
    const life = new VrmLife();
    const pose = life.update(100, IDLE);
    expect(pose.state).toBe("idle");
    expect(pose.profile).toBe(1);
    expect(life.getTime()).toBeCloseTo(0.1, 9);
    expect(life.getProfile()).toBe(1);
  });
});

describe("VrmLife — breathing (0.15.0)", () => {
  it("breathes 12–20 times a minute with a shorter inhale than exhale and a wandering depth", () => {
    const life = makeLife({
      seed: 5,
      spec: {
        idle: null,
        breath: { enabled: true, rate: [12, 20], depth: 1 },
        micro: 0,
        listeningNod: { enabled: false, chance: null, minGap: null, double: null },
        breathBeforeSpeaking: { enabled: false, chance: null, minGap: null },
        blink: null,
      },
    });
    const step = 0.01;
    const values: number[] = [];
    for (let i = 0; i < 1500; i += 1) {
      values.push(life.update(step * 1000, IDLE).continuous.upperChest!.pitch);
    }
    const globalMax = Math.max(...values);
    expect(globalMax).toBeGreaterThan(0.55);
    expect(globalMax).toBeLessThanOrEqual(1.2001);

    const peaks: number[] = [];
    const troughs: number[] = [];
    for (let i = 1; i < values.length - 1; i += 1) {
      const v = values[i]!;
      if (v > values[i - 1]! && v >= values[i + 1]! && v > 0.5 * globalMax) {
        peaks.push(i * step);
      }
      if (v < values[i - 1]! && v <= values[i + 1]! && v < 0.1 * globalMax) {
        troughs.push(i * step);
      }
    }
    expect(peaks.length).toBeGreaterThanOrEqual(2);
    expect(troughs.length).toBeGreaterThanOrEqual(2);

    const periods: number[] = [];
    for (let i = 1; i < peaks.length; i += 1) {
      periods.push(peaks[i]! - peaks[i - 1]!);
    }
    const meanPeriod = periods.reduce((sum, value) => sum + value, 0) / periods.length;
    const rate = 60 / meanPeriod;
    expect(rate).toBeGreaterThanOrEqual(11.5);
    expect(rate).toBeLessThanOrEqual(20.5);

    // Each peak's rise from its preceding trough is shorter than the fall to the next.
    let ratios = 0;
    let count = 0;
    for (let i = 1; i < peaks.length - 1; i += 1) {
      const peak = peaks[i]!;
      const prevTrough = [...troughs].reverse().find((t) => t < peak);
      const nextTrough = troughs.find((t) => t > peak);
      if (prevTrough === undefined || nextTrough === undefined) continue;
      const inhale = peak - prevTrough;
      const exhale = nextTrough - peak;
      expect(inhale).toBeLessThan(exhale);
      expect(inhale / (inhale + exhale)).toBeGreaterThan(0.3);
      expect(inhale / (inhale + exhale)).toBeLessThan(0.5);
      ratios += inhale / exhale;
      count += 1;
    }
    expect(count).toBeGreaterThanOrEqual(1);
    expect(ratios / count).toBeGreaterThan(0.5); // two fifths in, three fifths out
    expect(ratios / count).toBeLessThan(0.85);
  });

  it("can be disabled by the block", () => {
    const life = makeLife({
      seed: 5,
      spec: {
        idle: null,
        breath: { enabled: false, rate: null, depth: null },
        micro: 0,
        listeningNod: { enabled: false, chance: null, minGap: null, double: null },
        breathBeforeSpeaking: { enabled: false, chance: null, minGap: null },
        blink: null,
      },
    });
    for (let i = 0; i < 200; i += 1) {
      const pose = life.update(50, IDLE);
      expect(pose.continuous.upperChest!.pitch).toBeCloseTo(0, 9);
      expect(pose.continuous.leftShoulder!.roll).toBeCloseTo(0, 9);
    }
  });
});

describe("VrmLife — state profiles, lean and tilt (0.15.0)", () => {
  it("blends the profile in over 1.6 s and out over 3 s (idle 1, listening 0.5, thinking 0.6, speaking 1.3)", () => {
    const life = makeLife({ seed: 2, spec: null });
    // Idle -> listening: 0.5 over 1.6 s.
    let pose = life.update(800, LISTENING);
    expect(pose.profile).toBeCloseTo(0.75, 6);
    expect(pose.state).toBe("listening");
    pose = life.update(800, LISTENING);
    expect(pose.profile).toBeCloseTo(0.5, 6);
    // Listening -> idle: held for 2 s, then blended out over 3 s.
    pose = life.update(2000, IDLE);
    expect(pose.state).toBe("listening");
    expect(pose.profile).toBeCloseTo(0.5, 6);
    pose = life.update(1000, IDLE);
    expect(pose.state).toBe("idle");
    expect(pose.profile).toBeCloseTo(0.5 + 0.5 / 3, 6);
    pose = life.update(2000, IDLE);
    expect(pose.profile).toBeCloseTo(1, 6);

    // Idle -> thinking: 0.6 over 1.6 s.
    let thinking = makeLife({ seed: 2 });
    expect(thinking.update(800, THINKING).profile).toBeCloseTo(0.8, 6);
    expect(thinking.update(800, THINKING).profile).toBeCloseTo(0.6, 6);

    // Idle -> speaking: 1.3 in 1.6 s, back out over 3 s.
    let speaking = makeLife({ seed: 2 });
    expect(speaking.update(800, SPEAKING).profile).toBeCloseTo(1.15, 6);
    expect(speaking.update(800, SPEAKING).profile).toBeCloseTo(1.3, 6);
    expect(speaking.update(1500, IDLE).profile).toBeCloseTo(1.15, 6);
    expect(speaking.update(1500, IDLE).profile).toBeCloseTo(1, 6);

    // A non-profile state change does not disturb the profile.
    const steady = makeLife({ seed: 2 });
    steady.update(1600, LISTENING);
    const next = steady.update(1000, LISTENING);
    expect(next.profile).toBeCloseTo(0.5, 6);
  });

  it("leans the spine 2° and tilts the head 3° while listening, with micro off", () => {
    const noMicro = {
      idle: null,
      breath: { enabled: false, rate: null, depth: null },
      micro: 0,
      listeningNod: { enabled: false, chance: null, minGap: null, double: null },
      breathBeforeSpeaking: { enabled: false, chance: null, minGap: null },
      blink: null,
    };
    const life = makeLife({ seed: 3, spec: noMicro });
    let pose = life.update(800, LISTENING);
    // Halfway through the 1.6 s blend.
    expect(pose.continuous.spine!.pitch).toBeCloseTo(1, 6);
    expect(pose.continuous.head!.roll).toBeCloseTo(1.5, 6);
    pose = life.update(800, LISTENING);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
    expect(pose.continuous.head!.roll).toBeCloseTo(3, 6);
    expect(pose.continuous.neck!.roll).toBeCloseTo(0, 9);
    // Held for 2 s, then back out over 3 s.
    pose = life.update(2000, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
    expect(pose.continuous.head!.roll).toBeCloseTo(3, 6);
    pose = life.update(1500, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(1, 6);
    expect(pose.continuous.head!.roll).toBeCloseTo(1.5, 6);
    pose = life.update(1500, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(0, 6);
    expect(pose.continuous.head!.roll).toBeCloseTo(0, 6);
  });
});

describe("VrmLife — listening hold across short pauses (0.15.0 fix)", () => {
  const QUIET_SPEC = {
    idle: null,
    breath: { enabled: false, rate: null, depth: null },
    micro: 0,
    listeningNod: { enabled: false, chance: null, minGap: null, double: null },
    breathBeforeSpeaking: { enabled: false, chance: null, minGap: null },
    blink: null,
  };

  it("keeps the listening lean and profile at its plateau through 100 ms and 300 ms pauses", () => {
    const life = makeLife({ seed: 5, spec: QUIET_SPEC });
    let pose = life.update(2000, LISTENING);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
    expect(pose.profile).toBeCloseTo(0.5, 6);

    for (const pauseMs of [100, 300]) {
      for (let i = 0; i < 8; i += 1) {
        pose = life.update(pauseMs, IDLE);
        expect(pose.continuous.spine!.pitch, `pause ${pauseMs} ms`).toBeCloseTo(2, 6);
        expect(pose.continuous.head!.roll).toBeCloseTo(3, 6);
        expect(pose.profile).toBeCloseTo(0.5, 6);
        pose = life.update(100, LISTENING);
        expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
        expect(pose.profile).toBeCloseTo(0.5, 6);
      }
    }

    // A long pause: the 2 s hold keeps the plateau, then it fades over 3 s.
    pose = life.update(2000, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
    expect(pose.profile).toBeCloseTo(0.5, 6);
    pose = life.update(1500, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(1, 6);
    expect(pose.continuous.head!.roll).toBeCloseTo(1.5, 6);
    expect(pose.profile).toBeCloseTo(0.75, 6);
    pose = life.update(1500, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(0, 6);
    expect(pose.profile).toBeCloseTo(1, 6);
  });

  it("restarts the 2 s hold whenever listening rises", () => {
    const life = makeLife({ seed: 5, spec: QUIET_SPEC });
    life.update(2000, LISTENING);
    // First pause lasts 1.9 s (still held), then listening resumes briefly.
    let pose = life.update(1900, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
    pose = life.update(100, LISTENING);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
    // The second pause gets its own fresh 2 s hold.
    pose = life.update(1900, IDLE);
    expect(pose.continuous.spine!.pitch).toBeCloseTo(2, 6);
    pose = life.update(300, IDLE);
    expect(pose.continuous.spine!.pitch).toBeLessThan(1.99);
    expect(pose.continuous.spine!.pitch).toBeGreaterThan(1.5);
  });

  it("still requires a raw listening stretch of at least 1.5 s for a pause nod", () => {
    const life = makeLife({
      seed: 4,
      spec: {
        ...QUIET_SPEC,
        listeningNod: { enabled: true, chance: 1, minGap: 8, double: 0 },
      },
    });
    let minNod = 0;
    // Five short 1 s listening stretches separated by 100 ms pauses: the
    // listening pose is held, but no stretch reaches the nod minimum.
    for (let i = 0; i < 5; i += 1) {
      life.update(1000, LISTENING);
      for (let j = 0; j < 10; j += 1) {
        const pose = life.update(10, IDLE);
        minNod = Math.min(minNod, pose.events.head!.pitch);
      }
    }
    expect(minNod).toBe(0);
    // A 1.6 s stretch does nod on its pause.
    life.update(1600, LISTENING);
    let nod = 0;
    for (let j = 0; j < 60; j += 1) {
      const pose = life.update(10, IDLE);
      nod = Math.min(nod, pose.events.head!.pitch);
    }
    expect(nod).toBeLessThan(-1);
  });
});

describe("VrmLife — nods and the breath before speaking (0.15.0)", () => {
  function nodSpec(overrides: {
    chance?: number;
    minGap?: number;
    double?: number;
    enabled?: boolean;
  } = {}) {
    return {
      idle: null,
      breath: { enabled: false, rate: null, depth: null },
      micro: 0,
      listeningNod: {
        enabled: overrides.enabled ?? true,
        chance: overrides.chance ?? 1,
        minGap: overrides.minGap ?? 8,
        double: overrides.double ?? 0,
      },
      breathBeforeSpeaking: { enabled: false, chance: null, minGap: null },
      blink: null,
    };
  }

  /** Listen for `listenSeconds`, then sample the fall for `sampleSeconds` at 10 ms. */
  function listenThenFall(
    life: VrmLife,
    listenSeconds: number,
    sampleSeconds: number,
  ): Array<{ elapsed: number; pose: LifePose }> {
    life.update(listenSeconds * 1000, LISTENING);
    const out: Array<{ elapsed: number; pose: LifePose }> = [];
    const steps = Math.round((sampleSeconds * 1000) / 10);
    for (let i = 1; i <= steps; i += 1) {
      out.push({ elapsed: i * 0.01, pose: life.update(10, IDLE) });
    }
    return out;
  }

  it("nods 4° down and back over 0.6 s when listening falls after 1.5 s or more", () => {
    const life = makeLife({ seed: 4, spec: nodSpec() });
    const samples = listenThenFall(life, 2, 0.8);
    let minPitch = 0;
    let minAt = 0;
    for (const sample of samples) {
      const pitch = sample.pose.events.head!.pitch;
      expect(pitch).toBeGreaterThanOrEqual(-4.001);
      expect(pitch).toBeLessThanOrEqual(0.001);
      if (pitch < minPitch) {
        minPitch = pitch;
        minAt = sample.elapsed;
      }
    }
    expect(minPitch).toBeCloseTo(-4, 2);
    expect(minAt).toBeGreaterThan(0.25);
    expect(minAt).toBeLessThan(0.35);
    // Zero by 0.6 s.
    for (const sample of samples) {
      if (sample.elapsed >= 0.61) {
        expect(Math.abs(sample.pose.events.head!.pitch)).toBe(0);
      }
    }
  });

  it("ignores a short listen (< 1.5 s) and respects the 8 s refractory gap", () => {
    const short = makeLife({ seed: 4, spec: nodSpec() });
    short.update(1000, LISTENING);
    let anyNod = 0;
    for (let i = 0; i < 80; i += 1) {
      anyNod = Math.min(anyNod, short.update(10, IDLE).events.head!.pitch);
    }
    expect(anyNod).toBe(0);

    const life = makeLife({ seed: 4, spec: nodSpec() });
    // First nod at t = 2.0.
    life.update(2000, LISTENING);
    let firstNod = 0;
    for (let i = 0; i < 70; i += 1) {
      firstNod = Math.min(firstNod, life.update(10, IDLE).events.head!.pitch);
    }
    expect(firstNod).toBeLessThan(-3);
    // Second pause 3.9 s later: within the 8 s gap, no nod.
    life.update(3100, IDLE);
    life.update(2000, LISTENING);
    let blocked = 0;
    for (let i = 0; i < 70; i += 1) {
      blocked = Math.min(blocked, life.update(10, IDLE).events.head!.pitch);
    }
    expect(blocked).toBe(0);
    // Long enough later the nod returns.
    life.update(3100, IDLE);
    life.update(5000, LISTENING);
    let allowed = 0;
    for (let i = 0; i < 70; i += 1) {
      allowed = Math.min(allowed, life.update(10, IDLE).events.head!.pitch);
    }
    expect(allowed).toBeLessThan(-3);
  });

  it("doubles a nod in a fifth of the cases with a 0.15 s gap between them", () => {
    const life = makeLife({ seed: 6, spec: nodSpec({ double: 1 }) });
    const samples = listenThenFall(life, 2, 1.5);
    const regions: Array<{ start: number; end: number; min: number }> = [];
    let current: { start: number; end: number; min: number } | null = null;
    for (const sample of samples) {
      const pitch = sample.pose.events.head!.pitch;
      if (pitch < -0.001) {
        if (current === null) current = { start: sample.elapsed, end: sample.elapsed, min: pitch };
        else {
          current.end = sample.elapsed;
          current.min = Math.min(current.min, pitch);
        }
      } else if (current !== null) {
        regions.push(current);
        current = null;
      }
    }
    if (current !== null) regions.push(current);
    expect(regions).toHaveLength(2);
    expect(regions[0]!.min).toBeCloseTo(-4, 2);
    expect(regions[1]!.min).toBeCloseTo(-4, 2);
    expect(regions[0]!.start).toBeLessThan(0.2);
    expect(regions[0]!.end - regions[0]!.start).toBeLessThanOrEqual(0.6);
    expect(regions[1]!.start - regions[0]!.end).toBeGreaterThanOrEqual(0.1);
    expect(regions[1]!.start - regions[0]!.end).toBeLessThanOrEqual(0.25);
    expect(regions[1]!.end).toBeLessThanOrEqual(1.36);
    // The gap between the two nods returns to zero.
    expect(samples.some((s) => s.elapsed > 0.65 && s.elapsed < 0.74 && s.pose.events.head!.pitch === 0)).toBe(true);
  });

  it("never nods while she speaks", () => {
    const life = makeLife({ seed: 4, spec: nodSpec() });
    life.update(2000, LISTENING);
    // Listening falls while she is speaking: no nod.
    const speakingFall = life.update(10, { speaking: true, listening: false, thinking: false });
    expect(speakingFall.events.head!.pitch).toBe(0);
    // A nod already running stops when she starts speaking.
    const second = makeLife({ seed: 4, spec: nodSpec() });
    second.update(2000, LISTENING);
    for (let i = 0; i < 20; i += 1) second.update(10, IDLE); // 0.2 s into the nod
    const rose = second.update(10, SPEAKING);
    expect(rose.events.head!.pitch).toBe(0);
    for (let i = 0; i < 40; i += 1) {
      expect(second.update(10, SPEAKING).events.head!.pitch).toBe(0);
    }
  });

  it("nods near once a minute in a long unbroken listen", () => {
    const life = makeLife({ seed: 8, spec: nodSpec({ chance: 0, double: 0 }) });
    let firstNodAt: number | null = null;
    const dtMs = 50;
    let t = 0;
    for (let i = 0; i < 1600; i += 1) {
      t += dtMs / 1000;
      const pose = life.update(dtMs, LISTENING);
      if (pose.events.head!.pitch < -0.5 && firstNodAt === null) firstNodAt = t;
    }
    expect(firstNodAt).not.toBeNull();
    expect(firstNodAt!).toBeGreaterThanOrEqual(45);
    expect(firstNodAt!).toBeLessThanOrEqual(76);
  });

  it("respects the nod enabled flag", () => {
    const life = makeLife({ seed: 4, spec: nodSpec({ enabled: false }) });
    life.update(2000, LISTENING);
    let minPitch = 0;
    for (let i = 0; i < 70; i += 1) {
      minPitch = Math.min(minPitch, life.update(10, IDLE).events.head!.pitch);
    }
    expect(minPitch).toBe(0);
  });

  function inhaleSpec(overrides: { chance?: number; minGap?: number } = {}) {
    return {
      idle: null,
      breath: { enabled: false, rate: null, depth: null },
      micro: 0,
      listeningNod: { enabled: false, chance: null, minGap: null, double: null },
      breathBeforeSpeaking: {
        enabled: true,
        chance: overrides.chance ?? 1,
        minGap: overrides.minGap ?? 20,
      },
      blink: null,
    };
  }

  it("lifts the chest 1.5° over 0.35 s and releases over 1.2 s when speaking starts", () => {
    const life = makeLife({ seed: 9, spec: inhaleSpec() });
    life.update(10, IDLE);
    const rise = life.update(10, SPEAKING); // inhale starts at t = 0.01
    expect(rise.events.upperChest!.pitch).toBeGreaterThan(0);
    const samples: Array<{ elapsed: number; pitch: number }> = [
      { elapsed: 0.01, pitch: rise.events.upperChest!.pitch },
    ];
    for (let i = 2; i <= 170; i += 1) {
      const elapsed = i * 0.01;
      const pose = life.update(10, SPEAKING);
      samples.push({ elapsed, pitch: pose.events.upperChest!.pitch });
      expect(pose.events.upperChest!.pitch).toBeGreaterThanOrEqual(-1e-9);
      expect(pose.events.upperChest!.pitch).toBeLessThanOrEqual(1.501);
    }
    const peak = Math.max(...samples.map((s) => s.pitch));
    expect(peak).toBeCloseTo(1.5, 2);
    const peakSample = samples.find((s) => s.pitch === peak)!;
    expect(peakSample.elapsed).toBeGreaterThan(0.3);
    expect(peakSample.elapsed).toBeLessThan(0.37);
    // Held to 0.35 s then released: about half released at ~0.95 s.
    const midRelease = samples.find((s) => Math.abs(s.elapsed - 0.95) < 0.005)!;
    expect(midRelease.pitch).toBeGreaterThan(0.7);
    expect(midRelease.pitch).toBeLessThan(1.2);
    // Zero after 0.35 + 1.2 s.
    for (const sample of samples) {
      if (sample.elapsed >= 1.56) expect(sample.pitch).toBe(0);
    }
  });

  it("never takes a second breath within 20 s and can be disabled", () => {
    const life = makeLife({ seed: 9, spec: inhaleSpec() });
    life.update(10, IDLE);
    life.update(10, SPEAKING);
    // At least one inhale in the first start.
    let firstPeak = 0;
    for (let i = 0; i < 160; i += 1) {
      firstPeak = Math.max(firstPeak, life.update(10, SPEAKING).events.upperChest!.pitch);
    }
    expect(firstPeak).toBeGreaterThan(1.4);
    // Stop and restart 10 s later: blocked.
    life.update(10000, IDLE);
    life.update(10, SPEAKING);
    let secondPeak = 0;
    for (let i = 0; i < 160; i += 1) {
      secondPeak = Math.max(secondPeak, life.update(10, SPEAKING).events.upperChest!.pitch);
    }
    expect(secondPeak).toBe(0);
    // Restart past the 20 s gap: takes a breath again.
    life.update(11000, IDLE);
    life.update(10, SPEAKING);
    let thirdPeak = 0;
    for (let i = 0; i < 160; i += 1) {
      thirdPeak = Math.max(thirdPeak, life.update(10, SPEAKING).events.upperChest!.pitch);
    }
    expect(thirdPeak).toBeGreaterThan(1.4);

    const disabled = makeLife({
      seed: 9,
      spec: {
        idle: null,
        breath: { enabled: false, rate: null, depth: null },
        micro: 0,
        listeningNod: { enabled: false, chance: null, minGap: null, double: null },
        breathBeforeSpeaking: { enabled: false, chance: 1, minGap: 0 },
        blink: null,
      },
    });
    disabled.update(10, IDLE);
    disabled.update(10, SPEAKING);
    let peak = 0;
    for (let i = 0; i < 160; i += 1) {
      peak = Math.max(peak, disabled.update(10, SPEAKING).events.upperChest!.pitch);
    }
    expect(peak).toBe(0);
  });

  it("takes the breath before speaking in about a third of the starts", () => {
    let taken = 0;
    const total = 120;
    for (let seed = 1; seed <= total; seed += 1) {
      const life = makeLife({ seed, spec: inhaleSpec({ chance: 1 / 3 }) });
      life.update(10, IDLE);
      life.update(10, SPEAKING);
      const peak = life.update(350, SPEAKING).events.upperChest!.pitch;
      if (peak > 0.5) taken += 1;
    }
    expect(taken / total).toBeGreaterThan(0.18);
    expect(taken / total).toBeLessThan(0.48);
  });
});
