// Synth studio: puts the pieces together. The song is in ./song, the sound in
// ./audio, the picture in ./viz, the page furniture in ./ui.

import "@fontsource-variable/anybody/wdth.css";
import "@fontsource/commit-mono/latin-400.css";
import "@fontsource/commit-mono/latin-600.css";
import "./style.css";

import starter from "../docs/examples/night-drive.json";
import { hzToMidi, noteName } from "./analysis.ts";
import { ServerError, loadSong } from "./api.ts";
import { track } from "./track.ts";
import { Engine } from "./audio/engine.ts";
import type { Voice } from "./audio/engine.ts";
import type { FaustError } from "./audio/faust-errors.ts";
import { Transport } from "./audio/transport.ts";
import { controlsFromUI } from "./controls-model.ts";
import { accentOf, bundled, instruments, phraseOf } from "./instruments/index.ts";
import template from "./ui/template.dsp?raw";
import { accentAt, tints } from "./song/accent.ts";
import type { Tint } from "./song/accent.ts";
import { fromFragment } from "./song/codec.ts";
import { LIMITS, blank, secondsOf, validate } from "./song/format.ts";
import type { Note, Song } from "./song/format.ts";
import * as ops from "./song/ops.ts";
import { Store } from "./song/store.ts";
import { partAt } from "./song/timeline.ts";
import { createAgent } from "./ui/agent.ts";
import { createArrangement } from "./ui/arrangement.ts";
import type { Selection } from "./ui/arrangement.ts";
import { createControlPanel } from "./ui/controls.ts";
import { createDownload } from "./ui/download.ts";
import { createEditor } from "./ui/editor.ts";
import { createKeyboard } from "./ui/keyboard.ts";
import { createShare } from "./ui/share.ts";
import { CanvasRenderer } from "./viz/canvas.ts";
import { Features, SPECTRUM_MAX_HZ, SPECTRUM_MIN_HZ } from "./viz/features.ts";
import { Leap } from "./viz/leap.ts";
import { hexToRgb } from "./viz/renderer.ts";
import type { Box, Renderer, View } from "./viz/renderer.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const app = $("app");
const query = new URLSearchParams(location.search);

const engine = new Engine();
const features = new Features();

// --- the song -------------------------------------------------------------------

const SAVED = "synth-studio:song";
function savedSong(): Song {
  try {
    const text = localStorage.getItem(SAVED);
    if (text) return validate(JSON.parse(text));
  } catch {
    // Nothing kept, or a song this version cannot read: start from the example
  }
  return validate(starter);
}

const store = new Store(savedSong());
const sel: Selection = { track: 0, section: store.song.form[0] };
let solo = new Set<number>();
/** A song opened from a link is played before it is changed: nothing is kept until Remix */
let mode: "studio" | "player" = "studio";

let saving = 0;
function save(): void {
  if (mode !== "studio") return;
  clearTimeout(saving);
  saving = window.setTimeout(() => {
    try {
      localStorage.setItem(SAVED, JSON.stringify(store.song));
    } catch {
      // No room, or no storage in this browser: the song lives until the page closes
    }
  }, 300);
}

const sourceOf = (song: Song, id: string): string | undefined => song.instruments?.[id] ?? bundled(id)?.source;
const nameOf = (song: Song, id: string): string => bundled(id)?.name ?? ops.declaredName(song.instruments?.[id] ?? "") ?? id;
/** The bundled instrument an edited copy was made from: glasswire-2 comes from glasswire */
const originOf = (id: string): string | null => {
  const base = /^(.*)-\d+$/.exec(id)?.[1];
  return base && bundled(base) ? base : null;
};
const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

// --- one voice for each track ------------------------------------------------------

const slot = (index: number): Voice => engine.voice(`t${index}`);
/** The source each slot was last asked to play */
const wanted: (string | undefined)[] = [];
/** What of the song each slot's knobs were last set from */
const knobs: string[] = [];
/** Why a track's instrument is not playing, when it is not */
const problems = new Map<number, FaustError>();
let loading = 0;
let settling: Promise<unknown> = Promise.resolve();

const audible = (song: Song, index: number): boolean => !song.tracks[index].mute && (solo.size === 0 || solo.has(index));

/** Put every knob of a track where the song has it. */
function setKnobs(index: number): void {
  const track = store.song.tracks[index];
  const voice = slot(index);
  if (!track || !voice.compiled) return;
  const stamp = voice.code + JSON.stringify(track.params ?? {});
  if (knobs[index] === stamp) return;
  knobs[index] = stamp;
  for (const control of voice.compiled.controls) voice.setControl(control.key, track.params?.[control.key] ?? control.init);
  // Whatever the song automates is put back on the player's next tick
  transport.touch();
}

