// A song as a file to keep or post: WAV, MP3, or the vertical video of the
// sand dancing to it. Each renders the song offline first (./render.ts). The
// encoders are heavy and seldom wanted, so each is fetched when first asked for.

import type { Song } from "../song/format.ts";
import { master, renderSong } from "./render.ts";
import type { Compile, Compiled, Rendered } from "./render.ts";
import { encodeWav } from "./wav.ts";

/** What an export needs from the studio */
export interface ExportDeps {
  /** Faust source to a compiled instrument: in the page, the compiler worker */
  compile(name: string, source: string): Promise<Compiled>;
  /** The Faust source of a bundled instrument, by id */
  source(instrument: string): string | undefined;
  /** An instrument's colour, "#rrggbb"; the video's accent follows it */
  colour(instrument: string): string;
}

export interface ExportOptions {
  /** Called with 0..1 as the work goes: rendering first, then encoding */
  onProgress?: (done: number) => void;
  signal?: AbortSignal;
}

export interface Exported {
  blob: Blob;
  filename: string;
}

/** "First light" to first-light.mp4: lower case, dashes, nothing a file system could trip on. */
export function filenameOf(title: string, extension: string): string {
  const name = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "")
    .normalize("NFC");
  return `${name || "song"}.${extension}`;
}

/** The compile function a render wants: the song's own instruments first, then the bundled ones. */
export function compilerFor(song: Song, deps: Pick<ExportDeps, "compile" | "source">): Compile {
  return (instrument) => {
    const source = song.instruments?.[instrument] ?? deps.source(instrument);
    if (source === undefined) return Promise.reject(new Error(`There is no instrument called "${instrument}".`));
    return deps.compile(instrument, source);
  };
}

/** The song as it sounds in the studio: rendered, then through the master gain and limiter. Takes `share` of the progress. */
async function audioOf(song: Song, deps: ExportDeps, options: ExportOptions, share: number): Promise<Rendered> {
  const mix = await renderSong(song, compilerFor(song, deps), { signal: options.signal, onProgress: (done) => options.onProgress?.(done * share) });
  options.signal?.throwIfAborted();
  return master(mix);
}

export async function exportWav(song: Song, deps: ExportDeps, options: ExportOptions = {}): Promise<Exported> {
  const audio = await audioOf(song, deps, options, 0.95);
  const blob = new Blob([encodeWav(audio.channels, audio.sampleRate)], { type: "audio/wav" });
  options.onProgress?.(1);
  return { blob, filename: filenameOf(song.title, "wav") };
}

export async function exportMp3(song: Song, deps: ExportDeps, options: ExportOptions = {}): Promise<Exported> {
  const [audio, { encodeMp3 }] = await Promise.all([audioOf(song, deps, options, 0.6), import("./mp3.ts")]);
  const blob = await encodeMp3(audio.channels, audio.sampleRate, { signal: options.signal, onProgress: (done) => options.onProgress?.(0.6 + 0.4 * done) });
  return { blob, filename: filenameOf(song.title, "mp3") };
}

export async function exportVideo(song: Song, deps: ExportDeps, options: ExportOptions = {}): Promise<Exported> {
  const [audio, { makeVideo }] = await Promise.all([audioOf(song, deps, options, 0.15), import("./video.ts")]);
  const video = await makeVideo(song, audio, { colours: deps.colour, signal: options.signal, onProgress: (done) => options.onProgress?.(0.15 + 0.85 * done) });
  return { blob: video.blob, filename: filenameOf(song.title, video.extension) };
}
