// The fallback where WebGPU is missing: the same picture on a 2D canvas, with
// the sand moved on the CPU. Fewer grains and no glow, but everything is
// still driven by the sound.

import { plateCamera, project } from "./camera.ts";
import { MODES, MODE_SIZE } from "./chladni.ts";
import { BANDS, WAVE } from "./features.ts";
import type { Frame } from "./features.ts";
import { SAND, fitCanvas, liftOf } from "./renderer.ts";
import type { Fixed, Renderer, View } from "./renderer.ts";

const css = (c: [number, number, number], alpha = 1): string => `rgb(${Math.round(c[0] * 255)} ${Math.round(c[1] * 255)} ${Math.round(c[2] * 255)} / ${alpha})`;

export class CanvasRenderer implements Renderer {
  readonly name = "Canvas";
  readonly grains = 14000;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  /** Per grain: x, y, heat, a random number of its own */
  private readonly sand: Float32Array;
  private readonly point = new Float32Array(3);
  private readonly fixed: Fixed | undefined;
  private readonly random: () => number;

  constructor(canvas: HTMLCanvasElement, fixed?: Fixed) {
    this.canvas = canvas;
    this.fixed = fixed;
    const random = (this.random = fixed?.random ?? Math.random);
    this.ctx = canvas.getContext("2d", { alpha: false })!;
    this.sand = new Float32Array(this.grains * 4);
    for (let i = 0; i < this.grains; i++) {
      this.sand[i * 4] = random() * 2 - 1;
      this.sand[i * 4 + 1] = random() * 2 - 1;
      this.sand[i * 4 + 3] = random();
    }
  }

  draw(frame: Frame, view: View): void {
    // A phone's small plate can afford two pixels to a point; a large one is held to one and a half
    const ratio = this.fixed?.ratio ?? fitCanvas(this.canvas, this.canvas.clientWidth * this.canvas.clientHeight < 260_000 ? 2 : 1.5);
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    const camera = plateCamera(view, w / h, (view.floor * ratio) / h);
    const lift = liftOf(frame);
    const toX = (clipX: number): number => (clipX * 0.5 + 0.5) * w;
    const toY = (clipY: number): number => (0.5 - clipY * 0.5) * h;

    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#0b0d1b";
    ctx.fillRect(0, 0, w, h);

    // The plate
    ctx.beginPath();
    for (const [x, z] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const p = project(camera, x, 0, z, this.point);
      ctx.lineTo(toX(p[0]), toY(p[1]));
    }
    ctx.closePath();
    ctx.fillStyle = "#14182c";
    ctx.fill();
    ctx.strokeStyle = css(SAND, 0.28);
    ctx.lineWidth = ratio;
    ctx.stroke();

    this.step(frame);

    // The sand: resting grains first, then the ones being thrown, in the instrument's colour
    ctx.globalCompositeOperation = "lighter";
    const size = Math.max(1, 1.4 * ratio);
    const modes = frame.modes;
    for (const hot of [false, true]) {
      ctx.fillStyle = hot ? css(view.accent, 0.8) : css(SAND, 0.5);
      for (let i = 0; i < this.sand.length; i += 4) {
        const heat = this.sand[i + 2];
        if (heat > 0.12 !== hot) continue;
        const x = this.sand[i];
        const z = this.sand[i + 1];
        let u = 0;
        if (lift !== 0) for (let m = 0; m < MODES * MODE_SIZE; m += MODE_SIZE) u += modes[m + 2] * (Math.cos(modes[m] * x) * Math.cos(modes[m + 1] * z) + modes[m + 3] * Math.cos(modes[m + 1] * x) * Math.cos(modes[m] * z));
        const p = project(camera, x, u * lift + heat * this.sand[i + 3] * 0.05, z, this.point);
        ctx.fillRect(toX(p[0]) - size / 2, toY(p[1]) - size / 2, size, size);
      }
    }

    // The waveform
    const s = view.scope;
    ctx.beginPath();
    for (let i = 0; i < WAVE; i += 2) {
      const y = (s.y + s.h / 2 - Math.max(-1, Math.min(1, frame.wave[i])) * s.h * 0.46) * ratio;
      ctx.lineTo((s.x + (s.w * i) / (WAVE - 1)) * ratio, y);
    }
    ctx.strokeStyle = css(view.accent, 0.5 + 0.5 * frame.level);
    ctx.lineWidth = 1.5 * ratio;
    ctx.lineJoin = "round";
    ctx.stroke();

    // The spectrum, and the peaks it remembers
    const b = view.spectrum;
    const bar = (b.w / BANDS) * ratio;
    for (let i = 0; i < BANDS; i++) {
      const v = frame.bands[i];
      const x = b.x * ratio + i * bar;
      ctx.fillStyle = css(view.accent, 0.12 + 0.8 * v * v);
      ctx.fillRect(x, (b.y + b.h * (1 - v)) * ratio, Math.max(1, bar - ratio), b.h * v * ratio);
      if (frame.held[i] > 0.02) {
        ctx.fillStyle = css(SAND, 0.35);
        ctx.fillRect(x, (b.y + b.h * (1 - frame.held[i])) * ratio - ratio, Math.max(1, bar - ratio), ratio);
      }
    }
  }

