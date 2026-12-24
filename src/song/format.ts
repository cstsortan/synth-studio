// The song: what one is, what is allowed in one, and how an edit changes it.
// Pure. docs/song-guide.md says the same in words, and the server checks the
// same rules in Go; test/fixtures/songs.json holds both to the same answers.

import bundled from "../instruments/list.json" with { type: "json" };

/** [beat it starts on within the clip, MIDI pitch, length in beats, velocity 1..127 (90)] */
export type Note = [start: number, pitch: number, length: number, velocity?: number];
/** [beat within the clip, control, value]: one point of automation */
export type Point = [beat: number, control: string, value: number];

export interface Clip {
  /** The clip's own length; shorter than its section, it repeats. Left out: the section's length */
  beats?: number;
  notes: Note[];
  ctl?: Point[];
}

export interface Section {
  name: string;
  beats: number;
}

export interface Track {
  name: string;
  /** A bundled instrument's id, or the id of one of the song's own */
  instrument: string;
  params?: Record<string, number>;
  gain?: number;
  mute?: boolean;
  /** Section name to its clip, or to the name of the section whose clip plays again */
  clips: Record<string, Clip | string>;
}

export interface Song {
  v: 1;
  title: string;
  bpm: number;
  key?: string;
  sections: Section[];
  form: string[];
  /** The song's own instruments: Faust source by id */
  instruments?: Record<string, string>;
  tracks: Track[];
}

/** Only what changes: see "Changing a song" in the guide */
export interface Edit {
  title?: string;
  bpm?: number;
  key?: string;
  form?: string[];
  sections?: Section[];
  instruments?: Record<string, string>;
  tracks?: Track[];
  remove_tracks?: string[];
}

export const LIMITS = {
  title: 80,
  key: 24,
  bpm: [40, 240],
  sections: 16,
  sectionBeats: 64,
  form: 64,
  seconds: 300,
  instruments: 6,
  source: 12_000,
  tracks: 12,
  trackName: 32,
  params: 32,
  clipBeats: [0.25, 64],
  notes: 512,
  points: 256,
  noteLength: 64,
  gain: 1.5,
  /** Notes the song plays, counting every repeat of every clip */
  played: 50_000,
  json: 200_000,
} as const;

export const DEFAULT_VELOCITY = 90;
export const BUNDLED: readonly string[] = bundled.map((i) => i.id);

const SECTION_NAME = /^[A-Za-z0-9_-](?:[A-Za-z0-9 _-]{0,22}[A-Za-z0-9_-])?$/;
const INSTRUMENT_ID = /^[a-z0-9_-]{1,24}$/;
export const CONTROL_KEY = /^[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*$/;

/** The names of an instrument's controls, or undefined when they are not known (then they are not checked) */
export type Controls = (instrument: string) => readonly string[] | undefined;

export class SongError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("\n"));
    this.name = "SongError";
    this.problems = problems;
  }
}

/** Text a person typed, made safe to show anywhere: one line, no control characters, no angle brackets */
export function plain(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}<>]/gu, "")
    .replace(/ +/g, " ")
    .trim();
}

const count = (text: string): number => [...text].length;
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const within = (x: unknown, min: number, max: number): x is number => isNumber(x) && x >= min && x <= max;

/** How long a clip is when it plays in a section of `sectionBeats` */
export const clipBeats = (clip: Clip, sectionBeats: number): number => clip.beats ?? sectionBeats;

/** The clip a track plays in a section: its own, or the one of the section it names */
export function clipOf(track: Track, section: string): Clip | undefined {
  const own = track.clips[section];
  const clip = typeof own === "string" ? track.clips[own] : own;
  return typeof clip === "object" ? clip : undefined;
}

export const beatsOf = (song: Song): number => {
  const beats = new Map(song.sections.map((s) => [s.name, s.beats]));
  return song.form.reduce((sum, name) => sum + (beats.get(name) ?? 0), 0);
};
export const secondsOf = (song: Song): number => (beatsOf(song) * 60) / song.bpm;

/**
 * Checks everything the guide's table of limits says and returns the song in
 * its canonical shape: known fields only, in a fixed order, notes in time
 * order, instruments no track uses dropped. Throws a SongError that lists
 * what is wrong, in words that say where.
 */
