// Plays the song: schedules each note a little ahead on the audio clock, to
// the sample, and moves the automated controls. It can play the song through
// or go round one section, which is what recording does.

import type { Song } from "../song/format.ts";
import { automationAt, plan } from "../song/timeline.ts";
import type { Plan } from "../song/timeline.ts";
import type { Engine, Voice } from "./engine.ts";

/** How far ahead notes are handed to the audio thread, in seconds */
const AHEAD = 0.1;
/** A hidden tab's timers fire once a second at best: hand over more at a time */
const AHEAD_HIDDEN = 1.6;
const TICK = 25;

export interface PlayOptions {
  /** Go round this section instead of playing the song through */
  section?: string;
  /** Start over when the end is reached */
  loop?: boolean;
  /** Beats of click before the music starts */
  countIn?: number;
}

export class Transport {
  playing = false;
  /** Click on every beat while playing */
  click = false;
  /** Called when the song reaches its end by itself */
  onEnd: (() => void) | null = null;
  /** Called for every note handed to the audio thread: when it starts and ends, in AudioContext seconds */
  onNote: ((track: number, pitch: number, on: number, off: number) => void) | null = null;

  private readonly engine: Engine;
  private readonly voiceOf: (track: number) => Voice | undefined;
  private song: Song;
  private scoped: Song;
  private p: Plan;
  private section: string | null = null;
  private loop = false;
  /** The audio time at which the music was, or will be, at `anchorBeat` */
  private anchorTime = 0;
  private anchorBeat = 0;
  /** Everything before this beat has been handed over. Beats keep counting through every lap. */
  private horizon = 0;
  private timer = 0;
  /** Notes just recorded: they were heard when they were played, so the lap they were played in skips them */
  private heard: { track: number; pitch: number; beat: number }[] = [];
  /** Where each automated control was last put, so it is only sent when it moves */
  private readonly sent = new Map<string, number>();

  constructor(engine: Engine, song: Song, voiceOf: (track: number) => Voice | undefined) {
    this.engine = engine;
    this.voiceOf = voiceOf;
    this.song = this.scoped = song;
    this.p = plan(song);
  }

  /** The song changed. Playing carries on from where it is. */
  setSong(song: Song): void {
    const now = this.engine.ctx.currentTime;
    if (this.playing && song.bpm !== this.song.bpm) {
      // A new tempo takes hold from this instant; what is already handed over keeps the old one
      const beat = this.beatAt(now);
      this.anchorBeat = beat;
      this.anchorTime = now;
    }
    this.song = song;
    this.replan();
  }

  private replan(): void {
    const section = this.section !== null && this.song.sections.some((s) => s.name === this.section) ? this.section : null;
    this.scoped = section === null ? this.song : { ...this.song, form: [section] };
    this.p = plan(this.scoped);
  }

  /** The section that is going round, when one is */
  get looping(): string | null {
    return this.playing ? this.section : null;
  }

  /** The length of what is playing, in beats */
  get beats(): number {
    return this.p.beats;
  }

  get plan(): Plan {
    return this.p;
  }

  private beatAt(time: number): number {
    return this.anchorBeat + ((time - this.anchorTime) * this.song.bpm) / 60;
  }

  private timeAt(beat: number): number {
    return this.anchorTime + ((beat - this.anchorBeat) * 60) / this.song.bpm;
  }

  /** Beats since playing started, counting on through every lap; negative during the count-in */
  get beat(): number {
    return this.playing ? this.beatAt(this.engine.ctx.currentTime) : 0;
  }

  /** Where the music is within what is playing: 0 to `beats` */
  get position(): number {
    const beat = this.beat;
    if (beat <= 0 || !this.p.beats) return 0;
    return this.loop ? beat % this.p.beats : Math.min(beat, this.p.beats);
  }

  /**
   * The beat that is reaching the listener's ears now. Sound handed over now
   * is heard a little later; someone playing along plays to what they hear.
   */
  get heardBeat(): number {
    const ctx = this.engine.ctx;
    return this.beatAt(ctx.currentTime - (ctx.outputLatency || 0) - (ctx.baseLatency || 0));
  }