/** Make the voices play what the song says: load what changed, set levels and knobs. */
function reconcile(song: Song): Promise<unknown> {
  for (let index = song.tracks.length; index < LIMITS.tracks; index++) {
    if (wanted[index] === undefined) continue;
    engine.drop(`t${index}`);
    wanted[index] = undefined;
    knobs[index] = "";
    problems.delete(index);
  }
  return Promise.all(
    song.tracks.map(async (track, index) => {
      const voice = slot(index);
      voice.mix(track.gain ?? 1, audible(song, index));
      const source = sourceOf(song, track.instrument);
      if (source === undefined) return;
      if (wanted[index] === source) return setKnobs(index);
      wanted[index] = source;
      loading++;
      const result = await voice.load(source);
      loading--;
      if (result.ok === null) return;
      if (result.ok) problems.delete(index);
      else problems.set(index, result.error);
      knobs[index] = "";
      setKnobs(index);
      if (index === sel.track) showStrip();
    }),
  );
}

// --- playing the song ----------------------------------------------------------------

const transport = new Transport(engine, store.song, (track) => (track < store.song.tracks.length ? slot(track) : undefined));
/** Plays an instrument's own short phrase on the selected track, to hear what it is */
const audition = new Transport(engine, store.song, () => slot(sel.track));

/** Lights the keys the selected track plays, as it plays them */
const lamp = (() => {
  const timers = new Set<number>();
  const lit: number[] = [];
  const later = (at: number, run: () => void): void => {
    const id = window.setTimeout(
      () => {
        timers.delete(id);
        run();
      },
      Math.max(0, (at - engine.ctx.currentTime) * 1000),
    );
    timers.add(id);
  };
  return {
    note(pitch: number, on: number, off: number): void {
      later(on, () => {
        keyboard.light(pitch, true);
        lit.push(pitch);
      });
      later(off, () => {
        const i = lit.indexOf(pitch);
        if (i < 0) return;
        lit.splice(i, 1);
        keyboard.light(pitch, false);
      });
    },
    clear(): void {
      for (const id of timers) clearTimeout(id);
      timers.clear();
      for (const pitch of lit.splice(0)) keyboard.light(pitch, false);
    },
  };
})();
transport.onNote = (track, pitch, on, off) => {
  if (track === sel.track) lamp.note(pitch, on, off);
};
audition.onNote = (_track, pitch, on, off) => lamp.note(pitch, on, off);

const playButton = $<HTMLButtonElement>("play");
/** The same button again, on the plate, where a phone has it on its first screen */
const stagePlay = $<HTMLButtonElement>("stage-play");
const recordButton = $<HTMLButtonElement>("record");
const hearButton = $<HTMLButtonElement>("hear");

function stopAll(): void {
  stopRecording();
  transport.stop();
  audition.stop();
  lamp.clear();
  showTransport();
}

async function play(section?: string): Promise<void> {
  await turnOn();
  await settling;
  stopRecording();
  audition.stop();
  lamp.clear();
  transport.click = false;
  transport.start(section === undefined ? {} : { section, loop: true });
  showTransport();
}

playButton.addEventListener("click", () => (transport.playing || audition.playing ? stopAll() : void play()));
stagePlay.addEventListener("click", () => playButton.click());
transport.onEnd = () => {
  lamp.clear();
  showTransport();
};

hearButton.addEventListener("click", async () => {
  if (audition.playing) return stopAll();
  stopAll();
  await turnOn();
  await settling;
  const id = store.song.tracks[sel.track].instrument;
  const phrase = phraseOf(id);
  audition.setSong({
    v: 1,
    title: "Phrase",
    bpm: phrase.bpm,
    sections: [{ name: "A", beats: phrase.beats }],
    form: ["A"],
    tracks: [{ name: "A", instrument: id, clips: { A: { notes: phrase.notes.map((note) => [...note] as Note) } } }],
  });
  audition.start({ loop: true });
  showTransport();
});

// --- recording -------------------------------------------------------------------------

let recording = false;
let takes = 0;
/** Every change of one take is one step of undo */
let take = "";
/** Notes kept in this take */
let kept = 0;
let recorded: Selection = { track: 0, section: "" };
let clickOn = false;
let snapOn = true;
/** Keys that went down during the take: when, as the player heard it, and how hard */
const down = new Map<number, { beat: number; velocity: number }>();
/** Knobs moved in this take, and the beat each was last written at */
const moved = new Map<string, number>();

async function startRecording(): Promise<void> {
  await turnOn();
  await settling;
  audition.stop();
  recording = true;
  take = `take:${++takes}`;
  kept = 0;
  recorded = { ...sel };
  down.clear();
  moved.clear();
  store.seal();
  transport.click = clickOn;
  if (transport.looping !== sel.section) transport.start({ section: sel.section, loop: true, countIn: 4 });
  render("record");
}

function stopRecording(): void {
  if (!recording) return;
  recording = false;
  if (kept > 0) track("song-recorded");
  transport.click = false;
  down.clear();
  store.seal();
  render("record");
}

recordButton.addEventListener("click", () => (recording ? stopRecording() : void startRecording()));
$("click").addEventListener("click", (e) => {
  clickOn = !clickOn;
  (e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(clickOn));
  if (recording) transport.click = clickOn;
});
$("snap").addEventListener("click", (e) => {
  snapOn = !snapOn;
  (e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(snapOn));
});

