// The Faust compiler (libfaust, itself compiled to WebAssembly) runs here, off
// the main thread, so that compiling an instrument never stalls the picture.
// It turns Faust source into WebAssembly modules; the audio thread runs them.

import { FaustCompiler, FaustPolyDspGenerator, LibFaust, instantiateFaustModule } from "@grame/faustwasm";
import type { FaustDspFactory } from "@grame/faustwasm";
import FaustModule from "@grame/faustwasm/libfaust-wasm/libfaust-wasm.mjs";
import dataURL from "@grame/faustwasm/libfaust-wasm/libfaust-wasm.data?url";
import wasmURL from "@grame/faustwasm/libfaust-wasm/libfaust-wasm.wasm?url";
import { effectProbe, parseError } from "./faust-errors.ts";
import type { FaustError } from "./faust-errors.ts";
import type { CompileReply, CompileRequest, CompiledFactory } from "./protocol.ts";

// Flush denormals: decaying filters otherwise slow to a crawl near silence
const ARGS = "-ftz 2";

const compiler = instantiateFaustModule(FaustModule, { wasm: wasmURL, data: dataURL }).then((module) => new FaustCompiler(new LibFaust(module)));

compiler.then(
  (c) => postMessage({ type: "ready", version: c.version() } satisfies CompileReply),
  (e) => postMessage({ type: "failed", message: String(e?.message ?? e) } satisfies CompileReply),
);

const strip = (f: FaustDspFactory | null): CompiledFactory | null => f && { module: f.module, json: f.json, poly: f.poly, shaKey: f.shaKey };

// libfaust reports each failed compile on the console too; the page shows the message itself
console.warn = () => {};

onmessage = async (e: MessageEvent<CompileRequest>) => {
  const { id, name, code } = e.data;
  const started = performance.now();
  try {
    const c = await compiler;
    const generator = new FaustPolyDspGenerator();
    await generator.compile(c, name, code, ARGS);
    if (!generator.voiceFactory) throw new Error("The compiler returned no program.");
    // An `effect` that fails to compile is dropped without a word: ask why
    let warning: FaustError | null = null;
    if (!generator.effectFactory && /^\s*effect\s*=/m.test(code)) {
      const probe = effectProbe(code);
      try {
        await c.createPolyDSPFactory(name, probe.code, ARGS);
      } catch (err) {
        warning = parseError(String((err as Error)?.message ?? err), probe.lineOffset);
      }
    }
    postMessage({
      type: "compiled",
      id,
      voice: strip(generator.voiceFactory)!,
      effect: strip(generator.effectFactory),
      mixer: generator.mixerModule,
      ms: performance.now() - started,
      warning,
    } satisfies CompileReply);
  } catch (err) {
    postMessage({ type: "error", id, ...parseError(String((err as Error)?.message ?? err), 0) } satisfies CompileReply);
  }
};
