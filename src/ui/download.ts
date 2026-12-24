// Downloading the song: WAV, MP3, or the upright video of the sand dancing to it.

import { track } from "../track.ts";
import type { Engine } from "../audio/engine.ts";
import { accentOf, bundled } from "../instruments/index.ts";
import type { Song } from "../song/format.ts";

type Kind = "wav" | "mp3" | "video";
const DOING: Record<Kind, string> = { wav: "Rendering the song", mp3: "Rendering the song, then packing it small", video: "Rendering the song, then filming the sand. Keep this tab in front: it goes faster" };

const size = (bytes: number): string => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`);

export function createDownload(engine: Engine): { open(song: Song): void } {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const sheet = $<HTMLDialogElement>("download-sheet");
  const cards = [...sheet.querySelectorAll<HTMLButtonElement>("[data-kind]")];
  const progress = $("download-progress");
  const fill = $("download-fill");
  const note = $("download-note");
  const cancel = $<HTMLButtonElement>("download-cancel");

  let song: Song | null = null;
  let working: AbortController | null = null;

  const deps = {
    compile: async (name: string, source: string) => {
      const result = await engine.compile(source);
      if (!result.ok) throw new Error(`${name} does not compile: ${result.error.message}`);
      return result.compiled;
    },
    source: (id: string) => bundled(id)?.source,
    colour: accentOf,
  };

  async function run(kind: Kind): Promise<void> {
    if (!song || working) return;
    const mine = (working = new AbortController());
    for (const card of cards) card.disabled = true;
    cancel.hidden = false;
    progress.hidden = false;
    fill.style.width = "0%";
    note.textContent = DOING[kind];
    try {
      const exports = await import("../export/index.ts");
      const make = kind === "wav" ? exports.exportWav : kind === "mp3" ? exports.exportMp3 : exports.exportVideo;
      const { blob, filename } = await make(song, deps, {
        signal: mine.signal,
        onProgress: (done) => {
          fill.style.width = `${Math.round(done * 100)}%`;
        },
      });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      fill.style.width = "100%";
      note.textContent = `Saved ${filename}, ${size(blob.size)}.`;
      track(`download-${kind}`, { file: filename.slice(filename.lastIndexOf(".") + 1) });
    } catch (err) {
      fill.style.width = "0%";
      note.textContent = mine.signal.aborted ? "Cancelled." : `That could not be made: ${(err as Error).message}`;
    } finally {
      if (working === mine) working = null;
      for (const card of cards) card.disabled = false;
      cancel.hidden = true;
    }
  }

  for (const card of cards) card.addEventListener("click", () => void run(card.dataset.kind as Kind));
  cancel.addEventListener("click", () => working?.abort());
  // Closing the sheet stops the work: nothing is left running out of sight
  sheet.addEventListener("close", () => working?.abort());
  sheet.addEventListener("click", (e) => {
    if (e.target === sheet) sheet.close();
  });

  return {
    open(current) {
      song = current;
      if (!working) {
        progress.hidden = true;
        note.textContent = "";
      }
      sheet.showModal();
    },
  };
}