/** Where a beat of the player falls in the section that is going round */
function inLoop(beat: number): number {
  const length = transport.beats;
  return ((beat % length) + length) % length;
}

/** A key held during a take was let go: it is a note of the song now. */
function keep(pitch: number, from: { beat: number; velocity: number }, until: number): void {
  // Notes played to the count-in are warming up, not the take
  if (from.beat < -0.25) return;
  const at = ops.snapBeat(Math.max(0, from.beat), snapOn ? 0.25 : 0);
  const length = Math.max(snapOn ? 0.25 : 0.1, until - from.beat);
  store.commit(ops.addNote(store.song, recorded.track, recorded.section, [inLoop(at), pitch, length, from.velocity]), take);
  transport.alreadyHeard(recorded.track, pitch, at);
  kept++;
}

// --- playing by hand: the keys on screen, the letter keys, MIDI ---------------------------

/** Which voice each held key went to, so it is let go on the same one */
const heldOn = new Map<number, Voice>();

function handOn(pitch: number, velocity: number): void {
  void turnOn();
  const voice = slot(sel.track);
  heldOn.set(pitch, voice);
  voice.noteOn(pitch, velocity);
  if (recording && transport.looping === recorded.section) down.set(pitch, { beat: transport.heardBeat, velocity });
}

function handOff(pitch: number): void {
  heldOn.get(pitch)?.noteOff(pitch);
  heldOn.delete(pitch);
  const from = down.get(pitch);
  if (!from) return;
  down.delete(pitch);
  if (recording) keep(pitch, from, transport.heardBeat);
}

const keyboard = createKeyboard($("keyboard"), $("keys-hint"), handOn, handOff);
$("octave-down").addEventListener("click", () => keyboard.shift(-1));
$("octave-up").addEventListener("click", () => keyboard.shift(1));

$<HTMLInputElement>("volume").addEventListener("input", (e) => {
  engine.volume = Number((e.target as HTMLInputElement).value) ** 2;
});
engine.volume = 0.8 ** 2;

const midiButton = $<HTMLButtonElement>("midi");
// No Web MIDI (every iPhone): nothing to connect
midiButton.hidden = !navigator.requestMIDIAccess;
const midiHeld = new Set<number>();
function onMidi(e: MIDIMessageEvent): void {
  const data = e.data;
  if (!data || data.length < 2) return;
  const kind = data[0] & 0xf0;
  const pitch = data[1];
  if (kind === 0x90 && data[2] > 0) {
    handOn(pitch, data[2]);
    if (!midiHeld.has(pitch)) keyboard.light(pitch, true);
    midiHeld.add(pitch);
  } else if (kind === 0x80 || kind === 0x90) {
    handOff(pitch);
    if (midiHeld.delete(pitch)) keyboard.light(pitch, false);
  } else slot(sel.track).midi(data);
}

midiButton.addEventListener("click", async () => {
  if (!navigator.requestMIDIAccess) {
    midiButton.textContent = "No MIDI in this browser";
    midiButton.disabled = true;
    return;
  }
  try {
    const access = await navigator.requestMIDIAccess();
    const listen = (): void => {
      const names: string[] = [];
      for (const input of access.inputs.values()) {
        input.onmidimessage = onMidi;
        names.push(input.name ?? "MIDI input");
      }
      midiButton.textContent = names.length ? names.join(", ") : "No MIDI device found";
      midiButton.setAttribute("aria-pressed", String(names.length > 0));
    };
    listen();
    access.onstatechange = listen;
    void turnOn();
  } catch {
    midiButton.textContent = "MIDI was not allowed";
  }
});

// --- the selected track: its instrument, its knobs ------------------------------------------

const panel = createControlPanel($("controls"), (address, value) => {
  const voice = slot(sel.track);
  const control = voice.compiled?.controls.find((c) => c.address === address);
  voice.setParam(address, value);
  if (!control) return;
  if (recording && transport.looping === recorded.section && recorded.track === sel.track && transport.beat >= 0) {
    // A knob moved during a take is written into the song as it moves
    const last = moved.get(control.key);
    if (last !== undefined && Math.abs(transport.beat - last) < 0.125) return;
    moved.set(control.key, transport.beat);
    store.commit(ops.addPoint(store.song, sel.track, recorded.section, inLoop(transport.heardBeat), control.key, value, last === undefined), take);
  } else store.commit(ops.setParam(store.song, sel.track, control.key, value), `param:${sel.track}:${control.key}`);
});

const trackName = $<HTMLInputElement>("track-name");
const picker = $<HTMLSelectElement>("instrument");
const stripNote = $("strip-note");
let drums = false;

trackName.addEventListener("change", () => store.commit(ops.renameTrack(store.song, sel.track, trackName.value)));
trackName.addEventListener("keydown", (e) => {
  if (e.key === "Enter") trackName.blur();
});

