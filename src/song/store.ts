// The song being worked on, and every song it was before: undo is going back
// to one of those. Nothing here knows about sound or the page.

import type { Song } from "./format.ts";

/** How far back undo reaches */
const DEPTH = 200;

/** Why the song changed: "undo" and "redo", or the tag the change was committed with ("" when it had none) */
export type Listener = (song: Song, why: string) => void;

export class Store {
  song: Song;
  private past: Song[] = [];
  private future: Song[] = [];
  private tag = "";
  private readonly listeners = new Set<Listener>();

  constructor(song: Song) {
    this.song = song;
  }

  /**
   * Make `next` the song. Changes committed one after another with the same
   * tag are one step of undo: a knob dragged through fifty values, a take.
   */
  commit(next: Song, tag = ""): void {
    if (next === this.song) return;
    if (!tag || tag !== this.tag) {
      this.past.push(this.song);
      if (this.past.length > DEPTH) this.past.shift();
    }
    this.future = [];
    this.tag = tag;
    this.song = next;
    for (const listener of this.listeners) listener(next, tag);
  }

  /** The next change starts a new step of undo, whatever its tag. */
  seal(): void {
    this.tag = "";
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  undo(): void {
    const back = this.past.pop();
    if (!back) return;
    this.future.push(this.song);
    this.move(back, "undo");
  }

  redo(): void {
    const forward = this.future.pop();
    if (!forward) return;
    this.past.push(this.song);
    this.move(forward, "redo");
  }

  private move(song: Song, why: string): void {
    this.tag = "";
    this.song = song;
    for (const listener of this.listeners) listener(song, why);
  }

  subscribe(listener: Listener): void {
    this.listeners.add(listener);
  }
}
