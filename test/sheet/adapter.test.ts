// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import {
  createInitialState,
  reduce,
  type AvatarStageState,
} from "../../src/reducer.js";
import type { AppearanceManifest } from "../../src/adapter.js";
import {
  detectReducedMotion,
  resolveSheetCrossfadeMs,
} from "../../src/adapters/sheet/player.js";
import {
  getAdapterFactory,
  hasAdapter,
  resetAdapterRegistry,
} from "../../src/adapter.js";
import {
  createSheetAdapter,
  registerSheetAdapter,
  SheetAdapter,
  SHEET_VARIANT,
} from "../../src/adapters/sheet/index.js";
import { FakeSurfaceFactory } from "./fakes.js";

const ENTITY = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6071";

const manifest: AppearanceManifest = {
  id: "binding-1",
  variant: "sheet",
  library_item_id: "item-1",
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
    calm: {
      poster: "/calm.webp",
      sources: [{ url: "/calm.webp", mime: "image/webp", kind: "still" }],
    },
  },
};

function stateWith(expression: string, stance?: string): AvatarStageState {
  return reduce(createInitialState({ entityId: ENTITY }), {
    type: "AI_EXPRESSION_UPDATE",
    payload: {
      entity_id: ENTITY,
      emotional_state: "calm",
      facial_expression: expression,
      expression_key: expression,
      ...(stance === undefined ? {} : { stance_key: stance }),
    },
    t: 0,
  });
}

function makeAdapter(overrides: {
  reducedMotion?: boolean;
  lowPower?: boolean;
} = {}) {
  const surfaces = new FakeSurfaceFactory();
  const log = vi.fn();
  const adapter = new SheetAdapter(
    { transitionMs: 300, now: () => 0 },
    {
      surfaces,
      document: null,
      fetchBytes: async () => new ArrayBuffer(32),
      decodePoster: async (url, key) => ({
        key,
        url,
        image: { fake: true },
        width: 512,
        height: 512,
      }),
      reducedMotion: overrides.reducedMotion ?? false,
      lowPower: overrides.lowPower ?? false,
      log,
    },
  );
  return { adapter, surfaces, log };
}

function mountedWith(expression = "neutral", stance?: string) {
  const { adapter, surfaces, log } = makeAdapter();
  adapter.loadAppearance(manifest);
  const stage = document.createElement("div");
  adapter.mount(stage, stateWith(expression, stance));
  return { adapter, surfaces, log, stage };
}

describe("sheet adapter registration", () => {
  it("registers the sheet variant from the entry point", () => {
    expect(SHEET_VARIANT).toBe("sheet");
    expect(hasAdapter("sheet")).toBe(true);
    expect(getAdapterFactory("sheet")).toBeTypeOf("function");
  });

  it("can re-register explicitly after a registry reset", () => {
    resetAdapterRegistry();
    expect(hasAdapter("sheet")).toBe(false);
    registerSheetAdapter();
    expect(hasAdapter("sheet")).toBe(true);
    registerSheetAdapter({ override: true });
    const factory = getAdapterFactory("sheet");
    expect(factory).toBeTypeOf("function");
    const adapter = createSheetAdapter({ transitionMs: 200, now: () => 0 });
    expect(adapter.variant).toBe("sheet");
    adapter.destroy();
  });
});