picker.addEventListener("change", () => {
  const song = store.song;
  const track = song.tracks[sel.track];
  let next: Song;
  if (picker.value === "+new") {
    if (Object.keys(song.instruments ?? {}).length >= LIMITS.instruments && Object.values(song.tracks).filter((t) => t.instrument === track.instrument).length > 1) {
      picker.value = track.instrument;
      stripNote.textContent = `A song holds at most ${LIMITS.instruments} instruments of its own.`;
      return;
    }
    next = ops.newInstrument(song, sel.track, ops.freeInstrumentId(song, "my-sound"), template);
    openMaker(true);
  } else next = ops.setInstrument(song, sel.track, picker.value);
  // A track still called after its instrument follows it to the new one
  const now = next.tracks[sel.track];
  if (track.name === nameOf(song, track.instrument)) next = ops.renameTrack(next, sel.track, nameOf(next, now.instrument));
  audition.stop();
  store.commit(next);
});

function showStrip(why = ""): void {
  const song = store.song;
  const track = song.tracks[sel.track];
  const voice = slot(sel.track);
  if (document.activeElement !== trackName) trackName.value = track.name;
  trackDrop.disabled = song.tracks.length <= 1;

  const group = (label: string, options: HTMLOptionElement[]): HTMLOptGroupElement => {
    const node = document.createElement("optgroup");
    node.label = label;
    node.append(...options);
    return node;
  };
  const own = Object.keys(song.instruments ?? {});
  picker.replaceChildren(
    group(
      "Instruments",
      instruments.map((i) => new Option(`${i.name}, ${i.kind.toLowerCase()}`, i.id)),
    ),
    ...(own.length
      ? [
          group(
            "Made for this song",
            own.map((id) => new Option(nameOf(song, id), id)),
          ),
        ]
      : []),
    new Option("New instrument…", "+new"),
  );
  picker.value = track.instrument;

  // The letter keys go where the instrument is played: down at the drums for a kit
  const kit = bundled(track.instrument)?.drums !== undefined;
  if (kit !== drums) keyboard.aim(kit ? 36 : 48);
  drums = kit;

  const problem = problems.get(sel.track);
  const ready = voice.compiled !== null && voice.code === sourceOf(song, track.instrument);
  stripNote.dataset.state = problem ? "error" : "";
  stripNote.title = stripNote.textContent = problem ? `This instrument does not compile, so the track is silent. ${problem.line ? `Line ${problem.line}: ` : ""}${problem.message}` : ready ? (bundled(track.instrument)?.about ?? "Made for this song.") : "Getting the instrument ready";

  // Knobs are not rebuilt under the hand that is turning one
  if (!ready || why.startsWith("param:") || why.startsWith("take:")) return;
  const compiled = voice.compiled!;
  panel.show(
    controlsFromUI(compiled.ui, compiled.program),
    (address) => {
      const control = compiled.controls.find((c) => c.address === address);
      return control ? track.params?.[control.key] : undefined;
    },
    `${sel.track}|${track.instrument}|${JSON.stringify(track.params ?? {})}`,
  );
}

// --- how it is made: the Faust source of the selected track's instrument ---------------------

const maker = $("maker");
const makerOpen = $<HTMLButtonElement>("maker-open");
const status = $("status");
const say = (state: "busy" | "ok" | "error", text: string): void => {
  status.dataset.state = state;
  status.textContent = text;
};
/** The source the editor was last given, or last put into the song */
let shown = "";
let pending = 0;

const editor = createEditor(
  $("editor"),
  (text) => {
    clearTimeout(pending);
    pending = window.setTimeout(() => void edit(text), 350);
  },
  () => {
    clearTimeout(pending);
    void edit(editor.getText());
  },
);

/** The source was edited: if it compiles it becomes the track's instrument, kept in the song. */
async function edit(text: string): Promise<void> {
  const index = sel.track;
  if (text.length > LIMITS.source) return say("error", `An instrument can be at most ${LIMITS.source.toLocaleString("en")} characters of source. This is ${text.length.toLocaleString("en")}.`);
  say("busy", "Compiling");
  const result = await engine.compile(text);
  // Something newer was typed, or another track chosen, while this compiled
  if (editor.getText() !== text || sel.track !== index) return;
  if (!result.ok) {
    editor.markError(result.error.line);
    return say("error", `${result.error.line ? `Line ${result.error.line}: ` : ""}${result.error.message}\nStill playing the last version that compiled.`);
  }
  const { warning, ms } = result.compiled;
  editor.markError(warning?.line ?? 0);
  if (warning) say("error", `Compiled in ${Math.round(ms)} ms, without its effect.\nLine ${warning.line}: ${warning.message}`);
  else say("ok", `Compiled in ${Math.round(ms)} ms`);

  const song = store.song;
  const id = song.tracks[index].instrument;
  shown = text;
  if (!bundled(id)) return store.commit(ops.setSource(song, id, text), `source:${index}`);
  if (text === bundled(id)!.source) return;
  // An instrument that came with the studio is not changed: the song gets a copy of its own
  if (Object.keys(song.instruments ?? {}).length >= LIMITS.instruments) return say("error", `A song holds at most ${LIMITS.instruments} instruments of its own. This edit is heard, but not kept.`);
  store.commit(ops.setSource(song, ops.freeInstrumentId(song, id), text, index), `source:${index}`);
}

