// The pure logic: Faust UI to controls, compiler errors, pitch detection and
// the plate's figures.

import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPitch, midiToHz, noteName, spectralPeaks } from "../src/analysis.ts";
import { effectProbe, parseError } from "../src/audio/faust-errors.ts";
import { controlsFromUI, formatValue, fromPosition, parseChoices, snap, toPosition } from "../src/controls-model.ts";
import type { FaustItem } from "../src/controls-model.ts";
import { MODES, MODE_SIZE, field, modeFor, modesFromPeaks } from "../src/viz/chladni.ts";
import { AT, GLOBALS_FLOATS, GRAIN_FLOATS, glslSimHead, scatter, wgslSimHead } from "../src/viz/kit.ts";

// Shaped as the Faust compiler writes a program's "ui"
const ui: FaustItem[] = [
  {
    type: "vgroup",
    label: "Demo",
    items: [
      { type: "hslider", label: "freq", address: "/Demo/freq", init: 440, min: 20, max: 8000, step: 0.01 },
      { type: "button", label: "gate", address: "/Demo/gate" },
      { type: "hslider", label: "gain", address: "/Demo/gain", init: 0.5, min: 0, max: 1, step: 0.01 },
      { type: "hslider", label: "plain", address: "/Demo/plain", init: 0.5, min: 0, max: 1, step: 0.01 },
      {
        type: "hgroup",
        label: "filter",
        meta: [{ "1": "" }],
        items: [
          { type: "hslider", label: "cutoff", address: "/Demo/filter/cutoff", init: 900, min: 60, max: 12000, step: 1, meta: [{ "0": "" }, { scale: "log" }, { style: "knob" }, { unit: "Hz" }] },
          { type: "hslider", label: "attack", address: "/Demo/filter/attack", init: 0.35, min: 0.001, max: 4, step: 0.001, meta: [{ style: "knob" }, { unit: "s" }] },
          { type: "nentry", label: "wave", address: "/Demo/filter/wave", init: 1, min: 0, max: 2, step: 1, meta: [{ style: "menu{'Sine':0;'Saw':1;'Square':2}" }] },
          { type: "nentry", label: "voices", address: "/Demo/filter/voices", init: 9, min: 1, max: 4, step: 1 },
          { type: "checkbox", label: "bypass", address: "/Demo/filter/bypass" },
          { type: "button", label: "strike", address: "/Demo/filter/strike" },
          { type: "hslider", label: "secret", address: "/Demo/filter/secret", init: 0, min: 0, max: 1, step: 0.1, meta: [{ hidden: "1" }] },
          { type: "hbargraph", label: "level", address: "/Demo/filter/level", min: 0, max: 1 },
          { type: "soundfile", label: "sample", address: "/Demo/filter/sample" },
        ],
      },
    ],
  },
];

test("Faust UI becomes sections of controls", () => {
  const sections = controlsFromUI(ui, "Demo");
  assert.deepEqual(
    sections.map((s) => [s.label, s.controls.map((c) => `${c.label}:${c.kind}`)]),
    [
      ["", ["plain:slider"]],
      ["filter", ["cutoff:knob", "attack:knob", "wave:choice", "voices:number", "bypass:toggle", "strike:button", "level:meter"]],
    ],
  );
  const [cutoff, , wave, voices, bypass] = sections[1].controls;
  assert.deepEqual({ unit: cutoff.unit, scale: cutoff.scale, min: cutoff.min, max: cutoff.max, address: cutoff.address }, { unit: "Hz", scale: "log", min: 60, max: 12000, address: "/Demo/filter/cutoff" });
  assert.deepEqual(wave.options, [
    { label: "Sine", value: 0 },
    { label: "Saw", value: 1 },
    { label: "Square", value: 2 },
  ]);
  assert.equal(voices.init, 4, "an init outside the range is pulled inside it");
  assert.deepEqual([bypass.min, bypass.max, bypass.step], [0, 1, 1]);
});

test("a group that is not the program keeps its name", () => {
  // The shared effect of an instrument: all its controls sit in one group
  const effect: FaustItem[] = [{ type: "hgroup", label: "room", items: [{ type: "hslider", label: "reverb", address: "/room/reverb", init: 0.3, min: 0, max: 1, step: 0.01 }] }];
  assert.deepEqual(
    controlsFromUI(effect, "Demo").map((s) => s.label),
    ["room"],
  );
});

