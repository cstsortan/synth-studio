// The figure sand draws on a vibrating plate. Each partial of the sound makes
// the plate ripple in its own pattern; sand is thrown off the parts that move
// and gathers along the lines that stay still (the nodal lines). The patterns
// here follow the rule of a real square plate, where pitch rises with
// m² + n², so higher partials draw finer figures.

import type { Peak } from "../analysis.ts";

/** How many partials shake the plate at once */
export const MODES = 6;
/** Floats per mode: kx, ky, amplitude, mix */
export const MODE_SIZE = 4;

/** The partial that draws the simplest figure: C2 */
const BASE_HZ = 65.4;

/**
 * Wave numbers of the figure a partial of this frequency draws, on a plate
 * spanning -1..1. `mix` blends the pattern with its own mirror image, from
 * -1 to 1. Everything varies smoothly with frequency, so a glide in pitch
 * morphs the figure instead of jumping between shapes.
 */
export function modeFor(freq: number): { kx: number; ky: number; mix: number } {
  const octaves = Math.log2(Math.max(freq, 20) / BASE_HZ);
  const r = Math.sqrt(2 ** octaves) * Math.PI; // kx² + ky² rises with pitch
  const angle = 0.34 + 0.27 * Math.sin(2.1 * octaves);
  return { kx: r * Math.cos(angle), ky: r * Math.sin(angle), mix: Math.cos(1.3 * Math.PI * octaves) };
}

/**
 * Fill `out` (MODES x MODE_SIZE floats) from the strongest partials. The
 * amplitudes sum to 1 when anything sounds, and to 0 in silence.
 */
export function modesFromPeaks(peaks: Peak[], out: Float32Array): Float32Array {
  out.fill(0);
  let total = 0;
  const n = Math.min(MODES, peaks.length);
  // Cubed, so the loudest few partials draw the figure and the rest only ruffle it
  for (let i = 0; i < n; i++) total += peaks[i].level ** 3;
  if (total <= 0) return out;
  for (let i = 0; i < n; i++) {
    const mode = modeFor(peaks[i].freq);
    out[i * MODE_SIZE] = mode.kx;
    out[i * MODE_SIZE + 1] = mode.ky;
    out[i * MODE_SIZE + 2] = peaks[i].level ** 3 / total;
    out[i * MODE_SIZE + 3] = mode.mix;
  }
  return out;
}

/** How far the plate is displaced at (x, y), both in -1..1. The WebGPU shader computes the same sum. */
export function field(modes: Float32Array, x: number, y: number): number {
  let u = 0;
  for (let i = 0; i < modes.length; i += MODE_SIZE) {
    const amp = modes[i + 2];
    if (amp === 0) continue;
    const kx = modes[i];
    const ky = modes[i + 1];
    u += amp * (Math.cos(kx * x) * Math.cos(ky * y) + modes[i + 3] * Math.cos(ky * x) * Math.cos(kx * y));
  }
  return u;
}
