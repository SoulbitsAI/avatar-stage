import { afterEach, describe, expect, it } from "vitest";

import {
  registerAdapter,
  unregisterAdapter,
  type AdapterCreateOptions,
  type AppearanceManifest,
  type StageAdapter,
} from "../src/adapter.js";
import type { AvatarStageState } from "../src/reducer.js";
import { createStage } from "../src/stage.js";
import type { StageHostEvent } from "../src/texture.js";
import type { ViewApplyOptions, ViewApplyResult } from "../src/view.js";

class HostEventAdapter implements StageAdapter {
  readonly variant = "host-events";
  options: AdapterCreateOptions | null = null;

  mount(): void {}
  update(_state: AvatarStageState, _dtMs: number): void {}
  setSpeaking(): void {}
  loadAppearance(_manifest: AppearanceManifest): void {}
  transition(): void {}
  setView(_view: unknown, _options?: ViewApplyOptions): ViewApplyResult {
    return { ok: false, code: "unsupported", reason: "test" };
  }
  destroy(): void {}
}

function manifest(): AppearanceManifest {
  return { id: "binding-1", variant: "host-events" };
}

afterEach(() => {
  unregisterAdapter("host-events");
});

describe("stage host events (0.8.0)", () => {
  it("forwards adapter-emitted host events to onEvent and async adapter errors to onError", async () => {
    const adapter = new HostEventAdapter();
    registerAdapter(
      "host-events",
      (options) => {
        adapter.options = options;
        return adapter;
      },
      { override: true },
    );
    const events: StageHostEvent[] = [];
    const errors: unknown[] = [];
    const stage = await createStage({
      variant: "host-events",
      manifest: manifest(),
      now: () => 0,
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error),
    });

    const notice = {
      type: "texture_quality" as const,
      payload: {
        quality: "low" as const,
        cap: 512,
        shrunk: 3,
        estimated_bytes: 123456,
        reason: "level" as const,
      },
    };
    adapter.options?.emitEvent?.(notice);
    const error = Object.assign(new Error("too detailed"), {
      code: "texture_memory_exhausted",
    });
    adapter.options?.reportError?.(error);

    expect(events).toEqual([notice]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "texture_memory_exhausted" });

    stage.destroy();
    adapter.options?.emitEvent?.(notice);
    adapter.options?.reportError?.(error);
    // Destroyed stage does not forward further adapter callbacks.
    expect(events).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });
});
