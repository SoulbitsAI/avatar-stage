/**
 * Raw morph-target face channel (0.11.0, 7-4a; graded faces 0.12.0, D305).
 *
 * The channel writes a VRM model's own morph-target influences directly in
 * three groups — eyes, brows and mouth:
 *
 *   - `setExpression` takes the composed groups with their target weights;
 *     every target is cross-faded from its current weight to the new target
 *     within the stage's transition budget (`crossfadeMs`), and intensity
 *     scaling is applied here (`scaleWithIntensity: false` leaves the weights
 *     unscaled);
 *   - `setGradedExpression` blends the two neighbouring grades by intensity
 *     (below the first and above the last the nearest grade holds) and applies
 *     the closing-eyes rule: a `closesEyes` grade shows its closed eyes only
 *     while allowed (`closedEyesWhile`) and for at most
 *     `closedEyesMaxSeconds` of shown time per expression activation, then
 *     uses `eyesOpen`, the nearest lower non-closing grade's eyes, or no eyes;
 *   - the mouth group's applied weight is multiplied by `1 − mouthYield` so an
 *     active viseme only takes over the expression's mouth (eyes and brows
 *     stay);
 *   - other raw layers (a manifest viseme's morphs, blink morphs) add on top of
 *     the expression weights.
 *
 * Only morphs present in the model's `morphTargetDictionary` (on all meshes
 * that carry the dictionary) are ever written; a name the model lacks is never
 * written and is reported through `missingMorphs()`.
 *
 * The channel is written against the structural `VrmNodeLike` surface and is
 * renderer-free: tests use plain fake nodes and influence arrays.
 */

import { envelopeStep } from "../../viseme.js";
import type { VrmGradeSpec } from "./manifest.js";
import type { VrmNodeLike } from "./runtime.js";

/** The three expression morph groups. */
export type VrmFaceGroup = "eyes" | "brows" | "mouth";

/** Target weights for the three groups, keyed by the model's morph names. */
export type VrmFaceGroupWeights = Record<VrmFaceGroup, Record<string, number>>;

/** Options for `VrmFaceChannel.setExpression`. */
export interface VrmFaceExpressionOptions {
  /** Engine intensity on the 0..1 scale (default 1). */
  intensity?: number;
  /** Scale all target weights by intensity (default true). */
  scaleWithIntensity?: boolean;
  /** Cross-fade budget in ms (`<= 0` snaps). */
  crossfadeMs?: number;
}

/** Options for `VrmFaceChannel.setGradedExpression` (0.12.0). */
export interface VrmFaceGradeOptions {
  /** Engine intensity on the 0..1 scale (default 1). */
  intensity?: number;
  /** Scale the blended result by intensity (graded default: false). */
  scaleWithIntensity?: boolean;
  /** Cross-fade budget in ms (`<= 0` snaps). */
  crossfadeMs?: number;
  /** Reset the closing-eyes budget (expression key changed). */
  resetRule?: boolean;
  /** Speaking-window state at the moment of the call. */
  speaking?: boolean;
}

/** One mesh influence slot for a morph name. */
interface MorphRef {
  influences: number[];
  index: number;
}

interface ExpressionTrack {
  current: number;
  target: number;
}

interface GradeRuleState {
  grades: VrmGradeSpec[];
  intensity: number;
  scaleWithIntensity: boolean;
  /** Shown closed-eyes milliseconds per grade in this expression activation. */
  elapsedMs: number[];
  /** Budget spent flags per grade; spent holds the open alternative until reset. */
  spent: boolean[];
}

const GROUPS: readonly VrmFaceGroup[] = ["eyes", "brows", "mouth"];
const EPSILON = 1e-4;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function walkNodes(root: VrmNodeLike, visit: (node: VrmNodeLike) => void): void {
  if (typeof root.traverse === "function") {
    root.traverse((node) => visit(node));
    return;
  }
  const seen = new Set<VrmNodeLike>();
  const stack: VrmNodeLike[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    visit(node);
    const children = node.children;
    if (Array.isArray(children)) {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const child = children[index];
        if (child) stack.push(child);
      }
    }
  }
}

/**
 * Classify a morph name into the eyes or brows group. A shape used by a face
 * block is named `eyes_…`, `brows_…` or `mouth_…`: the name gives the group,
 * and the manifest's explicit `mouth` and `brows` keys are the first word on a
 * group. Other names fall back to the caller's group.
 */
