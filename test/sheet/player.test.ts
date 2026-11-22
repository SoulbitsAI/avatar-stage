// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { parseSheetManifest } from "../../src/adapters/sheet/manifest.js";
import {
  createDomSheetSurfaceFactory,
  createSheetEntryPlayer,
  SheetPlayer,
  type SheetVideoElement,
} from "../../src/adapters/sheet/player.js";
import { SheetResidentManager } from "../../src/adapters/sheet/resident.js";
import { FakeSurfaceFactory } from "./fakes.js";

const entries = {
  neutral: {
    poster: "/poster-neutral.webp",
    sources: [{ url: "/neutral.mp4", mime: "video/mp4", kind: "clip" }],
  },
  joy: {
    poster: "/poster-joy.webp",
    sources: [
      { url: "/joy.webm", mime: "video/webm", kind: "clip" },
      { url: "/joy.mp4", mime: "video/mp4", kind: "clip" },
    ],
  },
  calm: {
    poster: "/calm.webp",
    sources: [{ url: "/calm.webp", mime: "image/webp", kind: "still" }],
  },
};

function setup() {
  const surfaces = new FakeSurfaceFactory();
  const resident = new SheetResidentManager({
    createPlayer: (entry) => createSheetEntryPlayer(entry, surfaces),
    fetchBytes: async () => new ArrayBuffer(16),
    decodePoster: async (url, key) => ({
      key,
      url,
      image: { fake: true },
      width: 512,
      height: 512,
    }),
  });
  const manifest = parseSheetManifest({ entries });
  resident.setManifest(manifest.entries);
  const player = new SheetPlayer({ surfaces, resident });
  const stage = document.createElement("div");
  player.mount(stage);
  player.setManifest(manifest);
  return { surfaces, resident, player, manifest };
}

/** Bring the player to a settled clip entry. */
function settledOn(player: SheetPlayer, surfaces: FakeSurfaceFactory, key: string) {
  player.show(key, { crossfadeMs: 0, reason: "initial" });
  const video = surfaces.liveVideo();
  video?.fireFirstFrame();
  return video;
}

describe("DOM surface factory", () => {
  const quietVideo = (): SheetVideoElement => {
    const element = document.createElement("video");
    // jsdom's media methods are unimplemented stubs; keep the test output quiet.
    element.load = () => {};
    element.pause = () => {};
    return element as unknown as SheetVideoElement;
  };

  it("configures every clip for muted, inline, remote-playback-disabled looping", () => {
    const factory = createDomSheetSurfaceFactory({
      document,
      createVideoElement: quietVideo,
    });
    const surface = factory.createVideo(
      [
        { url: "/x.mp4", mime: "video/mp4", kind: "clip", stacked: false },
      ],
      { stacked: false, poster: "/x.webp" },
    );

    expect(surface.video.muted).toBe(true);
    expect(surface.video.playsInline).toBe(true);
    expect(surface.video.disableRemotePlayback).toBe(true);
    expect(surface.video.loop).toBe(true);
    expect(surface.video.preload).toBe("auto");
    const element = surface.element as HTMLVideoElement;
    expect(element.getAttribute("poster")).toBe("/x.webp");
    expect(element.getAttribute("playsinline")).toBe("");
    expect(element.style.opacity).toBe("1");
    expect(surface.video.currentTime).toBe(0);
    surface.remove();
  });

  it("adds ordered <source> children for multi-source clips (MP4 first)", () => {
    const factory = createDomSheetSurfaceFactory({
      document,
      createVideoElement: quietVideo,
    });
    const surface = factory.createVideo(
      [
        { url: "/x.mp4", mime: "video/mp4", kind: "clip", stacked: false },
        { url: "/x.webm", mime: "video/webm", kind: "clip", stacked: false },
      ],
      { stacked: false, poster: null },
    );
    const element = surface.element as HTMLVideoElement;
    const children = Array.from(element.querySelectorAll("source")).map((source) =>
      source.getAttribute("src"),
    );
    expect(children).toEqual(["/x.mp4", "/x.webm"]);
    surface.remove();
  });
});

