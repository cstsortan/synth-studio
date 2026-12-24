// Sharing a song by link, and the sheet that says how to connect one's own AI assistant.

import { MCP_URL, ServerError, saveSong } from "../api.ts";
import { track } from "../track.ts";
import { toFragment } from "../song/codec.ts";
import type { Song } from "../song/format.ts";

/** Links longer than this get cut by some chat apps */
const LONG = 6000;

export interface Share {
  open(song: Song): void;
  ownAI(address?: string): void;
}

async function copy(input: HTMLInputElement | HTMLTextAreaElement, note: HTMLElement): Promise<void> {
  input.select();
  try {
    await navigator.clipboard.writeText(input.value);
    note.textContent = "Copied.";
  } catch {
    note.textContent = "Select the link and copy it.";
  }
}

export function createShare(): Share {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const sheet = $<HTMLDialogElement>("share-sheet");
  const short = $<HTMLTextAreaElement>("short-link");
  const make = $<HTMLButtonElement>("short-make");
  const shortNote = $("short-note");
  const long = $<HTMLInputElement>("long-link");
  const longNote = $("long-note");
  const own = $<HTMLDialogElement>("own-sheet");
  const mcp = $<HTMLTextAreaElement>("mcp-link");

  /** Short links already made, by the song they hold: the same song is not stored twice */
  const made = new Map<string, string>();
  let song: Song | null = null;
  /** A phone has its own share sheet: Share makes the short link and hands it over */
  const hands = typeof navigator.share === "function" && matchMedia("(hover: none) and (pointer: coarse)").matches;
  const handButton = $<HTMLButtonElement>("short-share");

  /** Store the song and show its short link. False when the server would not. */
  async function store(): Promise<boolean> {
    const current = song!;
    const key = JSON.stringify(current);
    make.disabled = true;
    shortNote.textContent = "Storing the song";
    try {
      const { url } = await saveSong(current);
      track("share-link-created", { form: "short" });
      made.set(key, url);
      if (song !== current) return false;
      short.value = url;
      make.textContent = "Copy";
      shortNote.textContent = "";
      return true;
    } catch (err) {
      shortNote.textContent = err instanceof ServerError ? `${err.message} The link below works without the server.` : "The link could not be made. The link below works without the server.";
      return false;
    } finally {
      make.disabled = false;
    }
  }

  /** Open the phone's share sheet on the short link, or on the long one when there is no short one. */
  async function hand(): Promise<void> {
    const url = short.value || long.value;
    if (!song || !url) return;
    try {
      await navigator.share({ title: song.title, text: `${song.title}, a song made in Synth studio`, url });
      track("share-link-created", { form: "handed-over" });
      sheet.close();
    } catch (err) {
      // The visitor closed it (AbortError), or the phone wants a tap of its own first: the button is there for that
      if ((err as Error).name !== "AbortError") shortNote.textContent = "Press Share… to send the link.";
    }
  }
  handButton.addEventListener("click", () => void hand());

  make.addEventListener("click", async () => {
    if (!song) return;
    if (short.value || (await store())) await copy(short, shortNote);
  });
  $("long-copy").addEventListener("click", () => {
    track("share-link-created", { form: "self-contained" });
    return copy(long, longNote);
  });
  $("mcp-copy").addEventListener("click", () => copy(mcp, own.querySelector<HTMLElement>(".sheet-lead")!));
  for (const dialog of [sheet, own]) {
    // A click on the dimmed page around a sheet closes it
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close();
    });
  }

  return {
    open(current) {
      song = current;
      const known = made.get(JSON.stringify(current)) ?? "";
      short.value = known;
      make.textContent = known ? "Copy" : "Make the link";
      shortNote.textContent = "";
      long.value = "";
      longNote.textContent = "";
      sheet.showModal();
      handButton.hidden = !hands;
      if (hands)
        void (known ? Promise.resolve(true) : store()).then(() => {
          if (song === current && sheet.open) void hand();
        });
      void toFragment(current).then((fragment) => {
        if (song !== current) return;
        long.value = `${location.origin}${import.meta.env.BASE_URL}#${fragment}`;
        if (long.value.length > LONG) longNote.textContent = `${long.value.length.toLocaleString("en")} characters. Some apps cut links this long; the short link is the safer one.`;
      });
    },
    ownAI(address = MCP_URL) {
      mcp.value = address || MCP_URL;
      // The same address inside each assistant's command, ready to select and copy
      for (const command of own.querySelectorAll<HTMLElement>("[data-command]")) command.textContent = command.dataset.command!.replace("{address}", mcp.value);
      own.showModal();
    },
  };
}
