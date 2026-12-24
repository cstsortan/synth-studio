// The vertical video: the sand plate dancing to a rendered song, for posting.
// Nothing is recorded from the screen. Every picture is drawn by the studio's
// own renderer from the audio at that picture's time, then handed to the
// browser's encoder, so the film is exact to the frame and is made as fast as
// the machine can go. Browser only.

import "@fontsource-variable/anybody/wdth.css";
import "@fontsource/commit-mono/latin-400.css";
import { AudioSample, AudioSampleSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, Quality, WebMOutputFormat, getFirstEncodableAudioCodec, getFirstEncodableVideoCodec } from "mediabunny";
import type { AudioCodec, OutputFormat, VideoCodec } from "mediabunny";
import { accentAt, sounding, tints } from "../song/accent.ts";
import type { Song } from "../song/format.ts";
import { plan } from "../song/timeline.ts";
import { CanvasRenderer } from "../viz/canvas.ts";
import { Features } from "../viz/features.ts";
import { Leap } from "../viz/leap.ts";
import { SAND } from "../viz/renderer.ts";
import type { Renderer, View } from "../viz/renderer.ts";
import { OfflineAnalyser } from "./analyser.ts";
import { pause } from "./render.ts";
import type { Rendered } from "./render.ts";

export interface VideoOptions {
  /** An instrument's colour, "#rrggbb": the accent follows whatever is sounding */
  colours: (instrument: string) => string;
  /** Called with 0..1 as the pictures are made */
  onProgress?: (done: number) => void;
  signal?: AbortSignal;
}

export interface Video {
  blob: Blob;
  /** video/mp4, or video/webm where the browser cannot encode H.264 and AAC */
  mime: string;
  /** mp4 or webm */
  extension: string;
}

const CANNOT = "This browser cannot make videos. Chrome, Edge or Safari can.";

const WIDTH = 1080;
const HEIGHT = 1920;
const FPS = 30;
/** Canvas pixels to one of the renderer's CSS pixels: sets the weight of its lines and its smallest grain */
const RATIO = 2;
/** Grains of sand on WebGPU, and on WebGL2 */
const GRAINS = 400_000;
const FEWER = 150_000;
/** The studio listens 60 times a second and its smoothing is tuned to that, so each picture listens twice */
const LISTENS = 2;
const VIDEO_BITS = 9_000_000;
const AUDIO_BITS = 192_000;
/** Seconds the picture takes to go dark at the end. It does not start dark: the first picture is the one apps show before the film plays. */
const FADE = 1;

// The page's colours and type (../style.css)
const INK = "#0b0d1b";
const SAND_INK = "#ece3d1";
const DUST = "#8c91ab";
const DISPLAY = '"Anybody Variable", "Avenir Next Condensed", system-ui, sans-serif';
const MONO = '"Commit Mono", ui-monospace, "SF Mono", Menlo, monospace';
/** Anybody is a variable font: wide by choice, and narrower when a long title needs the room */
const titleFont = (size: number, width = "expanded"): string => `680 ${width} ${size}px ${DISPLAY}`;
const ADDRESS = "synth-studio.tsortanidis.app";

// The layout, in canvas pixels. Apps that play vertical video lay their own
// buttons over the top 220 and the bottom 320, so the words stay between.
// The plate is the picture; the words are small and keep out of its way.
const MARGIN = 84;
/** The plate has the picture above this line to itself */
const PLATE_BOTTOM = 1300;
const SPECTRUM = { x: MARGIN, y: 1296, w: WIDTH - 2 * MARGIN, h: 84 };
const TITLE_BOTTOM = 1492;
const LINE_Y = 1530;
const ADDRESS_Y = 1584;
/** The title's letters, in pixels: as large as this, and no smaller than SMALLEST */
const LARGEST = 72;

/** A random number generator that gives the same numbers every time (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const canvasOf = (): HTMLCanvasElement => Object.assign(document.createElement("canvas"), { width: WIDTH, height: HEIGHT });

/** MP4 with H.264 and AAC plays everywhere; WebM is for the browsers that cannot encode those. */
async function container(sampleRate: number): Promise<{ format: OutputFormat; video: VideoCodec; audio: AudioCodec }> {
  const picture = { width: WIDTH, height: HEIGHT, quality: new Quality({ bitrate: VIDEO_BITS }), frameRate: FPS };
  const sound = { numberOfChannels: 2, sampleRate, quality: new Quality({ bitrate: AUDIO_BITS }) };
  const choices: [OutputFormat, VideoCodec[], AudioCodec[]][] = [
    [new Mp4OutputFormat({ fastStart: "in-memory" }), ["avc"], ["aac"]],
    [new WebMOutputFormat(), ["vp9", "vp8"], ["opus"]],
  ];
  for (const [format, videos, audios] of choices) {
    const video = await getFirstEncodableVideoCodec(videos, picture);
    const audio = await getFirstEncodableAudioCodec(audios, sound);
    if (video && audio) return { format, video, audio };
  }
  throw new Error(CANNOT);
}

