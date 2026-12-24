// The sound: compiles Faust source (in a worker) and runs each track of the
// song as its own polyphonic AudioWorklet node. A newly compiled instrument
// is swapped in under the fingers without a gap.

import { FaustPolyDspGenerator } from "@grame/faustwasm";
import type { FaustPolyAudioWorkletNode } from "@grame/faustwasm";
import workletURL from "@grame/faustwasm/dist/worklet/faust-processor.js?url";
import type { FaustItem } from "../controls-model.ts";
import { controlsOf } from "../song/params.ts";
import type { ControlInfo } from "../song/params.ts";
import type { FaustError } from "./faust-errors.ts";
import { LIMITER, MASTER_GAIN, VOICES } from "./master.ts";
import type { CompileReply, CompileRequest, CompiledFactory } from "./protocol.ts";

/** Seconds over which a new version of an instrument replaces the old */
const SWAP = 0.06;
/** Compiled instruments kept, so the same source is never compiled twice in a row */
const KEPT = 24;

/** An instrument the compiler accepted: what the audio thread runs, and what the page shows of it */
export interface Compiled {
  voice: CompiledFactory;
  effect: CompiledFactory | null;
  mixer: WebAssembly.Module;
  /** The name the program declares */
  program: string;
  ui: FaustItem[];
  /** Its controls, under the names a song uses for them */
  controls: ControlInfo[];
  ms: number;
  /** Why its `effect` was left out, when it was */
  warning: FaustError | null;
}

export type CompileResult =
  | { ok: true; compiled: Compiled }
  | { ok: false; error: FaustError }
  /** A newer version was asked for before this one finished */
  | { ok: null };

export class Engine {
  readonly ctx: AudioContext;
  readonly analyser: AnalyserNode;
  /** Resolves with the Faust version once the compiler has loaded */
  readonly ready: Promise<string>;
  /** Where every track ends up */
  readonly master: GainNode;

  private readonly worker: Worker;
  private readonly waiting = new Map<number, (reply: CompileReply) => void>();
  private readonly kept = new Map<string, Compiled>();
  private readonly compiling = new Map<string, Promise<{ ok: true; compiled: Compiled } | { ok: false; error: FaustError }>>();
  private requests = 0;
  private readonly voices = new Map<string, Voice>();

  constructor() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    this.master = new GainNode(this.ctx, { gain: MASTER_GAIN });
    const limiter = new DynamicsCompressorNode(this.ctx, LIMITER);
    this.analyser = new AnalyserNode(this.ctx, { fftSize: 8192, smoothingTimeConstant: 0.5 });
    this.master.connect(limiter).connect(this.analyser).connect(this.ctx.destination);

    this.worker = new Worker(new URL("./compiler.worker.ts", import.meta.url), { type: "module" });
    this.ready = new Promise((resolve, reject) => {
      this.worker.addEventListener("message", (e: MessageEvent<CompileReply>) => {
        const reply = e.data;
        if (reply.type === "ready") resolve(reply.version);
        else if (reply.type === "failed") reject(new Error(reply.message));
        else {
          this.waiting.get(reply.id)?.(reply);
          this.waiting.delete(reply.id);
        }
      });
      this.worker.addEventListener("error", (e) => reject(new Error(e.message || "The compiler worker failed to load.")));
    });
  }

  /** Browsers keep audio suspended until the page is clicked or a key is pressed. */
  resume(): Promise<void> {
    return this.ctx.state === "running" ? Promise.resolve() : this.ctx.resume();
  }

  /** Compile Faust source. The same source asked for again comes straight back. */
  compile(code: string): Promise<{ ok: true; compiled: Compiled } | { ok: false; error: FaustError }> {
    const known = this.kept.get(code);
    if (known) return Promise.resolve({ ok: true, compiled: known });
    // Two tracks that want the same new instrument at once share one compilation
    let running = this.compiling.get(code);
    if (!running) {
      running = this.build(code).finally(() => this.compiling.delete(code));
      this.compiling.set(code, running);
    }
    return running;
  }

  private async build(code: string): Promise<{ ok: true; compiled: Compiled } | { ok: false; error: FaustError }> {
    const id = ++this.requests;
    const reply = await new Promise<CompileReply>((resolve) => {
      this.waiting.set(id, resolve);
      this.worker.postMessage({ id, name: "instrument", code } satisfies CompileRequest);
    });
    if (reply.type === "error") return { ok: false, error: { message: reply.message, line: reply.line } };
    if (reply.type !== "compiled") return { ok: false, error: { message: "The compiler stopped without saying why.", line: 0 } };
    const voice = JSON.parse(reply.voice.json);
    const ui: FaustItem[] = [...voice.ui, ...(reply.effect ? JSON.parse(reply.effect.json).ui : [])];
    const compiled: Compiled = { voice: reply.voice, effect: reply.effect, mixer: reply.mixer, program: voice.name, ui, controls: controlsOf(ui), ms: reply.ms, warning: reply.warning };
    this.kept.set(code, compiled);
    if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value!);
    return { ok: true, compiled };
  }

  /** The instrument slot with this id, made on first use. Each track of the song plays through one. */
  voice(id: string): Voice {
    let voice = this.voices.get(id);
    if (!voice) {
      voice = new Voice(this, id);
      this.voices.set(id, voice);
    }
    return voice;
  }

  /** Take a slot away, with whatever is sounding on it. */
  drop(id: string): void {
    this.voices.get(id)?.destroy();
    this.voices.delete(id);
  }

  get slots(): Voice[] {
    return [...this.voices.values()];
  }

  /** Let go of everything that is sounding, on every track. */
  silence(): void {
    for (const voice of this.voices.values()) voice.silence();
  }

  set volume(gain: number) {
    this.master.gain.setTargetAtTime(gain * MASTER_GAIN, this.ctx.currentTime, 0.02);
  }

  /** Notes sounding now, over all tracks */
  get sounding(): number {
    let n = 0;
    for (const voice of this.voices.values()) n += voice.sounding;
    return n;
  }

  get maxVoices(): number {
    return VOICES;
  }
}

