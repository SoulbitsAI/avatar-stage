/**
 * The Rive runtime seam.
 *
 * `@rive-app/canvas-advanced` is a **peer dependency**: hosts install it and
 * serve its WASM; the adapter never bundles it. `loadRiveRuntime()` is the only
 * module that names the package, and it reaches it through a dynamic `import()`
 * so a host that never renders a Rive appearance never downloads or evaluates
 * the runtime, and the `adapters/rive` entry stays tree-shakeable.
 *
 * The adapter is written against the small **structural** interfaces below —
 * not against the package's own types — for three reasons: the runtime is
 * optional at build time, tests can substitute a recording fake, and an older
 * runtime that lacks an optional method still type-checks. The shapes mirror
 * `@rive-app/canvas-advanced@2.54.0` (`rive_advanced.mjs.d.ts`), which is the
 * version this adapter was verified against:
 *
 *   - default export: `Rive({locateFile, wasmBinary}) => Promise<RiveCanvas>`
 *   - `runtime.load(Uint8Array) => Promise<File>`
 *   - `File.artboardByName(name)` / `artboardByIndex(i)` / `artboardCount()`
 *   - `Artboard.stateMachineByName(name)` / `stateMachineByIndex(i)` /
 *     `stateMachineCount()` / `advance(sec)` / `draw(renderer)` / `delete()`
 *   - `new runtime.StateMachineInstance(stateMachine, artboard)`
 *     with `inputCount()`, `input(i)`, `advance(sec)`, `delete()`
 *   - `SMIInput` with static `bool` / `number` / `trigger` type constants,
 *     `name`, `type`, `value` (get/set); a trigger fires through
 *     `asTrigger().fire()` (the `.d.ts`'s `SMIInput#fire()` is not implemented
 *     in 2.54.0 — see `RiveInputLike.fire`)
 *   - `runtime.makeRenderer(canvas) => renderer` with `beginFrame`/`clear`,
 *     `save`, `restore`, `align(fit, alignment, frame, content)`, `flush`,
 *     `delete`
 *   - `runtime.Fit` / `runtime.Alignment` enums
 */

/** Axis-aligned bounding box (the runtime's `AABB`). */
export interface RiveAabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** State-machine input type constants (`SMIInput.bool/number/trigger`). */
export interface RiveInputTypes {
  bool: number;
  number: number;
  trigger: number;
}

/** One state-machine input. */
export interface RiveInputLike {
  readonly name: string;
  readonly type: number;
  value: boolean | number | undefined;
  /**
   * Fires a trigger input; a no-op for boolean/number inputs.
   *
   * **Optional on purpose.** `@rive-app/canvas-advanced@2.54.0` declares
   * `fire()` on `SMIInput` in `rive_advanced.mjs.d.ts` but does not implement
   * it: the prototype has only `type`, `name`, `asBool`, `asNumber` and
   * `asTrigger`. The trigger pointer returned by `asTrigger()` is the object
   * that actually carries `fire()`, so callers must go through
   * `fireTriggerInput()` (adapter.ts) rather than calling this directly.
   */
  fire?(): void;
  asBool?(): RiveValueInputLike | null;
  asNumber?(): RiveValueInputLike | null;
  asTrigger?(): RiveInputLike | null;
}

/**
 * The value carrier returned by `SMIInput.asBool()` / `asNumber()` on the
 * runtime.
 *
 * **Why this exists:** `@rive-app/canvas-advanced@2.54.0` keeps an SMIInput's
 * value on these specialization pointers only — the base input has no `value`
 * property (`'value' in input === false`). Assigning `input.value = true`
 * creates a phantom JS property that never reaches the state machine; the
 * write must go through `asBool().value` / `asNumber().value` (see
 * `writeInputValue()` in adapter.ts).
 */
export interface RiveValueInputLike {
  value: boolean | number;
}

/** A state-machine instance (the thing the adapter advances and drives). */
export interface RiveStateMachineInstanceLike {
  /** State-machine name (the runtime exposes it; fakes may omit it). */
  readonly name?: string;
  inputCount(): number;
  input(index: number): RiveInputLike;
  advance(sec: number): boolean;
  /** Applies the advanced state to the artboard (newer runtimes). */
  advanceAndApply?(sec: number): boolean;
  delete(): void;
}

/** A renderer bound to a canvas. */
export interface RiveRendererLike {
  /** Starts a frame and clears the canvas (preferred over `clear`). */
  beginFrame?(clear?: boolean): void;
  /** Deprecated in the runtime in favour of `beginFrame`. */
  clear?(): void;
  save(): void;
  restore(): void;
  align(fit: unknown, alignment: unknown, frame: RiveAabb, content: RiveAabb): void;
  flush?(): void;
  delete(): void;
}

