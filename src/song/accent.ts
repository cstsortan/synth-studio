// The colour of the picture while a song plays: the colours of the
// instruments that are sounding, blended. Pure; the studio and the video ask
// the same function, so they agree.

import { hexToRgb } from "../viz/renderer.ts";
import type { Song } from "./format.ts";
import type { Plan } from "./timeline.ts";

/** sRGB, each 0..1 */
export type Rgb = [number, number, number];

/** One track's say in the colour: muted tracks have a weight of 0 */
export interface Tint {
  colour: Rgb;
  weight: number;
}

/** A note pulls hardest as it starts; its pull halves every this many beats while it is held */
const HALF_LIFE = 1;
/** Seconds for the accent to cover most of the way to a new colour */
const GLIDE = 0.16;

/** Each track's colour, from the colour of its instrument ("#rrggbb"), and its weight. */
export function tints(song: Song, colourOf: (instrument: string) => string): Tint[] {
  return song.tracks.map((track) => ({ colour: hexToRgb(colourOf(track.instrument)), weight: track.mute ? 0 : (track.gain ?? 1) }));
}

const longest = new WeakMap<Plan, number>();

/**
 * The colour of what sounds at a beat: every track with a note held, weighted
 * by the velocity of its strongest note, the track's gain and how fresh the
 * note is. Null when nothing sounds.
 */
export function sounding(plan: Plan, tints: Tint[], beat: number): Rgb | null {
  if (!longest.has(plan)) longest.set(plan, plan.notes.reduce((max, n) => Math.max(max, n.length), 0));
  const reach = longest.get(plan)!;
  // The first note that starts after this beat; everything sounding is before it
  let lo = 0;
  let hi = plan.notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (plan.notes[mid].at <= beat) lo = mid + 1;
    else hi = mid;
  }
  const pull = new Float64Array(tints.length);
  for (let i = lo - 1; i >= 0 && plan.notes[i].at >= beat - reach; i--) {
    const note = plan.notes[i];
    // The strongest note speaks for its track, so a busy part does not outvote a melody by its number of notes
    if (beat < note.at + note.length) pull[note.track] = Math.max(pull[note.track], (note.velocity / 127) * (tints[note.track]?.weight ?? 0) * 0.5 ** ((beat - note.at) / HALF_LIFE));
  }
  const out: Rgb = [0, 0, 0];
  let total = 0;
  let bright = 0;
  let vivid = 0;
  for (let t = 0; t < pull.length; t++) {
    // Squared, so the loudest instrument keeps its colour instead of all of them averaging to grey
    const w = pull[t] * pull[t];
    const colour = tints[t].colour;
    const top = Math.max(...colour);
    total += w;
    bright += w * top;
    vivid += w * (top > 0 ? 1 - Math.min(...colour) / top : 0);
    for (let c = 0; c < 3; c++) out[c] += colour[c] * w;
  }
  if (total <= 0) return null;
  // Two bright colours average to a duller one. Keep the hue of the blend,
  // and give it the brightness and the saturation its colours have between them.
  const top = Math.max(...out);
  if (top <= 0) return out;
  const dull = 1 - Math.min(...out) / top;
  const stretch = dull > 1e-6 ? vivid / total / dull : 0;
  for (let c = 0; c < 3; c++) out[c] = (bright / total) * (1 - (1 - out[c] / top) * stretch);
  return out;
}

/**
 * The accent one picture later: `last` moved towards what sounds at `beat`,
 * `dt` seconds on. It glides rather than jumps, and stays where it was when
 * nothing sounds.
 */
export function accentAt(plan: Plan, tints: Tint[], beat: number, last: Rgb, dt: number): Rgb {
  const to = sounding(plan, tints, beat);
  if (!to) return last;
  const k = 1 - Math.exp(-dt / GLIDE);
  return [last[0] + (to[0] - last[0]) * k, last[1] + (to[1] - last[1]) * k, last[2] + (to[2] - last[2]) * k];
}