test("positions, snapping and how values read", () => {
  const [cutoff, attack, wave] = controlsFromUI(ui, "Demo")[1].controls;
  const plain = controlsFromUI(ui, "Demo")[0].controls[0];

  assert.equal(toPosition(cutoff, 60), 0);
  assert.equal(toPosition(cutoff, 12000), 1);
  assert.ok(Math.abs(toPosition(cutoff, Math.sqrt(60 * 12000)) - 0.5) < 1e-9, "a log control is halfway at its geometric middle");
  assert.equal(fromPosition(cutoff, 0.5), 849);
  assert.equal(fromPosition(cutoff, 7), 12000);
  for (const c of [cutoff, attack, plain]) {
    for (const t of [0, 0.1, 0.37, 0.5, 0.82, 1]) assert.ok(Math.abs(toPosition(c, fromPosition(c, t)) - t) < 0.01, `${c.label} at ${t}`);
  }

  assert.equal(snap(plain, 0.1 + 0.2), 0.3);
  assert.equal(snap(plain, 3), 1);
  assert.equal(snap(plain, -3), 0);
  assert.equal(snap(wave, 1.4), 1);

  assert.equal(formatValue(cutoff, 900), "900 Hz");
  assert.equal(formatValue(cutoff, 1200), "1.20 kHz");
  assert.equal(formatValue(attack, 0.35), "350 ms");
  assert.equal(formatValue(attack, 1.6), "1.60 s");
  assert.equal(formatValue(plain, 0.62), "0.62");
  assert.equal(formatValue(wave, 1), "Saw");
  assert.deepEqual(parseChoices("knob"), []);
});

test("compiler errors give a line and a message", () => {
  assert.deepEqual(parseError("Glasswire:8 : ERROR : undefined symbol : sawtooth\n", 0), { line: 8, message: "undefined symbol : sawtooth" });
  assert.deepEqual(parseError("Demo:1 : ERROR : syntax error, unexpected ENDDEF", 0), { line: 1, message: "syntax error, unexpected ENDDEF" });
  assert.equal(parseError("ERROR : something with no place", 0).line, 0);
  // A program with no `process` is reported against no file and line -1
  assert.deepEqual(parseError("????:-1 : ERROR : undefined symbol : process", 0), { line: 0, message: "undefined symbol : process" });
  assert.ok(parseError("", 0).message.length > 0);
  // The effect is compiled with a line in front of the source
  const probe = effectProbe("process = _;");
  assert.equal(parseError("Demo:5 : ERROR : oops", probe.lineOffset).line, 5 - probe.lineOffset);
  assert.equal(probe.code.split("\n")[probe.lineOffset], "process = _;");
});

test("pitch detection", () => {
  const sr = 48000;
  const wave = (hz: number, shape: (phase: number) => number): Float32Array => Float32Array.from({ length: 4096 }, (_, i) => shape((i * hz) / sr));
  const cents = (got: number, want: number): number => Math.abs(1200 * Math.log2(got / want));
  for (const midi of [36, 48, 57, 69, 84]) {
    const hz = midiToHz(midi);
    assert.ok(cents(detectPitch(wave(hz, (p) => Math.sin(2 * Math.PI * p)), sr), hz) < 3, `sine at ${noteName(midi)}`);
    assert.ok(cents(detectPitch(wave(hz, (p) => 2 * (p % 1) - 1), sr), hz) < 5, `saw at ${noteName(midi)}`);
  }
  // A missing fundamental is still heard at the fundamental
  assert.ok(cents(detectPitch(wave(110, (p) => Math.sin(4 * Math.PI * p) + Math.sin(6 * Math.PI * p)), sr), 110) < 3);
  let seed = 1;
  const noise = Float32Array.from({ length: 4096 }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1);
  assert.equal(detectPitch(noise, sr), 0, "noise has no pitch");
  assert.equal(detectPitch(new Float32Array(4096), sr), 0, "nor has silence");
  assert.deepEqual([noteName(69), noteName(61), noteName(24)], ["A4", "C♯4", "C1"]);
});

test("the strongest partials are found, loudest first", () => {
  const sr = 48000;
  const db = new Float32Array(4096).fill(-100); // bins of 5.86 Hz
  const put = (hz: number, level: number): void => {
    const bin = Math.round(hz / (sr / 8192));
    db[bin - 1] = level - 12;
    db[bin] = level;
    db[bin + 1] = level - 12;
  };
  put(440, -40);
  put(880, -30);
  put(1320, -60);
  put(15000, -25); // above the range asked for
  const peaks = spectralPeaks(db, sr, 2, 40, 10000, -78, -18);
  assert.equal(peaks.length, 2);
  assert.ok(Math.abs(peaks[0].freq - 880) < 6 && Math.abs(peaks[1].freq - 440) < 6);
  assert.ok(peaks[0].level > peaks[1].level && peaks[0].level <= 1);
});

