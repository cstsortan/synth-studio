// A song as a link: its JSON, deflated, in the part of a URL after the #.
// That part never leaves the browser, so such a link needs no server.

import { LIMITS } from "./format.ts";
import type { Song } from "./format.ts";

const PREFIX = "song=";
/** No honest link is longer: 200,000 characters of JSON deflate well below this */
const MAX_ENCODED = 400_000;

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const fromBase64Url = (text: string): Uint8Array => {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/** Pipes bytes through a (de)compressor, giving up once more than `limit` bytes have come out */
async function pipe(bytes: Uint8Array, through: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array> {
  const writer = through.writable.getWriter();
  // Errors surface on the reading side
  void writer.write(bytes as BufferSource).catch(() => {});
  void writer.close().catch(() => {});
  const reader = through.readable.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      void reader.cancel();
      throw new Error("The song in this link is too large.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** "song=..." for the fragment of a link */
export async function toFragment(song: Song): Promise<string> {
  const packed = await pipe(new TextEncoder().encode(JSON.stringify(song)), new CompressionStream("deflate-raw"), Infinity);
  return PREFIX + toBase64Url(packed);
}

/**
 * The song JSON in a link's fragment ("#song=..." or without the #), parsed
 * but not yet checked: pass it to validate(). null when the fragment holds
 * no song; throws when it holds a broken one.
 */
export async function fromFragment(fragment: string): Promise<unknown | null> {
  const text = fragment.replace(/^#/, "");
  if (!text.startsWith(PREFIX)) return null;
  const encoded = text.slice(PREFIX.length);
  if (encoded.length > MAX_ENCODED || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("This link does not hold a song.");
  try {
    // A character of JSON is at most four bytes; past that it cannot be a song
    const bytes = await pipe(fromBase64Url(encoded), new DecompressionStream("deflate-raw"), LIMITS.json * 4);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (err) {
    if (err instanceof Error && err.message.includes("too large")) throw err;
    throw new Error("This link does not hold a song.");
  }
}
