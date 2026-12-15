/**
 * Test doubles for the Rive adapter.
 *
 * No real `.riv` exists in CI (the manual rig validation belongs to phase 6-2):
 * these fakes implement the same structural surface the adapter reads from
 * `@rive-app/canvas-advanced` and record every input write, trigger fire, draw
 * and teardown so tests can assert the exact frame order and diffing behaviour.
 */

import type {
  RiveAabb,
  RiveArtboardLike,
  RiveFileLike,
  RiveInputLike,
  RiveRendererLike,
  RiveRuntimeLike,
  RiveStateMachineInstanceLike,
  RiveValueInputLike,
} from "../../../src/adapters/rive/runtime.js";

/** The numeric constants the runtime exposes on `SMIInput`. */
export const FAKE_INPUT_TYPES = { bool: 0, number: 1, trigger: 2 } as const;

/** One write/fire in the runtime's shared, ordered event timeline. */
export interface FakeInputEvent {
  input: string;
  action: "set" | "fire";
  value?: boolean | number | undefined;
}

/** One fake state-machine input. */
export interface FakeInputSpec {
  name: string;
  type: "bool" | "number" | "trigger";
  /** Initial value for bool/number inputs (triggers start at `undefined`). */
  value?: boolean | number;
  /**
   * Omit the instance-level `fire()` to mirror `@rive-app/canvas-advanced@2.54.0`,
   * whose `SMIInput` has no `fire` (only `asTrigger().fire()`).
   */
  noDirectFire?: boolean;
}

/** The recording input: every `value` write and `fire()` is kept in order. */
export class FakeInput implements RiveInputLike {
  readonly name: string;
  readonly type: number;
  /** Every value that was written (in order). */
  readonly writes: Array<boolean | number | undefined> = [];
  /** How many times `fire()` was called. */
  fires = 0;
  /** `input.fire()` — absent when `spec.noDirectFire` mimics the pinned runtime. */
  fire?: () => void;
  /** What `asTrigger()` returns: the object that carries `fire()` on the real runtime. */
  private readonly triggerPointer: RiveInputLike;
  private current: boolean | number | undefined;
  private readonly timeline: FakeInputEvent[];

  constructor(spec: FakeInputSpec, timeline: FakeInputEvent[] = []) {
    this.name = spec.name;
    this.type = FAKE_INPUT_TYPES[spec.type];
    this.current = spec.value;
    this.timeline = timeline;
    if (!spec.noDirectFire) {
      this.fire = () => this.recordFire();
      this.triggerPointer = this;
    } else {
      // 2.54.0's shape: `SMIInput` has no `fire`, its `asTrigger()` pointer does.
      const self = this;
      this.triggerPointer = {
        name: this.name,
        type: this.type,
        get value() {
          return self.current;
        },
        set value(next: boolean | number | undefined) {
          self.current = next;
        },
        fire: () => self.recordFire(),
      };
    }
  }

  private recordFire(): void {
    this.fires += 1;
    this.timeline.push({ input: this.name, action: "fire" });
  }

  get value(): boolean | number | undefined {
    return this.current;
  }

  set value(next: boolean | number | undefined) {
    this.current = next;
    this.writes.push(next);
    this.timeline.push({ input: this.name, action: "set", value: next });
  }

  asBool(): RiveValueInputLike {
    return this as unknown as RiveValueInputLike;
  }

  asNumber(): RiveValueInputLike {
    return this as unknown as RiveValueInputLike;
  }

  asTrigger(): RiveInputLike {
    return this.triggerPointer;
  }
}

/**
 * An input with the exact `@rive-app/canvas-advanced@2.54.0` value shape:
 * the base input has **no `value` property**; the value lives on the object
 * returned by `asBool()` / `asNumber()`, and those return `null` for inputs of
 * another kind. A flat `input.value = x` write creates a phantom own property
 * and never records here — only the specialization pointer does.
 */
export class PinnedInput implements RiveInputLike {
  declare value: boolean | number | undefined;
  readonly name: string;
  readonly type: number;
  readonly writes: Array<boolean | number> = [];
  fires = 0;
  current: boolean | number | undefined;
  private readonly boolHolder: RiveValueInputLike | null;
  private readonly numberHolder: RiveValueInputLike | null;
  private readonly triggerPointer: RiveInputLike | null;

