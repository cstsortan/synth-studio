// Every bundled instrument, compiled by the real Faust compiler (libfaust in
// WebAssembly, as in the page) and played offline: it must compile with its
// effect, sound, stay finite, play in tune and fall quiet when released. The
// drums of the kit must also be the drums the list says they are.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
// The package's bare name resolves to a script for browsers; Node wants the module
import { FaustCompiler, FaustPolyDspGenerator, LibFaust, instantiateFaustModule } from "@grame/faustwasm/dist/esm/index.js";
import FaustModule from "@grame/faustwasm/libfaust-wasm/libfaust-wasm.mjs";
import { detectPitch, midiToHz, noteName, rms } from "../src/analysis.ts";
import { parseError } from "../src/audio/faust-errors.ts";
import { controlsFromUI } from "../src/controls-model.ts";
import { bundledControls, controlsFile } from "../scripts/controls.ts";

const lib = new URL("../node_modules/@grame/faustwasm/libfaust-wasm/", import.meta.url);
const dir = new URL("../src/instruments/", import.meta.url);
const module = await instantiateFaustModule(FaustModule, {
  wasm: fs.readFileSync(new URL("libfaust-wasm.wasm", lib)),
  data: fs.readFileSync(new URL("libfaust-wasm.data", lib)),
});
const compiler = new FaustCompiler(new LibFaust(module));

const SR = 48000;
const db = (x: Float32Array, from: number, to: number): number => 20 * Math.log10(rms(x, Math.round(from * SR), Math.round(to * SR)) + 1e-9);
/** The loudest 20 ms of the first fifth of a second, in dB: how loud a hit is, however short */
const hitDb = (x: Float32Array): number => Math.max(...Array.from({ length: 10 }, (_, i) => db(x, i * 0.02, (i + 1) * 0.02)));

const list: { id: string; drums?: Record<string, string> }[] = JSON.parse(fs.readFileSync(new URL("list.json", dir), "utf8"));
const kit = list.find((i) => i.id === "kit")!.drums!;

/** Not pitched: the test for being in tune is skipped */
const DRUMS = new Set(["thud", "kit"]);
/** FM with a ratio of 3.5 repeats every two periods of the carrier, so it reads an octave low */
const OCTAVE_FREE = new Set(["halo"]);
/** The notes each one is tried at, where the usual three do not suit it */
const NOTES: Record<string, number[]> = { thud: [36, 60], kit: Object.keys(kit).map(Number), bass: [36, 43, 48] };

const names = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith(".dsp"))
  .map((f) => f.slice(0, -4));
assert.deepEqual(names.toSorted(), list.map((i) => i.id).toSorted(), "every instrument in list.json has its source, and every source is in the list");

for (const name of names) {
  test(`${name} compiles and plays`, async () => {
    const code = fs.readFileSync(new URL(`${name}.dsp`, dir), "utf8");
    const generator = new FaustPolyDspGenerator();
    await generator.compile(compiler, name, code, "-ftz 2");
    assert.ok(generator.voiceFactory, "the voice compiled");
    assert.ok(generator.effectFactory, "and so did its effect");

    const voice = JSON.parse(generator.voiceFactory.json);
    const effect = JSON.parse(generator.effectFactory.json);
    const controls = [...controlsFromUI(voice.ui, voice.name), ...controlsFromUI(effect.ui, voice.name)].flatMap((s) => s.controls);
    assert.ok(controls.length >= 5, "it has controls to play with");
    assert.ok(!controls.some((c) => /\/(freq|gain|gate)$/.test(c.address)), "but pitch, loudness and note on are played, not shown");
    for (const path of ["freq", "gain", "gate"]) assert.ok(code.includes(`("${path}"`), `it declares ${path}, so the keyboard can play it`);

    // The licences of every library function it uses: none may be GPL, which
    // would reach the compiled instrument (LGPL and the STK licence do not)
    for (const entry of [...voice.meta, ...effect.meta]) {
      for (const [key, value] of Object.entries(entry)) {
        if (/licen[sc]e/i.test(key)) assert.ok(!/(^|[^L])GPL/i.test(String(value)), `${key}: ${value}`);
      }
    }

    for (const midi of NOTES[name] ?? [48, 60, 79]) {
      const player = await generator.createOfflineProcessor(SR, 128, 8);
      assert.ok(player, "it starts");
      player.keyOn(0, midi, 100);
      const held = player.render([], SR * 1.2);
      player.keyOff(0, midi, 0);
      const after = player.render([], SR * 2);
      const where = `${name} at ${noteName(midi)}`;

      for (const channel of [...held, ...after]) {
        let peak = 0;
        for (const v of channel) {
          assert.ok(Number.isFinite(v), `${where}: every sample is a number`);
          peak = Math.max(peak, Math.abs(v));
        }
        assert.ok(peak < 0.9, `${where}: one note leaves room for a chord (peak ${peak.toFixed(2)})`);
      }
      assert.equal(held.length, 2, `${where}: stereo`);
      // A hat is over in a twentieth of a second, so a drum is judged by its hit
      const loudest = DRUMS.has(name) ? hitDb(held[0]) : Math.max(db(held[0], 0, 0.2), db(held[0], 0.5, 0.7));
      assert.ok(loudest > (DRUMS.has(name) ? -34 : -32), `${where}: it can be heard (${loudest.toFixed(1)} dB)`);
      assert.ok(db(after[0], 1.6, 2) < loudest - 12, `${where}: it falls quiet when the key is released`);

      if (DRUMS.has(name)) continue;
      const want = midiToHz(midi);
      const got = detectPitch(held[0].subarray(SR * 0.6, SR * 0.6 + 4096), SR, 30, 5000);
      assert.ok(got > 0, `${where}: it has a pitch`);
      let cents = 1200 * Math.log2(got / want);
      if (OCTAVE_FREE.has(name)) cents -= 1200 * Math.round(cents / 1200);
      assert.ok(Math.abs(cents) < 12, `${where}: in tune (${cents.toFixed(1)} cents off)`);
    }
  });
}

