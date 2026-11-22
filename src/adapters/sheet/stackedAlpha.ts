/**
 * Stacked-alpha H.264 compositing (R4 D1 option B).
 *
 * One universal file instead of a per-platform alpha pair: the top half of the
 * frame is ordinary colour, the bottom half carries alpha as luminance. A tiny
 * WebGL shader samples the colour half and the luma half and emits
 * `(rgb, luma)`, so the clip composites over the stage background on every host
 * (WebView2, Android WebView, WKWebView) — the only single-file alpha route
 * that works on all three at our declared floor.
 *
 * Frame geometry: a stacked clip is encoded at `height = 2 x content`, so the
 * visible content height is `frameHeight / 2`. `StackedAlphaRenderer.contentHeight`
 * reports it after every `draw()`.
 *
 * Alpha convention: the bottom-half luma is the alpha channel directly (white =
 * opaque, black = transparent). This is the convention the authoring tooling
 * writes; if a future author uses the inverted (premultiplied-style) variant,
 * flip it at import, not here.
 *
 * ## Graceful bail
 *
 * No WebGL context, a shader compile/link failure, or a `texImage2D` refusal
 * returns `null`. The caller then renders the plain `<video>`: an opaque crop
 * (the top half is still the intended picture, just without the cut-out). This
 * is the documented R4 fallback, never a hard failure.
 */

/** Minimal video fields the renderer reads (a fake satisfies this in tests). */
export interface StackedAlphaVideoLike {
  videoWidth?: number;
  videoHeight?: number;
  readyState?: number;
}

/** The canvas the renderer draws into. */
export interface StackedAlphaCanvasLike {
  width: number;
  height: number;
  getContext?: (id: string, options?: unknown) => WebGLRenderingContext | null;
}

/** Renderer handle. */
export interface StackedAlphaRenderer {
  /** Visible content height in pixels (`frameHeight / 2`), 0 before first draw. */
  readonly contentHeight: number;
  /** Upload the current video frame and composite it. Cheap when nothing changed. */
  draw(): void;
  /** Re-read the video dimensions (called by `draw`). */
  resize(): void;
  destroy(): void;
}

/** Options for `createStackedAlphaRenderer`. */
export interface StackedAlphaRendererOptions {
  canvas: StackedAlphaCanvasLike;
  video: StackedAlphaVideoLike;
  /** Test seam: `null` forces the bail path; omitted -> ask the canvas. */
  gl?: WebGLRenderingContext | null;
  log?: (message: string, detail?: unknown) => void;
}

/** Vertex shader: a full-screen triangle strip in clip space. */
export const STACKED_ALPHA_VERTEX_SHADER = `
attribute vec2 aPosition;
varying vec2 vUv;
void main() {
  vUv = vec2((aPosition.x + 1.0) * 0.5, (1.0 - aPosition.y) * 0.5);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`.trim();

/**
 * Fragment shader: colour from the top half, alpha from the bottom-half luma
 * (`uContentRatio` is 0.5 for the standard stacked layout).
 */
export const STACKED_ALPHA_FRAGMENT_SHADER = `
precision mediump float;
uniform sampler2D uVideo;
uniform float uContentRatio;
varying vec2 vUv;
void main() {
  vec3 color = texture2D(uVideo, vec2(vUv.x, vUv.y * uContentRatio)).rgb;
  float alpha = texture2D(uVideo, vec2(vUv.x, uContentRatio + vUv.y * uContentRatio)).r;
  gl_FragColor = vec4(color, alpha);
}
`.trim();

/** Content height for a stacked frame (half the encoded height, rounded down). */
export function stackedContentHeight(frameHeight: number): number {
  if (!Number.isFinite(frameHeight) || frameHeight < 2) return 0;
  return Math.floor(frameHeight / 2);
}

function obtainContext(
  canvas: StackedAlphaCanvasLike,
): WebGLRenderingContext | null {
  if (typeof canvas.getContext !== "function") return null;
  try {
    const attributes = {
      alpha: true,
      premultipliedAlpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    };
    return (
      canvas.getContext("webgl", attributes) ??
      canvas.getContext("experimental-webgl", attributes)
    );
  } catch {
    return null;
  }
}

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS) !== true) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(
  gl: WebGLRenderingContext,
  vertexSource: string,
  fragmentSource: string,
): WebGLProgram | null {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!vertex || !fragment) {
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    return null;
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

/**
 * Build the shader renderer, or return `null` when GL is unavailable/broken.
 * Never throws: a half-initialized context is torn down before bailing.
 */
export function createStackedAlphaRenderer(
  options: StackedAlphaRendererOptions,
): StackedAlphaRenderer | null {
  const log = options.log ?? (() => {});
  const gl = options.gl === undefined ? obtainContext(options.canvas) : options.gl;
  if (!gl) {
    log("sheet: no WebGL context for stacked-alpha clip");
    return null;
  }

  let program: WebGLProgram | null = null;
  let buffer: WebGLBuffer | null = null;
  let texture: WebGLTexture | null = null;
  let contentHeight = 0;
  let destroyed = false;

  const teardown = (): void => {
    if (!gl.isContextLost?.()) {
      if (texture) gl.deleteTexture(texture);
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
    }
    texture = null;
    buffer = null;
    program = null;
  };

  try {
    program = linkProgram(gl, STACKED_ALPHA_VERTEX_SHADER, STACKED_ALPHA_FRAGMENT_SHADER);
    if (!program) {
      log("sheet: stacked-alpha shader did not link");
      return null;
    }

    const vertexBuffer = gl.createBuffer();
    if (!vertexBuffer) {
      gl.deleteProgram(program);
      program = null;
      return null;
    }
    buffer = vertexBuffer;

    // Two triangles covering clip space.
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const position = gl.getAttribLocation(program, "aPosition");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const videoTexture = gl.createTexture();
    if (!videoTexture) {
      teardown();
      return null;
    }
    texture = videoTexture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    const videoUniform = gl.getUniformLocation(program, "uVideo");
    const ratioUniform = gl.getUniformLocation(program, "uContentRatio");
    const contentRatio = 0.5;

    const resize = (): boolean => {
      const width = Math.floor(Number(options.video.videoWidth ?? 0));
      const frameHeight = Math.floor(Number(options.video.videoHeight ?? 0));
      if (!(width > 0) || !(frameHeight >= 2)) return false;
      contentHeight = stackedContentHeight(frameHeight);
      if (options.canvas.width !== width) options.canvas.width = width;
      if (options.canvas.height !== contentHeight) options.canvas.height = contentHeight;
      return contentHeight > 0;
    };

    const draw = (): void => {
      if (destroyed || !program || !texture) return;
      if (!resize()) return;
      const width = options.canvas.width;
      const height = options.canvas.height;
      gl.viewport(0, 0, width, height);
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      const position = gl.getAttribLocation(program, "aPosition");
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        options.video as unknown as TexImageSource,
      );
      if (videoUniform) gl.uniform1i(videoUniform, 0);
      if (ratioUniform) gl.uniform1f(ratioUniform, contentRatio);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    return {
      get contentHeight(): number {
        return contentHeight;
      },
      draw,
      resize(): void {
        resize();
      },
      destroy(): void {
        if (destroyed) return;
        destroyed = true;
        teardown();
      },
    };
  } catch (cause) {
    log("sheet: stacked-alpha init failed", cause);
    teardown();
    return null;
  }
}
