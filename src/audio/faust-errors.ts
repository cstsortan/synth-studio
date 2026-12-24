// Reading the Faust compiler's error messages. Pure.

export interface FaustError {
  /** What went wrong, without the file and line prefix */
  message: string;
  /** 1-based line in the source the user sees, or 0 when the compiler names none */
  line: number;
}

/**
 * "Glasswire:12 : ERROR : undefined symbol : foo" to its line and message.
 * `lineOffset` is how many lines were put in front of the user's source
 * before it was compiled.
 */
export function parseError(raw: string, lineOffset: number): FaustError {
  const text = raw.trim();
  // An error with no place in the source is given line -1, and a file name of question marks
  const located = /^[^\n]*?:\s*(-?\d+)\s*:\s*ERROR\s*:\s*([\s\S]*)$/.exec(text);
  if (located) return { message: tidy(located[2]), line: Math.max(0, Number(located[1]) - lineOffset) };
  return { message: tidy(text.replace(/^ERROR\s*:\s*/, "")) || "The compiler stopped without saying why.", line: 0 };
}

const tidy = (s: string): string => s.trim().replace(/\s*\n\s*/g, "\n");

/**
 * A program that is only the user's `effect`, which is how a polyphonic
 * instrument's shared effect is compiled. Used to learn why one failed.
 */
export function effectProbe(code: string): { code: string; lineOffset: number } {
  return { code: `dsp_code = environment{\n${code}\n};\nprocess = dsp_code.effect;`, lineOffset: 1 };
}
