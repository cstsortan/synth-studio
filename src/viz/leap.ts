// The sand, and what is drawn with it. The sand leaves the plate: each grain
// has a height and a speed. Where the plate moves a grain is thrown up, hangs,
// and comes down a hop nearer to a still line; the start of a note lifts
// everything at once, so the figure itself rises off the plate and lands
// again. Seen over a black mirror, through a lens that is only sharp across
// the middle. Under the plate, the waveform and the spectrum, in the same
// light.
//
// A grain: a = x, y on the plate, heat, its own random number
//          b = sideways speed x, y, height above the plate, upward speed

import { FOV, plateCamera, plateEye } from "./camera.ts";
import { MODES, MODE_SIZE } from "./chladni.ts";
import { BANDS, Features, WAVE } from "./features.ts";
import type { Frame } from "./features.ts";
import { GlKit } from "./kit-gl.ts";
import { GpuKit } from "./kit-gpu.ts";
import { AT } from "./kit.ts";
import type { Draw, Kit, Sim, Target } from "./kit.ts";
import { SAND, fitCanvas, liftOf, toLinear } from "./renderer.ts";
import type { Box, Fixed, Renderer, View } from "./renderer.ts";

/** Declared at the top of every GLSL full-screen fragment shader */
const SCREEN_IN = "in vec2 uv;\nin vec2 st;\n";

// g.p[0] = distance at which the lens is sharp, how fast it softens away from there (pixels), how bright the mirror image is
// g.p[1] = how hard the plate throws, how far a hop carries towards the still line, how often a shaken grain is thrown, the share of resting grains a note's start lifts
// g.p[2] = how hard a note's start throws, gravity, how wide a line of sand lies, the strength of a note that starts in this very frame (else 0)
// g.p[3] = what the glow keeps: nothing dimmer than x, everything brighter than y

// --- the sand -------------------------------------------------------------------