  /** Move every grain one step: the same rules as the compute shader in ./shaders.ts. */
  private step(frame: Frame): void {
    const drive = frame.drive;
    const random = this.random;
    if (drive <= 0 && frame.onset <= 0) return;
    const step = frame.dt * 60;
    // Only the partials loud enough to matter: every one costs eight cosines a grain
    const modes: number[] = [];
    for (let m = 0; m < MODES * MODE_SIZE; m += MODE_SIZE) if (frame.modes[m + 2] > 0.04) modes.push(frame.modes[m], frame.modes[m + 1], frame.modes[m + 2], frame.modes[m + 3]);
    const g = this.sand;
    const pull = Math.min(1, 0.11 * drive * step);
    for (let i = 0; i < g.length; i += 4) {
      let x = g[i];
      let y = g[i + 1];
      let u = 0;
      let sx = 0;
      let sy = 0;
      for (let m = 0; m < modes.length; m += 4) {
        const kx = modes[m];
        const ky = modes[m + 1];
        const amp = modes[m + 2];
        const mix = modes[m + 3];
        const cx = Math.cos(kx * x);
        const cy = Math.cos(ky * y);
        const dx = Math.cos(ky * x);
        const dy = Math.cos(kx * y);
        u += amp * (cx * cy + mix * dx * dy);
        sx += amp * (-kx * Math.sin(kx * x) * cy - mix * ky * Math.sin(ky * x) * dy);
        sy += amp * (-ky * cx * Math.sin(ky * y) - mix * kx * dx * Math.sin(kx * y));
      }
      const shake = Math.abs(u) * drive;
      const angle = random() * 6.2831853;
      const throwBy = (shake * 0.02 * (0.25 + random()) + frame.noisiness * drive * 0.008 + drive * 0.0012) * step + frame.onset * 0.03 * random();
      const roll = (u / (sx * sx + sy * sy + 4)) * pull;
      x += Math.cos(angle) * throwBy - sx * roll;
      y += Math.sin(angle) * throwBy - sy * roll;
      if (random() < 0.001 * drive * step) {
        x = random() * 2 - 1;
        y = random() * 2 - 1;
      }
      if (x > 1) x = 2 - x;
      else if (x < -1) x = -2 - x;
      if (y > 1) y = 2 - y;
      else if (y < -1) y = -2 - y;
      g[i] = Math.max(-1, Math.min(1, x));
      g[i + 1] = Math.max(-1, Math.min(1, y));
      g[i + 2] += (Math.min(1, shake * 1.6 + frame.onset * 0.4) - g[i + 2]) * 0.18;
    }
  }
}