function syncEditor(force = false): void {
  if (maker.hidden) return;
  const track = store.song.tracks[sel.track];
  const source = sourceOf(store.song, track.instrument) ?? "";
  $("file").textContent = `${track.instrument}.dsp`;
  $("restore").hidden = originOf(track.instrument) === null;
  if (!force && source === shown) return;
  clearTimeout(pending);
  shown = source;
  editor.setText(source);
  const problem = problems.get(sel.track);
  editor.markError(problem?.line ?? 0);
  if (problem) say("error", `${problem.line ? `Line ${problem.line}: ` : ""}${problem.message}`);
  else say("ok", bundled(track.instrument) ? "Change anything: the track plays your version, and the song keeps it." : "Change anything: the sound follows as you type.");
}

function openMaker(open: boolean): void {
  maker.hidden = !open;
  app.dataset.maker = open ? "open" : "closed";
  makerOpen.setAttribute("aria-expanded", String(open));
  makerOpen.textContent = open ? "Hide how it is made" : "See how it is made";
  if (open) syncEditor(true);
}
makerOpen.addEventListener("click", () => openMaker(maker.hidden !== false));
$("maker-close").addEventListener("click", () => openMaker(false));
$("restore").addEventListener("click", () => {
  const origin = originOf(store.song.tracks[sel.track].instrument);
  if (origin) store.commit(ops.restoreInstrument(store.song, sel.track, origin));
});

// --- the arrangement, and the rest of the page that shows the song ---------------------------

function select(next: Selection): void {
  if (next.track === sel.track && next.section === sel.section) return;
  stopRecording();
  const other = next.track !== sel.track;
  sel.track = next.track;
  sel.section = next.section;
  if (other) {
    audition.stop();
    lamp.clear();
  }
  render();
}

function removeTrack(track: number): void {
  if (store.song.tracks.length <= 1) return;
  solo.clear();
  if (sel.track >= track && sel.track > 0) sel.track--;
  store.commit(ops.removeTrack(store.song, track));
}
// Where a finger is the pointer the rows have no ×: the selected track's own strip has the button
const trackDrop = $<HTMLButtonElement>("track-drop");
trackDrop.addEventListener("click", () => removeTrack(sel.track));

const arrangement = createArrangement($("grid"), $("form"), $<HTMLSelectElement>("form-add"), $("detail"), {
  select,
  change: (to, tag) => store.commit(to(store.song), tag),
  loop: (section) => {
    if (transport.looping === section) return stopAll();
    sel.section = section;
    render();
    void play(section);
  },
  solo: (track) => {
    if (!solo.delete(track)) solo.add(track);
    settling = reconcile(store.song);
    render();
  },
  addTrack: () => {
    const song = store.song;
    const used = new Set(song.tracks.map((t) => t.instrument));
    const next = instruments.find((i) => !used.has(i.id)) ?? instruments[0];
    sel.track = song.tracks.length;
    store.commit(ops.addTrack(song, next.id, next.name));
  },
  removeTrack,
  colour: accentOf,
});

const title = $<HTMLInputElement>("title");
const bpm = $<HTMLInputElement>("bpm");
title.addEventListener("change", () => store.commit(ops.setTitle(store.song, title.value)));
bpm.addEventListener("change", () => store.commit(ops.setBpm(store.song, Number(bpm.value))));
for (const field of [title, bpm]) {
  field.addEventListener("keydown", (e) => {
    if (e.key === "Enter") field.blur();
  });
}
$("undo").addEventListener("click", () => store.undo());
$("redo").addEventListener("click", () => store.redo());

/** The colour each track gives the picture while it sounds */
let colours: Tint[] = [];
/** The colour the picture rests at: the selected track's */
let resting = hexToRgb(accentOf(store.song.tracks[0].instrument));
/** The names of the sections as last shown, to follow a section that was renamed */
let sections: string[] = [];

function render(why = ""): void {
  const song = store.song;
  sel.track = Math.min(sel.track, song.tracks.length - 1);
  if (!song.sections.some((s) => s.name === sel.section)) sel.section = song.sections[Math.min(Math.max(0, sections.indexOf(sel.section)), song.sections.length - 1)].name;
  sections = song.sections.map((s) => s.name);
  solo = new Set([...solo].filter((i) => i < song.tracks.length));
  const track = song.tracks[sel.track];

  if (document.activeElement !== title) title.value = song.title;
  if (document.activeElement !== bpm) bpm.value = String(song.bpm);
  document.title = `${song.title} – Synth studio`;
  $("song-meta").textContent = [song.key, clock(secondsOf(song))].filter(Boolean).join(", ");
  $<HTMLButtonElement>("undo").disabled = !store.canUndo;
  $<HTMLButtonElement>("redo").disabled = !store.canRedo;
  $("shared-title").textContent = song.title;
  $("shared-meta").textContent = [song.key, `${song.bpm} bpm`, clock(secondsOf(song)), `${song.tracks.length} ${song.tracks.length === 1 ? "track" : "tracks"}`].filter(Boolean).join(", ");

  const accent = accentOf(track.instrument);
  document.documentElement.style.setProperty("--accent", accent);
  resting = hexToRgb(accent);
  colours = tints(song, accentOf).map((tint, index) => (audible(song, index) ? tint : { ...tint, weight: 0 }));

  arrangement.render(song, { ...sel, solo, recording });
  showStrip(why);
  syncEditor();
  showTransport();
  agent.relabel();
}