const sim: Sim = {
  wgsl: /* wgsl */ `
@compute @workgroup_size(64)
fn simulate(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= arrayLength(&grains)) { return; }
  rng = pcg(i ^ pcg(u32(g.frame)));
  let s = grains[i];
  var p = s.a.xy;
  var v = s.b.xy;
  var z = s.b.z;
  var vz = s.b.w;
  let dt = g.dt;
  let step = dt * 60.0;
  let gravity = g.p[2].y;
  let angle = rand() * TAU;
  let dir = vec2f(cos(angle), sin(angle));
  let f = fieldSlope(p);
  let u = f.z;
  let shake = abs(u) * g.drive;
  // One hop's worth of the way to the nearest still line. Each grain aims a little to one side of it
  // (most of them close, a few further out), so a line of sand has a width, wider where the plate is flatter
  let side = 2.0 * s.a.w - 1.0;
  let aim = g.p[2].z * side * side * side;
  let hop = -f.xy * ((u - aim) / (dot(f.xy, f.xy) + 4.0));

  if (z > 0.0) {
    // In the air
    p += v * dt;
    z += vz * dt;
    vz -= gravity * dt;
    if (z <= 0.0) {
      z = 0.0;
      if (shake > 0.12 && rand() < 0.75) {
        // Lands where the plate is moving: thrown straight back up
        vz = (0.3 + rand()) * sqrt(shake) * g.p[1].x;
        v = hop * (gravity / (2.0 * vz)) * g.p[1].y * (0.4 + rand()) + dir * 0.05 * shake;
        z = 1e-4;
      } else {
        vz = 0.0;
        v = vec2f(0.0);
      }
    }
  } else {
    // On the plate: shuffling towards the still lines, as in the app, until thrown
    p += dir * (shake * 0.006 * rand() + g.noise * g.drive * 0.004 + g.drive * 0.0006) * step;
    p += hop * min(1.0, 0.05 * g.drive * step);
    if (rand() < shake * g.p[1].z * step) {
      vz = (0.3 + rand()) * sqrt(shake) * g.p[1].x;
      v = hop * (gravity / (2.0 * vz)) * g.p[1].y * (0.4 + rand()) + dir * (0.02 + 0.1 * shake) * rand();
      z = 1e-4;
    } else if (g.p[2].w > 0.0 && rand() < g.p[1].w) {
      // The start of a note lifts everything that lies still, all at once and nearly alike:
      // the figure leaves the plate as a sheet, and comes down where it was
      vz = (0.45 + g.p[2].x * g.p[2].w) * (0.94 + 0.12 * rand());
      v = vec2f(0.0);
      z = 1e-4;
    } else if (rand() < 0.00012 * g.drive * step) {
      // A few are sprinkled afresh from above
      p = vec2f(rand(), rand()) * 2.0 - 1.0;
      z = 0.25 + 0.45 * rand();
      vz = -0.1;
      v = vec2f(0.0);
    }
  }

  // Grains that reach the edge bounce back
  let q = abs(p);
  v = select(v, -v, q > vec2f(1.0));
  p = sign(p) * clamp(select(q, 2.0 - q, q > vec2f(1.0)), vec2f(0.0), vec2f(1.0));
  let heat = mix(s.a.z, min(1.0, length(vec3f(v, vz)) * 0.45 + z * 4.0 + shake * 0.4), 0.3);
  grains[i] = Grain(vec4f(p, heat, s.a.w), vec4f(v, z, vz));
}`,
  glsl: /* glsl */ `
void main() {
  rng = pcg(uint(gl_VertexID) ^ pcg(uint(g.frame)));
  vec2 p = a0.xy;
  vec2 v = a1.xy;
  float z = a1.z;
  float vz = a1.w;
  float dt = g.dt;
  float step_ = dt * 60.0;
  float gravity = g.p[2].y;
  float angle = rand() * TAU;
  vec2 dir = vec2(cos(angle), sin(angle));
  vec3 f = fieldSlope(p);
  float u = f.z;
  float shake = abs(u) * g.drive;
  float side = 2.0 * a0.w - 1.0;
  float aim = g.p[2].z * side * side * side;
  vec2 hop = -f.xy * ((u - aim) / (dot(f.xy, f.xy) + 4.0));

  if (z > 0.0) {
    p += v * dt;
    z += vz * dt;
    vz -= gravity * dt;
    if (z <= 0.0) {
      z = 0.0;
      if (shake > 0.12 && rand() < 0.75) {
        vz = (0.3 + rand()) * sqrt(shake) * g.p[1].x;
        v = hop * (gravity / (2.0 * vz)) * g.p[1].y * (0.4 + rand()) + dir * 0.05 * shake;
        z = 1e-4;
      } else {
        vz = 0.0;
        v = vec2(0.0);
      }
    }
  } else {
    p += dir * (shake * 0.006 * rand() + g.noise * g.drive * 0.004 + g.drive * 0.0006) * step_;
    p += hop * min(1.0, 0.05 * g.drive * step_);
    if (rand() < shake * g.p[1].z * step_) {
      vz = (0.3 + rand()) * sqrt(shake) * g.p[1].x;
      v = hop * (gravity / (2.0 * vz)) * g.p[1].y * (0.4 + rand()) + dir * (0.02 + 0.1 * shake) * rand();
      z = 1e-4;
    } else if (g.p[2].w > 0.0 && rand() < g.p[1].w) {
      vz = (0.45 + g.p[2].x * g.p[2].w) * (0.94 + 0.12 * rand());
      v = vec2(0.0);
      z = 1e-4;
    } else if (rand() < 0.00012 * g.drive * step_) {
      p = vec2(rand(), rand()) * 2.0 - 1.0;
      z = 0.25 + 0.45 * rand();
      vz = -0.1;
      v = vec2(0.0);
    }
  }

  vec2 q = abs(p);
  vec2 past = vec2(greaterThan(q, vec2(1.0)));
  v = mix(v, -v, past);
  p = sign(p) * clamp(mix(q, 2.0 - q, past), vec2(0.0), vec2(1.0));
  float heat = mix(a0.z, min(1.0, length(vec3(v, vz)) * 0.45 + z * 4.0 + shake * 0.4), 0.3);
  o0 = vec4(p, heat, a0.w);
  o1 = vec4(v, z, vz);
}`,
};