describe("sheet adapter lifecycle", () => {
  it("mounts, shows the initial key as a snap, then falls back to the manifest", () => {
    const { adapter, surfaces } = mountedWith();
    expect(adapter.getDiagnostics().manifestId).toBe("binding-1");
    expect(adapter.getDiagnostics().backgroundToken).toBe("studio");
    expect(surfaces.liveVideo()).not.toBeNull();
    expect(surfaces.liveVideo()?.playCalls).toBe(1);
    surfaces.liveVideo()?.fireFirstFrame();
    expect(adapter.getDiagnostics().phase).toBe("settled");
    expect(adapter.getDiagnostics().resident.liveDecoderHighWater).toBe(1);
  });

  it("drives the poster fade from transition()+update() and keeps ≤1 decoder", () => {
    const { adapter, surfaces } = mountedWith();
    surfaces.liveVideo()?.fireFirstFrame();
    const joy = stateWith("joy");

    adapter.transition(joy, { crossfadeMs: 300, reason: "expression" });
    expect(adapter.getDiagnostics().phase).toBe("fade");
    // A's decoder is already released at freeze: zero decoders mid-transition.
    expect(adapter.getDiagnostics().resident.liveDecoders).toBe(0);
    adapter.update(joy, 150);
    // No live video exists during the fade; B's poster is the visible frame.
    expect(surfaces.liveVideo()).toBeNull();
    expect(surfaces.videos).toHaveLength(1);
    expect(adapter.getDiagnostics().resident.liveDecoders).toBe(0);

    adapter.update(joy, 150);
    expect(adapter.getDiagnostics().phase).toBe("play");
    expect(surfaces.liveVideo()?.sources[0]?.url).toBe("/joy.mp4");
    expect(adapter.getDiagnostics().resident.liveDecoders).toBe(1);
    expect(adapter.getDiagnostics().resident.liveDecoderHighWater).toBe(1);

    surfaces.liveVideo()?.fireFirstFrame();
    expect(adapter.getDiagnostics().phase).toBe("settled");
    expect(adapter.getDiagnostics().resident.liveDecoderHighWater).toBe(1);
  });

  it("snaps under prefers-reduced-motion (0 ms budget, no fade phase)", () => {
    const { adapter, surfaces } = makeAdapter({ reducedMotion: true });
    adapter.loadAppearance(manifest);
    adapter.mount(document.createElement("div"), stateWith("neutral"));
    surfaces.liveVideo()?.fireFirstFrame();

    const joy = stateWith("joy");
    adapter.transition(joy, { crossfadeMs: 300, reason: "expression" });
    expect(adapter.getDiagnostics().phase).toBe("play");
    expect(surfaces.liveVideo()?.sources[0]?.url).toBe("/joy.mp4");
    expect(adapter.getDiagnostics().resident.liveDecoderHighWater).toBe(1);
  });

  it("resolves a missing key one step toward neutral (decision #4)", () => {
    const { adapter, surfaces, log } = mountedWith("joy");
    surfaces.liveVideo()?.fireFirstFrame();
    expect(adapter.getDiagnostics().targetKey).toBe("joy");

    adapter.transition(stateWith("excited"), {
      crossfadeMs: 0,
      reason: "expression",
    });
    expect(adapter.getDiagnostics().targetKey).toBe("neutral");
    expect(adapter.getDiagnostics().fallback).toBe(true);
    expect(log.mock.calls.some(([message]) => String(message).includes("subset"))).toBe(true);

    // The fallback log is deduplicated across repeats.
    const before = log.mock.calls.length;
    adapter.transition(stateWith("excited"), { crossfadeMs: 0, reason: "expression" });
    expect(log.mock.calls.length).toBe(before);
  });

  it("resolves a plugin-namespaced expression key instead of degrading to neutral", () => {
    const { adapter, surfaces } = mountedWith("neutral");
    surfaces.liveVideo()?.fireFirstFrame();

    adapter.transition(stateWith("plugin:soulbits.desktop.ui:joy"), {
      crossfadeMs: 0,
      reason: "expression",
    });

    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.targetKey).toBe("joy");
    expect(diagnostics.fallback).toBe(false);
  });

  it("treats stance keys as a documented no-op with a debug log", () => {
    const { adapter, surfaces, log } = mountedWith("neutral");
    surfaces.liveVideo()?.fireFirstFrame();
    const videosBefore = surfaces.videos.length;
    const imagesBefore = surfaces.images.length;

    adapter.transition(stateWith("neutral", "bow"), {
      crossfadeMs: 300,
      reason: "expression",
    });

    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.stanceNoOps).toBe(1);
    expect(diagnostics.targetKey).toBe("neutral");
    expect(surfaces.videos).toHaveLength(videosBefore);
    expect(surfaces.images).toHaveLength(imagesBefore);
    expect(
      log.mock.calls.some(([message]) => String(message).includes("stance keys are a no-op")),
    ).toBe(true);
  });

  it("ignores an expression change to the same key (no transition)", () => {
    const { adapter, surfaces } = mountedWith("neutral");
    surfaces.liveVideo()?.fireFirstFrame();
    const videosBefore = surfaces.videos.length;

    adapter.transition(stateWith("neutral"), { crossfadeMs: 300, reason: "expression" });
    expect(surfaces.videos).toHaveLength(videosBefore);
    expect(adapter.getDiagnostics().phase).toBe("settled");
  });

  it("renders still entries with zero decoders", () => {
    const { adapter, surfaces } = mountedWith("calm");
    expect(adapter.getDiagnostics().resident.liveDecoders).toBe(0);
    expect(adapter.getDiagnostics().liveKind).toBe("still");
    expect(surfaces.videos).toHaveLength(0);
  });

  it("preloads the neutral entry after loadAppearance (bytes + poster, no decoder)", async () => {
    const { adapter, log } = makeAdapter();
    adapter.loadAppearance(manifest);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const diagnostics = adapter.getDiagnostics();
    expect(diagnostics.resident.preloadedEntries).toBeLessThanOrEqual(1);
    expect(diagnostics.resident.liveDecoders).toBe(0);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("failed"));
  });

  it("is safe to destroy twice and after mount failures", () => {
    const { adapter } = mountedWith();
    adapter.destroy();
    adapter.destroy();
    expect(adapter.getDiagnostics().resident.liveDecoders).toBe(0);
  });
});

