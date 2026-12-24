// An MP3 file, made by LAME compiled to WebAssembly. Browser only: the
// encoder's binary is fetched as a file of its own when this module loads.

import { createEncoder } from "wasm-media-encoders";
import wasmUrl from "wasm-media-encoders/wasm/mp3?url";
import { pause } from "./render.ts";

/** Constant bitrate, kbit/s: every player reads its length right, and at 192 it is hard to tell from the WAV */
const BITRATE = 192;
/** Frames handed to the encoder between looks at the clock and the abort signal */
const CHUNK = 24000;

export async function encodeMp3(channels: [Float32Array, Float32Array], sampleRate: number, options: { onProgress?: (done: number) => void; signal?: AbortSignal } = {}): Promise<Blob> {
  const { onProgress, signal } = options;
  // The bytes rather than the address: the encoder would otherwise insist on the server calling the file application/wasm
  const encoder = await createEncoder("audio/mpeg", await (await fetch(wasmUrl, { signal })).arrayBuffer());
  encoder.configure({ sampleRate, channels: 2, bitrate: BITRATE });
  const frames = channels[0].length;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let since = performance.now();
  for (let at = 0; at < frames; at += CHUNK) {
    signal?.throwIfAborted();
    // What comes back is the encoder's own buffer, reused on the next call: copy it
    parts.push(encoder.encode(channels.map((channel) => channel.subarray(at, at + CHUNK))).slice());
    onProgress?.(Math.min(1, (at + CHUNK) / frames));
    if (performance.now() - since > 12) {
      await pause();
      since = performance.now();
    }
  }
  parts.push(encoder.finalize().slice());
  return new Blob(parts, { type: "audio/mpeg" });
}