// The plate: a black mirror that glows a little where it moves
const plate: Draw = {
  wgsl: /* wgsl */ `
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) p: vec2f,
}
@vertex
fn vs(@builtin(vertex_index) vi: u32) -> Out {
  var out: Out;
  out.p = vec2f(f32(vi == 1u || vi == 4u || vi == 5u), f32(vi == 2u || vi == 3u || vi == 5u)) * 2.0 - 1.0;
  out.pos = g.viewProj * vec4f(out.p.x, 0.0, out.p.y, 1.0);
  return out;
}
@fragment
fn fs(in: Out) -> @location(0) vec4f {
  let V = normalize(g.eye - vec3f(in.p.x, 0.0, in.p.y));
  let u = field(in.p);
  let edge = max(abs(in.p.x), abs(in.p.y));
  // Seen at a low angle a mirror shows more of the room behind it
  let graze = pow(1.0 - V.y, 3.0);
  var c = vec3f(0.004, 0.005, 0.011) + graze * (vec3f(0.012, 0.016, 0.036) + g.accent * 0.008);
  c += g.accent * u * u * g.drive * 0.02;
  c += g.sand * smoothstep(0.985, 1.0, edge) * 0.09;
  return vec4f(c, 1.0);
}`,
  vs: /* glsl */ `
out vec2 p;
void main() {
  int vi = gl_VertexID;
  p = vec2(float(vi == 1 || vi == 4 || vi == 5), float(vi == 2 || vi == 3 || vi == 5)) * 2.0 - 1.0;
  gl_Position = g.viewProj * vec4(p.x, 0.0, p.y, 1.0);
}`,
  fs: /* glsl */ `
in vec2 p;
void main() {
  vec3 V = normalize(g.eye - vec3(p.x, 0.0, p.y));
  float u = field(p);
  float edge = max(abs(p.x), abs(p.y));
  float graze = pow(1.0 - V.y, 3.0);
  vec3 c = vec3(0.004, 0.005, 0.011) + graze * (vec3(0.012, 0.016, 0.036) + g.accent * 0.008);
  c += g.accent * u * u * g.drive * 0.02;
  c += g.sand * smoothstep(0.985, 1.0, edge) * 0.09;
  color = vec4(c, 1.0);
}`,
};

