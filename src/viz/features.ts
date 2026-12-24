// Once per picture frame: listen to what is coming out of the speakers and
// reduce it to what the visualisers draw.

import { detectPitch, halve, logBands, rms, spectralPeaks, timbre } from "../analysis.ts";
import { MODES, MODE_SIZE, modesFromPeaks } from "./chladni.ts";

/** Points along the waveform trace */
export const WAVE = 1024;
/** Bars in the spectrum */
export const BANDS = 128;
export const SPECTRUM_MIN_HZ = 30;
export const SPECTRUM_MAX_HZ = 16000;

export interface Frame {
  /** Seconds since the page opened, and since the last frame */
  time: number;
  dt: number;
  /** About two periods of the output, held still at a rising zero crossing and scaled to fill -1..1 */
  wave: Float32Array;
  /** How much time `wave` spans, in seconds */
  waveSpan: number;
  /** Spectrum on a log frequency axis, 0..1 */
  bands: Float32Array;
  /** The same, remembering recent peaks */
  held: Float32Array;
  /** The partials shaking the plate: MODES x (kx, ky, amplitude, mix) */
  modes: Float32Array;
  /** Loudness, 0 silent to 1 full */
  level: number;
  /** How hard the plate is shaken, 0..1: follows loudness once the sound is on */
  drive: number;
  /** Loudness in dB relative to full scale */
  db: number;
  /** Fundamental in Hz, 0 when there is no clear pitch */
  pitch: number;
  /** Where the weight of the spectrum sits, Hz */
  centroid: number;
  /** The same on a 0..1 scale, dull to bright */
  brightness: number;
  /** 0 a clean tone, 1 noise */
  noisiness: number;
  /** Jumps towards 1 when a note starts, then falls away */
  onset: number;
}

/**
 * What is listened to: an AnalyserNode, or anything that answers as one. The
 * video reads a finished recording this way (../export/analyser.ts).
 */
export interface Heard {
  readonly fftSize: number;
  readonly frequencyBinCount: number;
  readonly context: { readonly sampleRate: number };
  getFloatTimeDomainData(out: Float32Array<ArrayBuffer>): void;
  getFloatFrequencyData(out: Float32Array<ArrayBuffer>): void;
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

export class Features {
  readonly frame: Frame = {
    time: 0,
    dt: 1 / 60,
    wave: new Float32Array(WAVE),
    waveSpan: 0,
    bands: new Float32Array(BANDS),
    held: new Float32Array(BANDS),
    modes: new Float32Array(MODES * MODE_SIZE),
    level: 0,
    drive: 0,
    db: -120,
    pitch: 0,
    centroid: 0,
    brightness: 0,
    noisiness: 0,
    onset: 0,
  };

  private analyser: Heard | null = null;
  private samples = new Float32Array(0);
  private spectrum = new Float32Array(0);
  private half = new Float32Array(0);
  private slow = 0;
  private pitchMisses = 0;
  private last = performance.now() / 1000;

  /** Start listening. Until this is called, `update` draws a slow figure of its own. */
  listen(analyser: Heard): void {
    this.analyser = analyser;
    this.samples = new Float32Array(analyser.fftSize);
    this.spectrum = new Float32Array(analyser.frequencyBinCount);
    this.half = new Float32Array(2048);
  }

  /** `dt`: the seconds since the last call, from a caller that keeps its own clock (the video does). Left out, the wall clock is read. */
  update(dt?: number): Frame {
    const f = this.frame;
    const now = performance.now() / 1000;
    f.dt = dt ?? Math.min(0.05, Math.max(0.001, now - this.last));
    f.time += f.dt;
    this.last = now;
    if (this.analyser) this.hear(this.analyser, f);
    else this.daydream(f);
    return f;
  }