test("the plate's figures follow the sound", () => {
  // kx² + ky² rises in step with frequency, as on a real plate
  const ratio = (hz: number): number => {
    const m = modeFor(hz);
    return (m.kx ** 2 + m.ky ** 2) / hz;
  };
  for (const hz of [65.4, 220, 1000, 5000]) assert.ok(Math.abs(ratio(hz) / ratio(100) - 1) < 1e-9);
  // and a small change of pitch is a small change of figure
  const a = modeFor(440);
  const b = modeFor(441);
  assert.ok(Math.abs(a.kx - b.kx) < 0.05 && Math.abs(a.ky - b.ky) < 0.05 && Math.abs(a.mix - b.mix) < 0.05);

  const modes = new Float32Array(MODES * MODE_SIZE);
  assert.ok(modesFromPeaks([], modes).every((v) => v === 0));
  const many = Array.from({ length: MODES + 3 }, (_, i) => ({ freq: 110 * (i + 1), level: 1 / (i + 1) }));
  modesFromPeaks(many, modes);
  const amps = Array.from({ length: MODES }, (_, i) => modes[i * MODE_SIZE + 2]);
  assert.ok(Math.abs(amps.reduce((s, v) => s + v, 0) - 1) < 1e-6, "amplitudes sum to 1");
  assert.ok(amps.every((v, i) => i === 0 || v <= amps[i - 1]), "louder partials shake the plate harder");
  for (let x = -1; x <= 1; x += 0.1) for (let y = -1; y <= 1; y += 0.1) assert.ok(Math.abs(field(modes, x, y)) <= 2 + 1e-6);
  assert.equal(field(new Float32Array(MODES * MODE_SIZE), 0.3, 0.3), 0);
});

test("counting an action never throws: with no tracker, with one that fails, and it reaches one that works", async () => {
  const page = globalThis as unknown as { window: unknown; document: unknown; umami?: unknown };
  page.window = globalThis;
  page.document = { readyState: "complete" };
  const { track } = await import("../src/track.ts");
  track("song-recorded");
  page.umami = {
    track() {
      throw new Error("blocked");
    },
  };
  track("song-recorded");
  const seen: unknown[] = [];
  page.umami = { track: (...args: unknown[]) => seen.push(args) };
  track("download-wav", { file: "wav" });
  assert.deepEqual(seen, [["download-wav", { file: "wav" }]]);
  delete page.umami;
});

// The picture's numbers are written into one block by hand, and declared once
// for each kind of shader: all three have to agree on where everything is
test("the plate's numbers sit where both kinds of shader look for them", () => {
  // floats taken, and the multiple of floats a field starts on
  const SHAPE: Record<string, [number, number]> = { f32: [1, 1], float: [1, 1], vec2f: [2, 2], vec2: [2, 2], vec3f: [3, 4], vec3: [3, 4], vec4f: [4, 4], vec4: [4, 4], mat4x4f: [16, 4], mat4: [16, 4] };
  const layout = (fields: [string, string, number][]): { at: Record<string, number>; floats: number } => {
    const at: Record<string, number> = {};
    let next = 0;
    for (const [name, type, count] of fields) {
      const [size, align] = count > 1 ? [4 * count, 4] : SHAPE[type];
      next = Math.ceil(next / align) * align;
      at[name] = next;
      next += size;
    }
    return { at, floats: Math.ceil(next / 4) * 4 };
  };
  const body = (source: string, opens: RegExp): string => source.match(opens)![1].replace(/\/\/.*$/gm, "");
  const wgsl = [...body(wgslSimHead, /struct Globals \{([^}]*)\}/).matchAll(/(\w+): (?:array<(\w+), (\d+)>|(\w+)),/g)].map((m): [string, string, number] => [m[1], m[2] ?? m[4], Number(m[3] ?? 1)]);
  const glsl = [...body(glslSimHead, /uniform Globals \{([^}]*)\}/).matchAll(/(\w+) (\w+)(?:\[(\d+)\])?;/g)].map((m): [string, string, number] => [m[2], m[1], Number(m[3] ?? 1)]);
  assert.equal(wgsl.length, Object.keys(AT).length);
  assert.deepEqual(layout(wgsl), { at: { ...AT }, floats: GLOBALS_FLOATS });
  assert.deepEqual(layout(glsl), { at: { ...AT }, floats: GLOBALS_FLOATS });
});

test("the same seed scatters the same sand, all of it on the plate", () => {
  const seeded = (): (() => number) => {
    let s = 1;
    return () => (s = (s * 16807) % 2147483647) / 2147483647;
  };
  const sand = scatter(1000, seeded());
  assert.equal(sand.length, 1000 * GRAIN_FLOATS);
  assert.deepEqual(sand, scatter(1000, seeded()));
  for (let i = 0; i < sand.length; i += GRAIN_FLOATS) assert.ok(Math.abs(sand[i]) <= 1 && Math.abs(sand[i + 1]) <= 1 && sand[i + 6] === 0);
});