// The grains, or (mirror = -1) what the plate shows of them. A grain in flight is drawn as the streak it leaves in a frame.
const sand = (mirror: 1 | -1): Draw => ({
  wgsl: /* wgsl */ `
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec3f,
}
@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out {
  let s = grains[ii];
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u)) * 2.0 - 1.0;
  let heat = clamp(s.a.z, 0.0, 1.0);
  let world = vec3f(s.a.x, s.b.z * ${mirror}.0, s.a.y);
  let speed = vec3f(s.b.x, s.b.w * ${mirror}.0, s.b.y);
  let head = g.viewProj * vec4f(world, 1.0);
  let tail = g.viewProj * vec4f(world - speed * 0.018, 1.0);
  let a = head.xy / head.w * 0.5 * g.size;
  let b = tail.xy / tail.w * 0.5 * g.size;
  let reach = length(b - a);
  let along = select(vec2f(1.0, 0.0), (b - a) / max(reach, 1e-4), reach > 0.01);
  // Out of focus, a grain is a wider, fainter disc
  let blur = abs(head.w - g.p[0].x) / head.w * g.p[0].y * g.ratio;
  let natural = g.grain * (0.7 + 0.6 * s.a.w) * g.pxPerUnit / head.w;
  let radius = min(max(natural + blur, 0.75 * g.ratio) + ${mirror === -1 ? "0.6 * g.ratio" : "0.0"}, 7.0 * g.ratio);
  let px = mix(a, b, corner.x * 0.5 + 0.5) + along * corner.x * radius + vec2f(-along.y, along.x) * corner.y * radius;
  var out: Out;
  out.pos = vec4f(px / (0.5 * g.size) * head.w, head.z, head.w);
  out.uv = corner;
  let tint = mix(g.sand, g.accent, smoothstep(0.03, 0.4, heat)) + vec3f(0.12) * heat * heat;
  out.color = tint * (0.012 + 0.05 * heat) * (natural * natural) / (radius * (radius + 0.5 * reach));
  ${
    mirror === -1
      ? /* wgsl */ `// The plate only mirrors what the eye sees through its surface
  let t = g.eye.y / (g.eye.y - world.y);
  let through = g.eye + (world - g.eye) * t;
  let graze = pow(1.0 - normalize(g.eye - through).y, 2.0);
  out.color *= g.p[0].z * (0.35 + 0.65 * graze);
  if (max(abs(through.x), abs(through.z)) > 1.0 || s.b.z <= 0.0) { out.pos = vec4f(2.0, 2.0, 2.0, 1.0); }`
      : ""
  }
  return out;
}
@fragment
fn fs(in: Out) -> @location(0) vec4f {
  let fall = max(0.0, 1.0 - dot(in.uv, in.uv));
  return vec4f(in.color * fall * fall, 1.0);
}`,
  vs: /* glsl */ `
out vec2 uv;
out vec3 tone;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) * 2.0 - 1.0;
  float heat = clamp(a0.z, 0.0, 1.0);
  vec3 world = vec3(a0.x, a1.z * ${mirror}.0, a0.y);
  vec3 speed = vec3(a1.x, a1.w * ${mirror}.0, a1.y);
  vec4 head = g.viewProj * vec4(world, 1.0);
  vec4 tail = g.viewProj * vec4(world - speed * 0.018, 1.0);
  vec2 a = head.xy / head.w * 0.5 * g.size;
  vec2 b = tail.xy / tail.w * 0.5 * g.size;
  float reach = length(b - a);
  vec2 along = reach > 0.01 ? (b - a) / max(reach, 1e-4) : vec2(1.0, 0.0);
  float blur = abs(head.w - g.p[0].x) / head.w * g.p[0].y * g.ratio;
  float natural = g.grain * (0.7 + 0.6 * a0.w) * g.pxPerUnit / head.w;
  float radius = min(max(natural + blur, 0.75 * g.ratio) + ${mirror === -1 ? "0.6 * g.ratio" : "0.0"}, 7.0 * g.ratio);
  vec2 px = mix(a, b, corner.x * 0.5 + 0.5) + along * corner.x * radius + vec2(-along.y, along.x) * corner.y * radius;
  gl_Position = vec4(px / (0.5 * g.size) * head.w, head.z, head.w);
  uv = corner;
  vec3 tint = mix(g.sand, g.accent, smoothstep(0.03, 0.4, heat)) + vec3(0.12) * heat * heat;
  tone = tint * (0.012 + 0.05 * heat) * (natural * natural) / (radius * (radius + 0.5 * reach));
  ${
    mirror === -1
      ? /* glsl */ `float t = g.eye.y / (g.eye.y - world.y);
  vec3 through = g.eye + (world - g.eye) * t;
  float graze = pow(1.0 - normalize(g.eye - through).y, 2.0);
  tone *= g.p[0].z * (0.35 + 0.65 * graze);
  if (max(abs(through.x), abs(through.z)) > 1.0 || a1.z <= 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);`
      : ""
  }
}`,
  fs: /* glsl */ `
in vec2 uv;
in vec3 tone;
void main() {
  float fall = max(0.0, 1.0 - dot(uv, uv));
  color = vec4(tone * fall * fall, 1.0);
}`,
});
const grainsUp = sand(1);
const grainsMirrored = sand(-1);

// --- the waveform and the spectrum ----------------------------------------------

const lineWgsl = /* wgsl */ `
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) across: f32,
  @location(1) color: vec3f,
}
@fragment
fn fs(in: Out) -> @location(0) vec4f {
  let fall = 1.0 - in.across * in.across;
  return vec4f(in.color * fall, 1.0);
}`;
const lineFs = /* glsl */ `
in float across;
in vec3 tone;
void main() {
  float fall = 1.0 - across * across;
  color = vec4(tone * fall, 1.0);
}`;

