// A whole song played into memory, as fast as the machine can: every track
// on its own polyphonic Faust processor, notes keyed on their exact sample,
// the tracks summed. The same code runs in the page and under Node; only
// `master`, at the bottom, needs a browser.

// The package's bare name resolves to a script for browsers under Node; this path is the module in both
import { FaustPolyDspGenerator } from "@grame/faustwasm/dist/esm/index.js";
import type { FaustOfflineEvent } from "@grame/faustwasm/dist/esm/index.js";
import { LIMITER, MASTER_GAIN, VOICES } from "../audio/master.ts";
import type { CompiledFactory } from "../audio/protocol.ts";
import type { Song } from "../song/format.ts";
import { controlsOf } from "../song/params.ts";
import { automationAt, plan } from "../song/timeline.ts";

/** A compiled instrument: what the compiler worker replies with, and what a FaustPolyDspGenerator holds after `compile` */
export interface Compiled {
  voice: CompiledFactory;
  effect: CompiledFactory | null;
  mixer: WebAssembly.Module;
}

/** Compiles the instrument a track names: a bundled one, or one of the song's own */
export type Compile = (instrument: string) => Promise<Compiled>;

export interface Rendered {
  sampleRate: number;
  channels: [Float32Array, Float32Array];
  /** The song's own length; what follows in `channels` is its tail ringing out */
  seconds: number;
}

export interface RenderOptions {
  sampleRate?: number;
  /** Called with 0..1 as the render goes */
  onProgress?: (done: number) => void;
  signal?: AbortSignal;
}

/** Faust computes in blocks of this many frames; events still land on their exact frame */
const BLOCK = 128;
/** Frames rendered between looks at the clock, the abort signal and the tail. A multiple of BLOCK, so the renders join exactly. */
const SLICE = 4096;
/** An automated control is moved this often, in frames: 11 ms at 48 kHz */
const AUTOMATION = 512;
/** The tail ends once the mix has stayed under this (-70 dB) for HOLD seconds, or after TAIL_MAX */
const QUIET = 10 ** (-70 / 20);
const HOLD = 0.3;
const TAIL_MAX = 6;
/** A note written to outlast the song is let go this long after its end at the latest, which leaves the tail time to ring out */
const HELD_MAX = 3;
/** Milliseconds of work before the page gets a turn */
const BUDGET = 12;

/**
 * Let the page breathe: resolves on a later task. A message channel rather
 * than a timer, because browsers slow the timers of a tab in the background
 * to one a second, and a download should not crawl when you look away.
 */
