// What the sand is drawn with: one small drawing kit with two implementations,
// WebGPU (./kit-gpu.ts) and WebGL2 (./kit-gl.ts). The picture (./leap.ts)
// gives every shader in both languages and lists its passes once.

import { MODES } from "./chladni.ts";
import { BANDS, WAVE } from "./features.ts";

export type Rgba = [number, number, number, number];
/** "add": light adds up, a thousand grains on one pixel are a thousand times as bright */
export type Blend = "none" | "add";

/** A picture to draw into and read back from: floating point, so light adds up. */
export interface Target {
  readonly w: number;
  readonly h: number;
}

/** Moves the grains one step. WGSL: a compute module with entry `simulate`. GLSL: a vertex shader from a0, a1 to o0, o1. */
export interface Sim {
  wgsl: string;
  glsl: string;
}

/** Draws something. WGSL: a module with entries `vs` and `fs`. GLSL: the two shaders. Leave `vs` out for a full-screen pass. */
export interface Draw {
  wgsl: string;
  vs?: string;
  fs: string;
}

export interface DrawOptions {
  /** Vertices per instance; 3 for a full-screen pass */
  verts: number;
  instances?: number;
  /** Triangle strip instead of list */
  strip?: boolean;
  /** One instance per grain, each reading its own grain */
  grains?: boolean;
  blend?: Blend;
  /** Up to two pictures to read: texA and texB in the shader */
  tex?: (Target | null | undefined)[];
}

export interface Kit {
  readonly name: "WebGPU" | "WebGL2";
  readonly grains: number;
  readonly canvas: HTMLCanvasElement;
  /** The Globals block, see AT below. The picture fills it; `begin` sends it. */
  readonly globals: Float32Array;
  /** The waveform, then the spectrum, then the peaks it remembers; `begin` sends it. Read in a vertex shader with seriesAt(i). */
  readonly series: Float32Array;
  /** A picture of this size, kept under `key` and remade when the size changes */
  target(key: string, w: number, h: number): Target;
  begin(): void;
  /** Move the grains one step. */
  simulate(sim: Sim): void;
  /** Draw into `to`, or onto the screen when null. `clear` null keeps what is there. */
  pass(to: Target | null, clear: Rgba | null, body: () => void): void;
  draw(prog: Draw, options: DrawOptions): void;
  end(): void;
  /** Draw one whole picture, and say whether every shader in it could be made. */
  ready(picture: () => void): Promise<boolean>;
  destroy(): void;
}

/** Floats in a grain, in the Globals block, and in the Series block */
export const GRAIN_FLOATS = 8;
export const GLOBALS_FLOATS = 88;
export const SERIES_FLOATS = WAVE + 2 * BANDS;

/** Sand scattered evenly over the plate: a = x, y, heat, a random number; b = three zeros and another random number. */
export function scatter(grains: number, random: () => number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(grains * GRAIN_FLOATS);
  for (let i = 0; i < out.length; i += GRAIN_FLOATS) {
    out[i] = random() * 2 - 1;
    out[i + 1] = random() * 2 - 1;
    out[i + 3] = random();
    out[i + 7] = random();
  }
  return out;
}

/** Where each field of Globals starts, in floats */
export const AT = {
  viewProj: 0,
  size: 16,
  time: 18,
  dt: 19,
  accent: 20,
  level: 23,
  sand: 24,
  onset: 27,
  drive: 28,
  noise: 29,
  brightness: 30,
  pitch: 31,
  ratio: 32,
  frame: 33,
  pxPerUnit: 34,
  lift: 35,
  eye: 36,
  grain: 39,
  p: 40,
  modes: 56,
  scope: 80,
  spectrum: 84,
} as const;

// The same two blocks, field for field, in both languages. Every row is 16
// bytes, so WGSL's layout and GLSL's std140 agree.
const wgslGlobals = /* wgsl */ `
struct Globals {
  viewProj: mat4x4f,
  size: vec2f,        // canvas, device pixels
  time: f32,
  dt: f32,
  accent: vec3f,      // the instrument's colour, linear
  level: f32,         // loudness 0..1
  sand: vec3f,        // resting sand, linear
  onset: f32,         // 1 when a note starts, then falling
  drive: f32,         // how hard the sound shakes the plate
  noise: f32,         // how noisy the sound is
  brightness: f32,    // dull 0 to bright 1
  pitch: f32,         // Hz, 0 when unpitched
  ratio: f32,         // device pixels per CSS pixel
  frame: f32,
  pxPerUnit: f32,     // pixels per plate unit at distance 1
  lift: f32,          // how far the plate's surface is displaced right now
  eye: vec3f,         // where the camera is
  grain: f32,         // radius of a grain, plate units
  p: array<vec4f, 4>,                // the picture's own numbers
  modes: array<vec4f, ${MODES}>,     // per partial: kx, ky, amplitude, mix
  scope: vec4f,       // where the waveform goes: x0, y0, x1, y1 in clip space, y0 the bottom
  spectrum: vec4f,
}
struct Grain { a: vec4f, b: vec4f }
`;

