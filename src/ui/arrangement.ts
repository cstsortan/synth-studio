// The song on the page: the order its sections are played in, and a grid of
// tracks against sections where each cell is what one track plays in one
// section. It draws the song it is given and reports what was asked of it.

import { LIMITS, clipBeats, clipOf } from "../song/format.ts";
import type { Clip, Song } from "../song/format.ts";
import * as ops from "../song/ops.ts";

const SVG = "http://www.w3.org/2000/svg";
/** Width of a section's column: pixels per beat, and the least a column may be */
const BEAT = 7;
const NARROWEST = 84;

export interface Selection {
  track: number;
  section: string;
}

export interface ArrangementState extends Selection {
  /** Tracks soloed: when there are any, only they are heard */
  solo: ReadonlySet<number>;
  recording: boolean;
}

export interface ArrangementHooks {
  select(selection: Selection): void;
  /** Change the song. Changes with the same tag are one step of undo. */
  change(to: (song: Song) => Song, tag?: string): void;
  /** Go round a section, or stop if it is the one going round */
  loop(section: string): void;
  solo(track: number): void;
  addTrack(): void;
  removeTrack(track: number): void;
  /** The colour of a track's instrument */
  colour(instrument: string): string;
}

export interface Arrangement {
  render(song: Song, state: ArrangementState): void;
  /**
   * Where the music is. `section` is the one sounding (null when stopped),
   * `fraction` how far through it, `step` which entry of the order is
   * playing when the song is played through (-1 when a section goes round).
   */
  playhead(section: string | null, fraction: number, step: number, looping: boolean): void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const button = (className: string, text: string, label = ""): HTMLButtonElement => {
  const node = el("button", className, text);
  node.type = "button";
  if (label) {
    node.setAttribute("aria-label", label);
    node.title = label;
  }
  return node;
};

const bars = (beats: number): string => (beats % 4 === 0 ? `${beats / 4} ${beats === 4 ? "bar" : "bars"}` : `${beats} beats`);

/** A clip as a small picture: each note a dash, placed by when it starts and how high it is */
function picture(clip: Clip, sectionBeats: number): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", `0 0 ${sectionBeats} 24`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  if (!clip.notes.length) return svg;
  let low = 127;
  let high = 0;
  for (const [, pitch] of clip.notes) {
    low = Math.min(low, pitch);
    high = Math.max(high, pitch);
  }
  const span = Math.max(6, high - low);
  const period = clipBeats(clip, sectionBeats);
  let drawn = 0;
  for (let lap = 0; lap * period < sectionBeats && drawn < 600; lap++) {
    for (const [start, pitch, length] of clip.notes) {
      const x = lap * period + start;
      if (x >= sectionBeats) continue;
      const rect = document.createElementNS(SVG, "rect");
      rect.setAttribute("x", String(x));
      rect.setAttribute("y", String(20 - ((pitch - low) / span) * 18));
      rect.setAttribute("width", String(Math.max(0.14, Math.min(length, sectionBeats - x) - 0.06)));
      rect.setAttribute("height", "2.4");
      svg.append(rect);
      drawn++;
    }
  }
  return svg;
}

