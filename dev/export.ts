// The test page for src/export. It compiles through the studio's compiler
// worker, runs an export of docs/examples/first-light.json (or of a song
// handed to `window.exportTest.run`), and reports how long each stage took.
// A file is offered as a download when a button is pressed; a test can ask
// for it to be posted to a local receiver instead.

import first from "../docs/examples/first-light.json";
import type { CompileReply, CompileRequest } from "../src/audio/protocol.ts";
import { exportMp3, exportVideo, exportWav } from "../src/export/index.ts";
import type { ExportDeps, Exported } from "../src/export/index.ts";
import type { Compiled } from "../src/export/render.ts";
import { accentOf, bundled } from "../src/instruments/index.ts";
import { validate } from "../src/song/format.ts";

const log = document.querySelector<HTMLPreElement>("#log")!;
const say = (line: string): void => {
  log.textContent += `\n${line}`;
};

const worker = new Worker(new URL("../src/audio/compiler.worker.ts", import.meta.url), { type: "module" });
const waiting = new Map<number, { resolve: (c: Compiled) => void; reject: (e: Error) => void }>();
let nextId = 1;
const ready = new Promise<string>((resolve, reject) => {
  worker.addEventListener("message", (e: MessageEvent<CompileReply>) => {
    const reply = e.data;
    if (reply.type === "ready") resolve(reply.version);
    else if (reply.type === "failed") reject(new Error(reply.message));
    else if (reply.type === "compiled") waiting.get(reply.id)?.resolve({ voice: reply.voice, effect: reply.effect, mixer: reply.mixer });
    else waiting.get(reply.id)?.reject(new Error(reply.message));
  });
});

const deps: ExportDeps = {
  async compile(name, code) {
    await ready;
    const id = nextId++;
    return new Promise<Compiled>((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, name, code } satisfies CompileRequest);
    });
  },
  source: (id) => bundled(id)?.source,
  colour: accentOf,
};

const kinds = { wav: exportWav, mp3: exportMp3, video: exportVideo };
let stopper = new AbortController();

/** Run one export. `post`: the address of a receiver to send the file to, in place of a download. */
async function run(kind: keyof typeof kinds, input: unknown = first, post?: string): Promise<object> {
  const song = validate(input);
  stopper = new AbortController();
  const started = performance.now();
  // When the progress first reached each tenth: shows the stages, and that the page kept getting turns
  const marks: [number, number][] = [];
  let calls = 0;
  let longest = 0;
  let last = started;
  const beat = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  let file: Exported;
  try {
    file = await kinds[kind](song, deps, {
      signal: stopper.signal,
      onProgress: (done) => {
        calls++;
        if (!marks.length || done >= marks[marks.length - 1][0] + 0.1 || done === 1) marks.push([Math.round(done * 100) / 100, Math.round(performance.now() - started)]);
      },
    });
  } finally {
    clearInterval(beat);
  }
  const ms = Math.round(performance.now() - started);
  const stats = { kind, filename: file.filename, type: file.blob.type, bytes: file.blob.size, ms, progressCalls: calls, longestStallMs: Math.round(longest), marks };
  if (post) await fetch(`${post}/${encodeURIComponent(file.filename)}`, { method: "POST", body: file.blob });
  else Object.assign(document.createElement("a"), { href: URL.createObjectURL(file.blob), download: file.filename }).click();
  say(JSON.stringify(stats));
  return stats;
}

Object.assign(window, { exportTest: { run, stop: () => stopper.abort(), ready } });
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-kind]")) button.onclick = () => run(button.dataset.kind as keyof typeof kinds).catch((e) => say(String(e)));
document.querySelector<HTMLButtonElement>("#stop")!.onclick = () => stopper.abort();
ready.then(
  (version) => (log.textContent = `Faust ${version} ready.`),
  (e) => (log.textContent = String(e)),
);

// When a module this page uses is edited, take the new one in place: a full reload would throw away an export that is running
import.meta.hot?.accept();
