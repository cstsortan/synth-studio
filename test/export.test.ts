// Songs rendered offline by the real Faust compiler (libfaust in WebAssembly,
// as in the page): notes land where the song says, mute, gain, repeats,
// settings and automation are heard, and the files that come out are sound.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
// The package's bare name resolves to a script for browsers; Node wants the module
import { FaustCompiler, FaustPolyDspGenerator, LibFaust, instantiateFaustModule } from "@grame/faustwasm/dist/esm/index.js";
import FaustModule from "@grame/faustwasm/libfaust-wasm/libfaust-wasm.mjs";
import { detectPitch, rms } from "../src/analysis.ts";
import { FAUST_ARGS } from "../src/audio/master.ts";
import { OfflineAnalyser } from "../src/export/analyser.ts";
import { filenameOf } from "../src/export/index.ts";
import { renderSong } from "../src/export/render.ts";
import type { Compile, Compiled, Rendered } from "../src/export/render.ts";
import { encodeWav } from "../src/export/wav.ts";
import { accentAt, sounding, tints } from "../src/song/accent.ts";
import { validate } from "../src/song/format.ts";
import type { Song } from "../src/song/format.ts";
import { plan } from "../src/song/timeline.ts";

const lib = new URL("../node_modules/@grame/faustwasm/libfaust-wasm/", import.meta.url);
const dir = new URL("../src/instruments/", import.meta.url);
const compiler = new FaustCompiler(
  new LibFaust(
    await instantiateFaustModule(FaustModule, {
      wasm: fs.readFileSync(new URL("libfaust-wasm.wasm", lib)),
      data: fs.readFileSync(new URL("libfaust-wasm.data", lib)),
    }),
  ),
);

const SR = 48000;
const cache = new Map<string, Promise<Compiled>>();
/** Compiles a bundled instrument or one of the song's own, once each */
const compileFor =
  (song: Song): Compile =>
  (id) => {
    const source = song.instruments?.[id] ?? fs.readFileSync(new URL(`${id}.dsp`, dir), "utf8");
    if (!cache.has(source)) {
      cache.set(
        source,
        (async () => {
          const generator = new FaustPolyDspGenerator();
          await generator.compile(compiler, id, source, FAUST_ARGS);
          return { voice: generator.voiceFactory!, effect: generator.effectFactory, mixer: generator.mixerModule };
        })(),
      );
    }
    return cache.get(source)!;
  };

const render = (input: unknown): Promise<Rendered> => {
  const song = validate(input);
  return renderSong(song, compileFor(song), { sampleRate: SR });
};
const at = (seconds: number): number => Math.round(seconds * SR);
const peak = (x: Float32Array, from = 0, to = x.length): number => {
  let max = 0;
  for (let i = from; i < to; i++) max = Math.max(max, Math.abs(x[i]));
  return max;
};
/** How much of the sound is treble: the size of its sample-to-sample change against its own size */
const edge = (x: Float32Array, from: number, to: number): number => {
  let d = 0;
  let s = 0;
  for (let i = from + 1; i < to; i++) {
    d += (x[i] - x[i - 1]) ** 2;
    s += x[i] ** 2;
  }
  return Math.sqrt(d / s);
};

/** A song of one section called A, played once */
const one = (bpm: number, beats: number, tracks: unknown[], more: object = {}): unknown => ({ v: 1, title: "Test", bpm, sections: [{ name: "A", beats }], form: ["A"], tracks, ...more });

test("two tracks: the length is the song plus a tail that ends quiet", async () => {
  const r = await render(
    one(120, 4, [
      { name: "Strings", instrument: "glasswire", clips: { A: { notes: [[0, 60, 1, 100], [2, 67, 1, 100]] } } },
      { name: "Drum", instrument: "thud", clips: { A: { notes: [[1, 36, 0.5, 110], [3, 36, 0.5, 110]] } } },
    ]),
  );
  assert.equal(r.sampleRate, SR);
  assert.equal(r.seconds, 2);
  const frames = r.channels[0].length;
  assert.equal(r.channels[1].length, frames);
  assert.ok(frames > at(2.3) && frames <= at(8.2), `2 s of song and a tail of 0.3 to 6 s, got ${(frames / SR).toFixed(2)} s`);
  assert.ok(peak(r.channels[0], frames - at(0.29)) < 10 ** (-70 / 20), "the last 0.3 s is under -70 dB");
  assert.ok(peak(r.channels[0], 0, at(2)) > 0.05 && peak(r.channels[1], 0, at(2)) > 0.05, "and both channels sound");
});