describe("poster-fade transition (freeze -> poster -> fade -> play -> rVFC)", () => {
  it("follows the R4 order and never needs two decoders", () => {
    const { player, surfaces, resident } = setup();
    const neutralVideo = settledOn(player, surfaces, "neutral");
    expect(player.snapshot().phase).toBe("settled");
    expect(neutralVideo?.video.muted).toBe(true);
    expect(neutralVideo?.video.playsInline).toBe(true);
    expect(neutralVideo?.video.disableRemotePlayback).toBe(true);
    expect(neutralVideo?.video.loop).toBe(true);

    const surfaceCountBefore = surfaces.videos.length;
    expect(player.show("joy", { crossfadeMs: 300, reason: "expression" })).toBe(true);

    // 1. Freeze: A paused and captured, its decoder released.
    expect(player.snapshot().phase).toBe("fade");
    expect(neutralVideo?.pauseCalls).toBe(1);
    expect(neutralVideo?.removed).toBe(true);
    expect(surfaces.captureFrozenCalls).toBe(1);
    expect(resident.stats().liveDecoders).toBe(0);

    // 2. Poster visible at opacity 0; no new decoder yet.
    const poster = surfaces.visiblePoster();
    expect(poster?.url).toBe("/poster-joy.webp");
    expect(poster?.opacity).toBe(0);
    expect(surfaces.videos).toHaveLength(surfaceCountBefore);

    // 3. Half-way through the fade: still no decoder.
    player.advance(150);
    expect(player.snapshot().phase).toBe("fade");
    expect(poster?.opacity).toBeCloseTo(0.5, 5);
    expect(surfaces.videos).toHaveLength(surfaceCountBefore);
    expect(resident.stats().liveDecoders).toBe(0);

    // 4. Fade finished -> B's video is created and played *behind* the poster.
    player.advance(150);
    expect(player.snapshot().phase).toBe("play");
    expect(surfaces.videos).toHaveLength(surfaceCountBefore + 1);
    const joyVideo = surfaces.liveVideo();
    expect(joyVideo?.playCalls).toBe(1);
    expect(joyVideo?.opacity).toBe(1);
    expect(poster?.removed).toBe(false);
    expect(resident.stats().liveDecoders).toBe(1);
    expect(resident.stats().liveDecoderHighWater).toBe(1);

    // 5. rVFC handoff: only the first real frame drops the poster.
    expect(player.snapshot().posterHandoffs).toBe(1); // neutral's own handoff
    joyVideo?.fireFirstFrame();
    expect(poster?.removed).toBe(true);
    const snapshot = player.snapshot();
    expect(snapshot.phase).toBe("settled");
    expect(snapshot.liveKey).toBe("joy");
    expect(snapshot.posterHandoffs).toBe(2);
    expect(snapshot.firstFrameCount).toBe(2);
    expect(resident.stats().liveDecoderHighWater).toBe(1);
    expect(() => resident.assertBudget()).not.toThrow();
  });

  it("orders sources MP4-first inside the created video", () => {
    const { player, surfaces } = setup();
    settledOn(player, surfaces, "neutral");
    player.show("joy", { crossfadeMs: 0, reason: "expression" });
    const joyVideo = surfaces.liveVideo();
    expect(joyVideo?.sources.map((source) => source.url)).toEqual(["/joy.mp4", "/joy.webm"]);
  });

  it("snaps when the budget is 0 (reduced motion): no fade phase to advance", () => {
    const { player, surfaces } = setup();
    settledOn(player, surfaces, "neutral");
    player.show("joy", { crossfadeMs: 0, reason: "expression" });

    expect(player.snapshot().phase).toBe("play");
    expect(surfaces.liveVideo()?.playCalls).toBe(1);
    expect(surfaces.visiblePoster()?.opacity).toBe(1);
    // The poster stays until the first frame even on a snap.
    surfaces.liveVideo()?.fireFirstFrame();
    expect(player.snapshot().phase).toBe("settled");
    expect(surfaces.visiblePoster()).toBeNull();
  });

  it("treats an expression change to the same key as a no-op", () => {
    const { player, surfaces } = setup();
    settledOn(player, surfaces, "neutral");
    const videoCount = surfaces.videos.length;
    const imageCount = surfaces.images.length;

    expect(player.show("neutral", { crossfadeMs: 300, reason: "expression" })).toBe(false);
    expect(surfaces.videos).toHaveLength(videoCount);
    expect(surfaces.images).toHaveLength(imageCount);
    expect(player.snapshot().phase).toBe("settled");
  });

  it("handles still entries without any decoder", () => {
    const { player, surfaces, resident } = setup();
    settledOn(player, surfaces, "neutral");
    player.show("calm", { crossfadeMs: 0, reason: "expression" });

    expect(player.snapshot().phase).toBe("settled");
    expect(resident.stats().liveDecoders).toBe(0);
    expect(surfaces.videos).toHaveLength(1); // only the frozen neutral video
    const still = surfaces.images.find(
      (image) => image.role === "still" && !image.removed,
    );
    expect(still?.opacity).toBe(1);
    expect(surfaces.images.some((image) => image.role === "still" && !image.removed)).toBe(true);
    expect(player.snapshot().liveKind).toBe("still");
  });

  it("never seeks: loop is on and currentTime is never written", () => {
    const { player, surfaces } = setup();
    settledOn(player, surfaces, "neutral");
    player.show("joy", { crossfadeMs: 300, reason: "expression" });
    player.advance(300);
    const joyVideo = surfaces.liveVideo();
    joyVideo?.fireFirstFrame();

    expect(joyVideo?.video.loop).toBe(true);
    expect(joyVideo?.video.currentTimeWrites).toBe(0);
    expect(joyVideo?.video.currentTime).toBe(0);
  });

  it("still completes the transition when no frame can be captured", () => {
    const { player, surfaces, resident } = setup();
    surfaces.captureEnabled = false;
    settledOn(player, surfaces, "neutral");
    player.show("joy", { crossfadeMs: 300, reason: "expression" });
    player.advance(300);
    expect(surfaces.liveVideo()?.playCalls).toBe(1);
    surfaces.liveVideo()?.fireFirstFrame();
    expect(player.snapshot().phase).toBe("settled");
    expect(resident.stats().liveDecoderHighWater).toBe(1);
  });

  it("keeps the poster when playback never reports a first frame", () => {
    const { player, surfaces } = setup();
    settledOn(player, surfaces, "neutral");
    player.show("joy", { crossfadeMs: 0, reason: "expression" });
    // No fireFirstFrame: the poster must remain the visible frame.
    expect(player.snapshot().posterVisible).toBe(true);
    expect(surfaces.visiblePoster()).not.toBeNull();
  });

  it("emits snapshots through the diagnostic hook", () => {
    const surfaces = new FakeSurfaceFactory();
    const resident = new SheetResidentManager({
      createPlayer: (entry) => createSheetEntryPlayer(entry, surfaces),
      fetchBytes: async () => new ArrayBuffer(8),
      decodePoster: async (url, key) => ({ key, url, image: {}, width: 1, height: 1 }),
    });
    const manifest = parseSheetManifest({ entries });
    resident.setManifest(manifest.entries);
    const phases: string[] = [];
    const player = new SheetPlayer({
      surfaces,
      resident,
      onSnapshot: (snapshot) => phases.push(snapshot.phase),
    });
    player.mount(null);
    player.setManifest(manifest);
    player.show("neutral", { crossfadeMs: 0, reason: "initial" });
    surfaces.liveVideo()?.fireFirstFrame();
    expect(phases).toContain("freeze");
    expect(phases).toContain("poster");
    expect(phases).toContain("play");
    expect(phases).toContain("settled");
  });

  it("releases everything on destroy, idempotently", () => {
    const { player, surfaces, resident } = setup();
    settledOn(player, surfaces, "neutral");
    player.destroy();
    player.destroy();
    expect(surfaces.destroyContainerCalls).toBe(1);
    expect(resident.stats().liveDecoders).toBe(0);
  });
});
