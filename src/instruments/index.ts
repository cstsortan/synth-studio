// The bundled instruments: what each is called and the colour it owns
// (list.json, which the server and the song guide read too), its Faust
// source, and a short phrase to hear it with.

import list from "./list.json" with { type: "json" };

const sources = import.meta.glob<string>("./*.dsp", { query: "?raw", import: "default", eager: true });

/** [beat it starts on, MIDI pitch, length in beats, velocity 1..127] */
export type PhraseNote = [beat: number, pitch: number, length: number, velocity?: number];

export interface Phrase {
  bpm: number;
  /** Length of the loop in beats */
  beats: number;
  notes: PhraseNote[];
}

export interface Instrument {
  id: string;
  name: string;
  /** What kind of instrument it is, in a few words */
  kind: string;
  /** The colour of its sand and its controls, as sRGB hex */
  accent: string;
  /** What it is good for, in a sentence or two */
  about: string;
  source: string;
  /** For a drum kit: which drum each pitch plays */
  drums?: Record<string, string>;
}

const run = (start: number, pitches: number[], step: number, length: number, velocity = 92): PhraseNote[] =>
  pitches.map((pitch, i) => [start + i * step, pitch, length, velocity]);

const chord = (start: number, pitches: number[], length: number, velocity = 84): PhraseNote[] => pitches.map((pitch) => [start, pitch, length, velocity]);


const phrases: Record<string, Phrase> = {
  glasswire: {
      bpm: 100,
      beats: 16,
      notes: [
        [0, 38, 3.8, 104],
        ...run(0, [50, 57, 62, 65, 64, 57, 62, 69], 0.5, 1.5),
        [4, 34, 3.8, 104],
        ...run(4, [46, 53, 62, 65, 69, 65, 62, 53], 0.5, 1.5),
        [8, 41, 3.8, 104],
        ...run(8, [53, 60, 65, 67, 69, 60, 65, 72], 0.5, 1.5),
        [12, 36, 3.8, 104],
        ...run(12, [48, 55, 64, 67, 72, 67, 64, 62], 0.5, 1.5),
      ],
    },
  halo: {
      bpm: 72,
      beats: 12,
      notes: [
        [0, 69, 3, 100],
        [0, 45, 6, 70],
        [1.5, 76, 2, 80],
        [3, 72, 2, 90],
        [4, 79, 3, 96],
        [6, 74, 3, 100],
        [6, 50, 6, 70],
        [7, 81, 2, 84],
        [9, 76, 2, 92],
        [10.5, 84, 1.5, 76],
      ],
    },
  aurora: {
      bpm: 66,
      beats: 32,
      notes: [
        ...chord(0, [41, 48, 57, 64, 67], 7.2),
        ...chord(8, [45, 52, 55, 60, 64], 7.2),
        ...chord(16, [50, 57, 60, 65, 69], 7.2),
        ...chord(24, [43, 50, 59, 62, 67], 7.2),
      ],
    },
  thud: {
      bpm: 108,
      beats: 8,
      notes: [
        ...[0, 1.5, 4, 5.5, 6].map((beat): PhraseNote => [beat, 36, 0.25, 120]),
        ...[1, 3, 5, 7].map((beat): PhraseNote => [beat, 91, 0.1, 58]),
        [2, 50, 0.25, 104],
        [3.5, 48, 0.25, 84],
        [6.5, 52, 0.25, 96],
        [7, 48, 0.25, 104],
        [7.5, 43, 0.25, 112],
      ],
    },
  breath: {
      bpm: 84,
      beats: 16,
      notes: [
        [0, 74, 1.4, 96],
        [1.5, 76, 0.45, 80],
        [2, 79, 1.9, 104],
        [4, 81, 0.9, 96],
        [5, 79, 0.9, 88],
        [6, 76, 1.8, 92],
        [8, 74, 1.4, 96],
        [9.5, 71, 0.45, 80],
        [10, 69, 1.9, 92],
        [12, 71, 0.9, 88],
        [13, 74, 0.9, 96],
        [14, 76, 1.7, 104],
      ],
    },
  keys: {
    bpm: 84,
    beats: 16,
    notes: [...chord(0, [53, 57, 60, 64], 3.6, 78), ...chord(4, [52, 55, 59, 62], 3.6, 72), ...chord(8, [50, 53, 57, 60], 3.6, 78), ...chord(12, [48, 52, 55, 59], 3.8, 70), [2.5, 72, 1, 92], [6.5, 71, 1, 84], [10.5, 69, 1, 92], [14, 67, 1.8, 80]],
  },
  bass: {
    bpm: 104,
    beats: 8,
    notes: [[0, 33, 0.9, 108], [1.5, 33, 0.4, 84], [2, 45, 0.4, 96], [3, 36, 0.9, 104], [4, 31, 0.9, 108], [5.5, 31, 0.4, 84], [6, 43, 0.4, 96], [7, 35, 0.4, 100], [7.5, 38, 0.4, 92]],
  },
  kit: {
    bpm: 104,
    beats: 8,
    notes: [
      ...[0, 2.5, 4, 5.5, 6.5].map((beat): PhraseNote => [beat, 36, 0.25, 112]),
      ...[1, 3, 5, 7].map((beat): PhraseNote => [beat, 38, 0.25, 104]),
      ...[0, 0.5, 1, 1.5, 2, 2.5, 3, 4, 4.5, 5, 5.5, 6, 6.5, 7].map((beat, i): PhraseNote => [beat, 42, 0.2, i % 2 ? 52 : 74]),
      [3.5, 46, 0.4, 80],
      [7.5, 39, 0.25, 96],
    ],
  },
};

/** What an instrument that came with a song is heard with */
export const anyPhrase: Phrase = { bpm: 96, beats: 8, notes: [...run(0, [60, 64, 67, 72, 67, 64], 1, 0.9, 92), ...chord(6, [60, 64, 67], 2, 80)] };

export const phraseOf = (id: string): Phrase => phrases[id] ?? anyPhrase;

export const instruments: Instrument[] = list.filter((i) => sources[`./${i.id}.dsp`]).map((i) => ({ ...i, source: sources[`./${i.id}.dsp`] }));

const byId = new Map(instruments.map((i) => [i.id, i]));
export const bundled = (id: string): Instrument | undefined => byId.get(id);

// A song's own instrument gets a colour from its id: the same one every time, and none a bundled instrument owns
const OWN = ["#ff9ecb", "#b8f26b", "#6bd4ff", "#ffcf6b", "#e19bff", "#6bffd0", "#ffa27a", "#a8b8ff"];

/** The colour an instrument owns */
export function accentOf(id: string): string {
  const known = byId.get(id);
  if (known) return known.accent;
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return OWN[hash % OWN.length];
}