for (const bpm of [120, 90]) {
  test(`at ${bpm} bpm a note on beat 2 starts on its sample`, async () => {
    const r = await render(one(bpm, 4, [{ name: "Drum", instrument: "thud", clips: { A: { notes: [[2, 40, 0.5, 120]] } } }]));
    const start = at((2 * 60) / bpm);
    assert.ok(peak(r.channels[0], 0, start) < 1e-9, "nothing before the note");
    const first = r.channels[0].findIndex((v) => Math.abs(v) > 0.01);
    assert.ok(first >= start && first < start + at(0.004), `heard within 4 ms: ${(((first - start) / SR) * 1000).toFixed(2)} ms`);
  });
}

test("a muted track is silent, and gain scales a track", async () => {
  const strings = (more: object): unknown => ({ name: "Strings", instrument: "glasswire", clips: { A: { notes: [[0, 60, 1, 100]] } }, ...more });
  const drum = (more: object): unknown => ({ name: "Drum", instrument: "thud", clips: { A: { notes: [[1, 36, 0.5, 110]] } }, ...more });
  const alone = await render(one(120, 2, [strings({})]));
  const muted = await render(one(120, 2, [strings({}), drum({ mute: true })]));
  assert.deepEqual(muted.channels[0], alone.channels[0], "the muted drum adds nothing");
  const silent = await render(one(120, 2, [drum({ mute: true })]));
  assert.equal(peak(silent.channels[0]), 0);

  const half = await render(one(120, 2, [strings({ gain: 0.5 })]));
  const ratio = rms(half.channels[0], 0, at(1)) / rms(alone.channels[0], 0, at(1));
  assert.ok(Math.abs(ratio - 0.5) < 1e-4, `half the gain is half the level: ${ratio}`);
});

test("a clip shorter than its section repeats", async () => {
  const r = await render(one(120, 8, [{ name: "Drum", instrument: "thud", clips: { A: { beats: 2, notes: [[0, 40, 0.25, 120]] } } }]));
  for (const beat of [0, 2, 4, 6]) {
    const t = beat / 2;
    const hit = rms(r.channels[0], at(t), at(t + 0.05));
    assert.ok(hit > 0.02, `a hit on beat ${beat}: ${hit.toFixed(4)}`);
    assert.ok(rms(r.channels[0], at(t + 0.9), at(t + 0.98)) < hit / 4, `and it has died away before beat ${beat + 2}`);
  }
});

test("a track's settings apply, automation moves a control, and it goes back after", async () => {
  const pad = (more: object): unknown => ({ name: "Pad", instrument: "aurora", ...more });
  const held = { notes: [[0, 48, 4, 100]] };
  const two = (track: unknown): unknown => ({ v: 1, title: "Test", bpm: 120, sections: [{ name: "A", beats: 4 }, { name: "B", beats: 4 }], form: ["A", "B"], tracks: [track] });
  // Dull by its settings; section A opens the filter, section B has no lane
  const r = await render(two(pad({ params: { "filter/cutoff": 200 }, clips: { A: { ...held, ctl: [[0, "filter/cutoff", 9000]] }, B: held } })));
  const open = edge(r.channels[0], at(1), at(1.9));
  const back = edge(r.channels[0], at(3), at(3.9));
  assert.ok(open > 2 * back, `brighter while the lane holds the filter open: ${open.toFixed(3)} against ${back.toFixed(3)}`);

  const plain = await render(two(pad({ clips: { A: held, B: held } })));
  const dull = await render(two(pad({ params: { "filter/cutoff": 200 }, clips: { A: held, B: held } })));
  assert.ok(edge(plain.channels[0], at(3), at(3.9)) > 1.5 * edge(dull.channels[0], at(3), at(3.9)), "the setting alone closes the filter");
  assert.ok(Math.abs(back / edge(dull.channels[0], at(3), at(3.9)) - 1) < 0.25, "and after the lane the control is back where the settings put it");

  // A ramp is followed along the way
  const ramp = await render(one(120, 8, [pad({ clips: { A: { notes: [[0, 48, 8, 100]], ctl: [[0, "filter/cutoff", 100], [8, "filter/cutoff", 2000]] } } })]));
  const early = edge(ramp.channels[0], at(0.8), at(1.2));
  const middle = edge(ramp.channels[0], at(2), at(2.4));
  const late = edge(ramp.channels[0], at(3.4), at(3.8));
  assert.ok(early < middle && middle < late, `brighter and brighter: ${early.toFixed(3)}, ${middle.toFixed(3)}, ${late.toFixed(3)}`);
});

