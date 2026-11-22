import { describe, expect, it } from "vitest";

import {
  STACKED_ALPHA_FRAGMENT_SHADER,
  STACKED_ALPHA_VERTEX_SHADER,
  createStackedAlphaRenderer,
  stackedContentHeight,
  type StackedAlphaCanvasLike,
} from "../../src/adapters/sheet/stackedAlpha.js";

interface FakeGl {
  draws: number;
  viewports: Array<[number, number, number, number]>;
  shaderParameter: boolean;
  programParameter: boolean;
}

function fakeGl(options: Partial<FakeGl> = {}): { gl: WebGLRenderingContext; state: FakeGl } {
  const state: FakeGl = {
    draws: 0,
    viewports: [],
    shaderParameter: true,
    programParameter: true,
    ...options,
  };
  const noop = (): void => {};
  const gl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    FLOAT: 7,
    TEXTURE_2D: 8,
    TEXTURE_WRAP_S: 9,
    TEXTURE_WRAP_T: 10,
    CLAMP_TO_EDGE: 11,
    TEXTURE_MIN_FILTER: 12,
    TEXTURE_MAG_FILTER: 13,
    LINEAR: 14,
    TEXTURE0: 15,
    RGBA: 16,
    UNSIGNED_BYTE: 17,
    TRIANGLE_STRIP: 18,
    createShader: () => ({}),
    shaderSource: noop,
    compileShader: noop,
    getShaderParameter: () => state.shaderParameter,
    deleteShader: noop,
    createProgram: () => ({}),
    attachShader: noop,
    linkProgram: noop,
    getProgramParameter: () => state.programParameter,
    deleteProgram: noop,
    createBuffer: () => ({}),
    bindBuffer: noop,
    bufferData: noop,
    deleteBuffer: noop,
    getAttribLocation: () => 0,
    enableVertexAttribArray: noop,
    vertexAttribPointer: noop,
    createTexture: () => ({}),
    bindTexture: noop,
    texParameteri: noop,
    deleteTexture: noop,
    getUniformLocation: () => ({}),
    activeTexture: noop,
    texImage2D: noop,
    uniform1i: noop,
    uniform1f: noop,
    viewport: (x: number, y: number, width: number, height: number) => {
      state.viewports.push([x, y, width, height]);
    },
    drawArrays: () => {
      state.draws += 1;
    },
    useProgram: noop,
    isContextLost: () => false,
  };
  return { gl: gl as unknown as WebGLRenderingContext, state };
}

function canvasWithoutGl(): StackedAlphaCanvasLike {
  return {
    width: 0,
    height: 0,
    getContext: () => null,
  };
}

describe("stacked-alpha shader path", () => {
  it("reports content height = frame / 2", () => {
    expect(stackedContentHeight(1080)).toBe(540);
    expect(stackedContentHeight(1281)).toBe(640);
    expect(stackedContentHeight(1)).toBe(0);
    expect(stackedContentHeight(Number.NaN)).toBe(0);
  });

  it("samples colour top half and luma bottom half", () => {
    expect(STACKED_ALPHA_VERTEX_SHADER).toContain("aPosition");
    expect(STACKED_ALPHA_FRAGMENT_SHADER).toContain("uContentRatio");
    expect(STACKED_ALPHA_FRAGMENT_SHADER).toContain("uVideo");
    expect(STACKED_ALPHA_FRAGMENT_SHADER).toMatch(/vec4\(color, alpha\)/);
  });

  it("draws a stacked frame at half the encoded height", () => {
    const { gl, state } = fakeGl();
    const canvas: StackedAlphaCanvasLike = { width: 0, height: 0 };
    const renderer = createStackedAlphaRenderer({
      canvas,
      video: { videoWidth: 640, videoHeight: 1280 },
      gl,
    });

    expect(renderer).not.toBeNull();
    expect(renderer?.contentHeight).toBe(0);
    renderer?.draw();
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(640);
    expect(renderer?.contentHeight).toBe(640);
    expect(state.draws).toBe(1);
    expect(state.viewports.at(-1)).toEqual([0, 0, 640, 640]);
    renderer?.destroy();
  });

  it("bails to null when there is no GL context", () => {
    const renderer = createStackedAlphaRenderer({
      canvas: canvasWithoutGl(),
      video: { videoWidth: 640, videoHeight: 1280 },
    });
    expect(renderer).toBeNull();
  });

  it("bails to null when the injected context is null", () => {
    expect(
      createStackedAlphaRenderer({
        canvas: { width: 0, height: 0 },
        video: { videoWidth: 640, videoHeight: 1280 },
        gl: null,
      }),
    ).toBeNull();
  });

  it("bails to null when the shader does not compile", () => {
    const { gl } = fakeGl({ shaderParameter: false });
    expect(
      createStackedAlphaRenderer({
        canvas: { width: 0, height: 0 },
        video: { videoWidth: 640, videoHeight: 1280 },
        gl,
      }),
    ).toBeNull();
  });

  it("bails to null when the program does not link", () => {
    const { gl } = fakeGl({ programParameter: false });
    expect(
      createStackedAlphaRenderer({
        canvas: { width: 0, height: 0 },
        video: { videoWidth: 640, videoHeight: 1280 },
        gl,
      }),
    ).toBeNull();
  });
});