/** An artboard instance. */
export interface RiveArtboardLike {
  readonly name: string;
  readonly bounds: RiveAabb;
  readonly width?: number;
  readonly height?: number;
  stateMachineCount(): number;
  /** Returns a state-machine reference; `null`/`undefined` when the name is absent. */
  stateMachineByName(name: string): unknown;
  stateMachineByIndex(index: number): unknown;
  advance(sec: number): boolean;
  draw(renderer: unknown): void;
  delete(): void;
}

/** A loaded `.riv` file. */
export interface RiveFileLike {
  artboardCount(): number;
  artboardByIndex(index: number): RiveArtboardLike;
  artboardByName(name: string): RiveArtboardLike | null;
  /** Releases the wasm-side file reference. */
  unref(): void;
}

/** The runtime object `@rive-app/canvas-advanced`'s default export resolves to. */
export interface RiveRuntimeLike {
  load(buffer: Uint8Array): Promise<RiveFileLike>;
  makeRenderer(canvas: unknown, useOffscreenRenderer?: boolean): RiveRendererLike;
  StateMachineInstance: new (
    stateMachine: unknown,
    artboard: RiveArtboardLike,
  ) => RiveStateMachineInstanceLike;
  Fit: Record<string, number>;
  Alignment: Record<string, unknown>;
  SMIInput?: RiveInputTypes;
  /** Flushes the runtime's frame bookkeeping (call when driving frames yourself). */
  resolveAnimationFrame?(): void;
}

/** The runtime module's default export (`Rive(...)`). */
export type RiveRuntimeFactory = (options?: {
  locateFile?: (file: string) => string;
  wasmBinary?: ArrayBuffer;
}) => Promise<RiveRuntimeLike>;

/** Loads the runtime lazily. Injected in tests; defaults to the peer import. */
export type RiveRuntimeLoader = () => Promise<RiveRuntimeLike>;

/** Options for the default loader. */
export interface LoadRiveRuntimeOptions {
  /**
   * Resolves the runtime's WASM file name to a URL. Defaults to the name as-is
   * (relative to the document), which means hosts serve `rive.wasm` beside the
   * stage bundle.
   */
  locateFile?: (file: string) => string;
  /** Hand the WASM bytes in directly instead of letting the runtime fetch them. */
  wasmBinary?: ArrayBuffer;
}

/**
 * Thrown when the peer runtime cannot be loaded. The adapter wraps it in
 * `RiveAdapterError` so the stage's mount error path shows the poster/fallback.
 */
export class RiveRuntimeLoadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions | undefined);
    this.name = "RiveRuntimeLoadError";
  }
}

/**
 * Load the Rive peer runtime.
 *
 * The bare `import()` is the only static-ish reference to the package; bundlers
 * keep it as a lazy chunk (the package is external in this repo's build) and a
 * host without the peer installed can still ship every other variant.
 */
export async function loadRiveRuntime(
  options: LoadRiveRuntimeOptions = {},
): Promise<RiveRuntimeLike> {
  let module: unknown;
  try {
    module = await import("@rive-app/canvas-advanced");
  } catch (cause) {
    throw new RiveRuntimeLoadError(
      "the Rive runtime is not installed; add @rive-app/canvas-advanced to the host",
      { cause },
    );
  }

  const container = module as { default?: unknown };
  const factory = (container.default ?? module) as RiveRuntimeFactory | undefined;
  if (typeof factory !== "function") {
    throw new RiveRuntimeLoadError("the Rive runtime module has no callable export");
  }

  const runtimeOptions: {
    locateFile?: (file: string) => string;
    wasmBinary?: ArrayBuffer;
  } = {};
  if (options.locateFile) runtimeOptions.locateFile = options.locateFile;
  if (options.wasmBinary) runtimeOptions.wasmBinary = options.wasmBinary;

  let runtime: RiveRuntimeLike;
  try {
    runtime = await factory(
      runtimeOptions.locateFile || runtimeOptions.wasmBinary ? runtimeOptions : undefined,
    );
  } catch (cause) {
    throw new RiveRuntimeLoadError("the Rive runtime failed to initialize", { cause });
  }
  if (
    !runtime ||
    typeof runtime.load !== "function" ||
    typeof runtime.makeRenderer !== "function" ||
    typeof runtime.StateMachineInstance !== "function"
  ) {
    throw new RiveRuntimeLoadError("the Rive runtime object is missing required methods");
  }
  return runtime;
}
