// The on-screen keyboard under a finger. There is no page here: a stand-in
// gives the keyboard the little it asks of one, eight white keys in a row with
// the gap the stylesheet leaves between them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createKeyboard } from "../src/ui/keyboard.ts";

const KEY = 30;
const GAP = 2;
const HEIGHT = 112;

interface Part {
  className: string;
  dataset: Record<string, string>;
}

/** A keyboard on a stand-in page, what it played, and a finger to play it with. */
function keyboard(): { heard: string[]; finger: (what: string, x: number, id?: number) => void; middleOf: (white: number) => number; gapAfter: (white: number) => number } {
  const made: Part[] = [];
  const listeners = new Map<string, (e: unknown) => void>();
  const part = (): Part => {
    const el = {
      className: "",
      dataset: {},
      style: { setProperty() {} },
      classList: { add() {}, toggle() {} },
      append() {},
      querySelector: () => null,
      closest: (selector: string) => (selector === ".key" && el.className.startsWith("key ") ? el : null),
      getBoundingClientRect: () => ({ top: 0, height: HEIGHT }),
    };
    return el;
  };
  const root = {
    ...part(),
    // Room for one octave
    clientWidth: 8 * KEY + 7 * GAP,
    replaceChildren: () => void (made.length = 0),
    append: (key: Part) => void made.push(key),
    contains: (key: Part) => made.includes(key),
    addEventListener: (type: string, heard: (e: unknown) => void) => void listeners.set(type, heard),
    setPointerCapture() {},
  };
  const whites = (): Part[] => made.filter((key) => key.className === "key key-white");
  Object.assign(globalThis, {
    // The finger is always on the lower part of the keys, below the black ones: a white key, or the gap beside it
    document: { createElement: part, elementFromPoint: (x: number) => (x % (KEY + GAP) < KEY ? whites()[Math.floor(x / (KEY + GAP))] : root) ?? root },
    window: { addEventListener() {} },
    ResizeObserver: class {
      observe(): void {}
    },
  });
  const heard: string[] = [];
  createKeyboard(root as unknown as HTMLElement, part() as unknown as HTMLElement, (pitch) => heard.push(`on ${pitch}`), (pitch) => heard.push(`off ${pitch}`));
  return {
    heard,
    finger: (what, x, id = 1) => listeners.get(what)!({ pointerId: id, clientX: x, clientY: 100, preventDefault() {} }),
    middleOf: (white) => white * (KEY + GAP) + KEY / 2,
    gapAfter: (white) => white * (KEY + GAP) + KEY + GAP / 2,
  };
}

// The keys drawn are C3 to C4: the first white keys are 48, 50 and 52

test("a finger sliding over the gap between two keys holds its note, then plays the next key", () => {
  const { heard, finger, middleOf, gapAfter } = keyboard();
  finger("pointerdown", middleOf(0));
  finger("pointermove", gapAfter(0));
  assert.deepEqual(heard, ["on 48"], "in the gap, the note is still held");
  finger("pointermove", middleOf(1));
  assert.deepEqual(heard, ["on 48", "off 48", "on 50"], "beyond the gap, the next key plays");
  finger("pointermove", gapAfter(1));
  finger("pointermove", middleOf(2));
  finger("pointerup", middleOf(2));
  assert.deepEqual(heard, ["on 48", "off 48", "on 50", "off 50", "on 52", "off 52"]);
});

test("a finger lifted in the gap lets its note go", () => {
  const { heard, finger, middleOf, gapAfter } = keyboard();
  finger("pointerdown", middleOf(0));
  finger("pointermove", gapAfter(0));
  finger("pointerup", gapAfter(0));
  assert.deepEqual(heard, ["on 48", "off 48"]);
  // It is up: moving on over the keys, as a mouse does, plays nothing
  finger("pointermove", middleOf(1));
  assert.deepEqual(heard, ["on 48", "off 48"]);
});

test("a finger that comes down in the gap plays the key it slides onto", () => {
  const { heard, finger, middleOf, gapAfter } = keyboard();
  finger("pointerdown", gapAfter(0));
  assert.deepEqual(heard, []);
  finger("pointermove", middleOf(1));
  finger("pointercancel", middleOf(1));
  assert.deepEqual(heard, ["on 50", "off 50"]);
});

test("two fingers each hold their own key", () => {
  const { heard, finger, middleOf, gapAfter } = keyboard();
  finger("pointerdown", middleOf(0), 1);
  finger("pointerdown", middleOf(2), 2);
  finger("pointermove", gapAfter(0), 1);
  finger("pointerup", middleOf(2), 2);
  assert.deepEqual(heard, ["on 48", "on 52", "off 52"], "the first finger, in the gap, still holds its key");
  finger("pointerup", gapAfter(0), 1);
  assert.deepEqual(heard, ["on 48", "on 52", "off 52", "off 48"]);
});