store.subscribe((song, why) => {
  transport.setSong(song);
  settling = reconcile(song);
  render(why);
  save();
});

/** Whether the song has anything in it yet */
const empty = (song: Song): boolean => song.tracks.every((t) => Object.values(t.clips).every((clip) => typeof clip === "string" || clip.notes.length === 0));

const share = createShare();
const agent = createAgent({
  song: () => (empty(store.song) ? null : store.song),
  accept: (song) => {
    const quiet = !transport.playing && !audition.playing;
    store.commit(song);
    // A song that was asked for is a song to hear
    if (quiet && on) void play();
  },
  ownAI: (address) => share.ownAI(address),
});
// Asking is a press of a key or a button: the moment a browser lets sound start
$("ask").addEventListener("submit", () => void turnOn());
$("ask-text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) void turnOn();
});

const download = createDownload(engine);
$("share").addEventListener("click", () => share.open(store.song));
$("download").addEventListener("click", () => {
  stopAll();
  download.open(store.song);
});
$("own-ai").addEventListener("click", () => agent.own());
// On a phone, Undo, Redo, New song, Download and Use your own AI are a menu: the last three close it
const more = $("more-menu");
more.addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("#new-song, #download, #own-ai") && more.matches(":popover-open")) more.hidePopover();
});
// Where the prompt box does not size itself to its text (field-sizing), it is sized here
const askText = $<HTMLTextAreaElement>("ask-text");
if (!CSS.supports("field-sizing", "content")) {
  const fit = (): void => {
    const empty = !askText.value;
    if (empty) askText.value = askText.placeholder;
    askText.style.height = "auto";
    askText.style.height = `${askText.scrollHeight + 2}px`;
    if (empty) askText.value = "";
  };
  askText.addEventListener("input", fit);
  $("ask").addEventListener("submit", () => setTimeout(fit));
  new MutationObserver(fit).observe(askText, { attributes: true, attributeFilter: ["placeholder"] });
  window.addEventListener("resize", fit);
  void document.fonts.ready.then(fit);
}
$("new-song").addEventListener("click", () => {
  stopAll();
  sel.track = 0;
  store.commit(blank());
  agent.reset();
});

// Space plays and stops; Z with Ctrl or Cmd takes a change back
window.addEventListener("keydown", (e) => {
  const target = e.target as HTMLElement | null;
  if (document.querySelector("dialog[open]") || target?.closest?.(".cm-editor, input, textarea, select")) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
    e.preventDefault();
    if (e.shiftKey) store.redo();
    else store.undo();
  } else if (e.key === " " && !target?.closest?.("button, a, [role=slider]")) {
    e.preventDefault();
    playButton.click();
  }
});

// --- where the music is ---------------------------------------------------------------------

const where = $("where");
const stageWhere = $("stage-where");
let said = "";
let headShown = false;

function showTransport(): void {
  const busy = transport.playing || audition.playing;
  for (const button of [playButton, stagePlay]) {
    button.setAttribute("aria-pressed", String(busy));
    button.textContent = busy ? "Stop" : "Play";
  }
  recordButton.setAttribute("aria-pressed", String(recording));
  recordButton.textContent = recording ? "Stop recording" : "Record";
  hearButton.setAttribute("aria-pressed", String(audition.playing));
  hearButton.textContent = audition.playing ? "Stop" : "Hear it";
  app.dataset.playing = String(transport.playing);
  if (!sharedPlay.disabled) sharedPlay.textContent = transport.playing ? "Stop" : "Play";
  showWhere();
}

/** Called for every picture: says where the music is, and moves the playhead. */
function showWhere(): void {
  const song = store.song;
  let text = "";
  if (transport.playing) {
    const beat = transport.beat;
    const position = transport.position;
    const part = transport.plan.parts[partAt(transport.plan, position)];
    const looping = transport.looping !== null;
    if (beat < 0) text = `Count in ${Math.ceil(-beat)}`;
    else if (recording) text = `Recording ${song.tracks[recorded.track]?.name ?? ""} in ${recorded.section}: play, and it stays`;
    else if (looping) text = `Going round ${part.section}`;
    else text = `${clock((position * 60) / song.bpm)} of ${clock(transport.plan.seconds)}`;
    arrangement.playhead(part.section, beat < 0 ? 0 : (position - part.start) / part.beats, looping ? -1 : partAt(transport.plan, position), looping);
    headShown = true;
  } else {
    const broken = [...problems.keys()].filter((i) => i < song.tracks.length);
    if (loading > 0) text = "Getting the instruments ready";
    else if (broken.length) text = `${song.tracks[broken[0]].name} does not compile, so it is silent`;
    else if (empty(song)) text = "Nothing here yet: ask for a song, or press Record and play";
    if (headShown) arrangement.playhead(null, 0, -1, false);
    headShown = false;
  }
  if (text !== said) where.textContent = stageWhere.textContent = said = text;
}

