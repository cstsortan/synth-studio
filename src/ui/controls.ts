// Draws the controls of the running instrument: one knob, slider, switch,
// button, menu or meter for each control its Faust source declares.

import { formatValue, fromPosition, snap, toPosition } from "../controls-model.ts";
import type { Control, Section } from "../controls-model.ts";

const SVG = "http://www.w3.org/2000/svg";
/** The knob's arc: three quarters of a circle of radius 17 */
const ARC = 2 * Math.PI * 17 * 0.75;

export interface ControlPanel {
  /**
   * Rebuild for a set of controls. `valueOf` gives a control's current value if it has one.
   * Nothing is rebuilt when the controls and `stamp` are what they were: pass a
   * stamp that changes whenever the values should be read again.
   */
  show(sections: Section[], valueOf: (address: string) => number | undefined, stamp?: string): void;
  /** A meter's new reading */
  meter(address: string, value: number): void;
}

export function createControlPanel(root: HTMLElement, onChange: (address: string, value: number) => void): ControlPanel {
  let shown = "";
  const meters = new Map<string, { fill: HTMLElement; control: Control }>();

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  function knob(c: Control, start: number): HTMLElement {
    let value = start;
    const wrap = el("div", "knob");
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "slider");
    wrap.setAttribute("aria-label", c.label);
    wrap.setAttribute("aria-valuemin", String(c.min));
    wrap.setAttribute("aria-valuemax", String(c.max));
    if (c.tooltip) wrap.title = c.tooltip;

    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 44 44");
    svg.setAttribute("aria-hidden", "true");
    const arc = (className: string): SVGCircleElement => {
      const circle = document.createElementNS(SVG, "circle");
      circle.setAttribute("class", className);
      circle.setAttribute("cx", "22");
      circle.setAttribute("cy", "22");
      circle.setAttribute("r", "17");
      svg.append(circle);
      return circle;
    };
    arc("knob-track").setAttribute("stroke-dasharray", `${ARC} 1000`);
    const filled = arc("knob-fill");
    const hand = document.createElementNS(SVG, "line");
    hand.setAttribute("class", "knob-hand");
    hand.setAttribute("x1", "22");
    hand.setAttribute("y1", "22");
    hand.setAttribute("x2", "22");
    hand.setAttribute("y2", "9");
    svg.append(hand);

    const name = el("span", "control-name", c.label);
    const reading = el("output", "control-value");
    wrap.append(svg, name, reading);

    const paint = (): void => {
      const t = toPosition(c, value);
      filled.setAttribute("stroke-dasharray", `${ARC * t} 1000`);
      hand.setAttribute("transform", `rotate(${-135 + 270 * t} 22 22)`);
      reading.textContent = formatValue(c, value);
      wrap.setAttribute("aria-valuenow", String(value));
      wrap.setAttribute("aria-valuetext", reading.textContent);
    };
    const set = (next: number): void => {
      const snapped = snap(c, next);
      if (snapped === value) return;
      value = snapped;
      paint();
      onChange(c.address, value);
    };
    const move = (by: number): void => set(fromPosition(c, toPosition(c, value) + by));

    let lastY = 0;
    wrap.addEventListener("pointerdown", (e) => {
      wrap.setPointerCapture(e.pointerId);
      lastY = e.clientY;
      wrap.classList.add("is-held");
      e.preventDefault();
      wrap.focus();
    });
    wrap.addEventListener("pointermove", (e) => {
      if (!wrap.hasPointerCapture(e.pointerId)) return;
      // Drag up to turn it up; hold Shift for fine movements
      move(((lastY - e.clientY) / 180) * (e.shiftKey ? 0.2 : 1));
      lastY = e.clientY;
    });
    const release = (): void => wrap.classList.remove("is-held");
    wrap.addEventListener("pointerup", release);
    wrap.addEventListener("pointercancel", release);
    wrap.addEventListener("dblclick", () => set(c.init));
    wrap.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        move(-Math.sign(e.deltaY) * (e.shiftKey ? 0.004 : 0.02));
      },
      { passive: false },
    );
    wrap.addEventListener("keydown", (e) => {
      const fine = e.shiftKey ? 0.2 : 1;
      const by: Record<string, number> = { ArrowUp: 0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowLeft: -0.02, PageUp: 0.1, PageDown: -0.1 };
      if (e.key in by) move(by[e.key] * fine);
      else if (e.key === "Home") set(c.min);
      else if (e.key === "End") set(c.max);
      else if (e.key === "Backspace" || e.key === "Delete") set(c.init);
      else return;
      e.preventDefault();
    });
    paint();
    return wrap;
  }

  function slider(c: Control, start: number): HTMLElement {
    const wrap = el("label", "slider");
    const name = el("span", "control-name", c.label);
    const reading = el("output", "control-value", formatValue(c, start));
    const input = el("input");
    input.type = "range";
    input.min = "0";
    input.max = "1";
    input.step = "0.001";
    input.value = String(toPosition(c, start));
    if (c.tooltip) wrap.title = c.tooltip;
    input.addEventListener("input", () => {
      const value = fromPosition(c, Number(input.value));
      reading.textContent = formatValue(c, value);
      onChange(c.address, value);
    });
    input.addEventListener("dblclick", () => {
      input.value = String(toPosition(c, c.init));
      input.dispatchEvent(new Event("input"));
    });
    wrap.append(name, reading, input);
    return wrap;
  }

  function number(c: Control, start: number): HTMLElement {
    const wrap = el("label", "number");
    const input = el("input");
    input.type = "number";
    input.min = String(c.min);
    input.max = String(c.max);
    if (c.step > 0) input.step = String(c.step);
    input.value = String(start);
    input.addEventListener("change", () => {
      const value = snap(c, Number(input.value) || 0);
      input.value = String(value);
      onChange(c.address, value);
    });
    wrap.append(el("span", "control-name", c.unit ? `${c.label} (${c.unit})` : c.label), input);
    return wrap;
  }

  function toggle(c: Control, start: number): HTMLElement {
    const button = el("button", "switch", c.label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(start > 0));
    button.addEventListener("click", () => {
      const on = button.getAttribute("aria-pressed") !== "true";
      button.setAttribute("aria-pressed", String(on));
      onChange(c.address, on ? 1 : 0);
    });
    return button;
  }

  // A Faust button is 1 for as long as it is held down
  function momentary(c: Control): HTMLElement {
    const button = el("button", "push", c.label);
    button.type = "button";
    const set = (on: boolean): void => {
      button.classList.toggle("is-held", on);
      onChange(c.address, on ? 1 : 0);
    };
    button.addEventListener("pointerdown", (e) => {
      button.setPointerCapture(e.pointerId);
      set(true);
    });
    button.addEventListener("pointerup", () => set(false));
    button.addEventListener("pointercancel", () => set(false));
    button.addEventListener("keydown", (e) => {
      if ((e.key === " " || e.key === "Enter") && !e.repeat) set(true);
    });
    button.addEventListener("keyup", (e) => {
      if (e.key === " " || e.key === "Enter") set(false);
    });
    return button;
  }

  function choice(c: Control, start: number): HTMLElement {
    const wrap = el("label", "choice");
    const select = el("select");
    for (const option of c.options) select.append(new Option(option.label, String(option.value), false, option.value === start));
    select.addEventListener("change", () => onChange(c.address, Number(select.value)));
    wrap.append(el("span", "control-name", c.label), select);
    return wrap;
  }

  function meter(c: Control): HTMLElement {
    const wrap = el("div", "meter");
    const bar = el("div", "meter-bar");
    const fill = el("div", "meter-fill");
    bar.append(fill);
    wrap.append(el("span", "control-name", c.label), bar);
    meters.set(c.address, { fill, control: c });
    return wrap;
  }

  return {
    show(sections, valueOf, stamp = "") {
      // An edit that leaves the controls as they were should not rebuild them under the pointer
      const signature = stamp + JSON.stringify(sections);
      if (signature === shown) return;
      shown = signature;
      meters.clear();
      root.replaceChildren();
      if (!sections.length) {
        root.append(el("p", "no-controls", "This instrument declares no controls. Add an hslider to its source and one appears here."));
        return;
      }
      for (const section of sections) {
        const group = el("section", "group");
        if (section.label) group.append(el("h3", "", section.label));
        const body = el("div", "group-body");
        for (const c of section.controls) {
          const start = valueOf(c.address) ?? c.init;
          const build = { knob, slider, number, toggle, button: momentary, choice, meter }[c.kind];
          body.append(build(c, start));
        }
        group.append(body);
        root.append(group);
      }
    },
    meter(address, value) {
      const m = meters.get(address);
      if (m) m.fill.style.transform = `scaleX(${Math.min(1, Math.max(0, (value - m.control.min) / (m.control.max - m.control.min || 1)))})`;
    },
  };
}
