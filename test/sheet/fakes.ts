/**
 * Test doubles for the sheet adapter.
 *
 * No real decoder exists in CI (R4 open question #6 owns device behaviour): the
 * fake `<video>` stubs `requestVideoFrameCallback`, and the factory records the
 * exact surface timeline so tests can assert the poster-fade order and the
 * resident budget at every step.
 */

import type { SheetEntry, SheetSource } from "../../src/adapters/sheet/manifest.js";
import type {
  SheetCreateVideoOptions,
  SheetEntryPlayerLike,
  SheetSurface,
  SheetSurfaceFactory,
  SheetVideoElement,
  SheetVideoSurface,
} from "../../src/adapters/sheet/player.js";

/** A fake `<video>` with a manually-fired rVFC and a write-counting clock. */
export class FakeVideoElement implements SheetVideoElement {
  src = "";
  muted = false;
  playsInline = false;
  disableRemotePlayback = false;
  loop = false;
  preload = "";
  poster = "";
  videoWidth = 0;
  videoHeight = 0;
  readyState = 0;
  playCalls = 0;
  pauseCalls = 0;
  currentTimeWrites = 0;
  private clock = 0;
  private frameCallbacks: Array<(now: number, metadata: unknown) => void> = [];
  private cancelled: number[] = [];

  get currentTime(): number {
    return this.clock;
  }

  set currentTime(value: number) {
    this.currentTimeWrites += 1;
    this.clock = value;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls += 1;
  }

  load(): void {}

  requestVideoFrameCallback(
    callback: (now: number, metadata: unknown) => void,
  ): number {
    this.frameCallbacks.push(callback);
    return this.frameCallbacks.length;
  }

  cancelVideoFrameCallback(handle: number): void {
    this.cancelled.push(handle);
  }

  /** Test seam: deliver the first real frame. */
  fireFirstFrame(): void {
    const callbacks = this.frameCallbacks;
    this.frameCallbacks = [];
    for (const callback of callbacks) callback(0, {});
  }

  get pendingFrames(): number {
    return this.frameCallbacks.length;
  }
}

/** One recorded image surface. */
export class FakeImageSurface implements SheetSurface {
  readonly element: unknown;
  opacity = 0;
  removed = false;

  constructor(
    readonly url: string,
    readonly role: "poster" | "still" | "frozen",
    private readonly events: string[],
  ) {
    this.element = { url, role };
  }

  setOpacity(value: number): void {
    this.opacity = value;
  }

  remove(): void {
    this.removed = true;
    this.events.push(`remove:${this.role}`);
  }
}

/** One recorded video surface. */
export class FakeVideoSurface implements SheetVideoSurface {
  readonly element: unknown = {};
  readonly video = new FakeVideoElement();
  opacity = 0;
  removed = false;
  playCalls = 0;
  pauseCalls = 0;
  private callbacks: Array<() => void> = [];
  private delivered = false;

  constructor(
    readonly sources: readonly SheetSource[],
    readonly options: SheetCreateVideoOptions,
    private readonly events: string[],
  ) {
    // Mirror the DOM factory's clip configuration so player tests can assert
    // the playback contract without a real decoder.
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.disableRemotePlayback = true;
    this.video.loop = true;
    this.video.preload = "auto";
    this.video.poster = options.poster ?? "";
    this.events.push("create:video");
  }

  get playing(): boolean {
    return this.playCalls > 0;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    this.events.push("play:video");
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls += 1;
  }

  onFirstFrame(callback: () => void): () => void {
    if (this.delivered) {
      callback();
      return () => {};
    }
    this.callbacks.push(callback);
    return () => {
      this.callbacks = this.callbacks.filter((item) => item !== callback);
    };
  }

  setOpacity(value: number): void {
    this.opacity = value;
  }

  remove(): void {
    this.removed = true;
    this.events.push("destroy:video");
  }

  /** Test seam: the first decoded frame reached the compositor. */
  fireFirstFrame(): void {
    if (this.delivered) return;
    this.delivered = true;
    const callbacks = this.callbacks;
    this.callbacks = [];
    for (const callback of callbacks) callback();
  }
}

/** Shared event log + surface factory. */
export class FakeSurfaceFactory implements SheetSurfaceFactory {
  readonly events: string[] = [];
  readonly images: FakeImageSurface[] = [];
  readonly videos: FakeVideoSurface[] = [];
  readonly containers: Array<unknown> = [];
  destroyContainerCalls = 0;
  captureFrozenCalls = 0;
  /** Return `null` to simulate a browser that cannot copy a frame. */
  captureEnabled = true;

  createContainer(target: unknown): unknown {
    this.containers.push(target);
    return { target };
  }

  createImage(url: string, role: "poster" | "still" | "frozen"): SheetSurface {
    const image = new FakeImageSurface(url, role, this.events);
    this.images.push(image);
    this.events.push(`create:${role}`);
    return image;
  }

  createVideo(
    sources: readonly SheetSource[],
    options: SheetCreateVideoOptions,
  ): SheetVideoSurface {
    const surface = new FakeVideoSurface(sources, options, this.events);
    this.videos.push(surface);
    return surface;
  }

  captureFrozen(): SheetSurface | null {
    this.captureFrozenCalls += 1;
    if (!this.captureEnabled) return null;
    return this.createImage("frozen-frame", "frozen");
  }

  destroyContainer(): void {
    this.destroyContainerCalls += 1;
  }

  /** Most recently created poster on screen (or `null`). */
  visiblePoster(): FakeImageSurface | null {
    for (let index = this.images.length - 1; index >= 0; index -= 1) {
      const image = this.images[index];
      if (image && image.role === "poster" && !image.removed) return image;
    }
    return null;
  }

  /** Most recently created live video surface (or `null`). */
  liveVideo(): FakeVideoSurface | null {
    for (let index = this.videos.length - 1; index >= 0; index -= 1) {
      const video = this.videos[index];
      if (video && !video.removed) return video;
    }
    return null;
  }
}

/** A fake entry player for resident-only tests. */
export class FakeEntryPlayer implements SheetEntryPlayerLike {
  constructor(
    readonly key: string,
    readonly kind: "still" | "clip",
    private readonly events: string[] = [],
  ) {
    this.events.push(`create:${kind}:${key}`);
  }

  play(): Promise<void> {
    return Promise.resolve();
  }

  pause(): void {}

  onFirstFrame(callback: () => void): () => void {
    callback();
    return () => {};
  }

  setOpacity(): void {}

  freezeSurface(): SheetSurface | null {
    return null;
  }

  destroy(): void {
    this.events.push(`destroy:${this.kind}:${this.key}`);
  }
}

/** Minimal entry factory helper. */
export function entryOf(
  key: string,
  kind: "still" | "clip",
  overrides: Partial<SheetEntry> = {},
): SheetEntry {
  return {
    key,
    poster: `/poster-${key}.webp`,
    kind,
    sources:
      kind === "clip"
        ? [{ url: `/${key}.mp4`, mime: "video/mp4", kind: "clip", stacked: false }]
        : [{ url: `/${key}.webp`, mime: "image/webp", kind: "still", stacked: false }],
    ...overrides,
  };
}