export function classifyFaceMorph(
  name: string,
  fallback: Exclude<VrmFaceGroup, "mouth"> = "eyes",
): VrmFaceGroup {
  const lower = name.toLowerCase();
  if (lower.includes("eyebrow") || lower.startsWith("brow") || lower.includes(" brow")) {
    return "brows";
  }
  if (lower.includes("mouth")) return "mouth";
  return fallback;
}

/**
 * Linear blend weights for the grades at `intensity` (0.12.0). Below the
 * first grade and above the last the nearest grade holds; between two they
 * split linearly and sum to 1.
 */
export function blendGradeWeights(
  grades: readonly { at: number }[],
  intensity: number,
): number[] {
  const count = grades.length;
  const weights = new Array<number>(count).fill(0);
  if (count === 0) return weights;
  const level = clamp01(
    typeof intensity === "number" && Number.isFinite(intensity) ? intensity : 0,
  );
  if (count === 1 || level <= (grades[0]?.at ?? 0)) {
    weights[0] = 1;
    return weights;
  }
  const last = grades[count - 1]!.at;
  if (level >= last) {
    weights[count - 1] = 1;
    return weights;
  }
  for (let index = 0; index < count - 1; index += 1) {
    const lower = grades[index]!.at;
    const upper = grades[index + 1]!.at;
    if (level <= upper) {
      if (upper <= lower) {
        weights[index + 1] = 1;
        return weights;
      }
      const t = clamp01((level - lower) / (upper - lower));
      weights[index] = 1 - t;
      weights[index + 1] = t;
      return weights;
    }
  }
  weights[count - 1] = 1;
  return weights;
}

function addWeight(target: Record<string, number>, name: string, weight: number): void {
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight === 0) return;
  target[name] = (target[name] ?? 0) + weight;
}

function eyesOnlyMap(source: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, weight] of Object.entries(source)) addWeight(out, name, weight);
  return out;
}

/** The raw morph-target face channel for one loaded model. */
export class VrmFaceChannel {
  private readonly bindings = new Map<string, MorphRef[]>();
  private readonly tracks: Record<VrmFaceGroup, Map<string, ExpressionTrack>> = {
    eyes: new Map(),
    brows: new Map(),
    mouth: new Map(),
  };
  private readonly touched = new Set<string>();
  private readonly lastApplied = new Map<string, number>();

  private crossfadeMs = 0;
  private mouthYield = 0;
  private speakingActive = false;
  private gradeState: GradeRuleState | null = null;

  private visemeMorphs: Record<string, number> | null = null;
  private visemeWeight = 0;
  private blinkMorphs: Record<string, number> | null = null;
  private blinkWeight = 0;

  constructor(root: VrmNodeLike | null | undefined) {
    if (root) {
      walkNodes(root, (node) => {
        const dictionary = node.morphTargetDictionary;
        const influences = node.morphTargetInfluences;
        if (!dictionary || typeof dictionary !== "object" || !Array.isArray(influences)) return;
        for (const [name, rawIndex] of Object.entries(dictionary)) {
          if (typeof rawIndex !== "number" || !Number.isInteger(rawIndex)) continue;
          if (rawIndex < 0 || rawIndex >= influences.length) continue;
          let refs = this.bindings.get(name);
          if (!refs) {
            refs = [];
            this.bindings.set(name, refs);
          }
          refs.push({ influences, index: rawIndex });
        }
      });
    }
  }

  /** Does the model carry this morph name on at least one mesh? */
  hasMorph(name: string): boolean {
    return this.bindings.has(name);
  }

  /** Every morph name the model exposes through its meshes. */
  morphNames(): string[] {
    return [...this.bindings.keys()];
  }