// The waveform: one thin quad from each sample to the next
const scope: Draw = {
  wgsl: /* wgsl */ `${lineWgsl}
fn scopePoint(i: u32) -> vec2f {
  let x = mix(g.scope.x, g.scope.z, f32(i) / ${WAVE - 1}.0);
  let mid = 0.5 * (g.scope.y + g.scope.w);
  let y = mid + clamp(seriesAt(i), -1.0, 1.0) * 0.46 * (g.scope.w - g.scope.y);
  return (vec2f(x, y) * 0.5 + 0.5) * g.size;
}
@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out {
  let a = scopePoint(ii);
  let b = scopePoint(ii + 1u);
  let along = normalize(b - a + vec2f(1e-4, 0.0));
  let side = f32(vi >> 1u) * 2.0 - 1.0;
  let end = f32(vi & 1u);
  let thick = 1.5 * g.ratio;
  let px = mix(a, b, end) + (vec2f(-along.y, along.x) * side + along * (end * 2.0 - 1.0) * 0.5) * thick;
  var out: Out;
  out.pos = vec4f(px / g.size * 2.0 - 1.0, 0.0, 1.0);
  out.across = side;
  out.color = mix(g.accent, g.sand, 0.3) * (0.06 + 0.5 * g.level);
  return out;
}`,
  vs: /* glsl */ `
out float across;
out vec3 tone;
vec2 scopePoint(int i) {
  float x = mix(g.scope.x, g.scope.z, float(i) / ${WAVE - 1}.0);
  float mid = 0.5 * (g.scope.y + g.scope.w);
  float y = mid + clamp(seriesAt(i), -1.0, 1.0) * 0.46 * (g.scope.w - g.scope.y);
  return (vec2(x, y) * 0.5 + 0.5) * g.size;
}
void main() {
  vec2 a = scopePoint(gl_InstanceID);
  vec2 b = scopePoint(gl_InstanceID + 1);
  vec2 along = normalize(b - a + vec2(1e-4, 0.0));
  float side = float(gl_VertexID >> 1) * 2.0 - 1.0;
  float end = float(gl_VertexID & 1);
  float thick = 1.5 * g.ratio;
  vec2 px = mix(a, b, end) + (vec2(-along.y, along.x) * side + along * (end * 2.0 - 1.0) * 0.5) * thick;
  gl_Position = vec4(px / g.size * 2.0 - 1.0, 0.0, 1.0);
  across = side;
  tone = mix(g.accent, g.sand, 0.3) * (0.06 + 0.5 * g.level);
}`,
  fs: lineFs,
};

// The spectrum: a bar for each band, then (the second half of the instances) a mark at the peak each band remembers
const bars: Draw = {
  wgsl: /* wgsl */ `${lineWgsl}
@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out {
  let band = ii % ${BANDS}u;
  let peak = ii >= ${BANDS}u;
  let v = seriesAt(${WAVE}u + ii);
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u));
  let x0 = mix(g.spectrum.x, g.spectrum.z, f32(band) / ${BANDS}.0);
  let x1 = mix(g.spectrum.x, g.spectrum.z, f32(band + 1u) / ${BANDS}.0) - 2.0 * g.ratio / g.size.x;
  let top = g.spectrum.y + v * (g.spectrum.w - g.spectrum.y);
  let mark = 2.0 * g.ratio / g.size.y;
  let y0 = select(g.spectrum.y, top, peak);
  let y1 = select(top, top + mark, peak);
  var out: Out;
  out.pos = vec4f(mix(x0, x1, corner.x), mix(y0, y1, corner.y), 0.0, 1.0);
  out.across = 0.0;
  let bar = mix(g.accent, g.sand, v * v * 0.6) * (0.07 + 0.9 * v) * mix(0.4, 1.0, corner.y);
  out.color = select(bar, g.sand * 0.22 * step(0.02, v), peak);
  return out;
}`,
  vs: /* glsl */ `
out float across;
out vec3 tone;
void main() {
  int band = gl_InstanceID % ${BANDS};
  bool peak = gl_InstanceID >= ${BANDS};
  float v = seriesAt(${WAVE} + gl_InstanceID);
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  float x0 = mix(g.spectrum.x, g.spectrum.z, float(band) / ${BANDS}.0);
  float x1 = mix(g.spectrum.x, g.spectrum.z, float(band + 1) / ${BANDS}.0) - 2.0 * g.ratio / g.size.x;
  float top = g.spectrum.y + v * (g.spectrum.w - g.spectrum.y);
  float mark = 2.0 * g.ratio / g.size.y;
  float y0 = peak ? top : g.spectrum.y;
  float y1 = peak ? top + mark : top;
  gl_Position = vec4(mix(x0, x1, corner.x), mix(y0, y1, corner.y), 0.0, 1.0);
  across = 0.0;
  vec3 bar = mix(g.accent, g.sand, v * v * 0.6) * (0.07 + 0.9 * v) * mix(0.4, 1.0, corner.y);
  tone = peak ? g.sand * 0.22 * step(0.02, v) : bar;
}`,
  fs: lineFs,
};

