// The names a song uses for an instrument's controls. Pure.
//
// Faust addresses a control by a path that starts with the program's name
// (/Glasswire/string/brightness). A song says "string/brightness": the path
// without that first step. A control that sits outside the program's own
// group, as a shared effect's can, keeps its whole path (room/reverb).

import type { FaustItem } from "../controls-model.ts";

export interface ControlInfo {
  /** What a song calls it: string/brightness */
  key: string;
  /** Where Faust has it: /Glasswire/string/brightness */
  address: string;
  min: number;
  max: number;
  init: number;
  step: number;
  unit: string;
}

const PLAYED = /\/(freq|gain|gate|key|vel|velocity)$/;
const SET = new Set(["hslider", "vslider", "nentry", "checkbox", "button"]);

/** The controls a song can set, from the "ui" of a compiled instrument (voice and effect together). */
export function controlsOf(ui: FaustItem[]): ControlInfo[] {
  const items: FaustItem[] = [];
  const walk = (list: FaustItem[]): void => {
    for (const item of list) {
      if (item.items) walk(item.items);
      else if (item.address) items.push(item);
    }
  };
  walk(ui);
  // Faust leaves a control the program never uses out of the UI, so a drum or a texture may have no freq: any of the played three names the program
  const root = items.find((i) => /\/(freq|gate|gain)$/.test(i.address!))?.address!.split("/")[1] ?? "";
  return items
    .filter((i) => SET.has(i.type) && !PLAYED.test(i.address!))
    .map((i) => {
      const address = i.address!;
      const binary = i.type === "checkbox" || i.type === "button";
      const min = binary ? 0 : (i.min ?? 0);
      const max = binary ? 1 : (i.max ?? 1);
      return {
        key: root && address.startsWith(`/${root}/`) ? address.slice(root.length + 2) : address.slice(1),
        address,
        min,
        max,
        init: Math.min(max, Math.max(min, i.init ?? min)),
        step: binary ? 1 : (i.step ?? 0),
        unit: (i.meta ?? []).map((m) => m.unit).find((u) => u !== undefined) ?? "",
      };
    });
}