export function pause(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

interface Player {
  dsp: { render(inputs: undefined, length: number, options: { events: FaustOfflineEvent[] }): Float32Array[] | Float64Array[]; destroy(): void };
  gain: number;
  /** In frame order; `next` is the first not yet played */
  events: FaustOfflineEvent[];
  next: number;
}

/**
 * The song as stereo samples, without the master gain and limiter (see
 * `master`). Muted tracks are left out. As in the studio, a note rings for
 * its written length even past the end of the song, and a control stays where
 * its last lane left it; the tail runs until the mix is quiet.
 */
export async function renderSong(song: Song, compile: Compile, options: RenderOptions = {}): Promise<Rendered> {
  const { sampleRate = 48000, onProgress, signal } = options;
  const p = plan(song);
  const frameOf = (beat: number): number => Math.round(((beat * 60) / song.bpm) * sampleRate);
  const beatOf = (frame: number): number => ((frame / sampleRate) * song.bpm) / 60;
  const end = frameOf(p.beats);
  const limit = Math.ceil((end + TAIL_MAX * sampleRate) / SLICE) * SLICE;

  const compiled = new Map<string, Promise<Compiled>>();
  const players: Player[] = [];
  try {
    for (const [index, track] of song.tracks.entries()) {
      if (track.mute) continue;
      signal?.throwIfAborted();
      if (!compiled.has(track.instrument)) compiled.set(track.instrument, compile(track.instrument));
      const { voice, effect, mixer } = await compiled.get(track.instrument)!;
      const dsp = await new FaustPolyDspGenerator().createOfflineProcessor(sampleRate, BLOCK, VOICES, voice, mixer, effect);
      const player: Player = { dsp, gain: track.gain ?? 1, events: [], next: 0 };
      players.push(player);

      // The track's own settings, before anything sounds
      const controls = new Map(controlsOf([...JSON.parse(voice.json).ui, ...(effect ? JSON.parse(effect.json).ui : [])]).map((c) => [c.key, c]));
      const clamp = (key: string, value: number): number => Math.min(controls.get(key)!.max, Math.max(controls.get(key)!.min, value));
      const rest = new Map<string, number>();
      for (const [key, control] of controls) {
        const value = track.params?.[key];
        rest.set(key, value === undefined ? control.init : clamp(key, value));
        if (value !== undefined) dsp.setParamValue(control.address, rest.get(key)!);
      }

      // Events in three ranks, so that on one frame a control moves first, then
      // the note that ends lets go, then the next note (maybe the same pitch) starts
      const ranked: [frame: number, rank: number, event: FaustOfflineEvent][] = [];
      for (const note of p.notes) {
        if (note.track !== index) continue;
        const on = frameOf(note.at);
        const off = Math.max(on + 1, Math.min(frameOf(note.at + note.length), end + HELD_MAX * sampleRate));
        ranked.push([on, 2, { frame: on, apply: () => dsp.keyOn(0, note.pitch, note.velocity) }]);
        ranked.push([off, 1, { frame: off, apply: () => dsp.keyOff(0, note.pitch, 0) }]);
      }
      if (p.lanes.some((lane) => lane.track === index)) {
        const last = new Map<string, number>();
        const move = (frame: number, beat: number): void => {
          for (const [key, value] of automationAt(p, index, beat)) {
            if (!controls.has(key)) continue;
            // No lane here: back to where the track's settings put it
            const to = value === undefined ? rest.get(key)! : clamp(key, value);
            if (last.get(key) === to) continue;
            last.set(key, to);
            ranked.push([frame, 0, { frame, path: controls.get(key)!.address, value: to }]);
          }
        };
        for (let frame = 0; frame < end; frame += AUTOMATION) move(frame, beatOf(frame));
      }
      ranked.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      player.events = ranked.map((r) => r[2]);
    }

    const mix: [Float32Array, Float32Array] = [new Float32Array(limit), new Float32Array(limit)];
    const hold = Math.round(HOLD * sampleRate);
    /** One past the last frame of the tail that is not quiet */
    let loud = end;
    let done = 0;
    let since = performance.now();
    while (done < limit && done < loud + hold) {
      signal?.throwIfAborted();
      for (const player of players) {
        const due: FaustOfflineEvent[] = [];
        while (player.next < player.events.length && player.events[player.next].frame < done + SLICE) {
          const event = player.events[player.next++];
          due.push({ ...event, frame: event.frame - done });
        }
        const out = player.dsp.render(undefined, SLICE, { events: due });
        for (let c = 0; c < 2; c++) {
          const from = out[Math.min(c, out.length - 1)];
          const to = mix[c];
          for (let i = 0; i < SLICE; i++) {
            const v = from[i] * player.gain;
            // An instrument that blew up (NaN, infinity) falls silent instead of taking the song with it
            if (v - v === 0) to[done + i] += v;
          }
        }
      }
      done += SLICE;
      for (let i = Math.max(end, done - SLICE); i < done; i++) if (Math.abs(mix[0][i]) >= QUIET || Math.abs(mix[1][i]) >= QUIET) loud = i + 1;
      onProgress?.(Math.min(0.99, done / (end + sampleRate)));
      if (performance.now() - since > BUDGET) {
        await pause();
        since = performance.now();
      }
    }
    const length = Math.min(done, loud + hold);
    onProgress?.(1);
    return { sampleRate, channels: [mix[0].slice(0, length), mix[1].slice(0, length)], seconds: p.seconds };
  } finally {
    for (const player of players) player.dsp.destroy();
  }
}

/**
 * Browser only. The mix through the studio's master gain and limiter
 * (../audio/master.ts), so a download sounds as the speakers did.
 */
export async function master(audio: Rendered): Promise<Rendered> {
  const { sampleRate, channels } = audio;
  const context = new OfflineAudioContext(2, channels[0].length, sampleRate);
  const buffer = context.createBuffer(2, channels[0].length, sampleRate);
  channels.forEach((channel, c) => buffer.copyToChannel(channel as Float32Array<ArrayBuffer>, c));
  const source = new AudioBufferSourceNode(context, { buffer });
  source.connect(new GainNode(context, { gain: MASTER_GAIN })).connect(new DynamicsCompressorNode(context, LIMITER)).connect(context.destination);
  source.start();
  const out = await context.startRendering();
  return { ...audio, channels: [out.getChannelData(0), out.getChannelData(1)] };
}
