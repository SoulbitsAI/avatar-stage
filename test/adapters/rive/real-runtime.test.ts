/**
 * Real-runtime regression for the adapter's trigger writes.
 *
 * `@rive-app/canvas-advanced@2.54.0` is the runtime the stage pins, and it does
 * **not** implement the `SMIInput#fire()` its `.d.ts` declares: the prototype is
 * `{type, name, asBool, asNumber, asTrigger}`. `input.fire()` therefore threw
 * (inside `safe()`, silently) and `on_speak`/`on_listen`/`on_think` never fired.
 * The runtime-safe call is `input.asTrigger().fire()`, which is what
 * `fireTriggerInput()` resolves.
 *
 * This test loads the pinned wasm runtime in Node — no DOM, no canvas, the same
 * approach as `avatar-assets/draconia/rigs/_toolchain/riggen/lib/headless-runtime-check.mjs` —
 * and drives the real `plumbing-rig.riv` fixture (28 inputs; the three activity
 * triggers with 100 ms accent states in layer `L4_props`). Firing a trigger is
 * observed through `StateMachineInstance.stateChangedCount()` /
 * `stateChangedNameByIndex()`, which report the transitions the advance took.
 *
 * The fixture is the generator's own test rig (placeholder art, test-only
 * provenance — see `test/fixtures/README.md`).
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fireTriggerInput, writeInputValue } from "../../../src/adapters/rive/adapter.js";
import type { RiveInputLike } from "../../../src/adapters/rive/runtime.js";

/** The fixture's trigger input -> the state its accent layer transitions to. */
const ACTIVITY_TRIGGERS: Record<string, string> = {
  on_speak: "props_speaking",
  on_listen: "props_listening",
  on_think: "props_thinking",
};

/** The state machine the fixture declares (`Main`, per the rig manifest). */
const STATE_MACHINE = "Main";

/** How long to advance so the five state-machine layers settle before a write. */
const SETTLE_SECONDS = 0.05;

interface RealArtboard {
  readonly name: string;
  defaultArtboard?: never;
  stateMachineByName(name: string): unknown;
  advance(sec: number): boolean;
  delete(): void;
}

interface RealFile {
  defaultArtboard(): RealArtboard;
  unref?: () => void;
}

interface RealStateMachineInstance {
  inputCount(): number;
  input(index: number): RiveInputLike;
  advance(sec: number): boolean;
  stateChangedCount(): number;
  stateChangedNameByIndex(index: number): string;
  delete(): void;
}

interface RealRuntime {
  SMIInput: { bool: number; number: number; trigger: number };
  load(bytes: Uint8Array): Promise<RealFile | RealFile[]>;
  StateMachineInstance: new (stateMachine: unknown, artboard: RealArtboard) => RealStateMachineInstance;
}

let runtime: RealRuntime | null = null;
let rivBytes: Uint8Array | null = null;

/** Resolve the peer package's entry (`canvas_advanced.mjs`), if installed. */
function resolvePeerEntry(): string | null {
  try {
    return createRequire(import.meta.url).resolve("@rive-app/canvas-advanced");
  } catch {
    return null;
  }
}

/** `file:` URL for an absolute Windows or POSIX path (no `node:url` types here). */
function toFileUrl(absolutePath: string): URL {
  return new URL(`file:///${absolutePath.replace(/\\/g, "/").replace(/^\/+/, "")}`);
}

const peerEntry = resolvePeerEntry();
const skipReason = peerEntry === null ? "@rive-app/canvas-advanced is not installed (optional peer)" : null;
const FIXTURE = new URL("../../fixtures/plumbing-rig.riv", import.meta.url);

beforeAll(async () => {
  if (peerEntry === null) return;
  // The wasm sits beside the resolved entry; the package is a devDependency
  // here, so this is the pinned build the adapter ships against.
  const entryDir = peerEntry.replace(/[\\/][^\\/]+$/, "");
  const wasmBinary = readFileSync(new URL("rive.wasm", toFileUrl(`${entryDir}/`)));
  const loaded = (await import(/* @vite-ignore */ toFileUrl(peerEntry).href)) as { default?: unknown };
  const factory = (loaded.default ?? loaded) as unknown as (options: {
    wasmBinary: Uint8Array;
    print?: () => void;
    printErr?: () => void;
  }) => Promise<RealRuntime>;
  runtime = await factory({ wasmBinary, print: () => {}, printErr: () => {} });
  rivBytes = new Uint8Array(readFileSync(FIXTURE));
}, 120_000);

afterAll(() => {
  runtime = null;
  rivBytes = null;
});

/** Open the fixture's state machine; the caller deletes both refs. */
async function openSession(): Promise<{
  file: RealFile;
  artboard: RealArtboard;
  stateMachine: RealStateMachineInstance;
}> {
  if (!runtime || !rivBytes) throw new Error(skipReason ?? "runtime did not load");
  const loaded = await runtime.load(rivBytes);
  const file = Array.isArray(loaded) ? loaded[0]! : loaded;
  const artboard = file.defaultArtboard();
  const stateMachineRef = artboard.stateMachineByName(STATE_MACHINE);
  expect(stateMachineRef, `state machine "${STATE_MACHINE}" in the fixture`).toBeTruthy();
  const stateMachine = new runtime.StateMachineInstance(stateMachineRef, artboard);
  // Enter the five layers so the next advance reports only what we drive.
  stateMachine.advance(SETTLE_SECONDS);
  artboard.advance(SETTLE_SECONDS);
  return { file, artboard, stateMachine };
}

function closeSession(session: {
  file: RealFile;
  artboard: RealArtboard;
  stateMachine: RealStateMachineInstance;
}): void {
  session.stateMachine.delete();
  session.artboard.delete();
  session.file.unref?.();
}

