// What every renderer (the sand on WebGPU or WebGL2, and the 2D canvas as a last resort) is asked to draw.

import type { Frame } from "./features.ts";

/** A box in CSS pixels, measured from the top left of the canvas */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface View {
  /** The instrument's colour, sRGB 0..1 */
  accent: [number, number, number];
  /** Where the eye is, radians: around the plate, and above it */
  yaw: number;
  pitch: number;
  /** Where the waveform and the spectrum go */
  scope: Box;
  spectrum: Box;
  /** Height in CSS pixels at the bottom of the canvas that the plate keeps clear of */
  floor: number;
}

export interface Renderer {
  readonly name: "WebGPU" | "WebGL2" | "Canvas";
  /** Grains of sand being simulated */
  readonly grains: number;
  draw(frame: Frame, view: View): void;
}

/**
 * For a picture that is not on the page (the video): the canvas keeps the
 * pixel size its owner gave it, and the sand is scattered by `random`, so the
 * same song gives the same picture.
 */
export interface Fixed {
  /** Canvas pixels to one CSS pixel, the unit of the boxes in `View` */
  ratio: number;
  /** In place of Math.random */
  random: () => number;
}

/** The pale colour of resting sand, sRGB 0..1 */
export const SAND: [number, number, number] = [0.925, 0.89, 0.82];

export const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export const hexToRgb = (hex: string): [number, number, number] => {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/** Size the canvas' pixel grid to its box on the page. Returns the device pixel ratio used. */
export function fitCanvas(canvas: HTMLCanvasElement, maxRatio = 2): number {
  const ratio = Math.min(maxRatio, window.devicePixelRatio || 1);
  const w = Math.max(2, Math.round(canvas.clientWidth * ratio));
  const h = Math.max(2, Math.round(canvas.clientHeight * ratio));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return ratio;
}

/** How far the plate's surface rises and falls, in plate units, signed: it swings with time. */
export const liftOf = (frame: Frame): number => 0.06 * frame.drive * Math.sin(frame.time * 17);