test("an instrument of the song's own plays in tune, one output on both sides, and a note that outlasts the song is let go", async () => {
  const beep = `import("stdfaust.lib");
freq = hslider("freq", 440, 20, 20000, 0.01);
gain = hslider("gain", 0.5, 0, 1, 0.01);
gate = button("gate");
process = os.osc(freq) * gain * en.adsr(0.005, 0.05, 0.8, 0.05, gate);`;
  // One second of song, and a note written to last eight
  const r = await render(one(120, 2, [{ name: "Beep", instrument: "beep", clips: { A: { notes: [[0, 69, 16, 100]] } } }], { instruments: { beep } }));
  const pitch = detectPitch(r.channels[0].subarray(at(0.3), at(0.3) + 4096), SR);
  assert.ok(Math.abs(pitch - 440) < 2, `A4 is 440 Hz: ${pitch.toFixed(1)}`);
  assert.ok(peak(r.channels[0], at(0.2), at(0.9)) > 0.1, "it sounds");
  assert.deepEqual(r.channels[1], r.channels[0], "a voice with one output is heard on both sides");
  const seconds = r.channels[0].length / SR;
  assert.ok(seconds > 4.3 && seconds < 4.6, `held for three seconds past the end, then let go: ${seconds.toFixed(2)} s`);
});

test("a WAV file holds the samples it was given", () => {
  const left = new Float32Array([0, 0.5, -0.5, 1, -1, 2]);
  const right = new Float32Array([0.25, 0, 0, 0, 0, -2]);
  const bytes = encodeWav([left, right], 48000);
  const view = new DataView(bytes.buffer);
  const text = (from: number): string => String.fromCharCode(...bytes.subarray(from, from + 4));
  assert.deepEqual([text(0), text(8), text(12), text(36)], ["RIFF", "WAVE", "fmt ", "data"]);
  assert.equal(bytes.length, 44 + 6 * 2 * 2);
  assert.equal(view.getUint32(4, true), bytes.length - 8);
  assert.deepEqual([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint32(28, true), view.getUint16(32, true), view.getUint16(34, true)], [1, 2, 48000, 192000, 4, 16]);
  assert.equal(view.getUint32(40, true), 24);
  const samples = Array.from({ length: 12 }, (_, i) => view.getInt16(44 + i * 2, true));
  // Interleaved left, right; over full scale is cut off flat
  assert.deepEqual(samples, [0, 8192, 16384, 0, -16384, 0, 32767, 0, -32768, 0, 32767, -32768]);
});

test("the analyser reads a sine as an AnalyserNode would", () => {
  // Bin 256 of 8192 exactly, at half of full scale
  const hz = (256 * SR) / 8192;
  const sine = Float32Array.from({ length: SR }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / SR));
  const analyser = new OfflineAnalyser([sine, sine], SR);
  const wave = new Float32Array(analyser.fftSize);
  const spectrum = new Float32Array(analyser.frequencyBinCount);
  analyser.seek(0.5);
  analyser.getFloatTimeDomainData(wave);
  assert.equal(wave[8191], sine[at(0.5) - 1], "the newest sample is the one just before the time asked for");
  // Twice, so the smoothing (a half each time) has nearly let go of the silence it starts from
  for (let i = 0; i < 8; i++) analyser.getFloatFrequencyData(spectrum);
  let top = 0;
  for (let i = 1; i < spectrum.length; i++) if (spectrum[i] > spectrum[top]) top = i;
  assert.equal(top, 256);
  // A sine of amplitude a under a Blackman window reads 20 log10(0.42 a / 2)
  assert.ok(Math.abs(spectrum[256] - 20 * Math.log10(0.21 * 0.5)) < 0.2, `${spectrum[256].toFixed(2)} dB`);
  assert.ok(spectrum[1000] < -100, "and nothing far from it");

  analyser.seek(0.01);
  analyser.getFloatTimeDomainData(wave);
  assert.equal(wave[0], 0, "before the start there is silence");
  assert.equal(wave[8191], sine[at(0.01) - 1]);
});

