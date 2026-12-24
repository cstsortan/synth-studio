// Messages between the page and the compiler worker.

import type { FaustError } from "./faust-errors.ts";

export interface CompileRequest {
  id: number;
  /** Names the program in error messages */
  name: string;
  /** Faust source */
  code: string;
}

/** A compiled Faust program: the WebAssembly module and the JSON that describes its controls */
export interface CompiledFactory {
  module: WebAssembly.Module;
  json: string;
  poly: boolean;
  shaKey: string;
}

export type CompileReply =
  | { type: "ready"; version: string }
  | { type: "failed"; message: string }
  | {
      type: "compiled";
      id: number;
      voice: CompiledFactory;
      /** The program's `effect`, shared by all voices, if it defines one */
      effect: CompiledFactory | null;
      /** Sums the voices; ships with the compiler */
      mixer: WebAssembly.Module;
      ms: number;
      /** Why the `effect` was left out, when it was */
      warning: FaustError | null;
    }
  | ({ type: "error"; id: number } & FaustError);