// --- turning the sound on -----------------------------------------------------------------

const startButton = $<HTMLButtonElement>("start-button");
const sharedPlay = $<HTMLButtonElement>("shared-play");

let on = false;
async function turnOn(): Promise<void> {
  if (on) return;
  on = true;
  // An iPhone with its ring switch on silent mutes a page, unless the page says that what it plays is music
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (session) session.type = "playback";
  await engine.resume();
  features.listen(engine.analyser);
  app.dataset.sound = "on";
}
startButton.addEventListener("click", () => void play());
sharedPlay.addEventListener("click", () => (transport.playing ? stopAll() : void play()));

/** Leave the song that was opened from a link as the song being worked on. */
function remix(): void {
  mode = "studio";
  app.dataset.mode = "studio";
  $("shared").hidden = true;
  // The link is done with: a reload brings back the remix, not the original
  history.replaceState(null, "", import.meta.env.BASE_URL);
  save();
  measure();
}
$("remix").addEventListener("click", remix);
$<HTMLAnchorElement>("shared-own").href = import.meta.env.BASE_URL;

/** A link to a song opens it to be played, with the studio one press away. */
/** The id of the stored song this address names, if it names one */
const linked = /^\/s\/([A-Za-z0-9]+)\/?$/.exec(location.pathname)?.[1] ?? query.get("s");
const opening = !!linked || location.hash.startsWith("#song=");

async function openLink(): Promise<void> {
  const id = linked;
  if (!opening) return;
  try {
    const stored = id ? await loadSong(id) : null;
    const song = validate(stored ? stored.song : await fromFragment(location.hash));
    // Which songs are opened is in the visit itself (/s/ID); what a self-contained link holds is never sent
    if (stored?.by === "mcp") track("mcp-song-opened");
    else track("shared-song-opened", { form: stored ? "short" : "self-contained" });
    mode = "player";
    app.dataset.mode = "player";
    $("shared").hidden = false;
    measure();
    sel.track = 0;
    store.commit(song);
  } catch (err) {
    $("start-lead").textContent = `${err instanceof ServerError && err.code === "offline" ? err.message : "This link does not hold a song that can be played."} Here is the studio instead.`;
    history.replaceState(null, "", import.meta.env.BASE_URL);
  }
}

// --- the picture ----------------------------------------------------------------

const view: View = { accent: resting, yaw: 0.6, pitch: 0.42, scope: { x: 0, y: 0, w: 1, h: 1 }, spectrum: { x: 0, y: 0, w: 1, h: 1 }, floor: 150 };
let canvas = $<HTMLCanvasElement>("view");
let renderer: Renderer | null = null;
let faust = "";

function note(): void {
  if (!renderer) return;
  $("engine-note").textContent = `${renderer.name}, ${renderer.grains.toLocaleString("en")} grains of sand${faust ? `\nFaust ${faust} in WebAssembly` : ""}`;
}

/** Each kind of picture draws on a canvas of its own: one canvas cannot change the kind of context it gives. */
function fresh(): HTMLCanvasElement {
  const plain = canvas.cloneNode() as HTMLCanvasElement;
  canvas.replaceWith(plain);
  canvas = plain;
  wireDrag(plain);
  return plain;
}

/** ?grains= says how many; otherwise as many as suits the picture */
const grainsOr = (usual: number): number => Math.max(1000, Math.min(2_000_000, Number(query.get("grains")) || usual));

/** Without WebGPU, or once it is lost: the same sand on WebGL2, and fewer grains of it. */
async function fallBack(): Promise<void> {
  renderer = null;
  const gl = query.get("renderer") === "canvas" ? null : await Leap.create(fresh(), { grains: grainsOr(150_000), webgpu: false, onLost: lastResort });
  if (!gl) return lastResort();
  renderer = gl;
  note();
}

/** With neither: a flat plate on a 2D canvas. */
function lastResort(): void {
  renderer = new CanvasRenderer(fresh());
  note();
}

async function startRenderer(): Promise<void> {
  const plain = ["webgl", "canvas"].includes(query.get("renderer") ?? "");
  // A phone moves fewer grains, and shows as many: its plate is small
  const gpu = plain ? null : await Leap.create(canvas, { grains: grainsOr(matchMedia("(pointer: coarse)").matches ? 300_000 : 400_000), webgpu: true, onLost: () => void fallBack() });
  if (!gpu) return fallBack();
  renderer = gpu;
  wireDrag(canvas);
  note();
}