// --- the glow, and the way to the screen ------------------------------------------

// Shrink to a quarter, keeping only what is brighter than g.p[3].x, fully kept by g.p[3].y
const shrink: Draw = {
  wgsl: /* wgsl */ `
@fragment
fn fs(in: Screen) -> @location(0) vec4f {
  let t = 1.0 / vec2f(textureDimensions(texA));
  var c = textureSample(texA, smp, in.uv + t * vec2f(-1.0, -1.0)).rgb;
  c += textureSample(texA, smp, in.uv + t * vec2f(1.0, -1.0)).rgb;
  c += textureSample(texA, smp, in.uv + t * vec2f(-1.0, 1.0)).rgb;
  c += textureSample(texA, smp, in.uv + t * vec2f(1.0, 1.0)).rgb;
  c *= 0.25;
  return vec4f(c * smoothstep(g.p[3].x, g.p[3].y, max(c.r, max(c.g, c.b))), 1.0);
}`,
  fs: /* glsl */ `${SCREEN_IN}
void main() {
  vec2 t = 1.0 / vec2(textureSize(texA, 0));
  vec3 c = texture(texA, uv + t * vec2(-1.0, -1.0)).rgb;
  c += texture(texA, uv + t * vec2(1.0, -1.0)).rgb;
  c += texture(texA, uv + t * vec2(-1.0, 1.0)).rgb;
  c += texture(texA, uv + t * vec2(1.0, 1.0)).rgb;
  c *= 0.25;
  color = vec4(c * smoothstep(g.p[3].x, g.p[3].y, max(c.r, max(c.g, c.b))), 1.0);
}`,
};

// 13-tap Gaussian folded into 7 fetches by sampling between texels
const blur = (dx: number, dy: number): Draw => ({
  wgsl: /* wgsl */ `
@fragment
fn fs(in: Screen) -> @location(0) vec4f {
  let t = vec2f(${dx}.0, ${dy}.0) / vec2f(textureDimensions(texA));
  var c = textureSample(texA, smp, in.uv).rgb * 0.1964825501511404;
  c += (textureSample(texA, smp, in.uv + t * 1.411764705882353).rgb + textureSample(texA, smp, in.uv - t * 1.411764705882353).rgb) * 0.2969069646728344;
  c += (textureSample(texA, smp, in.uv + t * 3.2941176470588234).rgb + textureSample(texA, smp, in.uv - t * 3.2941176470588234).rgb) * 0.09447039785044732;
  c += (textureSample(texA, smp, in.uv + t * 5.176470588235294).rgb + textureSample(texA, smp, in.uv - t * 5.176470588235294).rgb) * 0.010381362401148057;
  return vec4f(c, 1.0);
}`,
  fs: /* glsl */ `${SCREEN_IN}
void main() {
  vec2 t = vec2(${dx}.0, ${dy}.0) / vec2(textureSize(texA, 0));
  vec3 c = texture(texA, uv).rgb * 0.1964825501511404;
  c += (texture(texA, uv + t * 1.411764705882353).rgb + texture(texA, uv - t * 1.411764705882353).rgb) * 0.2969069646728344;
  c += (texture(texA, uv + t * 3.2941176470588234).rgb + texture(texA, uv - t * 3.2941176470588234).rgb) * 0.09447039785044732;
  c += (texture(texA, uv + t * 5.176470588235294).rgb + texture(texA, uv - t * 5.176470588235294).rgb) * 0.010381362401148057;
  color = vec4(c, 1.0);
}`,
});
const blurAcross = blur(1, 0);
const blurDown = blur(0, 1);

