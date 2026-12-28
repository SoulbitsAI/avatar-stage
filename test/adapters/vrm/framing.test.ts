import { describe, expect, it } from "vitest";

import {
  BODY_FRAME_MARGIN,
  FACE_HEAD_VIEW_FRACTION,
  computeVrmViewFrame,
  resolveVrmViewInput,
} from "../../../src/adapters/vrm/framing.js";

const BOUNDS = { min: [-0.6, 0, -0.2] as [number, number, number], max: [0.6, 1.6, 0.2] as [number, number, number] };

describe("VRM framing (D295)", () => {
  it("computes Body framing from the box centre with 10 percent margins", () => {
    const frame = computeVrmViewFrame(BOUNDS, null, { kind: "body" }, 30);
    expect(frame).not.toBeNull();
    const tan = Math.tan((30 * Math.PI) / 360);
    const distance = ((1.6 / 2) * BODY_FRAME_MARGIN) / tan;
    expect(frame!.target).toEqual([0, 0.8, 0]);
    expect(frame!.position[0]).toBeCloseTo(0, 9);
    expect(frame!.position[1]).toBeCloseTo(0.8, 9);
    expect(frame!.position[2]).toBeCloseTo(distance, 9);
  });

  it("computes Face framing with a head bone: head 60% of the view, upper part, centred", () => {
    const head: [number, number, number] = [0.05, 1.4, -0.015];
    const frame = computeVrmViewFrame(BOUNDS, head, { kind: "face" }, 30)!;
    expect(frame).not.toBeNull();
    const tan = Math.tan((30 * Math.PI) / 360);
    const headHeight = (1.6 - 1.4) * 1.15;
    const visibleHeight = headHeight / FACE_HEAD_VIEW_FRACTION;
    const headCenter = 1.4 + headHeight * 0.35;
    const targetY = headCenter - 0.1 * visibleHeight;
    const distance = visibleHeight / 2 / tan;
    expect(frame.target[0]).toBeCloseTo(0.05, 9);
    expect(frame.target[1]).toBeCloseTo(targetY, 9);
    expect(frame.target[2]).toBeCloseTo(-0.015, 9);
    expect(frame.position[0]).toBeCloseTo(0.05, 9);
    expect(frame.position[1]).toBeCloseTo(targetY, 9);
    expect(frame.position[2]).toBeCloseTo(-0.015 + distance, 9);
  });

  it("falls back to the box's top 15% when there is no usable head bone, and frames custom presets", () => {
    const face = computeVrmViewFrame(BOUNDS, null, { kind: "face" }, 30)!;
    const tan = Math.tan((30 * Math.PI) / 360);
    const headHeight = 1.6 * 0.15;
    const visibleHeight = headHeight / FACE_HEAD_VIEW_FRACTION;
    const targetY = 1.6 - headHeight / 2 - 0.1 * visibleHeight;
    expect(face.target).toEqual([expect.closeTo(0, 6), expect.closeTo(targetY, 6), expect.closeTo(0, 6)]);
    expect(face.position[2]).toBeCloseTo(visibleHeight / 2 / tan, 6);

    const custom = computeVrmViewFrame(BOUNDS, null, { kind: "preset", preset: { center: [0.5, 0.3], scale: 2 } }, 30)!;
    const bodyDistance = ((1.6 / 2) * BODY_FRAME_MARGIN) / tan;
    expect(custom.target).toEqual([expect.closeTo(0, 6), expect.closeTo(1.6 - 0.3 * 1.6, 6), expect.closeTo(0, 6)]);
    expect(custom.position[2]).toBeCloseTo(bodyDistance / 2, 6);
  });

  it("resolves named/default views, geometry presets and unknown/malformed inputs", () => {
    expect(resolveVrmViewInput("face")).toMatchObject({ ok: true, name: "face", request: { kind: "face" } });
    expect(resolveVrmViewInput("body")).toMatchObject({ ok: true, name: "body", request: { kind: "body" } });
    expect(resolveVrmViewInput(null)).toMatchObject({ ok: true, name: "body", request: { kind: "body" } });
    expect(resolveVrmViewInput({ center: [0.5, 0.22], scale: 2 })).toMatchObject({
      ok: true,
      name: "face",
      request: { kind: "face" },
    });
    expect(resolveVrmViewInput({ center: [0.5, 0.3], scale: 2 })).toMatchObject({
      ok: true,
      name: null,
      request: { kind: "preset", preset: { center: [0.5, 0.3], scale: 2 } },
    });
    expect(resolveVrmViewInput("ghost")).toMatchObject({ ok: false, code: "unknown_view" });
    expect(resolveVrmViewInput({ center: [0.5, 0.5], scale: 0 })).toMatchObject({
      ok: false,
      code: "invalid_view",
    });
  });
});