  start(options: PlayOptions = {}): void {
    this.halt();
    this.section = options.section ?? null;
    this.loop = options.loop ?? false;
    this.replan();
    if (!this.p.beats) return;
    const lead = options.countIn ?? 0;
    this.anchorTime = this.engine.ctx.currentTime + 0.08;
    this.anchorBeat = -lead;
    this.horizon = -lead;
    this.heard = [];
    this.sent.clear();
    this.playing = true;
    this.tick();
    this.timer = window.setInterval(() => this.tick(), TICK);
  }

  /** Stop, and cut what is sounding. */
  stop(): void {
    if (!this.playing) return;
    this.halt();
    for (const voice of this.engine.slots) voice.cut();
  }

  private halt(): void {
    clearInterval(this.timer);
    this.playing = false;
  }

  /** The knobs were set from outside: send every automated control again on the next tick. */
  touch(): void {
    this.sent.clear();
  }

  /** A note was played by hand at this beat (as `beat` counts) and is now in the song: do not play it again this lap. */
  alreadyHeard(track: number, pitch: number, beat: number): void {
    this.heard.push({ track, pitch, beat });
    if (this.heard.length > 64) this.heard.shift();
  }

  private tick(): void {
    const ctx = this.engine.ctx;
    const now = ctx.currentTime;
    const length = this.p.beats;
    if (!this.loop && this.beatAt(now) >= length) {
      // The end: let the last notes ring
      this.halt();
      this.onEnd?.();
      return;
    }
    const until = this.beatAt(now + (document.hidden ? AHEAD_HIDDEN : AHEAD));
    const from = this.horizon;
    if (until <= from) return;
    this.horizon = until;

    const notes = this.p.notes;
    for (let lap = Math.floor(Math.max(from, 0) / length); lap === 0 || this.loop; lap++) {
      const base = lap * length;
      if (base >= until) break;
      const lo = Math.max(from, base) - base;
      const hi = Math.min(until, base + length) - base;
      // The first note at or after `lo`
      let i = 0;
      for (let a = 0, b = notes.length; a < b; ) {
        const mid = (a + b) >> 1;
        if (notes[mid].at < lo) a = i = mid + 1;
        else b = i = mid;
      }
      for (; i < notes.length && notes[i].at < hi; i++) {
        const note = notes[i];
        const at = base + note.at;
        const skip = this.heard.findIndex((h) => h.track === note.track && h.pitch === note.pitch && Math.abs(h.beat - at) < 0.26);
        if (skip >= 0) {
          this.heard.splice(skip, 1);
          continue;
        }
        const on = Math.max(now, this.timeAt(at));
        const off = this.timeAt(at + note.length);
        this.voiceOf(note.track)?.play(note.pitch, note.velocity, on, off);
        this.onNote?.(note.track, note.pitch, on, off);
      }
    }

    // The count-in is always heard: it is how the player knows when to come in
    for (let beat = Math.ceil(from); beat < until; beat++) if (this.click || beat < 0) this.tock(this.timeAt(beat), beat % 4 === 0);
    this.automate(this.position);
  }

  /** Put every automated control where it is at this beat; one with no automation here goes back to the track's own setting. */
  private automate(beat: number): void {
    const tracks = new Set(this.p.lanes.map((lane) => lane.track));
    for (const track of tracks) {
      const voice = this.voiceOf(track);
      if (!voice?.compiled) continue;
      for (const [key, value] of automationAt(this.p, track, beat)) {
        const rest = this.song.tracks[track]?.params?.[key] ?? voice.compiled.controls.find((c) => c.key === key)?.init;
        const to = value ?? rest;
        if (to === undefined || this.sent.get(`${track}:${key}`) === to) continue;
        this.sent.set(`${track}:${key}`, to);
        voice.setControl(key, to);
      }
    }
  }

  /** One click of the metronome. It goes straight to the speakers: the sand should dance to the music, not to the click. */
  private tock(time: number, strong: boolean): void {
    const ctx = this.engine.ctx;
    const at = Math.max(time, ctx.currentTime);
    const osc = new OscillatorNode(ctx, { frequency: strong ? 1760 : 1175, type: "triangle" });
    const gain = new GainNode(ctx, { gain: 0 });
    gain.gain.setValueAtTime(strong ? 0.22 : 0.14, at);
    gain.gain.exponentialRampToValueAtTime(0.0005, at + 0.05);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + 0.06);
  }
}