// The picture plus its glow, over the dark of the room
const compose: Draw = {
  wgsl: /* wgsl */ `
@fragment
fn fs(in: Screen) -> @location(0) vec4f {
  let scene = textureSample(texA, smp, in.uv).rgb;
  let halo = textureSample(texB, smp, in.uv).rgb;
  let q = in.st - vec2f(0.5, 0.45);
  var c = vec3f(0.0048, 0.0058, 0.0145) * max(0.25, 1.25 - 1.5 * dot(q, q));
  c += scene + halo * 0.45;
  c = pow(filmic(c * 1.15), vec3f(1.0 / 2.2));
  c += (fract(52.9829189 * fract(dot(in.pos.xy, vec2f(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  return vec4f(c, 1.0);
}`,
  fs: /* glsl */ `${SCREEN_IN}
void main() {
  vec3 scene = texture(texA, uv).rgb;
  vec3 halo = texture(texB, uv).rgb;
  vec2 q = st - vec2(0.5, 0.45);
  vec3 c = vec3(0.0048, 0.0058, 0.0145) * max(0.25, 1.25 - 1.5 * dot(q, q));
  c += scene + halo * 0.45;
  c = pow(filmic(c * 1.15), vec3(1.0 / 2.2));
  c += (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
  color = vec4(c, 1.0);
}`,
};

const BLACK: [number, number, number, number] = [0, 0, 0, 1];

/** A soft glow of `scene`: a quarter-size picture of its bright parts, blurred twice over. */
function glow(kit: Kit, scene: Target): Target {
  const a = kit.target("glowA", scene.w >> 2, scene.h >> 2);
  const b = kit.target("glowB", scene.w >> 2, scene.h >> 2);
  kit.pass(a, BLACK, () => kit.draw(shrink, { verts: 3, tex: [scene] }));
  for (let i = 0; i < 2; i++) {
    kit.pass(b, BLACK, () => kit.draw(blurAcross, { verts: 3, tex: [a] }));
    kit.pass(a, BLACK, () => kit.draw(blurDown, { verts: 3, tex: [b] }));
  }
  return a;
}

/** A box in CSS pixels to clip space: x0, y0 (bottom), x1, y1 (top). */
function clipBox(box: Box, width: number, height: number): [number, number, number, number] {
  return [(box.x / width) * 2 - 1, 1 - ((box.y + box.h) / height) * 2, ((box.x + box.w) / width) * 2 - 1, 1 - (box.y / height) * 2];
}

/** Nowhere on the picture */
const AWAY: Box = { x: 0, y: -100, w: 0, h: 0 };

export class Leap implements Renderer {
  readonly name: "WebGPU" | "WebGL2";
  readonly grains: number;

  private readonly kit: Kit;
  private readonly fixed: Fixed | undefined;
  private frames = 0;
  private before = 0;

  /**
   * The sand on this canvas, with WebGPU or with WebGL2. Resolves to null
   * where that is missing or will not start; the canvas is then spent, and
   * another kind of picture needs a canvas of its own. `onLost` is called if
   * the browser takes the picture away later.
   */
  static async create(canvas: HTMLCanvasElement, options: { grains: number; webgpu: boolean; onLost: () => void; fixed?: Fixed }): Promise<Leap | null> {
    const random = options.fixed?.random ?? Math.random;
    const kit = options.webgpu ? await GpuKit.create(canvas, options.grains, options.onLost, random) : GlKit.create(canvas, options.grains, options.onLost, random);
    if (!kit) return null;
    const made = new Leap(kit, options.fixed);
    // One picture of silence makes every shader, and shows whether this browser takes them
    if (await kit.ready(() => made.draw(new Features().frame, { accent: SAND, yaw: 0.6, pitch: 0.5, scope: { ...AWAY, w: 2 }, spectrum: { ...AWAY, w: 2 }, floor: 0 }))) return made;
    kit.destroy();
    return null;
  }