/** One instrument, playing: a track of the song. */
export class Voice {
  readonly id: string;
  /** Called when the instrument puts out something that is not a number */
  onBroken: (() => void) | null = null;
  /** Called with each new reading of a bargraph the instrument declares */
  onMeter: ((path: string, value: number) => void) | null = null;
  /** What is loaded, once something is */
  compiled: Compiled | null = null;
  /** The source that is loaded */
  code = "";

  private readonly engine: Engine;
  private readonly out: GainNode;
  private node: FaustPolyAudioWorkletNode | null = null;
  private nodeGain: GainNode | null = null;
  private loads = 0;
  /** pitch to velocity, for every key that is down */
  private readonly held = new Map<number, number>();
  /** Notes given a start and an end time ahead of now, as the song player does */
  private timed: { pitch: number; velocity: number; on: number; off: number }[] = [];
  /** What each control was last set to, so a recompile keeps the knobs where they are */
  private readonly values = new Map<string, number>();
  private level = 1;
  private audible = true;

  constructor(engine: Engine, id: string) {
    this.engine = engine;
    this.id = id;
    this.out = new GainNode(engine.ctx, { gain: 1 });
    this.out.connect(engine.master);
  }

  /**
   * Compile Faust source and, if it compiles, play it in place of what is
   * loaded. On an error the loaded instrument is left alone.
   * `fresh` forgets where the knobs of the previous instrument stood.
   */
  async load(code: string, fresh = false): Promise<CompileResult> {
    const ticket = ++this.loads;
    const result = await this.engine.compile(code);
    if (ticket !== this.loads) return { ok: null };
    if (!result.ok) return result;
    const { compiled } = result;
    let node: FaustPolyAudioWorkletNode | null;
    try {
      node = await new FaustPolyDspGenerator().createNode(this.engine.ctx, {
        voices: VOICES,
        name: "instrument",
        voiceFactory: compiled.voice,
        mixerModule: compiled.mixer,
        effectFactory: compiled.effect,
        workletURL,
      });
    } catch (err) {
      return { ok: false, error: { message: `It compiled, but would not start: ${(err as Error).message}`, line: 0 } };
    }
    if (ticket !== this.loads) {
      node?.destroy();
      return { ok: null };
    }
    if (!node) return { ok: false, error: { message: "It compiled, but would not start.", line: 0 } };
    if (fresh) this.values.clear();
    this.swap(node);
    this.compiled = compiled;
    this.code = code;
    return { ok: true, compiled };
  }

