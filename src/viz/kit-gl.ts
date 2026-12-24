// The kit on WebGL2, for browsers without WebGPU: grains live in a vertex
// buffer that transform feedback moves from one copy to the other, and
// everything is drawn into half-float pictures.

import { GLOBALS_FLOATS, GRAIN_FLOATS, SERIES_FLOATS, glslFsHead, glslScreenVs, glslSimHead, glslVsHead, scatter } from "./kit.ts";
import type { Draw, DrawOptions, Kit, Rgba, Sim, Target } from "./kit.ts";

interface GlTarget extends Target {
  texture: WebGLTexture;
  fbo: WebGLFramebuffer;
}

export class GlKit implements Kit {
  readonly name = "WebGL2";
  readonly globals = new Float32Array(GLOBALS_FLOATS);
  readonly series = new Float32Array(SERIES_FLOATS);
  readonly canvas: HTMLCanvasElement;
  readonly grains: number;

  private readonly gl: WebGL2RenderingContext;
  /** Without float pictures everything is drawn in 8 bits: dimmer grains are lost, the picture still moves */
  private readonly float: boolean;
  private readonly globalsBuffer: WebGLBuffer;
  private readonly seriesBuffer: WebGLBuffer;
  // Two copies of the grains: read from one, written to the other, then swapped
  private readonly buffers: WebGLBuffer[];
  private readonly vaos: WebGLVertexArrayObject[];
  private readonly feedback: WebGLTransformFeedback;
  private readonly bare: WebGLVertexArrayObject;
  private at = 0;
  private readonly targets = new Map<string, GlTarget>();
  private readonly sims = new Map<Sim, WebGLProgram>();
  private readonly programs = new Map<Draw, WebGLProgram>();
  private readonly onLost: () => void;