  private constructor(kit: Kit, fixed?: Fixed) {
    this.kit = kit;
    this.fixed = fixed;
    this.name = kit.name;
    this.grains = kit.grains;
  }

  /** Give the graphics card its memory back; for a renderer made for one job (the video). */
  destroy(): void {
    this.kit.destroy();
  }

  draw(frame: Frame, view: View): void {
    const kit = this.kit;
    const canvas = kit.canvas;
    // A phone's small plate is drawn at the phone's own three pixels to a point; a large one stops at two
    const ratio = this.fixed?.ratio ?? fitCanvas(canvas, canvas.clientWidth * canvas.clientHeight < 260_000 ? 3 : 2);
    const w = canvas.width;
    const h = canvas.height;
    const centre = (view.floor * ratio) / h;

    const g = kit.globals;
    const eye = plateEye(view, w / h, centre);
    g.set(plateCamera(view, w / h, centre), AT.viewProj);
    g.set(eye, AT.eye);
    g[AT.size] = w;
    g[AT.size + 1] = h;
    g[AT.time] = frame.time;
    g[AT.dt] = frame.dt;
    for (let i = 0; i < 3; i++) {
      g[AT.accent + i] = toLinear(view.accent[i]);
      g[AT.sand + i] = toLinear(SAND[i]);
    }
    g[AT.level] = frame.level;
    g[AT.onset] = frame.onset;
    g[AT.drive] = frame.drive;
    g[AT.noise] = frame.noisiness;
    g[AT.brightness] = frame.brightness;
    g[AT.pitch] = frame.pitch;
    g[AT.ratio] = ratio;
    g[AT.frame] = this.frames++;
    g[AT.pxPerUnit] = (0.5 * h) / Math.tan(FOV / 2);
    g[AT.lift] = liftOf(frame);
    g[AT.grain] = 0.0036;
    g.set(frame.modes.subarray(0, MODES * MODE_SIZE), AT.modes);
    g.set(clipBox(view.scope, w / ratio, h / ratio), AT.scope);
    g.set(clipBox(view.spectrum, w / ratio, h / ratio), AT.spectrum);
    // A note starts in the frame where the onset reading jumps
    const struck = frame.onset - this.before > 0.05 ? frame.onset : 0;
    this.before = frame.onset;
    // Sharp at the middle of the plate
    g.set([Math.hypot(...eye), 2, 0.6, 0], AT.p);
    g.set([1.5, 0.8, 0.035, 0.92], AT.p + 4);
    g.set([1.25, 4.5, 0.3, struck], AT.p + 8);
    g.set([0.5, 1.6, 0, 0], AT.p + 12);

    kit.series.set(frame.wave, 0);
    kit.series.set(frame.bands, WAVE);
    kit.series.set(frame.held, WAVE + BANDS);

    const scene = kit.target("scene", w, h);
    kit.begin();
    kit.simulate(sim);
    kit.pass(scene, BLACK, () => {
      kit.draw(plate, { verts: 6 });
      kit.draw(grainsMirrored, { verts: 4, strip: true, grains: true, blend: "add" });
      kit.draw(grainsUp, { verts: 4, strip: true, grains: true, blend: "add" });
      // Only where the page has room for them: a phone has none
      if (view.scope.w > 1) kit.draw(scope, { verts: 4, strip: true, instances: WAVE - 1, blend: "add" });
      if (view.spectrum.w > 1) kit.draw(bars, { verts: 4, strip: true, instances: 2 * BANDS, blend: "add" });
    });
    const halo = glow(kit, scene);
    kit.pass(null, BLACK, () => kit.draw(compose, { verts: 3, tex: [scene, halo] }));
    kit.end();
  }
}
