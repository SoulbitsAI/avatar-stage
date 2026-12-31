/**
 * The pure VRM gaze layer (0.15.0, 7-4e): targets, glance timings, saccades,
 * microsaccades, the expression's gaze word and the state patterns on a fake
 * clock and seeded random sources. No host APIs, no three.
 */

import { describe, expect, it } from "vitest";

import {
  GAZE_DEFAULTS,
  VRM_EXPRESSION_GAZE_WORDS,
  VrmGaze,
  builtinGazeWord,
  resolveExpressionGaze,
  type GazePose,
  type GazeInput,
} from "../../../src/adapters/vrm/gaze.js";
import { createSeededRandom } from "../../../src/adapters/vrm/life.js";

interface InputOverrides {
  now: number;
  dtMs?: number;
  expressionKey?: string;
  intensity?: number;
  speaking?: boolean;
  speakingUntil?: number | null;
  listening?: boolean;
  thinking?: boolean;
  eyesClosed?: boolean;
  expressionGaze?: string | null;
}

function input(overrides: InputOverrides): GazeInput {
  return {
    now: overrides.now,
    dtMs: overrides.dtMs ?? 16,
    expressionKey: overrides.expressionKey ?? "neutral",
    intensity: overrides.intensity ?? 1,
    speaking: overrides.speaking ?? false,
    speakingUntil: overrides.speakingUntil ?? null,
    listening: overrides.listening ?? false,
    thinking: overrides.thinking ?? false,
    eyesClosed: overrides.eyesClosed ?? false,
    expressionGaze: overrides.expressionGaze ?? null,
  };
}

describe("gaze defaults and expression words (0.15.0)", () => {
  it("exports the defaults of the 7-4e document", () => {
    expect(GAZE_DEFAULTS.mode).toBe("life");
    expect(GAZE_DEFAULTS.headShare).toBe(0.3);
    expect(GAZE_DEFAULTS.glanceEvery).toEqual([3, 8]);
    expect(GAZE_DEFAULTS.glanceHold).toEqual([0.4, 1.2]);
    expect(GAZE_DEFAULTS.listeningGlanceEvery).toEqual([6, 15]);
    expect(GAZE_DEFAULTS.speakingGlanceEvery).toEqual([2, 6]);
    expect(GAZE_DEFAULTS.speakingGlanceHold).toEqual([0.5, 2]);
    expect(GAZE_DEFAULTS.glanceYawMin).toBe(15);
    expect(GAZE_DEFAULTS.glanceYawMax).toBe(35);
    expect(GAZE_DEFAULTS.saccadeEvery).toEqual([0.9, 3.2]);
    expect(GAZE_DEFAULTS.saccadeYawDegrees).toBe(4.6);
    expect(GAZE_DEFAULTS.saccadePitchDegrees).toBe(2.9);
    expect(GAZE_DEFAULTS.saccadeCentreChance).toBe(0.4);
    expect(GAZE_DEFAULTS.saccadeSpeechScale).toBe(0.35);
    expect(GAZE_DEFAULTS.saccadeJumpBaseMs).toBe(25);
    expect(GAZE_DEFAULTS.saccadeJumpMsPerDegree).toBe(2.4);
    expect(GAZE_DEFAULTS.microEvery).toEqual([0.5, 1]);
    expect(GAZE_DEFAULTS.microAmplitudeMin).toBe(0.1);
    expect(GAZE_DEFAULTS.microAmplitudeMax).toBe(0.6);
    expect(GAZE_DEFAULTS.fixationJitterDegrees).toBe(0.25);
    expect(GAZE_DEFAULTS.thinkingYaw).toBe(-18);
    expect(GAZE_DEFAULTS.thinkingPitch).toBe(14);
    expect(GAZE_DEFAULTS.thinkingReturnSeconds).toBe(0.3);
    expect(GAZE_DEFAULTS.speakingAvertChance).toBe(0.7);
  });

  it("maps the built-in emotion words and lets a descriptor word win", () => {
    expect(VRM_EXPRESSION_GAZE_WORDS).toEqual({ sadness: "down", anger: "user" });
    expect(builtinGazeWord("sadness")).toBe("down");
    expect(builtinGazeWord("anger")).toBe("user");
    expect(builtinGazeWord("joy")).toBeNull();
    expect(resolveExpressionGaze("sadness", null)).toBe("down");
    expect(resolveExpressionGaze("sadness", "away")).toBe("away");
    expect(resolveExpressionGaze("joy", "  down  ")).toBe("down");
    expect(resolveExpressionGaze("joy", "")).toBeNull();
    expect(resolveExpressionGaze("joy", "   ")).toBeNull();
  });
});