  /** Null where WebGL2 is missing. `onLost` is called when the browser takes the context away. `random` scatters the sand. */
  static create(canvas: HTMLCanvasElement, grains: number, onLost: () => void, random: () => number): GlKit | null {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, powerPreference: "high-performance" });
    if (!gl) return null;
    return new GlKit(canvas, gl, grains, onLost, random);
  }

  private constructor(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, grains: number, onLost: () => void, random: () => number) {
    this.canvas = canvas;
    this.onLost = onLost;
    canvas.addEventListener("webglcontextlost", onLost, { once: true });
    this.gl = gl;
    this.grains = grains;
    this.float = !!gl.getExtension("EXT_color_buffer_float") || !!gl.getExtension("EXT_color_buffer_half_float");

    const start = scatter(grains, random);
    this.buffers = [gl.createBuffer(), gl.createBuffer()];
    this.vaos = [gl.createVertexArray(), gl.createVertexArray()];
    for (let k = 0; k < 2; k++) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[k]);
      gl.bufferData(gl.ARRAY_BUFFER, start, gl.DYNAMIC_COPY);
      gl.bindVertexArray(this.vaos[k]);
      for (let a = 0; a < 2; a++) {
        gl.enableVertexAttribArray(a);
        gl.vertexAttribPointer(a, 4, gl.FLOAT, false, GRAIN_FLOATS * 4, a * 16);
      }
    }
    this.bare = gl.createVertexArray();
    gl.bindVertexArray(null);
    // Left bound here, a grain buffer could not be written by transform feedback
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.feedback = gl.createTransformFeedback();
    // The two blocks every shader may read: Globals at 0, Series at 1
    const block = (at: number, data: Float32Array): WebGLBuffer => {
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
      gl.bufferData(gl.UNIFORM_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, at, buffer);
      return buffer;
    };
    this.globalsBuffer = block(0, this.globals);
    this.seriesBuffer = block(1, this.series);
    gl.disable(gl.DEPTH_TEST);
  }

  private compile(vs: string, fs: string, varyings?: string[]): WebGLProgram {
    const gl = this.gl;
    const program = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`${gl.getShaderInfoLog(shader)}\n${code.split("\n").map((l, i) => `${i + 1}: ${l}`).join("\n")}`);
      gl.attachShader(program, shader);
    }
    if (varyings) gl.transformFeedbackVaryings(program, varyings, gl.INTERLEAVED_ATTRIBS);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link failed");
    for (const [name, at] of [["Globals", 0], ["Series", 1]] as const) {
      const block = gl.getUniformBlockIndex(program, name);
      if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, block, at);
    }
    gl.useProgram(program);
    for (const [name, unit] of [["texA", 0], ["texB", 1]] as const) {
      const at = gl.getUniformLocation(program, name);
      if (at) gl.uniform1i(at, unit);
    }
    return program;
  }

  target(key: string, w: number, h: number): Target {
    const gl = this.gl;
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    const had = this.targets.get(key);
    if (had && had.w === w && had.h === h) return had;
    if (had) {
      gl.deleteTexture(had.texture);
      gl.deleteFramebuffer(had.fbo);
    }
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, this.float ? gl.RGBA16F : gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // Not left as the picture being drawn into: the next step may want to read it
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const made: GlTarget = { w, h, texture, fbo };
    this.targets.set(key, made);
    return made;
  }

  begin(): void {
    const gl = this.gl;
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.globalsBuffer);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.globals);
    gl.bindBuffer(gl.UNIFORM_BUFFER, this.seriesBuffer);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, this.series);
  }

  simulate(sim: Sim): void {
    const gl = this.gl;
    let program = this.sims.get(sim);
    if (!program) this.sims.set(sim, (program = this.compile(glslSimHead + sim.glsl, "#version 300 es\nvoid main() {}", ["o0", "o1"])));
    gl.useProgram(program);
    gl.bindVertexArray(this.vaos[this.at]);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.feedback);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, this.buffers[1 - this.at]);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    gl.drawArrays(gl.POINTS, 0, this.grains);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    this.at = 1 - this.at;
  }

  pass(to: Target | null, clear: Rgba | null, body: () => void): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? (to as GlTarget).fbo : null);
    gl.viewport(0, 0, to ? to.w : this.canvas.width, to ? to.h : this.canvas.height);
    if (clear) {
      gl.clearColor(...clear);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    body();
  }

  draw(prog: Draw, o: DrawOptions): void {
    const gl = this.gl;
    let program = this.programs.get(prog);
    if (!program) this.programs.set(prog, (program = this.compile(glslVsHead + (prog.vs ?? glslScreenVs), glslFsHead + prog.fs)));
    gl.useProgram(program);
    if (o.blend === "add") {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
    } else gl.disable(gl.BLEND);
    for (let unit = 0; unit < 2; unit++) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, (o.tex?.[unit] as GlTarget | null | undefined)?.texture ?? null);
    }
    const mode = o.strip ? gl.TRIANGLE_STRIP : gl.TRIANGLES;
    if (o.grains) {
      // The grains as they stand after the last step, one per instance
      gl.bindVertexArray(this.vaos[this.at]);
      gl.vertexAttribDivisor(0, 1);
      gl.vertexAttribDivisor(1, 1);
      gl.drawArraysInstanced(mode, 0, o.verts, this.grains);
      gl.vertexAttribDivisor(0, 0);
      gl.vertexAttribDivisor(1, 0);
    } else {
      gl.bindVertexArray(this.bare);
      gl.drawArraysInstanced(mode, 0, o.verts, o.instances ?? 1);
    }
  }

  end(): void {}

  ready(picture: () => void): Promise<boolean> {
    // A shader that will not compile throws where it is first used
    try {
      picture();
      return Promise.resolve(true);
    } catch (err) {
      console.error("WebGL2 set-up failed:", err);
      return Promise.resolve(false);
    }
  }

  destroy(): void {
    // Given up on purpose is not lost
    this.canvas.removeEventListener("webglcontextlost", this.onLost);
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