/** The transitions the next advance takes, in order (empty for none). */
function advanceAndReadChanges(session: {
  artboard: RealArtboard;
  stateMachine: RealStateMachineInstance;
}): string[] {
  session.stateMachine.advance(SETTLE_SECONDS);
  session.artboard.advance(SETTLE_SECONDS);
  const names: string[] = [];
  for (let i = 0; i < session.stateMachine.stateChangedCount(); i += 1) {
    names.push(session.stateMachine.stateChangedNameByIndex(i));
  }
  return names;
}

function triggerInputs(session: { stateMachine: RealStateMachineInstance }): Map<string, RiveInputLike> {
  const found = new Map<string, RiveInputLike>();
  if (!runtime) return found;
  for (let i = 0; i < session.stateMachine.inputCount(); i += 1) {
    const candidate = session.stateMachine.input(i);
    if (candidate.type === runtime.SMIInput.trigger && candidate.name !== "") {
      found.set(candidate.name, candidate);
    }
  }
  return found;
}

describe.skipIf(skipReason !== null)("pinned runtime value writes (@rive-app/canvas-advanced 2.54.0)", () => {
  /** Find one input by name (the fixture declares all 28). */
  function findInput(
    session: { stateMachine: RealStateMachineInstance },
    name: string,
  ): RiveInputLike | null {
    for (let i = 0; i < session.stateMachine.inputCount(); i += 1) {
      const candidate = session.stateMachine.input(i);
      if (candidate.name === name) return candidate;
    }
    return null;
  }

  it("has no flat SMIInput#value: the value lives on the asBool()/asNumber() pointer", async () => {
    const session = await openSession();
    try {
      const joy = findInput(session, "expr_joy")!;
      const mouth = findInput(session, "mouth_aa")!;
      // If these ever exist, the runtime grew a flat value — re-check the helper.
      expect("value" in joy).toBe(false);
      expect("value" in mouth).toBe(false);
      expect(typeof joy.asBool?.()?.value).toBe("boolean");
      expect(typeof mouth.asNumber?.()?.value).toBe("number");
      // A specialization for another kind returns null (kind detection relies on it).
      expect(joy.asNumber?.() ?? null).toBeNull();
      expect(mouth.asBool?.() ?? null).toBeNull();
    } finally {
      closeSession(session);
    }
  });

  it("enters expr_joy when a boolean is written through writeInputValue", async () => {
    const session = await openSession();
    try {
      const joy = findInput(session, "expr_joy")!;
      const neutral = findInput(session, "expr_neutral")!;

      expect(writeInputValue(neutral, "bool", false)).toBe(true);
      expect(writeInputValue(joy, "bool", true)).toBe(true);
      expect(advanceAndReadChanges(session)).toEqual(["expr_joy"]);
    } finally {
      closeSession(session);
    }
  });

  it("enters the vowel mouth state when a number is written through writeInputValue", async () => {
    const session = await openSession();
    try {
      const mouth = findInput(session, "mouth_aa")!;
      expect(writeInputValue(mouth, "number", 0.9)).toBe(true);
      expect(advanceAndReadChanges(session)).toEqual(["v_aa"]);
    } finally {
      closeSession(session);
    }
  });

  it("refuses a write of the wrong kind instead of creating a phantom value", async () => {
    const session = await openSession();
    try {
      const joy = findInput(session, "expr_joy")!;
      expect(writeInputValue(joy, "number", 1)).toBe(false);
      expect("value" in joy).toBe(false);
    } finally {
      closeSession(session);
    }
  });
});

describe.skipIf(skipReason !== null)("pinned runtime triggers (@rive-app/canvas-advanced 2.54.0)", () => {
  it("exposes the three activity triggers with the runtime shape the fix handles", async () => {
    const session = await openSession();
    try {
      const triggers = triggerInputs(session);
      expect([...triggers.keys()]).toEqual(Object.keys(ACTIVITY_TRIGGERS));
      const onSpeak = triggers.get("on_speak")!;
      // The `.d.ts` claims SMIInput#fire(); this pinned build does not have it.
      // If this assertion ever fails, the runtime changed — re-evaluate the fix.
      expect((onSpeak as { fire?: unknown }).fire).toBeUndefined();
      expect(typeof onSpeak.asTrigger).toBe("function");
      expect(typeof onSpeak.asTrigger?.()?.fire).toBe("function");
    } finally {
      closeSession(session);
    }
  });

  it("leaves the accent layer idle when no trigger fires (control)", async () => {
    const session = await openSession();
    try {
      expect(advanceAndReadChanges(session)).toEqual([]);
    } finally {
      closeSession(session);
    }
  });

  it.each(Object.entries(ACTIVITY_TRIGGERS))(
    "fires %s through fireTriggerInput and enters %s",
    async (inputName, expectedState) => {
      const session = await openSession();
      try {
        const input = triggerInputs(session).get(inputName);
        expect(input, `trigger "${inputName}" in the fixture`).toBeTruthy();

        expect(fireTriggerInput(input!)).toBe(true);
        expect(advanceAndReadChanges(session)).toEqual([expectedState]);
      } finally {
        closeSession(session);
      }
    },
    60_000,
  );

  it("reports false (no throw) when the runtime exposes no fire path at all", () => {
    // A structurally-valid input with neither `fire` nor a firing `asTrigger()`
    // pointer: the adapter must count no fire rather than crash the frame.
    const inert: RiveInputLike = {
      name: "on_speak",
      type: runtime?.SMIInput.trigger ?? 58,
      value: undefined,
      asTrigger: () => ({ name: "on_speak", type: 58, value: undefined }),
    };
    expect(fireTriggerInput(inert)).toBe(false);
  });
});