describe("VrmGaze — targets and the expression's gaze (0.15.0)", () => {
  it("returns no gaze in mode none", () => {
    const gaze = new VrmGaze({ mode: "none", random: createSeededRandom(1) });
    const pose = gaze.update(input({ now: 0, thinking: true }));
    expect(pose).toEqual({
      yaw: 0,
      pitch: 0,
      targetYaw: 0,
      targetPitch: 0,
      weight: 0,
      kind: "none",
    });
  });

  it("looks at the user at rest with only the ±0.25° fixation jitter", () => {
    const gaze = new VrmGaze({ mode: "user", random: createSeededRandom(7) });
    for (let i = 0; i < 600; i += 1) {
      const now = i * 0.016;
      const pose = gaze.update(input({ now, eyesClosed: true }));
      expect(pose.kind).toBe("user");
      expect(pose.weight).toBe(1);
      expect(Math.abs(pose.yaw)).toBeLessThanOrEqual(GAZE_DEFAULTS.fixationJitterDegrees + 1e-9);
      expect(Math.abs(pose.pitch)).toBeLessThanOrEqual(GAZE_DEFAULTS.fixationJitterDegrees + 1e-9);
    }
  });

  it("applies the expression's down, away and none words from the descriptor or the built-in table", () => {
    const down = new VrmGaze({
      mode: "life",
      random: createSeededRandom(3),
      saccadeDegrees: { yaw: 0, pitch: 0 },
    });
    const downPose = down.update(
      input({ now: 0, expressionKey: "sadness", eyesClosed: true }),
    );
    expect(downPose.kind).toBe("expression");
    expect(Math.abs(downPose.yaw)).toBeLessThanOrEqual(0.26);
    expect(downPose.pitch).toBeCloseTo(-12, 0);
    expect(downPose.weight).toBe(1);

    const away = new VrmGaze({
      mode: "life",
      random: createSeededRandom(3),
      saccadeDegrees: { yaw: 0, pitch: 0 },
    });
    const awayPose = away.update(
      input({ now: 0, expressionKey: "joy", expressionGaze: "away", eyesClosed: true }),
    );
    expect(awayPose.kind).toBe("expression");
    expect(awayPose.yaw).toBeCloseTo(22, 0);
    expect(Math.abs(awayPose.pitch)).toBeLessThanOrEqual(0.26);

    const none = new VrmGaze({ mode: "life", random: createSeededRandom(3) });
    expect(
      none.update(input({ now: 0, expressionKey: "neutral", expressionGaze: "none" })),
    ).toEqual({
      yaw: 0,
      pitch: 0,
      targetYaw: 0,
      targetPitch: 0,
      weight: 0,
      kind: "none",
    });

    const anger = new VrmGaze({
      mode: "life",
      random: createSeededRandom(3),
      saccadeDegrees: { yaw: 0, pitch: 0 },
    });
    const angerPose = anger.update(
      input({ now: 0, expressionKey: "anger", eyesClosed: true }),
    );
    expect(angerPose.kind).toBe("user");
    expect(Math.abs(angerPose.yaw)).toBeLessThanOrEqual(0.26);
    expect(Math.abs(angerPose.pitch)).toBeLessThanOrEqual(0.26);

    // In mode "user" an expression's down/away/none still applies.
    const userMode = new VrmGaze({
      mode: "user",
      random: createSeededRandom(3),
      saccadeDegrees: { yaw: 0, pitch: 0 },
    });
    const downUser = userMode.update(
      input({ now: 0, expressionKey: "sadness", eyesClosed: true }),
    );
    expect(downUser.kind).toBe("expression");
    expect(downUser.pitch).toBeCloseTo(-12, 0);
  });

  it("looks away in thinking at −18/14 with the head tilt weight, returning in 300 ms", () => {
    const gaze = new VrmGaze({
      mode: "life",
      random: createSeededRandom(11),
      saccadeDegrees: { yaw: 0, pitch: 0 },
    });
    let now = 0;
    let pose = gaze.update(input({ now, thinking: true }));
    expect(pose.kind).toBe("thinking");
    expect(pose.weight).toBe(1);
    expect(Math.abs(pose.yaw + 18)).toBeLessThanOrEqual(2.4);
    expect(Math.abs(pose.pitch - 14)).toBeLessThanOrEqual(1.9);
    // The target pose carries the thinking pose and its drift only.
    expect(Math.abs(pose.targetYaw + 18)).toBeLessThanOrEqual(1.6);
    expect(Math.abs(pose.targetPitch - 14)).toBeLessThanOrEqual(1.1);
    expect(gaze.getThinkingTilt()).toBe(1);
    for (let i = 0; i < 60; i += 1) {
      now += 0.016;
      pose = gaze.update(input({ now, thinking: true, eyesClosed: true }));
      expect(pose.kind).toBe("thinking");
      expect(Math.abs(pose.yaw + 18)).toBeLessThanOrEqual(2.1);
      expect(Math.abs(pose.pitch - 14)).toBeLessThanOrEqual(1.4);
    }

    // End of thinking: the exit eases over 300 ms back to the user.
    now += 0.016;
    gaze.update(input({ now, thinking: false, eyesClosed: true }));
    now = 1.166; // ~150 ms into the exit
    const mid = gaze.update(input({ now, thinking: false, eyesClosed: true }));
    expect(mid.kind).toBe("thinking");
    expect(mid.yaw).toBeLessThan(-4);
    expect(mid.yaw).toBeGreaterThan(-14);
    const midTilt = gaze.getThinkingTilt();
    expect(midTilt).toBeGreaterThan(0.1);
    expect(midTilt).toBeLessThan(0.9);
    now = 1.166 + 0.17; // past 300 ms
    const done = gaze.update(input({ now, thinking: false, eyesClosed: true }));
    expect(done.kind).toBe("user");
    expect(Math.abs(done.yaw)).toBeLessThanOrEqual(0.26);
    expect(Math.abs(done.pitch)).toBeLessThanOrEqual(0.26);
    expect(gaze.getThinkingTilt()).toBe(0);

    // Thinking's end is also reached when the user looked up/down via a state word.
    const downThinking = new VrmGaze({
      mode: "life",
      random: createSeededRandom(5),
      saccadeDegrees: { yaw: 0, pitch: 0 },
      states: { thinking: { gaze: "down" } },
    });
    const pose2 = downThinking.update(input({ now: 0, thinking: true, eyesClosed: true }));
    expect(pose2.kind).toBe("thinking");
    expect(pose2.pitch).toBeCloseTo(-12, 0);
  });
});