test("the drums of the kit are the drums the list says", async () => {
  const generator = new FaustPolyDspGenerator();
  await generator.compile(compiler, "kit", fs.readFileSync(new URL("kit.dsp", dir), "utf8"), "-ftz 2");

  // Each drum, from a note a twentieth of a second long: brightness is the
  // root-mean-square frequency of what follows the stick (the centroid of
  // the spectrum, with more weight on the top, and no transform needed);
  // ring is how long it takes to fall 30 dB below its loudest. The note and
  // what follows are whole blocks of 128: a render that ends inside a block
  // loses the rest of it, which would put a click where the key comes up.
  const drums: Record<string, { bright: number; ring: number }> = {};
  for (const [key, drum] of Object.entries(kit)) {
    const player = await generator.createOfflineProcessor(SR, 128, 8);
    player!.keyOn(0, Number(key), 100);
    const down = player!.render([], 128 * 18);
    player!.keyOff(0, Number(key), 0);
    const up = player!.render([], SR * 3.2 - 128 * 18);
    const x = Float32Array.from([...down[0], ...up[0]], (left, i) => 0.5 * (left + (i < down[1].length ? down[1][i] : up[1][i - down[1].length])));
    assert.ok(hitDb(x) > -34, `the ${drum} can be heard (${hitDb(x).toFixed(1)} dB)`);

    let moved = 0;
    let power = 0;
    for (let i = Math.round(SR * 0.03); i < SR * 0.15; i++) {
      moved += (x[i] - x[i - 1]) ** 2;
      power += x[i] ** 2;
    }
    const levels = Array.from({ length: 320 }, (_, i) => db(x, i * 0.01, (i + 1) * 0.01));
    const top = Math.max(...levels);
    drums[drum] = { bright: (SR / Math.PI) * Math.asin(Math.min(1, 0.5 * Math.sqrt(moved / power))), ring: (levels.findLastIndex((level) => level > top - 30) + 1) * 0.01 };
  }

  const order = ["kick", "low tom", "mid tom", "high tom", "snare", "closed hat"];
  for (let i = 1; i < order.length; i++) {
    const [low, high] = [order[i - 1], order[i]];
    assert.ok(drums[low].bright < drums[high].bright, `the ${low} (${drums[low].bright.toFixed(0)} Hz) is darker than the ${high} (${drums[high].bright.toFixed(0)} Hz)`);
  }
  assert.ok(drums.kick.bright < 100, `the kick is a low thump (${drums.kick.bright.toFixed(0)} Hz)`);
  assert.ok(drums["closed hat"].bright > 5000, `the hat is all top (${drums["closed hat"].bright.toFixed(0)} Hz)`);
  assert.ok(drums.kick.ring > 0.15, `a drum rings by itself after the shortest note (the kick for ${drums.kick.ring.toFixed(2)} s)`);
  assert.ok(drums["closed hat"].ring < 0.5 * drums["open hat"].ring, `the closed hat (${drums["closed hat"].ring.toFixed(2)} s) is much shorter than the open one (${drums["open hat"].ring.toFixed(2)} s)`);
  for (const [drum, { ring }] of Object.entries(drums)) assert.ok(ring <= drums.crash.ring, `nothing rings longer than the crash: the ${drum} for ${ring.toFixed(2)} s, the crash for ${drums.crash.ring.toFixed(2)} s`);
  const kinds = new Set(Object.values(drums).map(({ bright, ring }) => `${bright.toFixed(0)} Hz for ${ring.toFixed(2)} s`));
  assert.equal(kinds.size, Object.keys(kit).length, "no two drums are the same sound");
});

test("controls.json is what the compiler says the controls are", async () => {
  assert.deepEqual(await bundledControls(compiler), JSON.parse(fs.readFileSync(controlsFile, "utf8")), "run `npm run controls` after changing an instrument");
});

test("a mistake is reported with its line, and the compiler carries on", async (test) => {
  const code = 'import("stdfaust.lib");\nfreq = hslider("freq", 440, 20, 8000, 0.01);\nprocess = os.sawtoof(freq);\n';
  // libfaust also prints each failure, and that the second program has no effect
  const write = process.stderr.write;
  process.stderr.write = () => true;
  test.after(() => {
    process.stderr.write = write;
  });
  const failure = await new FaustPolyDspGenerator().compile(compiler, "Broken", code, "-ftz 2").then(
    () => null,
    (err: Error) => err,
  );
  assert.ok(failure, "a broken program does not compile");
  const error = parseError(failure.message, 0);
  assert.equal(error.line, 3);
  assert.match(error.message, /sawtoof/);

  const good = new FaustPolyDspGenerator();
  await good.compile(compiler, "Fixed", code.replace("sawtoof", "sawtooth"), "-ftz 2");
  assert.ok(good.voiceFactory, "the next program still compiles");
});
