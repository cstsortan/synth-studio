// What the studio does to a song, one small change at a time. Pure: each
// takes a song and gives back a new one, so undo is keeping the old one.

import { BUNDLED, LIMITS, clipBeats, plain } from "./format.ts";
import type { Clip, Note, Song, Track } from "./format.ts";

const copy = (song: Song): Song => structuredClone(song);
const round = (x: number, places = 4): number => Number(x.toFixed(places));

/** A name like `base`, `base 2`, `base 3`: the first one not taken */
export function freeName(base: string, taken: Iterable<string>, join = " "): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}${join}${n}`)) return `${base}${join}${n}`;
}

/** The nearest step of a grid of `grid` beats; a grid of 0 leaves the beat alone */
export const snapBeat = (beat: number, grid: number): number => (grid > 0 ? Math.round(beat / grid) * grid : beat);

// --- the song itself ---------------------------------------------------------

export function setTitle(song: Song, title: string): Song {
  return { ...song, title: [...plain(title)].slice(0, LIMITS.title).join("") || "Untitled" };
}

export function setBpm(song: Song, bpm: number): Song {
  const next = Math.min(LIMITS.bpm[1], Math.max(LIMITS.bpm[0], Math.round(bpm) || song.bpm));
  // A faster song is a shorter one, so a slower tempo can push a long song past the limit
  const beats = song.form.reduce((sum, name) => sum + (song.sections.find((s) => s.name === name)?.beats ?? 0), 0);
  const slowest = Math.ceil((beats * 60) / LIMITS.seconds);
  return { ...song, bpm: Math.max(next, slowest) };
}

// --- tracks --------------------------------------------------------------------

export function addTrack(song: Song, instrument: string, name: string): Song {
  if (song.tracks.length >= LIMITS.tracks) return song;
  const next = copy(song);
  next.tracks.push({ name: freeName(name, song.tracks.map((t) => t.name)), instrument, clips: {} });
  return next;
}

export function removeTrack(song: Song, index: number): Song {
  if (song.tracks.length <= 1) return song;
  const next = copy(song);
  next.tracks.splice(index, 1);
  return prune(next);
}

export function renameTrack(song: Song, index: number, name: string): Song {
  const clean = [...plain(name)].slice(0, LIMITS.trackName).join("");
  if (!clean || clean === song.tracks[index].name) return song;
  const next = copy(song);
  next.tracks[index].name = freeName(
    clean,
    song.tracks.filter((_, i) => i !== index).map((t) => t.name),
  );
  return next;
}

export function patchTrack(song: Song, index: number, patch: Partial<Pick<Track, "gain" | "mute">>): Song {
  const next = copy(song);
  const track = next.tracks[index];
  if (patch.gain !== undefined) track.gain = round(Math.min(LIMITS.gain, Math.max(0, patch.gain)), 3);
  if (patch.mute !== undefined) {
    if (patch.mute) track.mute = true;
    else delete track.mute;
  }
  return next;
}

/** Give a track another instrument. Its knobs start where the new instrument puts them; its notes stay. */
export function setInstrument(song: Song, index: number, instrument: string): Song {
  if (song.tracks[index].instrument === instrument) return song;
  const next = copy(song);
  const track = next.tracks[index];
  track.instrument = instrument;
  delete track.params;
  for (const clip of Object.values(track.clips)) if (typeof clip === "object") delete clip.ctl;
  return prune(next);
}

export function setParam(song: Song, index: number, key: string, value: number): Song {
  const next = copy(song);
  const track = next.tracks[index];
  track.params = { ...track.params, [key]: value };
  return next;
}

// --- the song's own instruments --------------------------------------------------

/** The name an instrument's source declares, if it declares one */
export const declaredName = (source: string): string | null => /^\s*declare\s+name\s+"([^"]{1,60})"\s*;/m.exec(source)?.[1] ?? null;

/** An id for a new instrument of the song's own, from the name it should have */
export function freeInstrumentId(song: Song, wanted: string): string {
  const base =
    wanted
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20) || "sound";
  return freeName(base, [...BUNDLED, ...Object.keys(song.instruments ?? {})], "-");
}

/**
 * Put Faust source into the song under an id. With a track index, that track
 * is switched to it (keeping its knobs, which is right when the source is an
 * edit of what it played before).
 */
export function setSource(song: Song, id: string, source: string, track?: number): Song {
  const next = copy(song);
  next.instruments = { ...next.instruments, [id]: source };
  if (track !== undefined) next.tracks[track].instrument = id;
  return prune(next);
}

/** Put a new instrument into the song and give it to a track, whose knobs and automation belonged to the old one */
export function newInstrument(song: Song, track: number, id: string, source: string): Song {
  const next = setSource(song, id, source, track);
  delete next.tracks[track].params;
  for (const clip of Object.values(next.tracks[track].clips)) if (typeof clip === "object") delete clip.ctl;
  return next;
}

/** Give a track back a bundled instrument in place of the song's own edit of it, knobs kept */
export function restoreInstrument(song: Song, track: number, bundledId: string): Song {
  const next = copy(song);
  next.tracks[track].instrument = bundledId;
  return prune(next);
}

/** Instruments of the song's own that no track plays any more are dropped */
function prune(song: Song): Song {
  if (!song.instruments) return song;
  const used = new Set(song.tracks.map((t) => t.instrument));
  for (const id of Object.keys(song.instruments)) if (!used.has(id)) delete song.instruments[id];
  if (!Object.keys(song.instruments).length) delete song.instruments;
  return song;
}

// --- sections and the form -------------------------------------------------------

export function addSection(song: Song, beats = 16): Song {
  if (song.sections.length >= LIMITS.sections) return song;
  const next = copy(song);
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const taken = new Set(song.sections.map((s) => s.name));
  const name = [...letters].find((l) => !taken.has(l)) ?? freeName("part", taken);
  next.sections.push({ name, beats });
  return withinTime({ ...next, form: [...next.form, name].slice(0, LIMITS.form) }, song);
}

/** A new section that plays everything the given one does, ready to be changed */
export function duplicateSection(song: Song, name: string): Song {
  const source = song.sections.find((s) => s.name === name);
  if (!source || song.sections.length >= LIMITS.sections) return song;
  const next = copy(song);
  const twin = freeName(name.slice(0, 20), song.sections.map((s) => s.name));
  next.sections.splice(song.sections.indexOf(source) + 1, 0, { name: twin, beats: source.beats });
  for (const track of next.tracks) {
    const clip = track.clips[name];
    // Playing the original's clip again keeps the two in step until one is recorded over
    if (clip !== undefined) track.clips[twin] = typeof clip === "string" ? clip : name;
  }
  const at = next.form.lastIndexOf(name);
  next.form.splice(at < 0 ? next.form.length : at + 1, 0, twin);
  return withinTime({ ...next, form: next.form.slice(0, LIMITS.form) }, song);
}

export function removeSection(song: Song, name: string): Song {
  if (song.sections.length <= 1) return song;
  const next = copy(song);
  next.sections = next.sections.filter((s) => s.name !== name);
  next.form = next.form.filter((n) => n !== name);
  if (!next.form.length) next.form = [next.sections[0].name];
  for (const track of next.tracks) {
    const own = track.clips[name];
    delete track.clips[name];
    // Sections that played this one's clip again: the first of them inherits it
    const heirs = Object.keys(track.clips).filter((k) => track.clips[k] === name);
    if (heirs.length && typeof own === "object") {
      track.clips[heirs[0]] = own;
      for (const heir of heirs.slice(1)) track.clips[heir] = heirs[0];
    } else for (const heir of heirs) delete track.clips[heir];
  }
  return next;
}

export function renameSection(song: Song, name: string, to: string): Song {
  const clean = to
    .replace(/[^A-Za-z0-9 _-]/g, "")
    .trim()
    .slice(0, 24)
    .trim();
  if (!clean || clean === name || song.sections.some((s) => s.name === clean)) return song;
  const next = copy(song);
  for (const section of next.sections) if (section.name === name) section.name = clean;
  next.form = next.form.map((n) => (n === name ? clean : n));
  for (const track of next.tracks) {
    track.clips = Object.fromEntries(Object.entries(track.clips).map(([k, v]) => [k === name ? clean : k, v === name ? clean : v]));
  }
  return next;
}

export function resizeSection(song: Song, name: string, beats: number): Song {
  const next = copy(song);
  const section = next.sections.find((s) => s.name === name);
  if (!section) return song;
  section.beats = Math.min(LIMITS.sectionBeats, Math.max(1, Math.round(beats)));
  // Notes that no longer start inside a clip that was as long as the section go with the beats that went
  for (const track of next.tracks) {
    const clip = track.clips[name];
    if (typeof clip !== "object" || clip.beats !== undefined) continue;
    clip.notes = clip.notes.filter((n) => n[0] < section.beats);
    if (clip.ctl) clip.ctl = clip.ctl.filter((p) => p[0] <= section.beats);
  }
  return withinTime(next, song);
}

export function setForm(song: Song, form: string[]): Song {
  const names = new Set(song.sections.map((s) => s.name));
  const next = form.filter((n) => names.has(n)).slice(0, LIMITS.form);
  return next.length ? withinTime({ ...song, form: next }, song) : song;
}

/** A change that would make the song longer than is allowed is not made */
function withinTime(next: Song, before: Song): Song {
  const beats = next.form.reduce((sum, name) => sum + (next.sections.find((s) => s.name === name)?.beats ?? 0), 0);
  return (beats * 60) / next.bpm > LIMITS.seconds ? before : next;
}

// --- clips: what recording writes --------------------------------------------------

/**
 * The clip a track has for a section, as one that can be written into: its
 * own (not another section's played again) and as long as the section, with
 * any repeats written out. Changes `song` in place: give it a copy.
 */
export function writableClip(song: Song, index: number, section: string): Clip {
  const track = song.tracks[index];
  const length = song.sections.find((s) => s.name === section)!.beats;
  const own = track.clips[section];
  const source = typeof own === "string" ? track.clips[own] : own;
  const clip: Clip = typeof source === "object" ? structuredClone(source) : { notes: [] };
  const period = clipBeats(clip, length);
  const out: Clip = { notes: [] };
  const ctl: NonNullable<Clip["ctl"]> = [];
  for (let lap = 0; lap * period < length; lap++) {
    for (const [start, ...rest] of clip.notes) if (lap * period + start < length) out.notes.push([round(lap * period + start), ...rest] as Note);
    for (const [beat, key, value] of clip.ctl ?? []) if (lap * period + beat <= length) ctl.push([round(lap * period + beat), key, value]);
  }
  if (ctl.length) out.ctl = ctl;
  track.clips[section] = out;
  return out;
}

/** Add a played note to a track's clip for a section. `start` is in beats from the start of the section. */
export function addNote(song: Song, index: number, section: string, note: Note): Song {
  const next = copy(song);
  const clip = writableClip(next, index, section);
  if (clip.notes.length >= LIMITS.notes) return song;
  const length = next.sections.find((s) => s.name === section)!.beats;
  const [start, pitch, held, velocity] = note;
  // A note snapped to the very end of the loop belongs to its first beat
  const at = round(start >= length ? 0 : Math.max(0, start));
  clip.notes.push([at, pitch, round(Math.min(LIMITS.noteLength, Math.max(0.05, held)), 3), Math.round(Math.min(127, Math.max(1, velocity ?? 90)))]);
  clip.notes.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return next;
}

/**
 * Add a point of automation for a control. `fresh` first clears what the
 * control had in this clip: the first move of a knob in a take replaces the
 * take before it.
 */
export function addPoint(song: Song, index: number, section: string, beat: number, key: string, value: number, fresh: boolean): Song {
  const next = copy(song);
  const clip = writableClip(next, index, section);
  const length = next.sections.find((s) => s.name === section)!.beats;
  let ctl = clip.ctl ?? [];
  if (fresh) ctl = ctl.filter((p) => p[1] !== key);
  if (ctl.length >= LIMITS.points) return song;
  ctl.push([round(Math.min(length, Math.max(0, beat)), 3), key, round(value, 5)]);
  ctl.sort((a, b) => a[0] - b[0]);
  clip.ctl = ctl;
  return next;
}

export function clearClip(song: Song, index: number, section: string): Song {
  if (song.tracks[index].clips[section] === undefined) return song;
  const next = copy(song);
  const track = next.tracks[index];
  const own = track.clips[section];
  delete track.clips[section];
  const heirs = Object.keys(track.clips).filter((k) => track.clips[k] === section);
  if (heirs.length && typeof own === "object") {
    track.clips[heirs[0]] = own;
    for (const heir of heirs.slice(1)) track.clips[heir] = heirs[0];
  }
  return next;
}