export function validate(input: unknown, controls?: Controls): Song {
  const problems: string[] = [];
  const bad = (text: string): void => {
    if (problems.length < 10) problems.push(text);
  };
  if (!isObject(input)) throw new SongError(["the song must be a JSON object"]);
  if (input.v !== 1) bad('v: must be 1, the version of the format ("v": 1)');

  const title = typeof input.title === "string" ? plain(input.title) : "";
  if (count(title) < 1 || count(title) > LIMITS.title) bad(`title: must be 1 to ${LIMITS.title} characters of plain text`);

  const bpm = input.bpm;
  if (!within(bpm, LIMITS.bpm[0], LIMITS.bpm[1])) bad(`bpm: must be a number from ${LIMITS.bpm[0]} to ${LIMITS.bpm[1]}`);

  let key: string | undefined;
  if (input.key !== undefined) {
    if (typeof input.key !== "string" || count(plain(input.key)) > LIMITS.key) bad(`key: must be text of at most ${LIMITS.key} characters`);
    else key = plain(input.key) || undefined;
  }

  // Sections
  const sections: Section[] = [];
  const sectionBeats = new Map<string, number>();
  if (!Array.isArray(input.sections) || input.sections.length < 1 || input.sections.length > LIMITS.sections) bad(`sections: must be a list of 1 to ${LIMITS.sections} sections`);
  else
    input.sections.forEach((s: unknown, i) => {
      if (!isObject(s) || typeof s.name !== "string" || !SECTION_NAME.test(s.name)) return bad(`sections[${i}]: section name must be 1 to 24 letters, digits, spaces, - or _`);
      const at = `sections[${i}] "${s.name}"`;
      if (sectionBeats.has(s.name)) return bad(`${at}: there are two sections with this name`);
      if (!Number.isInteger(s.beats) || !within(s.beats, 1, LIMITS.sectionBeats)) return bad(`${at}: beats must be a whole number from 1 to ${LIMITS.sectionBeats}`);
      sectionBeats.set(s.name, s.beats);
      sections.push({ name: s.name, beats: s.beats });
    });

  // Form
  const form: string[] = [];
  if (!Array.isArray(input.form) || input.form.length < 1 || input.form.length > LIMITS.form) bad(`form: must be a list of 1 to ${LIMITS.form} section names`);
  else
    input.form.forEach((name: unknown, i) => {
      if (typeof name !== "string" || !sectionBeats.has(name)) return bad(`form[${i}]: there is no section ${JSON.stringify(name)}; the sections are: ${[...sectionBeats.keys()].join(", ")}`);
      form.push(name);
    });
  const seconds = isNumber(bpm) && bpm > 0 ? (form.reduce((sum, name) => sum + sectionBeats.get(name)!, 0) * 60) / bpm : 0;
  if (seconds > LIMITS.seconds) bad(`form: the song lasts ${Math.round(seconds)} seconds; at most ${LIMITS.seconds} seconds are allowed`);

  // The song's own instruments
  const own = new Map<string, string>();
  if (input.instruments !== undefined) {
    if (!isObject(input.instruments)) bad("instruments: must be an object of Faust source by id");
    else
      for (const [id, source] of Object.entries(input.instruments)) {
        if (!INSTRUMENT_ID.test(id)) bad(`instruments "${id}": an instrument id must be 1 to 24 lower-case letters, digits, - or _`);
        else if (BUNDLED.includes(id)) bad(`instruments "${id}": this is the id of a bundled instrument; give the song's own instrument another id`);
        else if (typeof source !== "string" || !source.trim()) bad(`instruments "${id}": must be the Faust source of the instrument`);
        else if (source.length > LIMITS.source) bad(`instruments "${id}": the source has ${source.length} characters; at most ${LIMITS.source} are allowed`);
        else own.set(id, source);
      }
  }

  // Tracks
  const tracks: Track[] = [];
  const names = new Set<string>();
  let played = 0;
  if (!Array.isArray(input.tracks) || input.tracks.length < 1 || input.tracks.length > LIMITS.tracks) bad(`tracks: must be a list of 1 to ${LIMITS.tracks} tracks`);
  else
    input.tracks.forEach((t: unknown, i) => {
      if (!isObject(t)) return bad(`tracks[${i}]: must be an object`);
      const name = typeof t.name === "string" ? plain(t.name) : "";
      const at = `tracks[${i}] "${name}"`;
      if (count(name) < 1 || count(name) > LIMITS.trackName) return bad(`tracks[${i}]: track name must be 1 to ${LIMITS.trackName} characters`);
      if (names.has(name)) return bad(`${at}: there are two tracks with this name`);
      names.add(name);

      const instrument = t.instrument;
      if (typeof instrument !== "string" || !(BUNDLED.includes(instrument) || own.has(instrument))) {
        return bad(`${at}: there is no instrument ${JSON.stringify(instrument)}; bundled: ${BUNDLED.join(", ")}${own.size ? `; in this song: ${[...own.keys()].join(", ")}` : ""}`);
      }
      const known = controls?.(instrument);
      const control = (k: unknown, where: string): k is string => {
        if (typeof k !== "string" || k.length > 64 || !CONTROL_KEY.test(k)) return bad(`${where}: ${JSON.stringify(k)} is not the name of a control`), false;
        if (known && !known.includes(k)) return bad(`${where}: control "${k}" does not exist on instrument "${instrument}"; it has: ${known.join(", ") || "none"}`), false;
        return true;
      };
      const track: Track = { name, instrument, clips: {} };

      if (t.params !== undefined) {
        if (!isObject(t.params) || Object.keys(t.params).length > LIMITS.params) bad(`${at}: params must be an object of at most ${LIMITS.params} numbers by control name`);
        else {
          const params: Record<string, number> = {};
          for (const [k, v] of Object.entries(t.params)) {
            if (!control(k, `${at} params`)) continue;
            if (!isNumber(v)) bad(`${at} params: "${k}" must be a number`);
            else params[k] = v;
          }
          if (Object.keys(params).length) track.params = params;
        }
      }
      if (t.gain !== undefined) {
        if (!within(t.gain, 0, LIMITS.gain)) bad(`${at}: gain must be a number from 0 to ${LIMITS.gain}`);
        else track.gain = t.gain;
      }
      if (t.mute !== undefined) {
        if (typeof t.mute !== "boolean") bad(`${at}: mute must be true or false`);
        else if (t.mute) track.mute = true;
      }

      if (!isObject(t.clips)) return bad(`${at}: clips must be an object of clips by section name`);
      for (const [section, value] of Object.entries(t.clips)) {
        const where = `${at} clip "${section}"`;
        const length = sectionBeats.get(section);
        if (length === undefined) {
          bad(`${where}: there is no section "${section}"; the sections are: ${[...sectionBeats.keys()].join(", ")}`);
        } else if (typeof value === "string") {
          if (!sectionBeats.has(value) || !isObject(t.clips[value])) bad(`${where}: "${value}" must name a section this track has a clip of its own for`);
          else track.clips[section] = value;
        } else {
          const clip = readClip(value, length, where, control, bad);
          if (clip) track.clips[section] = clip;
        }
      }
      tracks.push(track);
    });

  // Every repeat of every clip, added up: a short clip in a long song is many notes
  for (const track of tracks)
    for (const name of form) {
      const clip = clipOf(track, name);
      if (clip) played += clip.notes.length * Math.ceil(sectionBeats.get(name)! / clipBeats(clip, sectionBeats.get(name)!));
    }
  if (played > LIMITS.played) bad(`the song plays ${played} notes once its clips repeat; at most ${LIMITS.played} are allowed`);

  if (problems.length) throw new SongError(problems);

  const used = new Set(tracks.map((t) => t.instrument));
  const instruments = Object.fromEntries([...own].filter(([id]) => used.has(id)));
  if (Object.keys(instruments).length > LIMITS.instruments) throw new SongError([`instruments: a song can have at most ${LIMITS.instruments} instruments of its own`]);
  const song: Song = { v: 1, title, bpm: bpm as number, ...(key ? { key } : {}), sections, form, ...(Object.keys(instruments).length ? { instruments } : {}), tracks };
  const size = JSON.stringify(song).length;
  if (size > LIMITS.json) throw new SongError([`the song is ${size} characters of JSON; at most ${LIMITS.json} are allowed`]);
  return song;
}

