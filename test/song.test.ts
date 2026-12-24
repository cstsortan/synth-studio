// The song format: the shared fixtures (the Go server answers the same ones),
// the bundled examples, songs as links, and a song laid out in time.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fromFragment, toFragment } from "../src/song/codec.ts";
import { BUNDLED, SongError, applyEdit, blank, plain, secondsOf, validate } from "../src/song/format.ts";
import type { Controls, Song } from "../src/song/format.ts";
import { automationAt, plan } from "../src/song/timeline.ts";

const read = (path: string): any => JSON.parse(fs.readFileSync(new URL(path, import.meta.url), "utf8"));
const fixtures = read("./fixtures/songs.json");
const bundled: Record<string, { key: string }[]> = read("../src/instruments/controls.json");
const controls: Controls = (id) => (id === "rain" ? ["rain/density", "rain/tone", "room/reverb"] : bundled[id]?.map((c) => c.key));
const problems = (run: () => unknown): string => {
  try {
    run();
  } catch (err) {
    assert.ok(err instanceof SongError, `it fails as a SongError, not ${err}`);
    return err.message;
  }
  return "";
};

test("songs that are allowed", () => {
  for (const { name, song, result } of fixtures.valid) {
    const got = validate(song, controls);
    assert.deepEqual(validate(got, controls), got, `${name}: a checked song checks to itself`);
    if (result) assert.deepEqual(got, validate(result, controls), name);
  }
});

test("songs that are not, and what is said about them", () => {
  for (const { name, song, error } of fixtures.invalid) {
    const said = problems(() => validate(song, controls));
    assert.ok(said, `${name}: it is refused`);
    assert.ok(said.includes(error), `${name}: the message mentions "${error}": ${said}`);
  }
});

test("edits", () => {
  for (const { name, song, edit, result, error } of fixtures.edits) {
    const before = validate(song, controls);
    const copy = structuredClone(before);
    if (error) {
      const said = problems(() => applyEdit(before, edit, controls));
      assert.ok(said.includes(error), `${name}: the message mentions "${error}": ${said || "(it was accepted)"}`);
    } else assert.deepEqual(applyEdit(before, edit, controls), validate(result, controls), name);
    assert.deepEqual(before, copy, `${name}: the song that was edited is left as it was`);
  }
});

test("several problems are reported at once, each with where it is", () => {
  const said = problems(() => validate({ v: 1, title: "x", bpm: 5, sections: [{ name: "a", beats: 4 }], form: ["b"], tracks: [{ name: "T", instrument: "nope", clips: {} }] }));
  assert.match(said, /bpm/);
  assert.match(said, /form\[0\]/);
  assert.match(said, /tracks\[0\] "T"/);
});

test("plain text: one line, nothing a page could mistake for markup", () => {
  assert.equal(plain("  a\n\tb <script>alert(1)</script>\u0000\u202e "), "a b scriptalert(1)/script");
});

test("the example songs and the blank song are allowed", () => {
  const dir = new URL("../docs/examples/", import.meta.url);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 1);
  for (const file of files) {
    const song = validate(read(`../docs/examples/${file}`), controls);
    assert.ok(secondsOf(song) >= 20, `${file} is a song, not a jingle`);
  }
  assert.ok(BUNDLED.includes(blank().tracks[0].instrument), "the blank song starts on a bundled instrument");
  validate(blank(), controls);
});

test("a song goes into a link and comes back the same", async () => {
  for (const { song } of fixtures.valid) {
    const checked = validate(song, controls);
    const fragment = await toFragment(checked);
    assert.match(fragment, /^song=[A-Za-z0-9_-]+$/, "only characters a URL fragment carries untouched");
    assert.deepEqual(validate(await fromFragment(`#${fragment}`), controls), checked);
  }
  const example: Song = validate(read("../docs/examples/first-light.json"), controls);
  const fragment = await toFragment(example);
  assert.ok(fragment.length < JSON.stringify(example).length * 0.7, `deflate earns its keep (${fragment.length} characters)`);
  assert.deepEqual(await fromFragment(fragment), example);
});

test("a link that holds no song, or a broken one", async () => {
  assert.equal(await fromFragment("#about"), null);
  assert.equal(await fromFragment(""), null);
  await assert.rejects(fromFragment("#song=not*base64"), /does not hold a song/);
  await assert.rejects(fromFragment("#song=AAAA"), /does not hold a song/);
  // A small link that inflates to a great deal: refused while it inflates
  const bomb = await toFragment({ title: "x".repeat(2_000_000) } as unknown as Song);
  assert.ok(bomb.length < 10_000);
  await assert.rejects(fromFragment(bomb), /too large/);
});

test("a song laid out in time", () => {
  const song = validate(
    {
      v: 1,
      title: "T",
      bpm: 120,
      sections: [
        { name: "a", beats: 8 },
        { name: "b", beats: 6 },
      ],
      form: ["a", "b", "a"],
      tracks: [
        {
          name: "Drums",
          instrument: "thud",
          clips: { a: { beats: 4, notes: [[0, 36, 0.5, 110], [3.5, 38, 1]], ctl: [[0, "body/decay", 0.2], [2, "body/decay", 0.6], [4, "body/decay", 0.6]] }, b: "a" },
        },
        { name: "Lead", instrument: "glasswire", clips: { b: { notes: [[1, 72, 2]] } } },
      ],
    },
    controls,
  );
  const p = plan(song);
  assert.deepEqual(p.parts, [{ section: "a", start: 0, beats: 8 }, { section: "b", start: 8, beats: 6 }, { section: "a", start: 14, beats: 8 }]);
  assert.equal(p.beats, 22);
  assert.equal(p.seconds, 11);

  const drums = p.notes.filter((n) => n.track === 0).map((n) => n.at);
  // Twice through in "a"; in "b" the four-beat clip starts a second lap and is cut off at beat 6
  assert.deepEqual(drums, [0, 3.5, 4, 7.5, 8, 11.5, 12, 14, 17.5, 18, 21.5]);
  assert.deepEqual(p.notes.find((n) => n.track === 1), { track: 1, at: 9, pitch: 72, length: 2, velocity: 90 });
  assert.equal(p.notes.find((n) => n.at === 3.5)!.velocity, 90, "a note without a velocity gets the usual one");
  for (let i = 1; i < p.notes.length; i++) assert.ok(p.notes[i].at >= p.notes[i - 1].at, "in time order");

  const decay = (beat: number): number | undefined => automationAt(p, 0, beat).get("body/decay");
  assert.equal(decay(0), 0.2);
  assert.ok(Math.abs(decay(1)! - 0.4) < 1e-9, "a straight line between points");
  assert.equal(decay(3), 0.6, "holds after the last point");
  assert.ok(Math.abs(decay(5)! - 0.4) < 1e-9, "and starts again when the clip repeats");
  assert.ok(Math.abs(decay(9)! - 0.4) < 1e-9, "the same clip, played in another section");
  assert.equal(automationAt(p, 1, 9).size, 0, "a track with no automation has none");
});
