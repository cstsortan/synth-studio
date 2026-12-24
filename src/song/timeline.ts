// A song laid out in time: which part plays when, every note it plays, and
// where each automated control is at any beat. Pure. The live player, the
// offline renderer and the video all read the same plan, so they agree.

import { DEFAULT_VELOCITY, clipBeats, clipOf } from "./format.ts";
import type { Song } from "./format.ts";

/** One entry of the form: a section, where it falls in the song */
export interface Part {
  section: string;
  /** Beats from the start of the song */
  start: number;
  beats: number;
}

export interface Played {
  /** Index into song.tracks */
  track: number;
  /** Beats from the start of the song */
  at: number;
  pitch: number;
  /** In beats */
  length: number;
  velocity: number;
}

/** One control of one track, automated over one part of the song */
export interface Lane {
  track: number;
  key: string;
  start: number;
  end: number;
  /** The clip's length: the points repeat with this period */
  period: number;
  /** [beat within the clip, value], in time order */
  points: [number, number][];
}

export interface Plan {
  parts: Part[];
  beats: number;
  seconds: number;
  /** In time order */
  notes: Played[];
  lanes: Lane[];
}

export function plan(song: Song): Plan {
  const lengths = new Map(song.sections.map((s) => [s.name, s.beats]));
  const parts: Part[] = [];
  let at = 0;
  for (const section of song.form) {
    const beats = lengths.get(section) ?? 0;
    parts.push({ section, start: at, beats });
    at += beats;
  }

  const notes: Played[] = [];
  const lanes: Lane[] = [];
  song.tracks.forEach((track, index) => {
    for (const part of parts) {
      const clip = clipOf(track, part.section);
      if (!clip) continue;
      const period = clipBeats(clip, part.beats);
      // A clip shorter than its part repeats until the part ends; a note that
      // would start after the end is left out, one that rings past it rings
      for (let lap = 0; lap * period < part.beats; lap++) {
        for (const [start, pitch, length, velocity = DEFAULT_VELOCITY] of clip.notes) {
          const local = lap * period + start;
          if (local < part.beats) notes.push({ track: index, at: part.start + local, pitch, length, velocity });
        }
      }
      const byKey = new Map<string, [number, number][]>();
      for (const [beat, key, value] of clip.ctl ?? []) {
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key)!.push([beat, value]);
      }
      for (const [key, points] of byKey) lanes.push({ track: index, key, start: part.start, end: part.start + part.beats, period, points });
    }
  });
  notes.sort((a, b) => a.at - b.at || a.track - b.track || a.pitch - b.pitch);
  return { parts, beats: at, seconds: (at * 60) / song.bpm, notes, lanes };
}

/** Where a lane's control is at a beat of the song (which must be inside the lane) */
export function laneValue(lane: Lane, beat: number): number {
  const local = (beat - lane.start) % lane.period;
  const points = lane.points;
  if (local <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [b1, v1] = points[i];
    if (local < b1) {
      const [b0, v0] = points[i - 1];
      return b1 === b0 ? v1 : v0 + ((v1 - v0) * (local - b0)) / (b1 - b0);
    }
  }
  return points[points.length - 1][1];
}

/** The part that is playing at a beat, or the last one at and after the end */
export function partAt(p: Plan, beat: number): number {
  for (let i = p.parts.length - 1; i >= 0; i--) if (beat >= p.parts[i].start) return i;
  return 0;
}

/**
 * Every automated control of a track and where it is at a beat: the lane's
 * value while one covers the beat, otherwise undefined, which means "back to
 * where the track's params put it".
 */
export function automationAt(p: Plan, track: number, beat: number): Map<string, number | undefined> {
  const out = new Map<string, number | undefined>();
  for (const lane of p.lanes) {
    if (lane.track !== track) continue;
    if (beat >= lane.start && beat < lane.end) out.set(lane.key, laneValue(lane, beat));
    else if (!out.has(lane.key)) out.set(lane.key, undefined);
  }
  return out;
}