/**
 * The title on one line as large as it goes; a long one on two lines, then
 * smaller, then in narrower letters, and if nothing else will do cut short
 * with an ellipsis. It never leaves the margins. Leaves `ctx.font` set to
 * the font it chose.
 */
export function fitTitle(ctx: CanvasRenderingContext2D, title: string, width: number): { size: number; lines: string[] } {
  const fits = (text: string): boolean => ctx.measureText(text).width <= width;
  const words = title.split(" ");
  // Every place to break into two lines, the most even first
  const breaks = words
    .slice(1)
    .map((_, i) => [words.slice(0, i + 1).join(" "), words.slice(i + 1).join(" ")])
    .sort((a, b) => Math.abs(a[0].length - a[1].length) - Math.abs(b[0].length - b[1].length));
  const SMALLEST = 44;
  const tries: [width: string, size: number][] = [];
  for (let size = LARGEST; size >= SMALLEST; size -= 4) tries.push(["expanded", size]);
  for (const letters of ["semi-expanded", "normal", "semi-condensed", "condensed"]) tries.push([letters, SMALLEST]);
  for (const [letters, size] of tries) {
    ctx.font = titleFont(size, letters);
    if (fits(title)) return { size, lines: [title] };
    // Two lines come before shrinking far
    if (size > 60) continue;
    const two = breaks.find(([first, second]) => fits(first) && fits(second));
    if (two) return { size, lines: two };
  }
  // Still too long in the smallest, narrowest letters: fill two lines and end the second with an ellipsis
  const cut = (text: string): string => {
    if (fits(text)) return text;
    let out = text;
    while (out.length > 1 && !fits(`${out}…`)) out = out.slice(0, -1);
    return `${out.trimEnd()}…`;
  };
  let first = "";
  let used = 0;
  while (used < words.length && fits(`${first} ${words[used]}`.trim())) first = `${first} ${words[used++]}`.trim();
  if (!first) return { size: SMALLEST, lines: [cut(title)] };
  return { size: SMALLEST, lines: [first, cut(words.slice(used).join(" "))] };
}

/** The words, drawn once on a clear sheet that is laid over every picture: the title and where the song was made. */
async function wordsOf(title: string): Promise<HTMLCanvasElement> {
  const sheet = canvasOf();
  const ctx = sheet.getContext("2d")!;
  // Without the fonts the canvas would silently draw in the system's
  await Promise.all([document.fonts.load(titleFont(LARGEST), title), document.fonts.load(`400 30px ${MONO}`, ADDRESS)]);
  const { size, lines } = fitTitle(ctx, title, WIDTH - 2 * MARGIN);
  ctx.fillStyle = SAND_INK;
  ctx.textBaseline = "alphabetic";
  lines.forEach((line, i) => ctx.fillText(line, MARGIN, TITLE_BOTTOM - (lines.length - 1 - i) * size * 1.08));
  ctx.font = `400 30px ${MONO}`;
  ctx.fillStyle = DUST;
  ctx.fillText(ADDRESS, MARGIN, ADDRESS_Y);
  return sheet;
}

/**
 * The song as a 1080 x 1920 film at 30 pictures a second, with its sound.
 * `audio` is the song as it is to be heard: rendered and mastered
 * (./render.ts). The film lasts as long as the audio does, tail included.
 */