  private swap(node: FaustPolyAudioWorkletNode): void {
    const ctx = this.engine.ctx;
    const now = ctx.currentTime;
    const params = new Set(node.getParams());
    for (const [path, value] of this.values) {
      if (params.has(path)) node.setParamValue(path, value);
      else this.values.delete(path);
    }
    node.setNonFiniteHandler(() => this.onBroken?.());
    node.setOutputParamHandler((path, value) => this.onMeter?.(path, value));

    const gain = new GainNode(ctx, { gain: 0 });
    node.connect(gain).connect(this.out);
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(1, now + SWAP);

    this.retire(SWAP);
    this.node = node;
    this.nodeGain = gain;
    // Keys held through the swap keep sounding, on the new instrument,
    // and so do notes that were scheduled on the old one
    for (const [pitch, velocity] of this.held) node.keyOn(0, pitch, velocity);
    this.timed = this.timed.filter((note) => note.off > now);
    for (const note of this.timed) {
      node.keyOn(0, note.pitch, note.velocity, Math.max(note.on, now));
      node.keyOff(0, note.pitch, 0, note.off);
    }
  }

  /** Fade the running node out and throw it away. */
  private retire(over: number): void {
    const old = this.node;
    const oldGain = this.nodeGain;
    this.node = null;
    this.nodeGain = null;
    if (!old || !oldGain) return;
    const now = this.engine.ctx.currentTime;
    oldGain.gain.cancelScheduledValues(now);
    oldGain.gain.setValueAtTime(oldGain.gain.value, now);
    oldGain.gain.linearRampToValueAtTime(0, now + over);
    setTimeout(
      () => {
        old.allNotesOff(true);
        old.disconnect();
        oldGain.disconnect();
        old.destroy();
      },
      over * 1000 + 50,
    );
  }

  destroy(): void {
    this.loads++;
    this.retire(SWAP);
    setTimeout(() => this.out.disconnect(), SWAP * 1000 + 100);
  }

  noteOn(pitch: number, velocity = 100): void {
    this.held.set(pitch, velocity);
    this.node?.keyOn(0, pitch, velocity);
  }

  noteOff(pitch: number): void {
    this.held.delete(pitch);
    this.node?.keyOff(0, pitch, 0);
  }

  /** Play a note from `on` to `off`, both in AudioContext seconds, to the sample. */
  play(pitch: number, velocity: number, on: number, off: number): void {
    const now = this.engine.ctx.currentTime;
    this.timed = this.timed.filter((note) => note.off > now);
    this.timed.push({ pitch, velocity, on, off });
    this.node?.keyOn(0, pitch, velocity, on);
    this.node?.keyOff(0, pitch, 0, off);
  }

  /** Let go of everything that is sounding. */
  silence(): void {
    this.held.clear();
    this.timed = [];
    this.node?.allNotesOff(false);
  }

  /**
   * Stop what the song player handed over, and leave keys held by hand alone.
   * A note already queued for the next instant cannot be taken back, so it is
   * ended as it starts.
   */
  cut(): void {
    const now = this.engine.ctx.currentTime;
    for (const note of this.timed) {
      if (note.off <= now) continue;
      if (this.held.has(note.pitch)) continue;
      if (note.on <= now) this.node?.keyOff(0, note.pitch, 0);
      else this.node?.keyOff(0, note.pitch, 0, note.on + 0.003);
    }
    this.timed = [];
  }

  /** The track's volume, and whether it is heard at all (mute and solo) */
  mix(level: number, audible: boolean): void {
    if (level === this.level && audible === this.audible) return;
    this.level = level;
    this.audible = audible;
    this.out.gain.setTargetAtTime(audible ? level : 0, this.engine.ctx.currentTime, 0.015);
  }

  setParam(path: string, value: number): void {
    if (this.values.get(path) === value) return;
    this.values.set(path, value);
    this.node?.setParamValue(path, value);
  }

  /** Set a control by the name a song uses for it, kept inside the control's range. Unknown names are ignored. */
  setControl(key: string, value: number): void {
    const control = this.compiled?.controls.find((c) => c.key === key);
    if (control) this.setParam(control.address, Math.min(control.max, Math.max(control.min, value)));
  }

  /** The value a control has now, or undefined if it was never moved. */
  paramValue(path: string): number | undefined {
    return this.values.get(path);
  }

  /** Raw MIDI that is not a note: controllers, pitch bend. The instrument maps them itself. */
  midi(data: Uint8Array): void {
    this.node?.midiMessage(data);
  }

  get sounding(): number {
    return this.node?.getNumActiveVoices() ?? 0;
  }
}
