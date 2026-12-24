// What the studio does to a song by hand: recording into clips, sections,
// instruments of the song's own, and undo. Every result must still be a
// song the format accepts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { blank, clipOf, validate } from "../src/song/format.ts";
import type { Song } from "../src/song/format.ts";
import * as ops from "../src/song/ops.ts";
import { Store } from "../src/song/store.ts";
import { plan } from "../src/song/timeline.ts";

const SOURCE = 'import("stdfaust.lib");\nprocess = os.osc(hslider("freq", 440, 20, 8000, 0.01)) * button("gate");';
const ok = (song: Song): Song => {
  assert.deepEqual(validate(structuredClone(song)), validate(song), "the song is valid and already canonical enough to validate twice");
  return song;
};

test("recorded notes land in the clip, in time order, and the original song is untouched", () => {
  const start = blank();
  let song = ops.addNote(start, 0, "A", [2.5, 64, 0.5, 100]);
  song = ops.addNote(song, 0, "A", [0, 60, 1, 90]);
  // Snapped past the end of the loop: it belongs to the first beat
  song = ops.addNote(song, 0, "A", [16, 67, 0.25, 80]);
  assert.deepEqual(clipOf(song.tracks[0], "A")!.notes.map((n) => [n[0], n[1]]), [[0, 60], [0, 67], [2.5, 64]]);
  assert.deepEqual(start.tracks[0].clips, {});
  ok(song);
  assert.equal(ops.snapBeat(1.13, 0.25), 1.25);
  assert.equal(ops.snapBeat(1.13, 0), 1.13);
});

test("recording into a clip that repeats, or that another section lends, writes the repeats out first", () => {
  let song = blank();
  song.tracks[0].clips.A = { beats: 4, notes: [[0, 60, 1, 90]], ctl: [[0, "tine/tone", 0.2]] };
  song = ops.duplicateSection(song, "A");
  const twin = song.sections[1].name;
  assert.equal(song.tracks[0].clips[twin], "A", "a duplicate plays the original's clip until it is changed");
  assert.deepEqual(song.form, ["A", twin]);

  song = ops.addNote(song, 0, twin, [5, 72, 1, 100]);
  const own = song.tracks[0].clips[twin];
  assert.ok(typeof own === "object" && own.beats === undefined);
  assert.deepEqual((own as { notes: number[][] }).notes.map((n) => n[0]), [0, 4, 5, 8, 12], "four laps of the short clip, and the new note");
  assert.equal(clipOf(song.tracks[0], "A")!.notes.length, 1, "the lender keeps its clip");
  // What is heard did not change, apart from the new note
  assert.equal(plan(ok(song)).notes.length, 4 + 5);
});

test("a knob moved in a take replaces what the take before wrote for that knob only", () => {
  let song = blank();
  song = ops.addPoint(song, 0, "A", 1, "tine/tone", 0.1, true);
  song = ops.addPoint(song, 0, "A", 2, "tine/tone", 0.2, false);
  song = ops.addPoint(song, 0, "A", 3, "room/reverb", 0.5, true);
  song = ops.addPoint(song, 0, "A", 8, "tine/tone", 0.9, true);
  assert.deepEqual(clipOf(song.tracks[0], "A")!.ctl, [[3, "room/reverb", 0.5], [8, "tine/tone", 0.9]]);
  ok(song);
});

test("sections: removing one hands its clip to the section that borrowed it; renaming follows everywhere", () => {
  let song = blank();
  song = ops.addNote(song, 0, "A", [0, 60, 1, 90]);
  song = ops.duplicateSection(song, "A");
  song = ops.renameSection(song, "A", "verse");
  assert.deepEqual(song.sections.map((s) => s.name), ["verse", "A 2"]);
  assert.equal(song.tracks[0].clips["A 2"], "verse");
  assert.deepEqual(song.form, ["verse", "A 2"]);

  song = ops.removeSection(song, "verse");
  assert.deepEqual(song.form, ["A 2"]);
  assert.equal(clipOf(song.tracks[0], "A 2")!.notes.length, 1, "the borrower inherits the clip");
  ok(song);
  assert.equal(ops.removeSection(song, "A 2"), song, "the last section stays");

  // A shorter section loses the notes that no longer start inside it
  song = ops.addNote(song, 0, "A 2", [14, 62, 1, 90]);
  song = ops.resizeSection(song, "A 2", 8);
  assert.equal(clipOf(song.tracks[0], "A 2")!.notes.length, 1);
  ok(song);
});