function readClip(value: unknown, sectionLength: number, where: string, control: (k: unknown, where: string) => k is string, bad: (text: string) => void): Clip | null {
  if (!isObject(value)) return bad(`${where}: must be a clip, or the name of the section whose clip plays here`), null;
  let ok = true;
  const fail = (text: string): void => {
    ok = false;
    bad(text);
  };
  if (value.beats !== undefined && !within(value.beats, LIMITS.clipBeats[0], LIMITS.clipBeats[1])) return fail(`${where}: beats must be a number from ${LIMITS.clipBeats[0]} to ${LIMITS.clipBeats[1]}`), null;
  const beats = (value.beats as number | undefined) ?? sectionLength;

  const notes: Note[] = [];
  if (!Array.isArray(value.notes) || value.notes.length > LIMITS.notes) return fail(`${where}: notes must be a list of at most ${LIMITS.notes} notes, each [start, pitch, length, velocity]`), null;
  value.notes.forEach((n: unknown, i) => {
    const say = (text: string): void => fail(`${where} note ${i}: ${text}`);
    if (!Array.isArray(n) || n.length < 3 || n.length > 4) return say("must be [start, pitch, length, velocity]");
    const [start, pitch, length, velocity] = n as unknown[];
    if (!isNumber(start) || start < 0 || start >= beats) return say(`start ${JSON.stringify(start)} must be from 0 to less than the clip's ${beats} beats`);
    if (!Number.isInteger(pitch) || !within(pitch, 0, 127)) return say(`pitch ${JSON.stringify(pitch)} must be a whole number from 0 to 127`);
    if (!isNumber(length) || length <= 0 || length > LIMITS.noteLength) return say(`length ${JSON.stringify(length)} must be above 0 and at most ${LIMITS.noteLength}`);
    if (velocity !== undefined && !within(velocity, 1, 127)) return say(`velocity ${JSON.stringify(velocity)} must be from 1 to 127`);
    notes.push(velocity === undefined ? [start, pitch, length] : [start, pitch, length, Math.round(velocity)]);
  });
  notes.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const ctl: Point[] = [];
  if (value.ctl !== undefined) {
    if (!Array.isArray(value.ctl) || value.ctl.length > LIMITS.points) return fail(`${where}: ctl must be a list of at most ${LIMITS.points} points, each [beat, control, value]`), null;
    value.ctl.forEach((p: unknown, i) => {
      const say = (text: string): void => fail(`${where} ctl ${i}: ${text}`);
      if (!Array.isArray(p) || p.length !== 3) return say("must be [beat, control, value]");
      const [beat, k, v] = p as unknown[];
      if (!within(beat, 0, beats)) return say(`beat ${JSON.stringify(beat)} must be from 0 to the clip's ${beats} beats`);
      if (!control(k, `${where} ctl ${i}`)) return void (ok = false);
      if (!isNumber(v)) return say("value must be a number");
      ctl.push([beat, k, v]);
    });
    // Stable: points on the same beat keep the order they were given in
    ctl.sort((a, b) => a[0] - b[0]);
  }
  if (!ok) return null;
  return { ...(value.beats !== undefined ? { beats } : {}), notes, ...(ctl.length ? { ctl } : {}) };
}

