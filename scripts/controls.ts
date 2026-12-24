// Writes src/instruments/controls.json: the controls of every bundled
// instrument, as the Faust compiler reports them. The server and the song
// guide read it, so that neither has to compile an instrument to know what
// can be set on it. Run with `npm run controls` after changing an instrument;
// `npm test` fails when the file is out of date.

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { FaustCompiler, FaustPolyDspGenerator, LibFaust, instantiateFaustModule } from "@grame/faustwasm/dist/esm/index.js";
import FaustModule from "@grame/faustwasm/libfaust-wasm/libfaust-wasm.mjs";
import { controlsOf } from "../src/song/params.ts";
import type { ControlInfo } from "../src/song/params.ts";

const lib = new URL("../node_modules/@grame/faustwasm/libfaust-wasm/", import.meta.url);
const dir = new URL("../src/instruments/", import.meta.url);

/** The controls of every instrument in list.json, by id. */
export async function bundledControls(compiler?: FaustCompiler): Promise<Record<string, ControlInfo[]>> {
  compiler ??= new FaustCompiler(
    new LibFaust(
      await instantiateFaustModule(FaustModule, {
        wasm: fs.readFileSync(new URL("libfaust-wasm.wasm", lib)),
        data: fs.readFileSync(new URL("libfaust-wasm.data", lib)),
      }),
    ),
  );
  const list: { id: string }[] = JSON.parse(fs.readFileSync(new URL("list.json", dir), "utf8"));
  const out: Record<string, ControlInfo[]> = {};
  for (const { id } of list) {
    const generator = new FaustPolyDspGenerator();
    await generator.compile(compiler, id, fs.readFileSync(new URL(`${id}.dsp`, dir), "utf8"), "-ftz 2");
    const ui = [...JSON.parse(generator.voiceFactory!.json).ui, ...(generator.effectFactory ? JSON.parse(generator.effectFactory.json).ui : [])];
    out[id] = controlsOf(ui);
  }
  return out;
}

export const controlsFile = new URL("controls.json", dir);
export const print = (controls: Record<string, ControlInfo[]>): string => `${JSON.stringify(controls, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) fs.writeFileSync(controlsFile, print(await bundledControls()));