test("the accent takes the colour of what sounds, and glides", () => {
  const song = validate(
    one(120, 8, [
      { name: "Strings", instrument: "glasswire", clips: { A: { notes: [[0, 60, 2, 100]] } } },
      { name: "Flute", instrument: "breath", gain: 0.5, clips: { A: { notes: [[1, 72, 3, 100]] } } },
      { name: "Drum", instrument: "thud", mute: true, clips: { A: { notes: [[0, 36, 8, 127]] } } },
    ]),
  );
  const colours: Record<string, string> = { glasswire: "#ff0000", breath: "#0000ff", thud: "#00ff00" };
  const t = tints(song, (id) => colours[id]);
  const p = plan(song);
  assert.deepEqual(sounding(p, t, 0.5), [1, 0, 0], "the strings alone; the muted drum has no say");
  assert.deepEqual(sounding(p, t, 3), [0, 0, 1], "the flute alone");
  const both = sounding(p, t, 1.5)!;
  assert.ok(both[0] > 0 && both[2] > 0 && both[1] === 0, "both, blended");
  assert.equal(sounding(p, t, 6), null, "nothing sounds");
  // Orange and mint: the blend is as bright and as saturated as they are, not the grey-green of a plain average
  const pastel = sounding(p, tints(song, (id) => ({ glasswire: "#ffb454", breath: "#7df2c0", thud: "#000000" })[id]!), 1.5)!;
  assert.ok(Math.max(...pastel) > 0.94 && 1 - Math.min(...pastel) / Math.max(...pastel) > 0.48, `${pastel.map((c) => c.toFixed(2))}`);

  const last: [number, number, number] = [1, 0, 0];
  const next = accentAt(p, t, 3, last, 1 / 30);
  assert.ok(next[0] < 1 && next[0] > 0.5 && next[2] > 0 && next[2] < 0.5, "a step towards the flute, not a jump");
  assert.equal(accentAt(p, t, 6, next, 1 / 30), next, "and it stays put in silence");
});

test("a file is named after its song", () => {
  assert.equal(filenameOf("First light", "mp4"), "first-light.mp4");
  assert.equal(filenameOf("  Ça va? / Ünïcode…  ", "wav"), "ca-va-unicode.wav");
  assert.equal(filenameOf("../../etc/passwd", "mp3"), "etc-passwd.mp3");
  assert.equal(filenameOf("Πρώτο φως", "mp3"), "πρωτο-φως.mp3");
  assert.equal(filenameOf("?!", "mp3"), "song.mp3");
});

test("First light renders the same every time, finite and at a sensible level", async (t) => {
  const input = JSON.parse(fs.readFileSync(new URL("../docs/examples/first-light.json", import.meta.url), "utf8"));
  const started = performance.now();
  const a = await render(input);
  const seconds = (performance.now() - started) / 1000;
  const b = await render(input);
  assert.deepEqual(a.channels[0], b.channels[0]);
  assert.deepEqual(a.channels[1], b.channels[1]);
  assert.ok(a.channels.every((channel) => channel.every(Number.isFinite)), "every sample is a number");
  const top = Math.max(peak(a.channels[0]), peak(a.channels[1]));
  const length = a.channels[0].length / SR;
  t.diagnostic(`First light: ${a.seconds.toFixed(2)} s of song, ${length.toFixed(2)} s with its tail, peak ${top.toFixed(3)} before the master, rendered in ${seconds.toFixed(2)} s (${(length / seconds).toFixed(0)} times real time)`);
  assert.ok(top > 0.1 && top < 2.5, `peak ${top}`);
  assert.ok(Math.abs(a.seconds - (56 * 60) / 92) < 1e-9);
  assert.ok(length > a.seconds + 0.3 && length <= a.seconds + 6.2);
});