  constructor(spec: FakeInputSpec, timeline: FakeInputEvent[] = []) {
    this.name = spec.name;
    this.type = FAKE_INPUT_TYPES[spec.type];
    this.current = spec.value;
    const self = this;
    const record = (next: boolean | number) => {
      self.current = next;
      self.writes.push(next);
      timeline.push({ input: self.name, action: "set", value: next });
    };
    this.boolHolder =
      spec.type === "bool"
        ? {
            get value() {
              return self.current as boolean;
            },
            set value(next: boolean | number) {
              record(next);
            },
          }
        : null;
    this.numberHolder =
      spec.type === "number"
        ? {
            get value() {
              return self.current as number;
            },
            set value(next: boolean | number) {
              record(next);
            },
          }
        : null;
    this.triggerPointer =
      spec.type === "trigger"
        ? {
            name: spec.name,
            type: this.type,
            value: undefined,
            fire: () => {
              self.fires += 1;
              timeline.push({ input: self.name, action: "fire" });
            },
          }
        : null;
  }

  asBool(): RiveValueInputLike | null {
    return this.boolHolder;
  }

  asNumber(): RiveValueInputLike | null {
    return this.numberHolder;
  }

  asTrigger(): RiveInputLike | null {
    return this.triggerPointer;
  }
}

/** One fake state-machine instance. */
export class FakeStateMachineInstance implements RiveStateMachineInstanceLike {
  readonly name: string;
  readonly inputs: Array<FakeInput | PinnedInput> = [];
  readonly advances: number[] = [];
  deleted = false;

  constructor(
    spec: FakeRuntimeSpec,
    stateMachine: unknown,
    _artboard: RiveArtboardLike,
    timeline: FakeInputEvent[] = [],
  ) {
    this.name = (stateMachine as { name?: string } | null)?.name ?? "state-machine";
    for (const input of spec.inputs ?? []) {
      this.inputs.push(
        spec.pinnedInputs ? new PinnedInput(input, timeline) : new FakeInput(input, timeline),
      );
    }
  }

  inputCount(): number {
    return this.inputs.length;
  }

  input(index: number): FakeInput | PinnedInput {
    const input = this.inputs[index];
    if (!input) throw new Error(`no input at index ${index}`);
    return input;
  }

  advance(sec: number): boolean {
    this.advances.push(sec);
    return true;
  }

  delete(): void {
    this.deleted = true;
  }

  /** Convenience for assertions. */
  byName(name: string): FakeInput | PinnedInput | null {
    return this.inputs.find((input) => input.name === name) ?? null;
  }
}

/** One fake artboard. */
export class FakeArtboard implements RiveArtboardLike {
  readonly name: string;
  readonly stateMachines: string[];
  readonly bounds: RiveAabb = { minX: 0, minY: 0, maxX: 500, maxY: 500 };
  readonly advances: number[] = [];
  deleted = false;

  constructor(name: string, stateMachines: string[] = []) {
    this.name = name;
    this.stateMachines = stateMachines;
  }

  stateMachineCount(): number {
    return this.stateMachines.length;
  }

  stateMachineByName(name: string): unknown {
    return this.stateMachines.includes(name) ? { name } : null;
  }

  stateMachineByIndex(index: number): unknown {
    const name = this.stateMachines[index];
    return name === undefined ? null : { name };
  }

  advance(sec: number): boolean {
    this.advances.push(sec);
    return true;
  }

  draw(renderer: unknown): void {
    const target = renderer as { draws?: number };
    target.draws = (target.draws ?? 0) + 1;
  }

  delete(): void {
    this.deleted = true;
  }
}

/** One fake loaded file. */
export class FakeFile implements RiveFileLike {
  readonly artboards: FakeArtboard[];
  unrefed = false;

  constructor(artboards: Array<{ name: string; stateMachines?: string[] }>) {
    this.artboards = artboards.map(
      (artboard) => new FakeArtboard(artboard.name, artboard.stateMachines ?? []),
    );
  }

  artboardCount(): number {
    return this.artboards.length;
  }

  artboardByIndex(index: number): FakeArtboard {
    const artboard = this.artboards[index];
    if (!artboard) throw new Error(`no artboard at index ${index}`);
    return artboard;
  }