interface Summary {
  firstGlanceAt: number | null;
  maxYaw: number;
  maxPitch: number;
  minGlanceDuration: number | null;
  maxGlanceDuration: number | null;
}

function simulateGlance(options: {
  seed: number;
  listening?: boolean;
  seconds: number;
  step?: number;
  options?: ConstructorParameters<typeof VrmGaze>[0];
}): Summary {
  const step = options.step ?? 0.02;
  const gaze = new VrmGaze({
    mode: "life",
    random: createSeededRandom(options.seed),
    saccadeDegrees: { yaw: 0, pitch: 0 },
    ...options.options,
  });
  let firstGlanceAt: number | null = null;
  let glanceStart: number | null = null;
  let maxYaw = 0;
  let maxPitch = 0;
  const durations: number[] = [];
  const steps = Math.ceil(options.seconds / step);
  for (let i = 0; i < steps; i += 1) {
    const now = i * step;
    const pose = gaze.update(
      input({ now, listening: options.listening === true, eyesClosed: false }),
    );
    if (pose.kind === "glance") {
      if (firstGlanceAt === null) firstGlanceAt = now;
      if (glanceStart === null) glanceStart = now;
      maxYaw = Math.max(maxYaw, Math.abs(pose.yaw));
      maxPitch = Math.max(maxPitch, Math.abs(pose.pitch));
    } else if (glanceStart !== null) {
      durations.push(now - glanceStart);
      glanceStart = null;
    }
  }
  return {
    firstGlanceAt,
    maxYaw,
    maxPitch,
    minGlanceDuration: durations.length > 0 ? Math.min(...durations) : null,
    maxGlanceDuration: durations.length > 0 ? Math.max(...durations) : null,
  };
}

