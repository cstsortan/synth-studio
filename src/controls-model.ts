// Turns the UI description the Faust compiler emits for a program (the "ui"
// of its JSON) into the controls the page draws. Pure: no DOM, no audio.

/** One item of a Faust UI description, as the compiler writes it. */
export interface FaustItem {
  type: string;
  label: string;
  address?: string;
  init?: number;
  min?: number;
  max?: number;
  step?: number;
  meta?: Record<string, string | undefined>[];
  items?: FaustItem[];
}

export type ControlKind = "knob" | "slider" | "number" | "toggle" | "button" | "choice" | "meter";

export interface Control {
  /** The parameter path to write to, e.g. /Glasswire/string/brightness */
  address: string;
  label: string;
  kind: ControlKind;
  min: number;
  max: number;
  step: number;
  init: number;
  unit: string;
  scale: "linear" | "log" | "exp";
  tooltip: string;
  /** For kind "choice": what each value is called */
  options: { label: string; value: number }[];
}

export interface Section {
  /** The Faust group the controls sit in; "" for controls outside any group */
  label: string;
  controls: Control[];
}

// A polyphonic instrument's pitch, loudness and note on/off are played, not set
const PLAYED = /\/(freq|gain|gate|key|vel|velocity)$/;

const metaOf = (item: FaustItem): Record<string, string> => {
  const meta: Record<string, string> = {};
  for (const entry of item.meta ?? []) for (const [k, v] of Object.entries(entry)) meta[k] = v ?? "";
  return meta;
};

/** `menu{'Sine':0;'Saw':1}` or `radio{...}` to its options */
export function parseChoices(style: string): { label: string; value: number }[] {
  const body = /^(?:menu|radio)\s*\{(.*)\}\s*$/.exec(style)?.[1];
  if (!body) return [];
  return [...body.matchAll(/'([^']*)'\s*:\s*(-?[\d.]+)/g)].map((m) => ({ label: m[1], value: Number(m[2]) }));
}

function controlOf(item: FaustItem): Control | null {
  if (!item.address || PLAYED.test(item.address)) return null;
  const meta = metaOf(item);
  if (meta.hidden === "1") return null;
  const style = meta.style ?? "";
  const options = parseChoices(style);
  let kind: ControlKind;
  if (item.type === "button") kind = "button";
  else if (item.type === "checkbox") kind = "toggle";
  else if (item.type === "hbargraph" || item.type === "vbargraph") kind = "meter";
  else if (item.type === "hslider" || item.type === "vslider" || item.type === "nentry") {
    kind = options.length ? "choice" : style === "knob" ? "knob" : item.type === "nentry" ? "number" : "slider";
  } else return null; // soundfile and anything newer than this page

  const binary = kind === "button" || kind === "toggle";
  const min = binary ? 0 : (item.min ?? 0);
  const max = binary ? 1 : (item.max ?? 1);
  const scale = meta.scale === "log" && min > 0 && max > min ? "log" : meta.scale === "exp" ? "exp" : "linear";
  return {
    address: item.address,
    label: item.label,
    kind,
    min,
    max,
    step: binary ? 1 : (item.step ?? 0),
    init: Math.min(max, Math.max(min, item.init ?? min)),
    unit: meta.unit ?? "",
    scale,
    tooltip: meta.tooltip ?? "",
    options,
  };
}

/**
 * The sections of controls for a program's UI. Each group that directly
 * holds controls becomes a section, in the order Faust lists them. Faust
 * wraps a program's controls in a group named after the program, unless they
 * already share one group: an outermost group called `program` therefore
 * gives the section of controls that sit in no group, with no label.
 */
export function controlsFromUI(ui: FaustItem[], program = ""): Section[] {
  const sections: Section[] = [];
  const walk = (group: FaustItem, depth: number): void => {
    const own: Control[] = [];
    const after: FaustItem[] = [];
    for (const item of group.items ?? []) {
      if (item.items) after.push(item);
      else {
        const control = controlOf(item);
        if (control) own.push(control);
      }
    }
    if (own.length) sections.push({ label: depth === 0 && group.label === program ? "" : group.label, controls: own });
    for (const child of after) walk(child, depth + 1);
  };
  for (const root of ui) walk(root, 0);
  return sections;
}

const clamp01 = (t: number): number => Math.min(1, Math.max(0, t));

/** A control's value as a position 0..1 along its travel. */
export function toPosition(c: Control, value: number): number {
  if (c.max <= c.min) return 0;
  const v = Math.min(c.max, Math.max(c.min, value));
  if (c.scale === "log") return Math.log(v / c.min) / Math.log(c.max / c.min);
  const t = (v - c.min) / (c.max - c.min);
  return c.scale === "exp" ? Math.expm1(t * 3) / Math.expm1(3) : t;
}

/** The value at a position 0..1 along a control's travel, snapped to its step. */
export function fromPosition(c: Control, position: number): number {
  const t = clamp01(position);
  let v: number;
  if (c.scale === "log") v = c.min * (c.max / c.min) ** t;
  else if (c.scale === "exp") v = c.min + ((c.max - c.min) * Math.log1p(t * Math.expm1(3))) / 3;
  else v = c.min + (c.max - c.min) * t;
  return snap(c, v);
}

/** Clamp to the control's range and round to its step. */
export function snap(c: Control, value: number): number {
  let v = value;
  if (c.step > 0) v = c.min + Math.round((v - c.min) / c.step) * c.step;
  v = Math.min(c.max, Math.max(c.min, v));
  // Rounding to a decimal step leaves 0.30000000000000004 behind
  return Number(v.toFixed(decimals(c.step) + 2));
}

const decimals = (step: number): number => {
  if (!(step > 0) || step >= 1) return 0;
  return Math.min(6, Math.ceil(-Math.log10(step) - 1e-9));
};

/** "1.20 kHz", "350 ms", "0.62" */
export function formatValue(c: Control, value: number): string {
  if (c.kind === "choice") return c.options.find((o) => o.value === value)?.label ?? String(value);
  if (c.unit === "Hz" && Math.abs(value) >= 1000) return `${(value / 1000).toFixed(2)} kHz`;
  if (c.unit === "s" && Math.abs(value) < 1) return `${Math.round(value * 1000)} ms`;
  const span = c.max - c.min;
  const places = Math.min(decimals(c.step), span >= 100 ? 0 : span >= 10 ? 1 : 2);
  const text = value.toFixed(places);
  return c.unit ? `${text} ${c.unit}` : text;
}