  /**
   * Referenced morph names the model does not have, deduplicated in first
   * reference order. The adapter reports each as one load issue.
   */
  missingMorphs(required: Iterable<string>): string[] {
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const name of required) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (!this.bindings.has(name)) missing.push(name);
    }
    return missing;
  }

  /**
   * Set the composed expression target groups. The given groups replace the
   * previous target; morphs that disappear fade to zero. Every target is
   * scaled by `intensity` unless `scaleWithIntensity === false`.
   */
  setExpression(weights: VrmFaceGroupWeights, options: VrmFaceExpressionOptions = {}): void {
    this.gradeState = null;
    const budget =
      typeof options.crossfadeMs === "number" && Number.isFinite(options.crossfadeMs)
        ? Math.max(0, options.crossfadeMs)
        : 0;
    this.crossfadeMs = budget;
    const intensity = clamp01(
      typeof options.intensity === "number" && Number.isFinite(options.intensity)
        ? options.intensity
        : 1,
    );
    const factor = options.scaleWithIntensity === false ? 1 : intensity;
    this.setTargets(weights, factor);
  }

  /**
   * Set a graded expression (0.12.0): blends neighbouring grades by
   * `intensity` and applies the closing-eyes rule. `resetRule` resets the
   * per-expression closed-eyes budgets (expression key changed); an intensity
   * change for the same key passes `resetRule: false` to keep the budget.
   */
  setGradedExpression(
    grades: readonly VrmGradeSpec[],
    options: VrmFaceGradeOptions = {},
  ): void {
    const budget =
      typeof options.crossfadeMs === "number" && Number.isFinite(options.crossfadeMs)
        ? Math.max(0, options.crossfadeMs)
        : 0;
    this.crossfadeMs = budget;
    if (typeof options.speaking === "boolean") this.speakingActive = options.speaking;
    const sorted = [...grades].sort((a, b) => a.at - b.at);
    if (sorted.length === 0) {
      this.gradeState = null;
      this.setTargets({ eyes: {}, brows: {}, mouth: {} }, 1);
      return;
    }
    const intensity = clamp01(
      typeof options.intensity === "number" && Number.isFinite(options.intensity)
        ? options.intensity
        : 1,
    );
    const reset = options.resetRule === true || this.gradeState === null;
    const elapsedMs = reset
      ? sorted.map(() => 0)
      : sorted.map((_, index) => this.gradeState?.elapsedMs[index] ?? 0);
    const spent = reset
      ? sorted.map(() => false)
      : sorted.map((_, index) => this.gradeState?.spent[index] ?? false);
    this.gradeState = {
      grades: sorted,
      intensity,
      scaleWithIntensity: options.scaleWithIntensity === true,
      elapsedMs,
      spent,
    };
    this.applyGradeTargets();
  }

  /** Alias for `setGradedExpression` (0.12.0). */
  setGrades(grades: readonly VrmGradeSpec[], options: VrmFaceGradeOptions = {}): void {
    this.setGradedExpression(grades, options);
  }

  /** Speaking-window state for `closedEyesWhile: "speaking"` (0.12.0). */
  setSpeakingActive(active: boolean): void {
    const next = active === true;
    if (next === this.speakingActive) return;
    this.speakingActive = next;
    if (this.gradeState) this.applyGradeTargets();
  }

  /** Alias for `setSpeakingActive`. */
  setSpeakingWindow(active: boolean): void {
    this.setSpeakingActive(active);
  }

  private setTargets(weights: VrmFaceGroupWeights, factor: number): void {
    const budget = this.crossfadeMs;
    const nextTargets: Record<VrmFaceGroup, Map<string, number>> = {
      eyes: new Map(),
      brows: new Map(),
      mouth: new Map(),
    };
    for (const group of GROUPS) {
      const source = weights[group] ?? {};
      for (const [name, rawWeight] of Object.entries(source)) {
        if (!this.bindings.has(name)) continue;
        if (typeof rawWeight !== "number" || !Number.isFinite(rawWeight)) continue;
        const target = clamp01(rawWeight * factor);
        nextTargets[group].set(name, target);
        if (target > 0) this.touched.add(name);
      }
    }

    for (const group of GROUPS) {
      const tracks = this.tracks[group];
      const targets = nextTargets[group];
      for (const [name, target] of targets) {
        let track = tracks.get(name);
        if (!track) {
          track = { current: 0, target };
          tracks.set(name, track);
        }
        track.target = target;
        if (budget <= 0) track.current = target;
      }
      for (const [name, track] of tracks) {
        if (targets.has(name)) continue;
        track.target = 0;
        if (budget <= 0) track.current = 0;
      }
    }
  }

  private baseGradeGroups(grade: VrmGradeSpec): VrmFaceGroupWeights {
    const groups: VrmFaceGroupWeights = { eyes: {}, brows: {}, mouth: {} };
    for (const [name, weight] of Object.entries(grade.morphs)) {
      const group = classifyFaceMorph(name, "eyes");
      addWeight(groups[group], name, weight);
    }
    for (const [name, weight] of Object.entries(grade.mouth)) {
      addWeight(groups.mouth, name, weight);
    }
    return groups;
  }

  private closedEyesAllowed(index: number): boolean {
    const state = this.gradeState;
    if (!state) return false;
    const grade = state.grades[index];
    if (!grade || !grade.closesEyes) return true;
    const maxMs = Math.max(0, grade.closedEyesMaxSeconds * 1000);
    const withinBudget = !state.spent[index] && (state.elapsedMs[index] ?? 0) < maxMs;
    const speakingOk =
      grade.closedEyesWhile === "always" || this.speakingActive;
    return withinBudget && speakingOk;
  }

  private applyGradeTargets(): void {
    const state = this.gradeState;
    if (!state) return;
    const weights = blendGradeWeights(state.grades, state.intensity);
    const base = state.grades.map((grade) => this.baseGradeGroups(grade));
    const totals: VrmFaceGroupWeights = { eyes: {}, brows: {}, mouth: {} };

    for (let index = 0; index < state.grades.length; index += 1) {
      const blend = weights[index] ?? 0;
      if (blend <= 0) continue;
      const grade = state.grades[index]!;
      const groups = base[index]!;
      let eyes = groups.eyes;
      if (grade.closesEyes && !this.closedEyesAllowed(index)) {
        if (grade.eyesOpen !== null) {
          eyes = eyesOnlyMap(grade.eyesOpen);
        } else {
          let fallback: Record<string, number> | null = null;
          for (let lower = index - 1; lower >= 0; lower -= 1) {
            if (!state.grades[lower]!.closesEyes) {
              fallback = base[lower]!.eyes;
              break;
            }
          }
          eyes = fallback !== null ? { ...fallback } : {};
        }
      }
      for (const [name, weight] of Object.entries(eyes)) {
        addWeight(totals.eyes, name, weight * blend);
      }
      for (const [name, weight] of Object.entries(groups.brows)) {
        addWeight(totals.brows, name, weight * blend);
      }
      for (const [name, weight] of Object.entries(groups.mouth)) {
        addWeight(totals.mouth, name, weight * blend);
      }
    }

    const factor = state.scaleWithIntensity ? state.intensity : 1;
    this.setTargets(totals, factor);
  }

  private advanceGradeRule(dtMs: number): void {
    const state = this.gradeState;
    if (!state) return;
    const weights = blendGradeWeights(state.grades, state.intensity);
    for (let index = 0; index < state.grades.length; index += 1) {
      const grade = state.grades[index]!;
      if (!grade.closesEyes) continue;
      if (state.spent[index]) continue;
      const maxMs = Math.max(0, grade.closedEyesMaxSeconds * 1000);
      const speakingOk =
        grade.closedEyesWhile === "always" || this.speakingActive;
      const shown =
        speakingOk &&
        (weights[index] ?? 0) > 0 &&
        maxMs > 0 &&
        (state.elapsedMs[index] ?? 0) < maxMs;
      if (!shown) continue;
      const next = (state.elapsedMs[index] ?? 0) + dtMs;
      if (next >= maxMs) {
        state.elapsedMs[index] = maxMs;
        state.spent[index] = true;
      } else {
        state.elapsedMs[index] = next;
      }
    }
  }

  /** Fade the whole expression out (toward zero) within `crossfadeMs`. */
  clearExpression(crossfadeMs = 0): void {
    this.setExpression(
      { eyes: {}, brows: {}, mouth: {} },
      { crossfadeMs, scaleWithIntensity: false },
    );
  }

  /** The mouth group's yield factor from an active viseme (0..1). */
  setMouthYield(weight: number): void {
    this.mouthYield = clamp01(weight);
  }

  /** Raw viseme morphs and their current smoothed weight (0..1). */
  setVisemeMorphs(morphs: Record<string, number> | null, weight: number): void {
    this.visemeMorphs = morphs;
    this.visemeWeight = clamp01(weight);
    if (morphs && this.visemeWeight > 0) {
      for (const name of Object.keys(morphs)) {
        if (this.bindings.has(name)) this.touched.add(name);
      }
    }
  }

  /** Raw blink morphs (configured from `manifest.blink.morphs`) and weight. */
  setBlinkMorphs(morphs: Record<string, number> | null, weight: number): void {
    this.blinkMorphs = morphs;
    this.blinkWeight = clamp01(weight);
    if (morphs && this.blinkWeight > 0) {
      for (const name of Object.keys(morphs)) {
        if (this.bindings.has(name)) this.touched.add(name);
      }
    }
  }

  /** Advance the per-target cross-fades and the graded closing-eyes rule. */
  update(dtMs: number, options: { speaking?: boolean } = {}): void {
    const dt =
      typeof dtMs === "number" && Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
    if (typeof options.speaking === "boolean") {
      this.speakingActive = options.speaking;
    }
    if (this.gradeState) {
      this.advanceGradeRule(dt);
      this.applyGradeTargets();
    }
    const budget = this.crossfadeMs;
    const envelope = { attackMs: budget, releaseMs: budget, floor: 0 };
    for (const group of GROUPS) {
      for (const track of this.tracks[group].values()) {
        if (budget <= 0) {
          track.current = track.target;
          continue;
        }
        let next = envelopeStep(track.current, track.target, dt, envelope);
        if (Math.abs(next - track.target) < EPSILON) next = track.target;
        track.current = next;
      }
    }
  }

  /**
   * Write the current applied weights to the model's morph-target influences.
   * `force` rewrites every touched target even when unchanged (needed after the
   * VRM expression manager clears its bound morphs during `vrm.update()`).
   */
  apply(force = false): void {
    const contributions = new Map<string, number>();
    const add = (name: string, value: number): void => {
      if (value === 0 || !this.bindings.has(name)) return;
      contributions.set(name, (contributions.get(name) ?? 0) + value);
    };

    for (const group of GROUPS) {
      for (const [name, track] of this.tracks[group]) {
        const value =
          group === "mouth" ? track.current * (1 - this.mouthYield) : track.current;
        add(name, value);
      }
    }

    if (this.visemeMorphs && this.visemeWeight > 0) {
      for (const [name, weight] of Object.entries(this.visemeMorphs)) {
        if (typeof weight !== "number" || !Number.isFinite(weight)) continue;
        add(name, weight * this.visemeWeight);
      }
    }
    if (this.blinkMorphs && this.blinkWeight > 0) {
      for (const [name, weight] of Object.entries(this.blinkMorphs)) {
        if (typeof weight !== "number" || !Number.isFinite(weight)) continue;
        add(name, weight * this.blinkWeight);
      }
    }

    for (const name of this.touched) {
      const value = clamp01(contributions.get(name) ?? 0);
      const previous = this.lastApplied.get(name) ?? 0;
      if (!force && Math.abs(value - previous) < 1e-9) continue;
      const refs = this.bindings.get(name);
      if (!refs) continue;
      for (const ref of refs) {
        ref.influences[ref.index] = value;
      }
      this.lastApplied.set(name, value);
    }
  }

  /** Last applied weight of a morph name (0 before any write). */
  getAppliedWeight(name: string): number {
    return this.lastApplied.get(name) ?? 0;
  }

  /** Current cross-fade weight of a target in one group (for diagnostics/tests). */
  getCurrentWeight(group: VrmFaceGroup, name: string): number {
    return this.tracks[group].get(name)?.current ?? 0;
  }

  /** Current target weight of a target in one group (for diagnostics/tests). */
  getTargetWeight(group: VrmFaceGroup, name: string): number {
    return this.tracks[group].get(name)?.target ?? 0;
  }

  /** Grade blend weights at the current graded intensity (for diagnostics/tests). */
  getGradeBlendWeights(): number[] {
    const state = this.gradeState;
    if (!state) return [];
    return blendGradeWeights(state.grades, state.intensity);
  }

  /** True when one grade's closed-eyes budget has been spent this activation. */
  isGradeClosedEyesSpent(index: number): boolean {
    return this.gradeState?.spent[index] === true;
  }

  /**
   * True while the expression has the eyes closed (0.12.2): a `closesEyes`
   * grade has positive blend weight at the current intensity (from the moment
   * its weight starts rising) and the closing-eyes rule allows its closed eyes
   * to show. False when no closing grade is showing its closed face.
   */
  hasClosedEyes(): boolean {
    const state = this.gradeState;
    if (!state) return false;
    const factor = state.scaleWithIntensity ? state.intensity : 1;
    if (factor <= 0) return false;
    const weights = blendGradeWeights(state.grades, state.intensity);
    for (let index = 0; index < state.grades.length; index += 1) {
      const grade = state.grades[index]!;
      if (!grade.closesEyes) continue;
      if ((weights[index] ?? 0) <= 0) continue;
      if (this.closedEyesAllowed(index)) return true;
    }
    return false;
  }
}
