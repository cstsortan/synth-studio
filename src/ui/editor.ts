// The Faust source editor: CodeMirror with a small Faust highlighter, and a
// mark on the line the compiler complains about.

import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, keymap } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { EditorView, basicSetup } from "codemirror";

const WORDS = new Set(
  "process effect import declare library component environment with letrec where case par seq sum prod inputs outputs route ondemand".split(" "),
);
const BUILT_IN = new Set(
  "button checkbox hslider vslider nentry hgroup vgroup tgroup hbargraph vbargraph attach mem prefix int float rdtable rwtable select2 select3 waveform soundfile ffunction fconstant fvariable min max abs pow sqrt sin cos tan asin acos atan atan2 exp log log10 floor ceil rint round fmod remainder".split(
    " ",
  ),
);

const faust = StreamLanguage.define<{ comment: boolean }>({
  startState: () => ({ comment: false }),
  token(stream, state) {
    if (state.comment) {
      if (stream.skipTo("*/")) {
        stream.next();
        stream.next();
        state.comment = false;
      } else stream.skipToEnd();
      return "comment";
    }
    if (stream.eatSpace()) return null;
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*")) {
      state.comment = true;
      return "comment";
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return "string";
    if (stream.match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?f?/)) return "number";
    // A library prefix such as `os.` or `fi.`
    if (stream.match(/^[a-z][a-z0-9]?(?=\.[A-Za-z_])/)) return "namespace";
    const word = stream.match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (word) {
      const text = (word as RegExpMatchArray)[0];
      return WORDS.has(text) ? "keyword" : BUILT_IN.has(text) ? "atom" : "variableName";
    }
    if (stream.match(/^(?:<:|:>|[:,~@'+\-*/%^|&<>=!])/)) return "operator";
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
});

// Colours come from the page's CSS variables, so the code takes the instrument's colour too
const colours = HighlightStyle.define([
  { tag: tags.comment, color: "var(--dust)", fontStyle: "italic" },
  { tag: tags.keyword, color: "var(--accent)" },
  { tag: tags.atom, color: "var(--accent-soft)" },
  { tag: tags.string, color: "var(--sand)" },
  { tag: tags.number, color: "var(--pale)" },
  { tag: tags.namespace, color: "var(--dust-bright)" },
  { tag: tags.operator, color: "var(--dust-bright)" },
]);

const markLine = StateEffect.define<number>();
const badLine = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    let next = tr.docChanged ? Decoration.none : marks;
    for (const effect of tr.effects) {
      if (!effect.is(markLine)) continue;
      const line = effect.value;
      next = line >= 1 && line <= tr.state.doc.lines ? Decoration.set([Decoration.line({ class: "cm-bad-line" }).range(tr.state.doc.line(line).from)]) : Decoration.none;
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export interface Editor {
  /** Replace the whole text, without calling `onEdit` */
  setText(text: string): void;
  getText(): string;
  /** Mark a 1-based line as the one in error; 0 clears the mark */
  markError(line: number): void;
}

export function createEditor(parent: HTMLElement, onEdit: (text: string) => void, onRunNow: () => void): Editor {
  let quiet = false;
  const view = new EditorView({
    parent,
    extensions: [
      keymap.of([
        {
          key: "Mod-Enter",
          run: () => {
            onRunNow();
            return true;
          },
        },
      ]),
      basicSetup,
      faust,
      syntaxHighlighting(colours),
      badLine,
      EditorView.contentAttributes.of({ "aria-label": "Faust source of the instrument", spellcheck: "false" }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !quiet) onEdit(update.state.doc.toString());
      }),
    ],
  });
  return {
    setText(text) {
      quiet = true;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 }, scrollIntoView: true });
      quiet = false;
    },
    getText: () => view.state.doc.toString(),
    markError(line) {
      view.dispatch({ effects: markLine.of(line) });
    },
  };
}