/**
 * The song after an edit. Tracks are replaced or added by name, instruments
 * by id; clips for sections that are gone go with them. The result is
 * validated, so a bad edit throws and leaves the song as it was.
 */
export function applyEdit(song: Song, edit: unknown, controls?: Controls): Song {
  if (!isObject(edit)) throw new SongError(["the edit must be a JSON object"]);
  const next: Record<string, unknown> = structuredClone(song) as unknown as Record<string, unknown>;
  for (const field of ["title", "bpm", "form", "sections"] as const) if (edit[field] !== undefined) next[field] = edit[field];
  if (edit.key !== undefined) next.key = edit.key === "" ? undefined : edit.key;
  if (edit.instruments !== undefined) {
    if (!isObject(edit.instruments)) throw new SongError(["instruments: must be an object of Faust source by id"]);
    next.instruments = { ...song.instruments, ...edit.instruments };
  }

  let tracks: unknown[] = [...song.tracks];
  if (edit.remove_tracks !== undefined) {
    if (!Array.isArray(edit.remove_tracks)) throw new SongError(["remove_tracks: must be a list of track names"]);
    for (const name of edit.remove_tracks) {
      const before = tracks.length;
      tracks = tracks.filter((t) => (t as Track).name !== name);
      if (tracks.length === before) throw new SongError([`remove_tracks: there is no track ${JSON.stringify(name)}; the tracks are: ${song.tracks.map((t) => t.name).join(", ")}`]);
    }
  }
  if (edit.tracks !== undefined) {
    if (!Array.isArray(edit.tracks)) throw new SongError(["tracks: must be a list of tracks"]);
    for (const track of edit.tracks) {
      const name = isObject(track) && typeof track.name === "string" ? plain(track.name) : null;
      const at = tracks.findIndex((t) => (t as Track).name === name);
      if (at >= 0) tracks[at] = track;
      else tracks.push(track);
    }
  }

  // Clips of sections that are gone go with them, and so do clips that played
  // one of those again. Only on tracks the edit left alone: a track the edit
  // gives is checked as it stands, so a slip in it is reported, not dropped.
  const given = new Set<unknown>(edit.tracks as unknown[] | undefined);
  const sections = new Set(Array.isArray(next.sections) ? next.sections.map((s) => (isObject(s) ? s.name : undefined)) : []);
  next.tracks = tracks.map((t) => {
    if (given.has(t) || !isObject(t) || !isObject(t.clips)) return t;
    const clips = Object.fromEntries(Object.entries(t.clips).filter(([name]) => sections.has(name)));
    for (const [name, value] of Object.entries(clips)) if (typeof value === "string" && !isObject(clips[value])) delete clips[name];
    return { ...t, clips };
  });
  return validate(next, controls);
}

/** A song to start from: one section, one track, nothing played yet */
export function blank(): Song {
  return { v: 1, title: "Untitled", bpm: 96, sections: [{ name: "A", beats: 16 }], form: ["A"], tracks: [{ name: "Keys", instrument: "keys", clips: {} }] };
}