export function createArrangement(grid: HTMLElement, form: HTMLElement, formAdd: HTMLSelectElement, detail: HTMLElement, hooks: ArrangementHooks): Arrangement {
  let shown: Song | null = null;
  let state: ArrangementState = { track: 0, section: "", solo: new Set(), recording: false };
  let heads = new Map<string, HTMLElement>();
  let chips: HTMLElement[] = [];

  formAdd.addEventListener("change", () => {
    const name = formAdd.value;
    formAdd.selectedIndex = 0;
    if (name) hooks.change((song) => ops.setForm(song, [...song.form, name]));
  });

  // A name typed over: kept when the field is left or Enter is pressed, dropped on Escape
  function renaming(input: HTMLInputElement, from: string, keep: (to: string) => void): void {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
      else if (e.key === "Escape") {
        input.value = from;
        input.blur();
      }
      e.stopPropagation();
    });
    input.addEventListener("change", () => keep(input.value));
  }

  function drawForm(song: Song): void {
    chips = song.form.map((name, i) => {
      const item = el("li", "chip");
      item.dataset.section = name;
      const pick = button("chip-name", name);
      pick.addEventListener("click", () => hooks.select({ track: state.track, section: name }));
      item.append(pick);
      if (song.form.length > 1) {
        const drop = button("chip-drop", "×", `Take ${name} out of the order here`);
        drop.addEventListener("click", () => hooks.change((s) => ops.setForm(s, s.form.filter((_, at) => at !== i))));
        item.append(drop);
      }
      return item;
    });
    form.replaceChildren(...chips);
    formAdd.replaceChildren(new Option("Add to the end", "", true, true), ...song.sections.map((s) => new Option(s.name, s.name)));
    formAdd.options[0].disabled = true;
    formAdd.disabled = song.form.length >= LIMITS.form;
  }

  function drawGrid(song: Song): void {
    grid.style.gridTemplateColumns = `var(--track-head) ${song.sections.map((s) => `minmax(${Math.max(NARROWEST, s.beats * BEAT)}px, ${s.beats}fr)`).join(" ")} 44px`;
    grid.style.setProperty("--rows", String(song.tracks.length));
    const nodes: HTMLElement[] = [];
    heads = new Map();

    nodes.push(el("div", "corner", `${song.tracks.length} ${song.tracks.length === 1 ? "track" : "tracks"}`));
    for (const section of song.sections) {
      const head = el("div", "section-head");
      head.dataset.section = section.name;
      head.setAttribute("role", "columnheader");
      head.setAttribute("aria-selected", String(section.name === state.section));
      const pick = button("section-pick", "");
      pick.append(el("strong", "", section.name), el("span", "", bars(section.beats)));
      pick.addEventListener("click", () => hooks.select({ track: state.track, section: section.name }));
      const go = button("section-loop", "", `Go round ${section.name}`);
      go.addEventListener("click", () => hooks.loop(section.name));
      head.append(pick, go, el("i", "playhead"));
      heads.set(section.name, head);
      nodes.push(head);
    }
    const more = button("add-section", "+", "Add a section");
    more.disabled = song.sections.length >= LIMITS.sections;
    more.addEventListener("click", () => hooks.change((s) => ops.addSection(s)));
    nodes.push(more);

    song.tracks.forEach((track, index) => {
      const colour = hooks.colour(track.instrument);
      const selected = index === state.track;
      const quiet = track.mute === true || (state.solo.size > 0 && !state.solo.has(index));

      const head = el("div", "track-head");
      head.style.setProperty("--track", colour);
      head.setAttribute("role", "rowheader");
      head.setAttribute("aria-selected", String(selected));
      head.classList.toggle("is-quiet", quiet);
      const pick = button("track-pick", track.name);
      pick.addEventListener("click", () => hooks.select({ track: index, section: state.section }));
      const mute = button("mini", "M", `Mute ${track.name}`);
      mute.setAttribute("aria-pressed", String(track.mute === true));
      mute.addEventListener("click", () => hooks.change((s) => ops.patchTrack(s, index, { mute: !s.tracks[index].mute })));
      const solo = button("mini", "S", `Hear only ${track.name}`);
      solo.setAttribute("aria-pressed", String(state.solo.has(index)));
      solo.addEventListener("click", () => hooks.solo(index));
      const level = el("input", "track-gain");
      level.name = "track-level";
      level.type = "range";
      level.min = "0";
      level.max = String(LIMITS.gain);
      level.step = "0.01";
      level.value = String(track.gain ?? 1);
      level.setAttribute("aria-label", `Volume of ${track.name}`);
      level.addEventListener("input", () => hooks.change((s) => ops.patchTrack(s, index, { gain: Number(level.value) }), `gain:${index}`));
      const drop = button("mini mini-drop", "×", `Remove ${track.name}`);
      drop.disabled = song.tracks.length <= 1;
      drop.addEventListener("click", () => hooks.removeTrack(index));
      head.append(pick, mute, solo, level, drop);
      nodes.push(head);

      for (const section of song.sections) {
        const own = track.clips[section.name];
        const clip = clipOf(track, section.name);
        const cell = button("cell", "");
        cell.style.setProperty("--track", colour);
        cell.dataset.section = section.name;
        cell.style.setProperty("--bars", String(section.beats / 4));
        cell.dataset.kind = clip ? (typeof own === "string" ? "again" : "clip") : "empty";
        cell.classList.toggle("is-quiet", quiet);
        cell.setAttribute("role", "gridcell");
        cell.setAttribute("aria-selected", String(selected && section.name === state.section));
        const says = clip ? `${clip.notes.length} ${clip.notes.length === 1 ? "note" : "notes"}${typeof own === "string" ? `, the same as in ${own}` : ""}` : "nothing yet";
        cell.setAttribute("aria-label", `${track.name} in ${section.name}: ${says}`);
        if (clip) cell.append(picture(clip, section.beats));
        if (typeof own === "string") cell.append(el("span", "cell-again", `as ${own}`));
        if (selected && section.name === state.section && state.recording) cell.classList.add("is-recording");
        cell.addEventListener("click", () => hooks.select({ track: index, section: section.name }));
        nodes.push(cell);
      }
      nodes.push(el("div", "row-end"));
    });

    const add = button("add-track", "Add a track");
    add.disabled = song.tracks.length >= LIMITS.tracks;
    add.addEventListener("click", () => hooks.addTrack());
    nodes.push(add);
    grid.replaceChildren(...nodes);
  }

  function drawDetail(song: Song): void {
    const section = song.sections.find((s) => s.name === state.section);
    const track = song.tracks[state.track];
    if (!section || !track) return detail.replaceChildren();

    const part = el("div", "detail-part");
    const name = el("input", "detail-name");
    name.name = "section-name";
    name.type = "text";
    name.maxLength = 24;
    name.value = section.name;
    name.spellcheck = false;
    name.setAttribute("aria-label", "Section name");
    renaming(name, section.name, (to) => hooks.change((s) => ops.renameSection(s, section.name, to)));

    const shorter = button("mini", "−", "One bar shorter");
    shorter.disabled = section.beats <= 4;
    shorter.addEventListener("click", () => hooks.change((s) => ops.resizeSection(s, section.name, section.beats - 4)));
    const longer = button("mini", "+", "One bar longer");
    longer.disabled = section.beats >= LIMITS.sectionBeats;
    longer.addEventListener("click", () => hooks.change((s) => ops.resizeSection(s, section.name, section.beats + 4)));
    const size = el("span", "detail-size", bars(section.beats));

    const twin = button("quiet", "Duplicate");
    twin.disabled = song.sections.length >= LIMITS.sections;
    twin.addEventListener("click", () => hooks.change((s) => ops.duplicateSection(s, section.name)));
    const drop = button("quiet", "Remove");
    drop.disabled = song.sections.length <= 1;
    drop.addEventListener("click", () => hooks.change((s) => ops.removeSection(s, section.name)));
    part.append(el("span", "detail-label", "Section"), name, shorter, size, longer, twin, drop);

    const clipPart = el("div", "detail-part");
    const own = track.clips[section.name];
    const clip = clipOf(track, section.name);
    const what = clip ? `${clip.notes.length} ${clip.notes.length === 1 ? "note" : "notes"}${typeof own === "string" ? `, the same as in ${own}` : ""}` : "nothing yet: press Record and play";
    const clear = button("quiet", "Clear");
    clear.disabled = own === undefined;
    clear.addEventListener("click", () => hooks.change((s) => ops.clearClip(s, state.track, section.name)));
    clipPart.append(el("span", "detail-label", `${track.name} here`), el("span", "detail-what", what), clear);

    detail.replaceChildren(part, clipPart);
  }

  return {
    render(song, next) {
      const focused = document.activeElement instanceof HTMLElement && grid.contains(document.activeElement) ? document.activeElement.getAttribute("aria-label") : null;
      // A volume slider being dragged must not be rebuilt under the pointer
      const dragging = document.activeElement instanceof HTMLInputElement && document.activeElement.type === "range" && grid.contains(document.activeElement) && shown !== null;
      const sameShape = dragging && shown!.tracks.length === song.tracks.length && shown!.sections.length === song.sections.length;
      shown = song;
      state = next;
      drawForm(song);
      if (!sameShape) drawGrid(song);
      drawDetail(song);
      if (focused && !sameShape) grid.querySelector<HTMLElement>(`[aria-label="${CSS.escape(focused)}"]`)?.focus();
    },
    playhead(section, fraction, step, looping) {
      for (const [name, head] of heads) {
        const on = name === section;
        head.classList.toggle("is-playing", on);
        head.classList.toggle("is-looping", on && looping);
        if (on) head.style.setProperty("--at", String(fraction));
      }
      grid.style.setProperty("--at", String(fraction));
      grid.dataset.playing = section ?? "";
      chips.forEach((chip, i) => {
        chip.classList.toggle("is-playing", i === step);
        if (i === step) chip.style.setProperty("--at", String(fraction));
      });
    },
  };
}