  private hear(analyser: Heard, f: Frame): void {
    const sr = analyser.context.sampleRate;
    const x = this.samples;
    analyser.getFloatTimeDomainData(x);
    analyser.getFloatFrequencyData(this.spectrum);
    const n = x.length;

    // Loudness: quick to rise, slower to fall
    const power = rms(x, n - 2048, n);
    f.db = 20 * Math.log10(power + 1e-7);
    const target = clamp01((f.db + 62) / 52);
    f.level += (target - f.level) * (target > f.level ? 0.6 : 0.12);
    f.drive = Math.min(1, f.level ** 1.5 * 1.25);
    this.slow += (f.level - this.slow) * 0.06;
    f.onset = Math.max(f.onset * 0.86, clamp01((f.level - this.slow - 0.06) * 4));

    // Pitch, on the last 85 ms at half the sample rate
    let pitch = 0;
    if (f.db > -55) pitch = detectPitch(halve(x.subarray(n - 4096), this.half), sr / 2, 40, 2400, 0.75);
    if (pitch) {
      f.pitch = pitch;
      this.pitchMisses = 0;
    } else if (++this.pitchMisses > 8) f.pitch = 0;

    // Spectrum, partials and timbre
    logBands(this.spectrum, sr, f.bands, SPECTRUM_MIN_HZ, SPECTRUM_MAX_HZ);
    for (let i = 0; i < BANDS; i++) f.held[i] = Math.max(f.bands[i], f.held[i] - f.dt * 0.35);
    modesFromPeaks(spectralPeaks(this.spectrum, sr, MODES, 40, 10000, -78, -18), f.modes);
    const t = timbre(this.spectrum, sr);
    f.centroid = t.centroid;
    const bright = t.centroid > 0 ? clamp01(Math.log2(t.centroid / 150) / Math.log2(6000 / 150)) : 0;
    f.brightness += (bright - f.brightness) * 0.2;
    const noisy = f.db > -55 ? clamp01((Math.log10(t.flatness + 1e-9) + 3.2) / 2.4) : 0;
    f.noisiness += (noisy - f.noisiness) * 0.25;

    this.trace(x, sr, f);
  }

  /** Cut a stretch of the output that starts where the wave rises through zero, so the trace stands still. */
  private trace(x: Float32Array, sr: number, f: Frame): void {
    const n = x.length;
    const period = f.pitch ? sr / f.pitch : 0;
    // Two periods of a pitched sound, within 4 to 24 ms; otherwise a fixed 20 ms
    const span = Math.round(period ? Math.min(sr * 0.024, Math.max(sr * 0.004, period * 2)) : sr * 0.02);
    const search = Math.round(Math.min(n - span - 2, period ? period * 1.5 : 1024));
    let start = n - span - 1;
    let steepest = 0;
    for (let i = n - span - 1; i > n - span - 1 - search; i--) {
      // The steepest rising crossing in the search range: the same point of every period
      if (x[i - 1] < 0 && x[i] >= 0 && x[i] - x[i - 1] > steepest) {
        steepest = x[i] - x[i - 1];
        start = i;
      }
    }
    const step = (span - 1) / (WAVE - 1);
    let peak = 0;
    for (let i = 0; i < WAVE; i++) {
      const at = start + i * step;
      const j = Math.floor(at);
      const v = x[j] + (x[j + 1] - x[j]) * (at - j);
      f.wave[i] = v;
      if (Math.abs(v) > peak) peak = Math.abs(v);
    }
    // Drawn for its shape: a quiet sound still fills a good part of the box
    const gain = peak > 1e-4 ? Math.min(1, 0.3 + 0.9 * f.level) / peak : 0;
    for (let i = 0; i < WAVE; i++) f.wave[i] *= gain;
    f.waveSpan = span / sr;
  }

  /** Before the sound is on: a quiet figure that drifts, so the plate is not bare. */
  private daydream(f: Frame): void {
    const t = f.time;
    const a = 196 * 2 ** (0.9 * Math.sin(t * 0.07));
    const b = a * (2.5 + 0.5 * Math.sin(t * 0.045));
    modesFromPeaks(
      [
        { freq: a, level: 0.9 },
        { freq: b, level: 0.55 + 0.25 * Math.sin(t * 0.11) },
      ],
      f.modes,
    );
    f.level = 0;
    f.drive = 0.3;
    f.db = -120;
    f.pitch = 0;
    f.brightness = 0.4;
    f.noisiness = 0;
    f.onset = 0;
    for (let i = 0; i < WAVE; i++) f.wave[i] = 0;
    f.bands.fill(0);
    f.held.fill(0);
  }
}
