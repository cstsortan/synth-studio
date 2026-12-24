// Pure audio analysis: what the visualisers are driven by, and what the tests
// use to check that the bundled instruments play in tune.

export const midiToHz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12);
export const hzToMidi = (hz: number): number => 69 + 12 * Math.log2(hz / 440);

const NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

/** "A4", "C♯3" */
export function noteName(midi: number): string {
  const m = Math.round(midi);
  return NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

export function rms(x: ArrayLike<number>, from = 0, to = x.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

/**
 * Fundamental frequency in Hz by the McLeod pitch method (normalised
 * autocorrelation, first strong peak), or 0 when the signal has no clear
 * pitch. `clarity` is how periodic a signal must be, 0..1.
 */
export function detectPitch(x: ArrayLike<number>, sampleRate: number, fMin = 40, fMax = 2500, clarity = 0.8): number {
  const n = x.length;
  const maxLag = Math.min(Math.floor(sampleRate / fMin), n >> 1);
  const minLag = Math.max(2, Math.floor(sampleRate / fMax));
  let best = 0;
  let bestLag = 0;
  let prev = 0;
  let prev2 = 0;
  let rising = false;
  const peaks: number[] = []; // lag, value pairs
  for (let lag = minLag - 1; lag <= maxLag; lag++) {
    let r = 0;
    let m = 0;
    for (let i = 0, end = n - lag; i < end; i++) {
      const a = x[i];
      const b = x[i + lag];
      r += a * b;
      m += a * a + b * b;
    }
    const v = m > 1e-12 ? (2 * r) / m : 0;
    // A local maximum of the positive lobes, one lag behind
    if (lag > minLag && prev > 0 && prev >= prev2 && prev > v && rising) {
      // Parabolic interpolation around the maximum at lag - 1
      const d = prev2 - 2 * prev + v;
      const shift = d !== 0 ? (0.5 * (prev2 - v)) / d : 0;
      const value = prev - 0.25 * (prev2 - v) * shift;
      peaks.push(lag - 1 + shift, value);
      if (value > best) {
        best = value;
        bestLag = lag - 1 + shift;
      }
    }
    if (v > prev) rising = true;
    else if (v < 0) rising = false;
    prev2 = prev;
    prev = v;
  }
  if (best < clarity) return 0;
  // The first peak nearly as tall as the tallest: later ones are its multiples
  for (let i = 0; i < peaks.length; i += 2) {
    if (peaks[i + 1] >= 0.93 * best) {
      bestLag = peaks[i];
      break;
    }
  }
  return sampleRate / bestLag;
}

/** Halve the sample rate by averaging pairs: enough for pitch detection below ~2.5 kHz. */
export function halve(x: Float32Array, out: Float32Array): Float32Array {
  for (let i = 0; i < out.length; i++) out[i] = 0.5 * (x[2 * i] + x[2 * i + 1]);
  return out;
}

const norm = (db: number, floor: number, ceil: number): number => Math.min(1, Math.max(0, (db - floor) / (ceil - floor)));

/**
 * Spread an FFT spectrum in dB (as AnalyserNode gives it, bins 0..N/2) over
 * log-spaced bands of 0..1. Each band takes the loudest bin inside it, so a
 * lone partial is never averaged away.
 */
export function logBands(db: Float32Array, sampleRate: number, out: Float32Array, fMin = 30, fMax = 16000, floorDb = -95, ceilDb = -15): Float32Array {
  const binHz = sampleRate / (2 * db.length);
  const ratio = fMax / fMin;
  for (let b = 0; b < out.length; b++) {
    const lo = (fMin * ratio ** (b / out.length)) / binHz;
    const hi = (fMin * ratio ** ((b + 1) / out.length)) / binHz;
    let peak = -Infinity;
    if (hi - lo < 1) {
      // Narrower than a bin: interpolate between the two nearest
      const c = (lo + hi) / 2;
      const i = Math.min(db.length - 2, Math.floor(c));
      peak = db[i] + (db[i + 1] - db[i]) * (c - i);
    } else {
      for (let i = Math.floor(lo), end = Math.min(db.length - 1, Math.ceil(hi)); i < end; i++) if (db[i] > peak) peak = db[i];
    }
    out[b] = norm(peak, floorDb, ceilDb);
  }
  return out;
}

export interface Peak {
  /** Hz */
  freq: number;
  /** 0..1 */
  level: number;
}

/**
 * The strongest partials of a spectrum in dB, loudest first. Frequencies are
 * refined between bins by fitting a parabola to each peak.
 */
export function spectralPeaks(db: Float32Array, sampleRate: number, count: number, fMin = 30, fMax = 12000, floorDb = -80, ceilDb = -20): Peak[] {
  const binHz = sampleRate / (2 * db.length);
  const from = Math.max(2, Math.floor(fMin / binHz));
  const to = Math.min(db.length - 2, Math.ceil(fMax / binHz));
  const found: Peak[] = [];
  for (let i = from; i < to; i++) {
    const c = db[i];
    if (c <= floorDb || c < db[i - 1] || c <= db[i + 1] || c < db[i - 2] || c <= db[i + 2]) continue;
    const d = db[i - 1] - 2 * c + db[i + 1];
    const shift = d !== 0 ? (0.5 * (db[i - 1] - db[i + 1])) / d : 0;
    found.push({ freq: (i + shift) * binHz, level: norm(c - 0.25 * (db[i - 1] - db[i + 1]) * shift, floorDb, ceilDb) });
  }
  found.sort((a, b) => b.level - a.level);
  found.length = Math.min(found.length, count);
  return found;
}

export interface Timbre {
  /** Spectral centroid in Hz: where the weight of the spectrum sits */
  centroid: number;
  /** 0 for a pure tone, towards 1 for noise */
  flatness: number;
}

/** Brightness and noisiness of a spectrum in dB. */
export function timbre(db: Float32Array, sampleRate: number, fMin = 40, fMax = 16000): Timbre {
  const binHz = sampleRate / (2 * db.length);
  const from = Math.max(1, Math.floor(fMin / binHz));
  const to = Math.min(db.length, Math.ceil(fMax / binHz));
  let power = 0;
  let weighted = 0;
  let logSum = 0;
  for (let i = from; i < to; i++) {
    const p = 10 ** (Math.max(db[i], -120) / 10);
    power += p;
    weighted += p * i;
    logSum += Math.log(p);
  }
  const bins = to - from;
  if (power < 1e-11) return { centroid: 0, flatness: 0 };
  return { centroid: (weighted / power) * binHz, flatness: Math.exp(logSum / bins) / (power / bins) };
}