describe("VrmGaze — glances and timing (0.15.0)", () => {
  it("glances every 3–8 s for 0.4–1.2 s to 15–35° side with a 2–6° pitch in idle", () => {
    let durationMin = Infinity;
    let durationMax = 0;
    for (let seed = 1; seed <= 6; seed += 1) {
      const summary = simulateGlance({ seed, seconds: 12 });
      expect(summary.firstGlanceAt, `seed ${seed}`).not.toBeNull();
      expect(summary.firstGlanceAt!).toBeGreaterThanOrEqual(3 - 1e-9);
      expect(summary.firstGlanceAt!).toBeLessThanOrEqual(8 + 0.025);
      expect(summary.minGlanceDuration).not.toBeNull();
      durationMin = Math.min(durationMin, summary.minGlanceDuration!);
      durationMax = Math.max(durationMax, summary.maxGlanceDuration!);
      // Bounds include the ±0.85° microsaccade and fixation jitter.
      expect(summary.maxYaw).toBeGreaterThanOrEqual(15 - 0.85);
      expect(summary.maxYaw).toBeLessThanOrEqual(35 + 0.85);
      expect(summary.maxPitch).toBeGreaterThanOrEqual(2 - 0.85);
      expect(summary.maxPitch).toBeLessThanOrEqual(6 + 0.85);
    }
    expect(durationMin).toBeGreaterThanOrEqual(0.4 - 0.03);
    expect(durationMax).toBeLessThanOrEqual(1.2 + 0.03);
  });

  it("holds the speaker while listening: first glance at 6–15 s", () => {
    for (let seed = 1; seed <= 6; seed += 1) {
      const summary = simulateGlance({ seed, seconds: 16, listening: true });
      expect(summary.firstGlanceAt, `seed ${seed}`).not.toBeNull();
      expect(summary.firstGlanceAt!).toBeGreaterThanOrEqual(6 - 1e-9);
      expect(summary.firstGlanceAt!).toBeLessThanOrEqual(15 + 0.025);
    }
  });

  it("lets the block scale the listening glance interval and a state gaze word override the look", () => {
    let firstGlance: number | null = null;
    const gaze = new VrmGaze({
      mode: "life",
      random: createSeededRandom(9),
      saccadeDegrees: { yaw: 0, pitch: 0 },
      states: { listening: { glance: 2 } },
    });
    for (let i = 0; i < 1700; i += 1) {
      const now = i * 0.02;
      const pose = gaze.update(input({ now, listening: true }));
      if (pose.kind === "glance") {
        firstGlance = now;
        break;
      }
    }
    expect(firstGlance).not.toBeNull();
    expect(firstGlance!).toBeGreaterThanOrEqual(12 - 1e-9);
    expect(firstGlance!).toBeLessThanOrEqual(30 + 0.03);

    const speaking = new VrmGaze({
      mode: "life",
      random: createSeededRandom(9),
      saccadeDegrees: { yaw: 0, pitch: 0 },
      states: { speaking: { gaze: "away" } },
    });
    const pose = speaking.update(input({ now: 0, speaking: true, eyesClosed: true }));
    expect(pose.kind).toBe("expression");
    expect(pose.yaw).toBeCloseTo(22, 0);
  });

  it("looks away at the start of about seven speaking turns in ten and returns at the end", () => {
    let averted = 0;
    const total = 200;
    let avertedSeed: number | null = null;
    let returnedSeed: number | null = null;
    for (let seed = 1; seed <= total; seed += 1) {
      const gaze = new VrmGaze({
        mode: "life",
        random: createSeededRandom(seed),
        saccadeDegrees: { yaw: 0, pitch: 0 },
      });
      const start = gaze.update(
        input({ now: 0, speaking: true, speakingUntil: 0.2, eyesClosed: true }),
      );
      if (start.kind === "glance") {
        averted += 1;
        if (avertedSeed === null) avertedSeed = seed;
        // Hold mid-turn, then past the speaking window's end: forced return.
        const hold = gaze.update(
          input({ now: 0.15, speaking: true, speakingUntil: 0.2, eyesClosed: true }),
        );
        expect(hold.kind).toBe("glance");
        const ended = gaze.update(
          input({ now: 0.25, speaking: true, speakingUntil: 0.2, eyesClosed: true }),
        );
        expect(ended.kind).toBe("user");
        if (returnedSeed === null) returnedSeed = seed;
      } else {
        expect(start.kind).toBe("user");
      }
    }
    expect(avertedSeed).not.toBeNull();
    expect(returnedSeed).not.toBeNull();
    expect(averted / total).toBeGreaterThan(0.58);
    expect(averted / total).toBeLessThan(0.82);

    // A non-averting speaking turn glances later (2–6 s) and returns to the user.
    for (let seed = 1; seed <= total; seed += 1) {
      const gaze = new VrmGaze({
        mode: "life",
        random: createSeededRandom(seed),
        saccadeDegrees: { yaw: 0, pitch: 0 },
      });
      const start = gaze.update(input({ now: 0, speaking: true }));
      if (start.kind !== "user") continue;
      let firstGlance: number | null = null;
      for (let i = 1; i <= 400; i += 1) {
        const now = i * 0.02;
        const pose = gaze.update(input({ now, speaking: true }));
        if (pose.kind === "glance") {
          firstGlance = now;
          break;
        }
      }
      expect(firstGlance).not.toBeNull();
      expect(firstGlance!).toBeGreaterThanOrEqual(2 - 0.03);
      expect(firstGlance!).toBeLessThanOrEqual(6 + 0.03);
      break;
    }
  });
});