  artboardByName(name: string): FakeArtboard | null {
    return this.artboards.find((artboard) => artboard.name === name) ?? null;
  }

  unref(): void {
    this.unrefed = true;
  }
}

/** One fake renderer. */
export class FakeRenderer implements RiveRendererLike {
  frames = 0;
  saves = 0;
  restores = 0;
  aligns = 0;
  flushes = 0;
  draws = 0;
  deleted = false;
  /** Every `align()` call's arguments, in order (for view-transform assertions). */
  readonly alignCalls: Array<{
    fit: unknown;
    alignment: unknown;
    frame: RiveAabb;
    content: RiveAabb;
  }> = [];

  beginFrame(_clear?: boolean): void {
    this.frames += 1;
  }

  save(): void {
    this.saves += 1;
  }

  restore(): void {
    this.restores += 1;
  }

  align(fit: unknown, alignment: unknown, frame: RiveAabb, content: RiveAabb): void {
    this.aligns += 1;
    this.alignCalls.push({
      fit,
      alignment,
      frame: { ...frame },
      content: { ...content },
    });
  }

  flush(): void {
    this.flushes += 1;
  }

  delete(): void {
    this.deleted = true;
  }
}

/** What a fake runtime should hand back. */
export interface FakeRuntimeSpec {
  inputs?: FakeInputSpec[];
  artboards?: Array<{ name: string; stateMachines?: string[] }>;
  /** Throw from `load()` (a corrupt `.riv` / decode failure). */
  failLoad?: Error;
  /** Throw from `makeRenderer()` (no canvas context). */
  failRenderer?: Error;
  /**
   * Model the pinned 2.54.0 value shape: inputs are `PinnedInput` (no flat
   * `value`) and the runtime's `SMIInput` export carries no type constants.
   */
  pinnedInputs?: boolean;
}

/** The recording runtime (the object the loader resolves). */
export class FakeRuntime implements RiveRuntimeLike {
  readonly Fit: Record<string, number> = { fill: 0, contain: 1, cover: 2 };
  readonly Alignment: Record<string, unknown> = {
    center: { x: 0, y: 0 },
    topCenter: { x: 0, y: -1 },
  };
  readonly SMIInput: { bool: number; number: number; trigger: number };
  readonly StateMachineInstance: new (
    stateMachine: unknown,
    artboard: RiveArtboardLike,
  ) => FakeStateMachineInstance;

  readonly loads: Uint8Array[] = [];
  readonly files: FakeFile[] = [];
  readonly renderers: FakeRenderer[] = [];
  readonly instances: FakeStateMachineInstance[] = [];
  /** Every input write/fire, across instances, in frame order. */
  readonly timeline: FakeInputEvent[] = [];
  resolveFrames = 0;
  private readonly spec: FakeRuntimeSpec;

  constructor(spec: FakeRuntimeSpec = {}) {
    this.spec = spec;
    const runtime = this;
    // 2.54.0's `SMIInput` export exists as a function with no constants.
    this.SMIInput = spec.pinnedInputs
      ? ({} as { bool: number; number: number; trigger: number })
      : { ...FAKE_INPUT_TYPES };
    this.StateMachineInstance = class extends FakeStateMachineInstance {
      constructor(stateMachine: unknown, artboard: RiveArtboardLike) {
        super(runtime.spec, stateMachine, artboard, runtime.timeline);
        runtime.instances.push(this);
      }
    };
  }

  async load(buffer: Uint8Array): Promise<FakeFile> {
    this.loads.push(buffer);
    if (this.spec.failLoad) throw this.spec.failLoad;
    const file = new FakeFile(
      this.spec.artboards ?? [{ name: "Character", stateMachines: ["Main"] }],
    );
    this.files.push(file);
    return file;
  }

  makeRenderer(_canvas: unknown): FakeRenderer {
    if (this.spec.failRenderer) throw this.spec.failRenderer;
    const renderer = new FakeRenderer();
    this.renderers.push(renderer);
    return renderer;
  }

  resolveAnimationFrame(): void {
    this.resolveFrames += 1;
  }
}

/** A stand-in canvas the structural `makeRenderer` accepts. */
export function fakeCanvas(width = 640, height = 480): HTMLCanvasElement {
  return { width, height, getContext: () => null } as unknown as HTMLCanvasElement;
}
