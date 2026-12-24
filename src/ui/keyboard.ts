// The on-screen keyboard: played with a mouse or fingers, with the letter
// keys of the computer keyboard, and lit by whatever else is playing.

import { noteName } from "../analysis.ts";

const BLACK = new Set([1, 3, 6, 8, 10]);
// One and a third octaves on the home row and the row above it, as on most music software
const LETTERS = "awsedftgyhujkolp;";
/** The lowest and highest pitch the keys ever reach: C0 and C8 */
const LOWEST = 12;
const HIGHEST = 108;
/** The narrowest a white key may be, CSS pixels */
const MIN_KEY = 30;

export interface Keyboard {
  /** Light or dim a key without playing it (a phrase or a MIDI keyboard is playing) */
  light(pitch: number, on: boolean): void;
  /** Move the letter keys up or down by octaves; the drawn keys slide along when there are few of them */
  shift(octaves: number): void;
  /** Put the letter keys at a pitch: A plays it. The drawn keys slide to hold it */
  aim(pitch: number): void;
  /** The lowest and highest pitch drawn */
  readonly range: [number, number];
}

export function createKeyboard(root: HTMLElement, hint: HTMLElement, noteOn: (pitch: number, velocity: number) => void, noteOff: (pitch: number) => void): Keyboard {
  const keys = new Map<number, HTMLElement>();
  /** How many things hold each key lit */
  const lit = new Map<number, number>();
  let low = 36;
  let high = 84;
  /** The pitch the drawn keys are gathered around: middle C until asked for something beyond them */
  let centre = 60;
  /** The pitch of the letter A */
  let typing = 48;

  const glow = (pitch: number, on: boolean): void => {
    const count = Math.max(0, (lit.get(pitch) ?? 0) + (on ? 1 : -1));
    lit.set(pitch, count);
    keys.get(pitch)?.classList.toggle("is-down", count > 0);
  };

  function build(): void {
    // As many octaves as fit, at most seven
    const room = Math.floor(root.clientWidth / MIN_KEY);
    const octaves = Math.max(1, Math.min(7, Math.floor((room - 1) / 7)));
    low = Math.min(Math.max(centre - 12 * Math.ceil(octaves / 2), LOWEST), HIGHEST - 12 * octaves);
    high = low + 12 * octaves;
    typing = Math.min(Math.max(typing, low), high - 12);

    root.replaceChildren();
    keys.clear();
    const whites = octaves * 7 + 1;
    let white = 0;
    for (let pitch = low; pitch <= high; pitch++) {
      const black = BLACK.has(pitch % 12);
      const key = document.createElement("div");
      key.className = black ? "key key-black" : "key key-white";
      key.dataset.pitch = String(pitch);
      if (black) key.style.left = `${(white / whites) * 100}%`;
      else {
        white++;
        if (pitch % 12 === 0) {
          const name = document.createElement("span");
          name.className = "key-name";
          name.textContent = noteName(pitch);
          key.append(name);
        }
      }
      if ((lit.get(pitch) ?? 0) > 0) key.classList.add("is-down");
      keys.set(pitch, key);
      root.append(key);
    }
    root.style.setProperty("--whites", String(whites));
    letters();
  }

  function letters(): void {
    for (const key of keys.values()) key.querySelector(".key-letter")?.remove();
    for (let i = 0; i < LETTERS.length; i++) {
      const key = keys.get(typing + i);
      if (!key) continue;
      const letter = document.createElement("span");
      letter.className = "key-letter";
      letter.textContent = LETTERS[i].toUpperCase();
      key.append(letter);
    }
    hint.textContent = `Letter keys play ${noteName(typing)} to ${noteName(typing + LETTERS.length - 1)}`;
  }

  // --- pointer: press, slide across keys, release; lower on the key is louder
  /** The fingers (and mouse buttons) that are down, and the key each one holds */
  const down = new Set<number>();
  const pointers = new Map<number, number>();
  const under = (e: PointerEvent): { pitch: number; velocity: number } | null => {
    const key = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>(".key");
    if (!key || !root.contains(key)) return null;
    const box = key.getBoundingClientRect();
    return { pitch: Number(key.dataset.pitch), velocity: Math.round(50 + 77 * Math.min(1, Math.max(0, (e.clientY - box.top) / box.height))) };
  };
  const press = (id: number, hit: { pitch: number; velocity: number } | null): void => {
    const was = pointers.get(id);
    if (was === hit?.pitch) return;
    if (was !== undefined) {
      noteOff(was);
      glow(was, false);
    }
    if (hit) {
      pointers.set(id, hit.pitch);
      noteOn(hit.pitch, hit.velocity);
      glow(hit.pitch, true);
    } else pointers.delete(id);
  };
  root.addEventListener("pointerdown", (e) => {
    root.setPointerCapture(e.pointerId);
    down.add(e.pointerId);
    press(e.pointerId, under(e));
    e.preventDefault();
  });
  root.addEventListener("pointermove", (e) => {
    // Between two keys there is no key under the finger, and it has not let go: only lifting it does that
    const hit = down.has(e.pointerId) ? under(e) : null;
    if (hit) press(e.pointerId, hit);
  });
  const lift = (e: PointerEvent): void => {
    down.delete(e.pointerId);
    press(e.pointerId, null);
  };
  root.addEventListener("pointerup", lift);
  root.addEventListener("pointercancel", lift);
  root.addEventListener("contextmenu", (e) => e.preventDefault());

  // --- letter keys
  const typed = new Map<string, number>();
  const elsewhere = (e: KeyboardEvent): boolean => e.metaKey || e.ctrlKey || e.altKey || !!(e.target as HTMLElement | null)?.closest?.(".cm-editor, input, textarea, select, [role=slider]");
  window.addEventListener("keydown", (e) => {
    if (e.repeat || elsewhere(e)) return;
    const k = e.key.toLowerCase();
    if (k === "z" || k === "x") {
      api.shift(k === "z" ? -1 : 1);
      return;
    }
    const i = LETTERS.indexOf(k);
    if (i < 0 || typed.has(k)) return;
    const pitch = typing + i;
    typed.set(k, pitch);
    noteOn(pitch, 100);
    glow(pitch, true);
    e.preventDefault();
  });
  const release = (k: string): void => {
    const pitch = typed.get(k);
    if (pitch === undefined) return;
    typed.delete(k);
    noteOff(pitch);
    glow(pitch, false);
  };
  window.addEventListener("keyup", (e) => release(e.key.toLowerCase()));
  // Keys held when the window loses focus never get their key-up
  window.addEventListener("blur", () => {
    for (const k of [...typed.keys()]) release(k);
    for (const id of [...pointers.keys()]) press(id, null);
    down.clear();
  });

  const api: Keyboard = {
    light: glow,
    shift(octaves) {
      const next = typing + 12 * octaves;
      if (next < LOWEST || next + 12 > HIGHEST) return;
      api.aim(next);
    },
    aim(pitch) {
      // A phone has room for one octave: it has to be the one that is wanted
      let move = 0;
      while (pitch < low + move && low + move > LOWEST) move -= 12;
      while (pitch + 12 > high + move && high + move < HIGHEST) move += 12;
      if (move) {
        centre += move;
        build();
      }
      typing = Math.min(Math.max(pitch, low), high - 12);
      letters();
    },
    get range(): [number, number] {
      return [low, high];
    },
  };

  build();
  new ResizeObserver(() => {
    const room = Math.floor(root.clientWidth / MIN_KEY);
    const octaves = Math.max(1, Math.min(7, Math.floor((room - 1) / 7)));
    if (low + 12 * octaves !== high) build();
  }).observe(root);
  return api;
}
