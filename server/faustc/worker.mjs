// The Faust compiler, for the server. It is the same libfaust (built to
// WebAssembly) that the studio runs in the browser, so an instrument the
// server accepts is one the page can play, and the errors are the same.
//
// One long-lived process, driven by the Go server over stdin and stdout, one
// JSON object per line:
//
//   in:  {"id": 7, "source": "declare name ..."}
//   out: {"id": 7, "ok": true, "name": "Rain", "controls": [...], "peak": 0.21, "warnings": []}
//        {"id": 7, "ok": false, "error": "undefined symbol : foo", "line": 12}
//
// The source is compiled inside WebAssembly: it cannot reach files or the
// network of this machine. The Go side has already refused sources that
// import anything but stdfaust.lib.
//
// Plain JavaScript on purpose: it has to run on Node 22 as it is.

import fs from "node:fs";
import readline from "node:readline";

// stdout carries the protocol and nothing else. libfaust and its loader
// print to the console; all of that is dropped.
const send = process.stdout.write.bind(process.stdout);
const reply = (message) => send(JSON.stringify(message) + "\n");
process.stdout.write = () => true;
for (const method of ["log", "info", "debug", "warn", "error", "trace"]) console[method] = () => {};

const ARGS = "-ftz 2"; // as the page compiles: flush denormals
const NAME = "instrument"; // the display name comes from `declare name`
const SR = 48000;
const VOICES = 4;
const CONTROL_KEY = /^[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*$/;

let compiler, FaustPolyDspGenerator;
try {
  // Loaded only now, after the console was silenced
  const faust = await import("@grame/faustwasm/dist/esm/index.js");
  const entry = import.meta.resolve("@grame/faustwasm/libfaust-wasm/libfaust-wasm.mjs");
  const { default: FaustModule } = await import(entry);
  const module = await faust.instantiateFaustModule(FaustModule, {
    wasm: fs.readFileSync(new URL("libfaust-wasm.wasm", entry)),
    data: fs.readFileSync(new URL("libfaust-wasm.data", entry)),
  });
  compiler = new faust.FaustCompiler(new faust.LibFaust(module));
  FaustPolyDspGenerator = faust.FaustPolyDspGenerator;
  reply({ ready: true, version: compiler.version() });
} catch (e) {
  reply({ ready: false, error: String(e?.message ?? e) });
  process.exit(1);
}

// "instrument:12 : ERROR : undefined symbol : foo" to its line and message.
// `lineOffset` is how many lines were put in front of the source. The same
// reading as src/audio/faust-errors.ts.
function parseError(raw, lineOffset) {
  const tidy = (s) => s.trim().replace(/\s*\n\s*/g, "\n");
  const text = String(raw).trim();
  const located = /^[^\n]*?:\s*(\d+)\s*:\s*ERROR\s*:\s*([\s\S]*)$/.exec(text);
  if (located) return { error: tidy(located[2]), line: Math.max(0, Number(located[1]) - lineOffset) };
  return { error: tidy(text.replace(/^ERROR\s*:\s*/, "")) || "The compiler stopped without saying why.", line: 0 };
}

// The controls a song can set, from the "ui" of a compiled instrument. The
// same logic as controlsOf in src/song/params.ts; a test holds the two to
// the same answer for every bundled instrument.
const PLAYED = /\/(freq|gain|gate|key|vel|velocity)$/;
const SET = new Set(["hslider", "vslider", "nentry", "checkbox", "button"]);

function leaves(ui) {
  const items = [];
  const walk = (list) => {
    for (const item of list) {
      if (item.items) walk(item.items);
      else if (item.address) items.push(item);
    }
  };
  walk(ui);
  return items;
}

function controlsOf(items) {
  // Faust leaves a control the program never uses out of the UI, so a drum or a texture may have no freq: any of the played three names the program
  const root = items.find((i) => /\/(freq|gate|gain)$/.test(i.address))?.address.split("/")[1] ?? "";
  return items
    .filter((i) => SET.has(i.type) && !PLAYED.test(i.address))
    .map((i) => {
      const address = i.address;
      const binary = i.type === "checkbox" || i.type === "button";
      const min = binary ? 0 : (i.min ?? 0);
      const max = binary ? 1 : (i.max ?? 1);
      return {
        key: root && address.startsWith(`/${root}/`) ? address.slice(root.length + 2) : address.slice(1),
        address,
        min,
        max,
        init: Math.min(max, Math.max(min, i.init ?? min)),
        step: binary ? 1 : (i.step ?? 0),
        unit: (i.meta ?? []).map((m) => m.unit).find((u) => u !== undefined) ?? "",
      };
    });
}

// Plays one note for a second, lets go, and listens for four more.
async function playNote(generator, midi) {
  const player = await generator.createOfflineProcessor(SR, 128, VOICES);
  player.keyOn(0, midi, 100);
  const held = player.render([], SR);
  player.keyOff(0, midi, 0);
  const after = player.render([], SR * 4);
  let peak = 0;
  let tail = 0;
  for (const channel of [...held, ...after]) {
    for (let i = 0; i < channel.length; i++) {
      const v = channel[i];
      if (!Number.isFinite(v)) return { bad: true };
      if (Math.abs(v) > peak) peak = Math.abs(v);
    }
  }
  // How loud the last quarter of a second still is
  for (const channel of after) {
    let sum = 0;
    const from = channel.length - SR / 4;
    for (let i = from; i < channel.length; i++) sum += channel[i] * channel[i];
    tail = Math.max(tail, Math.sqrt(sum / (SR / 4)));
  }
  return { bad: false, peak, tail };
}

async function check(source) {
  const generator = new FaustPolyDspGenerator();
  try {
    await generator.compile(compiler, NAME, source, ARGS);
  } catch (e) {
    return { ok: false, ...parseError(e?.message ?? e, 0) };
  }
  if (!generator.voiceFactory) return { ok: false, error: "The compiler returned no program.", line: 0 };

  // An `effect` that fails to compile is dropped without a word: ask why.
  if (!generator.effectFactory && /^\s*effect\s*=/m.test(source)) {
    try {
      await compiler.createPolyDSPFactory(NAME, `dsp_code = environment{\n${source}\n};\nprocess = dsp_code.effect;`, ARGS);
    } catch (e) {
      const { error, line } = parseError(e?.message ?? e, 1);
      return { ok: false, error: `effect: ${error}`, line };
    }
    return { ok: false, error: "effect: it compiles alone but not together with the voice: give it two inputs and two outputs, as in `effect = _, _ <: ... :> _, _;`", line: 0 };
  }

  const voice = JSON.parse(generator.voiceFactory.json);
  const items = [...leaves(voice.ui), ...(generator.effectFactory ? leaves(JSON.parse(generator.effectFactory.json).ui) : [])];
  // Faust leaves a control the program never uses out of the UI. A sound that
  // ignores freq is fine (rain, a drum); one that ignores gate can never be
  // stopped, and one that ignores gain plays every note equally loud.
  const uses = (name) => items.some((i) => i.address.endsWith(`/${name}`));
  if (!uses("gate")) return { ok: false, error: "process does not use gate, so a note could never start or stop it: multiply by an envelope driven by gate, such as en.adsre(a, d, s, r, gate)", line: 0 };
  if (voice.inputs > 0) return { ok: false, error: `process takes ${voice.inputs} inputs; a voice makes sound from nothing, so it must take none`, line: 0 };
  if (voice.outputs < 1 || voice.outputs > 2) return { ok: false, error: `process has ${voice.outputs} outputs; it must have one or two`, line: 0 };

  // Middle C first; an instrument that only speaks low or high (a drum, a bass) gets a second chance.
  let heard;
  for (const midi of [60, 36, 84]) {
    heard = await playNote(generator, midi);
    if (heard.bad) return { ok: false, error: "it puts out something that is not a number (a division by zero, or a filter or feedback loop that blows up): keep feedback below 1 and cutoffs between 20 Hz and 20 kHz", line: 0 };
    if (heard.peak >= 0.001) break;
  }
  const peak = Math.round(heard.peak * 1000) / 1000;
  if (heard.peak < 0.001) return { ok: false, error: "it is silent: a test note (middle C, held for a second) made no sound. Check that process uses freq, gain and gate, and that its level is not near zero", line: 0 };
  if (heard.peak > 1) return { ok: false, error: `it is too loud: one note peaks at ${peak}, above full scale. Scale process down so that a single note peaks near 0.2 to 0.3`, line: 0 };
  if (heard.tail > 0.002) return { ok: false, error: "it does not fall silent after the note ends: multiply by an envelope driven by gate, such as en.adsre(a, d, s, r, gate), and keep reverb tails under four seconds", line: 0 };

  const warnings = [];
  if (!uses("gain")) warnings.push("process does not use gain, so every note is equally loud whatever its velocity: multiply by gain");
  if (heard.peak > 0.6) warnings.push(`one note peaks at ${peak}; several at once will clip. Scale process down so that a single note peaks near 0.2 to 0.3`);
  return {
    ok: true,
    name: typeof voice.name === "string" && voice.name !== NAME ? voice.name : "",
    controls: controlsOf(items).filter((c) => c.key.length <= 64 && CONTROL_KEY.test(c.key)),
    peak,
    warnings,
  };
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let id = null;
  try {
    const request = JSON.parse(line);
    id = request.id;
    reply({ id, ...(await check(String(request.source))) });
  } catch (e) {
    reply({ id, ok: false, error: `The compiler failed: ${String(e?.message ?? e)}`, line: 0 });
  }
}