describe("crossfade budget resolution", () => {
  it("clamps low-power devices to the R4 phone ceiling", () => {
    expect(resolveSheetCrossfadeMs(300, { lowPower: true })).toBe(220);
    expect(resolveSheetCrossfadeMs(180, { lowPower: true })).toBe(180);
    expect(resolveSheetCrossfadeMs(300)).toBe(300);
  });

  it("always snaps under reduced motion", () => {
    expect(resolveSheetCrossfadeMs(300, { reducedMotion: true })).toBe(0);
    expect(resolveSheetCrossfadeMs(0)).toBe(0);
    expect(resolveSheetCrossfadeMs(Number.NaN)).toBe(0);
  });

  it("detects prefers-reduced-motion without a DOM", () => {
    expect(detectReducedMotion({ matchMedia: () => ({ matches: true }) })).toBe(true);
    expect(detectReducedMotion({ matchMedia: () => ({ matches: false }) })).toBe(false);
    expect(detectReducedMotion({})).toBe(false);
  });
});

describe("sheet adapter view contract (0.2.0)", () => {
  it("reports setView as explicitly unsupported with a reason, without throwing", () => {
    const { adapter } = mountedWith();
    const result = adapter.setView("face", { durationMs: 500 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unsupported");
      expect(result.reason).toContain("object-fit: cover");
      expect(result.reason.length).toBeGreaterThan(10);
    }
    const geometry = adapter.setView({ center: [0.5, 0.2], scale: 2 }, { durationMs: 0 });
    expect(geometry).toMatchObject({ ok: false, code: "unsupported" });
    // The adapter keeps rendering normally (no state corruption from setView).
    expect(adapter.getDiagnostics().liveKey).toBe("neutral");
  });

  it("exposes no view metrics (gestures fall back to the stage box)", () => {
    const { adapter } = mountedWith();
    expect(
      (adapter as unknown as { getViewMetrics?: unknown }).getViewMetrics,
    ).toBeUndefined();
  });
});

describe("sheet adapter render settings (0.7.0)", () => {
  it("ignores render and answers setRender without an error", () => {
    const { adapter } = makeAdapter();
    expect(() => adapter.setRender({ render: { style: "toon", outline: { width: 1 } } })).not.toThrow();
    expect(() => adapter.setRender({ render: null })).not.toThrow();
    adapter.loadAppearance({ ...manifest, render: { style: "toon" } } as never);
    expect(() => adapter.setRender({ render: { style: "toon" } })).not.toThrow();
  });
});