const glslGlobals = /* glsl */ `
layout(std140) uniform Globals {
  mat4 viewProj;
  vec2 size; float time; float dt;
  vec3 accent; float level;
  vec3 sand; float onset;
  float drive; float noise; float brightness; float pitch;
  float ratio; float frame; float pxPerUnit; float lift;
  vec3 eye; float grain;
  vec4 p[4];
  vec4 modes[${MODES}];
  vec4 scope;
  vec4 spectrum;
} g;
layout(std140) uniform Series { vec4 v[${SERIES_FLOATS / 4}]; } series;
float seriesAt(int i) { return series.v[i >> 2][i & 3]; }
`;

// Shared by every shader: the plate's displacement, its slope, random numbers.
const wgslCommon = /* wgsl */ `
const MODES = ${MODES};
const TAU = 6.2831853;

// How far the plate is displaced at p (-1..1): one rippling pattern per partial
fn field(p: vec2f) -> f32 {
  var u = 0.0;
  for (var i = 0; i < MODES; i++) {
    let m = g.modes[i];
    u += m.z * (cos(m.x * p.x) * cos(m.y * p.y) + m.w * cos(m.y * p.x) * cos(m.x * p.y));
  }
  return u;
}

// The displacement in z, and which way it slopes in xy
fn fieldSlope(p: vec2f) -> vec3f {
  var r = vec3f(0.0);
  for (var k = 0; k < MODES; k++) {
    let m = g.modes[k];
    let cx = cos(m.x * p.x); let sx = sin(m.x * p.x);
    let cy = cos(m.y * p.y); let sy = sin(m.y * p.y);
    let dx = cos(m.y * p.x); let ex = sin(m.y * p.x);
    let dy = cos(m.x * p.y); let ey = sin(m.x * p.y);
    r += m.z * vec3f(-m.x * sx * cy - m.w * m.y * ex * dy, -m.y * cx * sy - m.w * m.x * dx * ey, cx * cy + m.w * dx * dy);
  }
  return r;
}

var<private> rng: u32;
fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn rand() -> f32 {
  rng = pcg(rng);
  return f32(rng) / 4294967296.0;
}
fn filmic(x: vec3f) -> vec3f {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
}
`;

const glslCommon = /* glsl */ `
const int MODES = ${MODES};
const float TAU = 6.2831853;

float field(vec2 p) {
  float u = 0.0;
  for (int i = 0; i < MODES; i++) {
    vec4 m = g.modes[i];
    u += m.z * (cos(m.x * p.x) * cos(m.y * p.y) + m.w * cos(m.y * p.x) * cos(m.x * p.y));
  }
  return u;
}

vec3 fieldSlope(vec2 p) {
  vec3 r = vec3(0.0);
  for (int k = 0; k < MODES; k++) {
    vec4 m = g.modes[k];
    float cx = cos(m.x * p.x); float sx = sin(m.x * p.x);
    float cy = cos(m.y * p.y); float sy = sin(m.y * p.y);
    float dx = cos(m.y * p.x); float ex = sin(m.y * p.x);
    float dy = cos(m.x * p.y); float ey = sin(m.x * p.y);
    r += m.z * vec3(-m.x * sx * cy - m.w * m.y * ex * dy, -m.y * cx * sy - m.w * m.x * dx * ey, cx * cy + m.w * dx * dy);
  }
  return r;
}

uint rng;
uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float rand() {
  rng = pcg(rng);
  return float(rng) / 4294967296.0;
}
vec3 filmic(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3(0.0), vec3(1.0));
}
`;

/** Put in front of the WGSL compute module. */
export const wgslSimHead = /* wgsl */ `${wgslGlobals}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read_write> grains: array<Grain>;
${wgslCommon}`;

/**
 * Put in front of a WGSL drawing module. `screenVs` is the vertex stage of
 * every full-screen pass: `uv` reads a picture, `st` is the same place
 * counted from the top left on both kits.
 */
export const wgslDrawHead = /* wgsl */ `${wgslGlobals}
struct Series { v: array<vec4f, ${SERIES_FLOATS / 4}> }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> grains: array<Grain>;
@group(0) @binding(2) var smp: sampler;
@group(0) @binding(3) var texA: texture_2d<f32>;
@group(0) @binding(4) var texB: texture_2d<f32>;
@group(0) @binding(5) var<uniform> series: Series;
fn seriesAt(i: u32) -> f32 { return series.v[i >> 2u][i & 3u]; }
${wgslCommon}
struct Screen {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) st: vec2f,
}
@vertex
fn screenVs(@builtin(vertex_index) vi: u32) -> Screen {
  let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  var out: Screen;
  out.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  out.st = out.uv;
  return out;
}
`;

const glslHead = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
${glslGlobals}`;

export const glslSimHead = `${glslHead}
layout(location = 0) in vec4 a0;
layout(location = 1) in vec4 a1;
out vec4 o0;
out vec4 o1;
${glslCommon}`;

export const glslVsHead = `${glslHead}
layout(location = 0) in vec4 a0;
layout(location = 1) in vec4 a1;
uniform sampler2D texA;
uniform sampler2D texB;
${glslCommon}`;

export const glslFsHead = `${glslHead}
uniform sampler2D texA;
uniform sampler2D texB;
out vec4 color;
${glslCommon}`;

export const glslScreenVs = /* glsl */ `
out vec2 uv;
out vec2 st;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  uv = p;
  st = vec2(p.x, 1.0 - p.y);
}
`;