describe("VrmGaze — saccades, microsaccades and closed eyes (0.15.0)", () => {
  function trackBounds(options: { speaking: boolean; seed?: number; seconds?: number }) {
    const gaze = new VrmGaze({
      mode: "user",
      random: createSeededRandom(options.seed ?? 42),
      saccadeEvery: [0.5, 1.0],
    });
    let maxYaw = 0;
    let maxPitch = 0;
    const step = 0.016;
    const steps = Math.ceil((options.seconds ?? 40) / step);
    for (let i = 0; i < steps; i += 1) {
      const pose = gaze.update(
        input({ now: i * step, speaking: options.speaking, speakingUntil: null }),
      );
      maxYaw = Math.max(maxYaw, Math.abs(pose.yaw));
      maxPitch = Math.max(maxPitch, Math.abs(pose.pitch));
    }
    return { maxYaw, maxPitch };
  }

  it("keeps saccades within ±4.6° yaw and ±2.9° pitch plus the microsaccade and jitter", () => {
    const bounds = trackBounds({ speaking: false });
    expect(bounds.maxYaw).toBeGreaterThan(1);
    expect(bounds.maxYaw).toBeLessThanOrEqual(4.6 + 0.6 + 0.25 + 1e-6);
    expect(bounds.maxPitch).toBeLessThanOrEqual(2.9 + 0.6 + 0.25 + 1e-6);
  });

  it("scales the saccades by 0.35 while speaking", () => {
    const bounds = trackBounds({ speaking: true });
    expect(bounds.maxYaw).toBeGreaterThan(0.8);
    expect(bounds.maxYaw).toBeLessThanOrEqual(4.6 * 0.35 + 0.6 + 0.25 + 1e-6);
    expect(bounds.maxPitch).toBeLessThanOrEqual(2.9 * 0.35 + 0.6 + 0.25 + 1e-6);
  });

  it("pauses saccades and microsaccades while the eyes are closed and resumes on open", () => {
    const step = 0.016;
    const closed = new VrmGaze({ mode: "user", random: createSeededRandom(4) });
    let maxClosed = 0;
    for (let i = 0; i < 300; i += 1) {
      const pose = closed.update(input({ now: i * step, eyesClosed: true }));
      maxClosed = Math.max(maxClosed, Math.abs(pose.yaw));
    }
    expect(maxClosed).toBeLessThanOrEqual(0.2501);

    // Passing 5 s with closed eyes does not queue a burst on opening.
    let now = 300 * step;
    closed.update(input({ now, eyesClosed: false }));
    const reopenNow = now;
    let immediateBurst = 0;
    for (let i = 1; i <= 30; i += 1) {
      const pose = closed.update(input({ now: reopenNow + i * step, eyesClosed: false }));
      immediateBurst = Math.max(immediateBurst, Math.abs(pose.yaw));
    }
    expect(immediateBurst).toBeLessThanOrEqual(0.2501 + 1e-9);

    let maxAfter = 0;
    for (let i = 31; i < 2000; i += 1) {
      now = reopenNow + i * step;
      const pose = closed.update(input({ now, eyesClosed: false }));
      maxAfter = Math.max(maxAfter, Math.abs(pose.yaw));
    }
    expect(maxAfter).toBeGreaterThan(1);
    expect(maxAfter).toBeLessThanOrEqual(4.6 + 0.6 + 0.25 + 1e-6);
  });

  it("separates the target pose from saccades, microsaccades and fixation jitter (0.15.0 fix)", () => {
    const gaze = new VrmGaze({
      mode: "user",
      random: createSeededRandom(42),
      saccadeEvery: [0.5, 0.9],
    });
    let maxEye = 0;
    for (let i = 0; i < 600; i += 1) {
      const pose = gaze.update(input({ now: i * 0.016 }));
      // The user is the only target: its target pose is exactly straight ahead.
      expect(pose.targetYaw).toBe(0);
      expect(pose.targetPitch).toBe(0);
      maxEye = Math.max(maxEye, Math.abs(pose.yaw), Math.abs(pose.pitch));
    }
    // Saccades, microsaccades and jitter still move the eyes.
    expect(maxEye).toBeGreaterThan(0.3);
  });

  it("returns a frame's weights and kinds with the pose shape", () => {
    const gaze = new VrmGaze({ mode: "life", random: createSeededRandom(1) });
    const pose: GazePose = gaze.update(input({ now: 0 }));
    expect(Object.keys(pose).sort()).toEqual([
      "kind",
      "pitch",
      "targetPitch",
      "targetYaw",
      "weight",
      "yaw",
    ]);
    expect(gaze.getMode()).toBe("life");
    expect(gaze.getHeadShare()).toBe(GAZE_DEFAULTS.headShare);
    expect(new VrmGaze({ headShare: 2 }).getHeadShare()).toBe(1);
    expect(new VrmGaze({ headShare: -1 }).getHeadShare()).toBe(0);
  });
});