export async function makeVideo(song: Song, audio: Rendered, options: VideoOptions): Promise<Video> {
  const { onProgress, signal } = options;
  signal?.throwIfAborted();
  // No WebCodecs (an old browser, or a page not served over https): say so before any work is done
  if (typeof VideoEncoder === "undefined" || typeof AudioEncoder === "undefined") throw new Error(CANNOT);
  const { format, video, audio: audioCodec } = await container(audio.sampleRate);
  const words = await wordsOf(song.title);

  // The renderer draws on `stage`; `film` is the stage plus the words, and is what gets encoded
  let lost = false;
  let stage = canvasOf();
  // Each try scatters the same sand, on a canvas of its own: one canvas gives one kind of picture
  const sand = (webgpu: boolean): Promise<Leap | null> => Leap.create((stage = canvasOf()), { grains: webgpu ? GRAINS : FEWER, webgpu, onLost: () => (lost = true), fixed: { ratio: RATIO, random: seeded(1) } });
  const leap = (await sand(true)) ?? (await sand(false));
  const renderer: Renderer = leap ?? new CanvasRenderer((stage = canvasOf()), { ratio: RATIO, random: seeded(1) });
  const film = canvasOf();
  const ctx = film.getContext("2d", { alpha: false })!;

  const p = plan(song);
  const colours = tints(song, options.colours);
  const analyser = new OfflineAnalyser(audio.channels, audio.sampleRate);
  const features = new Features();
  features.listen(analyser);
  const view: View = {
    accent: sounding(p, colours, p.notes[0]?.at ?? 0) ?? colours[0]?.colour ?? SAND,
    yaw: 0.6,
    pitch: 0.7,
    // No waveform: the plate and the spectrum say it already, and a phone is small
    scope: { x: 0, y: -100, w: 1, h: 1 },
    spectrum: { x: SPECTRUM.x / RATIO, y: SPECTRUM.y / RATIO, w: SPECTRUM.w / RATIO, h: SPECTRUM.h / RATIO },
    floor: (HEIGHT - PLATE_BOTTOM) / RATIO,
  };

  // The song starts on sand that already lies in a figure, as on the page before its sound is on
  const rest = new Features();
  for (let i = 0; i < 4 * FPS; i++) renderer.draw(rest.update(1 / FPS), view);

  const output = new Output({ format, target: new BufferTarget() });
  const pictures = new CanvasSource(film, { codec: video, quality: new Quality({ bitrate: VIDEO_BITS }) });
  const sound = new AudioSampleSource({ codec: audioCodec, quality: new Quality({ bitrate: AUDIO_BITS }) });
  output.addVideoTrack(pictures, { frameRate: FPS });
  output.addAudioTrack(sound);
  output.setMetadataTags({ title: song.title });
  await output.start();

  const frames = audio.channels[0].length;
  const seconds = frames / audio.sampleRate;
  const count = Math.ceil(seconds * FPS);
  /** A second of sound follows each second of pictures, so neither runs far ahead in the file */
  const addSound = async (from: number, to: number): Promise<void> => {
    if (to <= from) return;
    const data = new Float32Array((to - from) * 2);
    data.set(audio.channels[0].subarray(from, to), 0);
    data.set(audio.channels[1].subarray(from, to), to - from);
    const sample = new AudioSample({ data, format: "f32-planar", numberOfChannels: 2, sampleRate: audio.sampleRate, timestamp: from / audio.sampleRate });
    await sound.add(sample);
    sample.close();
  };

  try {
    let since = performance.now();
    let heard = 0;
    for (let i = 0; i < count; i++) {
      signal?.throwIfAborted();
      if (lost) throw new Error("The graphics card stopped answering while the video was being made. Try again.");
      const time = i / FPS;

      // Listen up to the end of the time this picture is on screen, so a hit is seen in the picture it is heard in
      for (let n = 1; n <= LISTENS; n++) {
        analyser.seek(time + n / (FPS * LISTENS));
        features.update(1 / (FPS * LISTENS));
      }
      const frame = features.frame;
      // The sand moves one whole picture's worth
      frame.dt = 1 / FPS;
      view.yaw += 0.045 / FPS;
      view.accent = accentAt(p, colours, (time * song.bpm) / 60, view.accent, 1 / FPS);

      // Draw, copy and overlay in one go: a WebGPU canvas only holds its picture until the task ends
      renderer.draw(frame, view);
      ctx.drawImage(stage, 0, 0);
      const light = Math.min(1, (seconds - time) / FADE);
      if (light < 1) {
        ctx.globalAlpha = 1 - Math.max(0, light);
        ctx.fillStyle = INK;
        ctx.fillRect(0, 0, WIDTH, HEIGHT);
        ctx.globalAlpha = 1;
      }
      ctx.drawImage(words, 0, 0);
      // How far the song has got: a thin line, in the colour of what is playing
      ctx.fillStyle = "rgb(236 227 209 / 0.16)";
      ctx.fillRect(MARGIN, LINE_Y, WIDTH - 2 * MARGIN, 3);
      ctx.fillStyle = `rgb(${view.accent.map((c) => Math.round(c * 255)).join(" ")})`;
      ctx.fillRect(MARGIN, LINE_Y, (WIDTH - 2 * MARGIN) * Math.min(1, time / audio.seconds), 3);

      await pictures.add(time, 1 / FPS);
      if ((i + 1) % FPS === 0) {
        const to = Math.min(frames, Math.round(((i + 1) / FPS) * audio.sampleRate));
        await addSound(heard, to);
        heard = to;
      }
      onProgress?.((i + 1) / (count + 1));
      if (performance.now() - since > 12) {
        await pause();
        since = performance.now();
      }
    }
    await addSound(heard, frames);
    pictures.close();
    sound.close();
    await output.finalize();
  } catch (error) {
    await output.cancel();
    throw error;
  } finally {
    leap?.destroy();
  }
  onProgress?.(1);
  return { blob: new Blob([output.target.buffer!], { type: format.mimeType }), mime: format.mimeType, extension: format.fileExtension.slice(1) };
}