test("a change that would make the song longer than it may be is not made", () => {
  let song = ops.setBpm(blank(), 40);
  for (let i = 0; i < 12; i++) song = ops.setForm(song, [...song.form, "A"]);
  // 13 times 16 beats at 40 bpm is 312 seconds: one too many
  assert.equal(song.form.length, 12);
  assert.equal(ops.setBpm({ ...song, bpm: 60 }, 40).bpm, 40);
  assert.ok(ops.setBpm({ ...song, bpm: 60, form: Array(16).fill("A") }, 40).bpm > 40, "the tempo stops where the song would run over");
  ok(song);
});

test("instruments of the song's own: made, edited, restored, dropped when no track plays them", () => {
  let song = blank();
  const id = ops.freeInstrumentId(song, "keys");
  assert.equal(id, "keys-2", "an edited copy of a bundled instrument is named after it");
  song = ops.setParam(song, 0, "tine/tone", 0.8);
  song = ops.setSource(song, id, SOURCE, 0);
  assert.equal(song.tracks[0].instrument, id);
  assert.equal(song.tracks[0].params?.["tine/tone"], 0.8, "an edit keeps the knobs");
  ok(song);

  song = ops.restoreInstrument(song, 0, "keys");
  assert.equal(song.instruments, undefined, "nothing plays the copy any more");

  song = ops.newInstrument(song, 0, ops.freeInstrumentId(song, "My sound!"), SOURCE);
  assert.equal(song.tracks[0].instrument, "my-sound");
  assert.equal(song.tracks[0].params, undefined, "a new instrument starts with its own settings");
  assert.equal(ops.declaredName('declare name "Rain";'), "Rain");
  ok(song);

  song = ops.setInstrument(song, 0, "bass");
  assert.equal(song.instruments, undefined);
  song = ops.addTrack(song, "bass", "Keys");
  assert.deepEqual(song.tracks.map((t) => t.name), ["Keys", "Keys 2"]);
  assert.equal(ops.removeTrack(ops.removeTrack(song, 1), 0).tracks.length, 1, "the last track stays");
  ok(song);
});

test("undo: a take is one step, and so is a knob dragged through many values", () => {
  const start = blank();
  const store = new Store(start);
  const seen: string[] = [];
  store.subscribe((_song, why) => seen.push(why));

  store.commit(ops.setTitle(store.song, "  A <b>title</b>  "));
  assert.equal(store.song.title, "A btitle/b");
  for (const beat of [0, 1, 2]) store.commit(ops.addNote(store.song, 0, "A", [beat, 60, 1, 90]), "take:1");
  for (const value of [0.1, 0.2, 0.3]) store.commit(ops.setParam(store.song, 0, "tine/tone", value), "param:0:tine/tone");
  store.seal();
  store.commit(ops.setParam(store.song, 0, "tine/tone", 0.9), "param:0:tine/tone");

  store.undo();
  assert.equal(store.song.tracks[0].params?.["tine/tone"], 0.3, "sealed: the second drag is a step of its own");
  store.undo();
  assert.equal(store.song.tracks[0].params, undefined);
  assert.equal(clipOf(store.song.tracks[0], "A")!.notes.length, 3);
  store.undo();
  assert.deepEqual(store.song.tracks[0].clips, {}, "the whole take went at once");
  store.undo();
  assert.equal(store.song, start);
  assert.equal(store.canUndo, false);
  store.redo();
  store.redo();
  assert.equal(clipOf(store.song.tracks[0], "A")!.notes.length, 3);
  store.commit(ops.setBpm(store.song, 120));
  assert.equal(store.canRedo, false, "a new change forgets what was undone");
  assert.ok(seen.includes("undo") && seen.includes("redo") && seen.includes("take:1"));
});