// Where the waveform and the spectrum are drawn: over the empty boxes laid out in the page
const stage = $("stage");
function measure(): void {
  const origin = stage.getBoundingClientRect();
  const box = (id: string): Box => {
    const r = document.querySelector(`#${id} .plot`)!.getBoundingClientRect();
    return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
  };
  view.scope = box("scope");
  view.spectrum = box("spectrum");
  // A song opened from a link keeps its name and its buttons under the plate while it plays
  const bench = $("scope").getBoundingClientRect();
  // A phone has no waveform or spectrum under the plate: Play is there instead
  view.floor = bench.height ? origin.bottom - bench.top + (mode === "player" ? 164 : 16) : mode === "player" ? 200 : 56;
  // Seen from low, where the sand can be seen leaving the plate; from higher where the room for it is upright
  // and a low plate would be a sliver. Once the plate has been turned by hand, it stays as it was left
  if (!turned) view.pitch = 0.42 + 0.24 * Math.min(1, Math.max(0, ((origin.height - view.floor) / origin.width - 0.6) / 0.4));
}
new ResizeObserver(measure).observe(stage);

// Drag the plate to look at it from elsewhere
let dragging = false;
let turned = false;
function wireDrag(target: HTMLCanvasElement): void {
  let x = 0;
  let y = 0;
  target.addEventListener("pointerdown", (e) => {
    target.setPointerCapture(e.pointerId);
    dragging = turned = true;
    x = e.clientX;
    y = e.clientY;
  });
  target.addEventListener("pointermove", (e) => {
    if (!target.hasPointerCapture(e.pointerId)) return;
    view.yaw -= (e.clientX - x) * 0.006;
    view.pitch = Math.min(1.5, Math.max(0.3, view.pitch + (e.clientY - y) * 0.005));
    x = e.clientX;
    y = e.clientY;
  });
  const drop = (): void => {
    dragging = false;
  };
  target.addEventListener("pointerup", drop);
  target.addEventListener("pointercancel", drop);
}

const ticks = $("ticks");
for (const [hz, label] of [[100, "100 Hz"], [1000, "1 kHz"], [10000, "10 kHz"]] as const) {
  const tick = document.createElement("span");
  tick.textContent = label;
  tick.style.left = `${(Math.log(hz / SPECTRUM_MIN_HZ) / Math.log(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ)) * 100}%`;
  ticks.append(tick);
}

const still = matchMedia("(prefers-reduced-motion: reduce)");
const read = { pitch: $("read-pitch"), level: $("read-level"), bright: $("read-bright"), voices: $("read-voices"), scope: $("scope-note") };
let frames = 0;

function draw(): void {
  requestAnimationFrame(draw);
  if (document.hidden) return;
  if (transport.playing || loading > 0) showWhere();
  if (!renderer) return;
  const frame = features.update();
  if (!dragging && !still.matches) view.yaw += frame.dt * 0.045;
  // The sand takes the colour of what is sounding: the song's instruments as they play, or the track under the hands
  if (transport.playing && transport.beat > 0) view.accent = accentAt(transport.plan, colours, transport.position, view.accent, frame.dt);
  else {
    const k = 1 - Math.exp(-frame.dt / 0.16);
    view.accent = [view.accent[0] + (resting[0] - view.accent[0]) * k, view.accent[1] + (resting[1] - view.accent[1]) * k, view.accent[2] + (resting[2] - view.accent[2]) * k];
  }
  renderer.draw(frame, view);

  // The numbers change ten times a second: often enough to follow, slow enough to read
  if (++frames % 6 || !on) return;
  if (frame.pitch) {
    const midi = hzToMidi(frame.pitch);
    const cents = Math.round((midi - Math.round(midi)) * 100);
    read.pitch.textContent = `${noteName(midi)} ${cents < 0 ? "−" : "+"}${Math.abs(cents)}¢`;
  } else read.pitch.textContent = "–";
  const sounding = frame.db > -70;
  read.level.textContent = sounding ? `${Math.round(frame.db)} dB` : "silent";
  read.bright.textContent = sounding && frame.centroid ? (frame.centroid >= 1000 ? `${(frame.centroid / 1000).toFixed(1)} kHz` : `${Math.round(frame.centroid)} Hz`) : "–";
  read.voices.textContent = String(engine.sounding);
  read.scope.textContent = sounding ? `${(frame.waveSpan * 1000).toFixed(1)} ms` : "";
}

// --- go -------------------------------------------------------------------------

$("spectrum-note").textContent = "30 Hz to 16 kHz";
measure();
void startRenderer().then(draw);
render();
settling = reconcile(store.song);

// The first script in index.html watches the start: each step is named as it begins, and one that takes
// too long or fails is said on the page with a Try again, so the page never waits without a word
const boot = (window as unknown as { boot: { at(step: string, seconds: number): void; fail(why: string): void; done(): void } }).boot;
if (opening) boot.at("the song this link holds", 20);
void openLink().then(async () => {
  try {
    boot.at("the Faust compiler", 30);
    faust = await engine.ready;
    note();
    boot.at("the song's instruments", 30);
    await settling;
    boot.done();
    for (const button of [startButton, sharedPlay]) button.disabled = false;
    startButton.textContent = "Play this song";
    sharedPlay.textContent = "Play";
    showTransport();
  } catch (err) {
    say("error", `The Faust compiler did not load: ${(err as Error).message}`);
    boot.fail(`The Faust compiler did not load: ${(err as Error).message}`);
  }
});

// For poking at from the browser console
Object.assign(window, { studio: { engine, features, view, store, transport, editor } });
