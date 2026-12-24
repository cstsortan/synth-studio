// What an AnalyserNode would report at any moment of a finished recording.
// The studio's picture listens to the speakers through an AnalyserNode; the
// video is drawn from a file, so it reads the same numbers from the samples:
// the last 8192 of them, and their spectrum as the Web Audio specification
// defines it (Blackman window, magnitudes smoothed over time, in dB). Pure.

const SIZE = 8192;
const BITS = 13;
/** As the studio's analyser is set up in ../audio/engine.ts */
const SMOOTHING = 0.5;

export class OfflineAnalyser {
  readonly fftSize = SIZE;
  readonly frequencyBinCount = SIZE / 2;
  readonly context: { readonly sampleRate: number };

  private readonly mono: Float32Array;
  /** The frame after the newest one heard */
  private at = 0;
  private readonly window = new Float32Array(SIZE);
  private readonly cos = new Float32Array(SIZE / 2);
  private readonly sin = new Float32Array(SIZE / 2);
  private readonly reversed = new Uint16Array(SIZE);
  private readonly re = new Float32Array(SIZE);
  private readonly im = new Float32Array(SIZE);
  private readonly smoothed = new Float32Array(SIZE / 2);

  constructor(channels: Float32Array[], sampleRate: number) {
    this.context = { sampleRate };
    // An analyser hears one channel: the average of what it is given
    this.mono = new Float32Array(channels[0].length);
    for (const channel of channels) for (let i = 0; i < this.mono.length; i++) this.mono[i] += channel[i] / channels.length;
    for (let i = 0; i < SIZE; i++) {
      const x = (2 * Math.PI * i) / SIZE;
      this.window[i] = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
      let r = 0;
      for (let b = 0; b < BITS; b++) r |= ((i >> b) & 1) << (BITS - 1 - b);
      this.reversed[i] = r;
    }
    for (let i = 0; i < SIZE / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / SIZE);
      this.sin[i] = Math.sin((2 * Math.PI * i) / SIZE);
    }
  }

  /** Listen at this many seconds into the recording: what has sounded up to then. */
  seek(seconds: number): void {
    this.at = Math.round(seconds * this.context.sampleRate);
  }

  /** The newest `fftSize` samples, oldest first; silence before the start and after the end. */
  getFloatTimeDomainData(out: Float32Array): void {
    const from = this.at - out.length;
    for (let i = 0; i < out.length; i++) out[i] = this.mono[from + i] ?? 0;
  }

  /** The spectrum in dB. Each call moves the smoothing on one step, as each look at a live analyser does. */
  getFloatFrequencyData(out: Float32Array): void {
    const { re, im, cos, sin } = this;
    const from = this.at - SIZE;
    for (let i = 0; i < SIZE; i++) {
      re[this.reversed[i]] = (this.mono[from + i] ?? 0) * this.window[i];
      im[i] = 0;
    }
    for (let size = 2; size <= SIZE; size *= 2) {
      const half = size / 2;
      const stride = SIZE / size;
      for (let start = 0; start < SIZE; start += size) {
        for (let k = 0; k < half; k++) {
          const c = cos[k * stride];
          const s = -sin[k * stride];
          const a = start + k;
          const b = a + half;
          const tr = re[b] * c - im[b] * s;
          const ti = re[b] * s + im[b] * c;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    for (let k = 0; k < out.length; k++) {
      this.smoothed[k] = SMOOTHING * this.smoothed[k] + (1 - SMOOTHING) * (Math.hypot(re[k], im[k]) / SIZE);
      out[k] = 20 * Math.log10(this.smoothed[k]);
    }
  }
}
