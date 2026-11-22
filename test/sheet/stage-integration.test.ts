// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { resetAdapterRegistry } from "../../src/adapter.js";
import { createStage, type Stage } from "../../src/stage.js";
import { SheetAdapter } from "../../src/adapters/sheet/index.js";
import { FakeSurfaceFactory } from "./fakes.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";

const manifest = {
  id: "binding-1",
  variant: "sheet",
  background_token: "studio",
  entries: {
    neutral: {
      poster: "/poster-neutral.webp",
      sources: [{ url: "/neutral.mp4", mime: "video/mp4", kind: "clip" }],
    },
    joy: {
      poster: "/poster-joy.webp",
      sources: [{ url: "/joy.mp4", mime: "video/mp4", kind: "clip" }],
    },
  },
};

let stage: Stage | null = null;

afterEach(() => {
  stage?.destroy();
  stage = null;
  resetAdapterRegistry();
});

describe("createStage integration", () => {
  it("drives the sheet adapter through the core tick order", async () => {
    const surfaces = new FakeSurfaceFactory();
    stage = await createStage({
      variant: "sheet",
      manifest,
      canvas: document.createElement("div"),
      transitionMs: 300,
      now: () => 0,
      adapterOptions: {
        surfaces,
        fetchBytes: async () => new ArrayBuffer(16),
        decodePoster: async (url: string, key: string) => ({
          key,
          url,
          image: { fake: true },
          width: 512,
          height: 512,
        }),
        reducedMotion: false,
        lowPower: false,
        log: () => {},
      },
    });

    const adapter = stage.adapter as SheetAdapter;
    surfaces.liveVideo()?.fireFirstFrame();
    expect(adapter.getDiagnostics().targetKey).toBe("neutral");
    expect(adapter.getDiagnostics().phase).toBe("settled");

    stage.dispatch({
      type: "AI_EXPRESSION_UPDATE",
      payload: {
        entity_id: ENTITY,
        emotional_state: "joy",
        facial_expression: "smile",
        expression_key: "joy",
      },
      t: 0,
    });
    stage.tick(0);
    expect(adapter.getDiagnostics().phase).toBe("fade");
    expect(adapter.getDiagnostics().targetKey).toBe("joy");
    expect(adapter.getDiagnostics().resident.liveDecoders).toBe(0);

    stage.tick(150);
    expect(adapter.getDiagnostics().phase).toBe("fade");
    stage.tick(300);
    expect(adapter.getDiagnostics().phase).toBe("play");
    expect(surfaces.liveVideo()?.sources[0]?.url).toBe("/joy.mp4");

    surfaces.liveVideo()?.fireFirstFrame();
    expect(adapter.getDiagnostics().phase).toBe("settled");
    expect(adapter.getDiagnostics().resident.liveDecoderHighWater).toBe(1);
    expect(() => adapter.getDiagnostics().resident.liveDecoders).not.toThrow();
  });
});
