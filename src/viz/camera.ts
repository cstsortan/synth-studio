// A small orbiting camera. Column-major 4x4 matrices, as WebGPU expects, with
// clip-space depth 0..1.

export type Mat4 = Float32Array;

function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  return out;
}

function perspective(fovY: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovY / 2);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = far / (near - far);
  out[11] = -1;
  out[14] = (far * near) / (near - far);
  return out;
}

function lookAt(eye: number[], target: number[], up: number[]): Mat4 {
  const z = normalize([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]);
  const x = normalize(cross(up, z));
  const y = cross(z, x);
  // prettier-ignore
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -dot(x, eye), -dot(y, eye), -dot(z, eye), 1,
  ]);
}

const dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (v: number[]): number[] => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

/** The camera's field of view, radians */
export const FOV = 0.62;

export interface Orbit {
  /** Turn around the plate, radians */
  yaw: number;
  /** Height above the plate's plane, radians: 0 edge-on, π/2 straight down */
  pitch: number;
}

/** Where the eye of `plateCamera` is. */
export function plateEye(orbit: Orbit, aspect: number, centreY: number): [number, number, number] {
  // Far enough back that the plate fits, seen corner on, in the room left
  // above the floor, however narrow the picture, with air around it for the
  // sand that leaps off its corners
  const reach = 2 * Math.tan(FOV / 2);
  const distance = Math.max((3.2 * Math.sin(orbit.pitch) + 0.3) / (reach * (1 - centreY)), 3.4 / (reach * aspect));
  return [Math.sin(orbit.yaw) * Math.cos(orbit.pitch) * distance, Math.sin(orbit.pitch) * distance, Math.cos(orbit.yaw) * Math.cos(orbit.pitch) * distance];
}

/**
 * View-projection matrix for a plate spanning -1..1 in x and z, seen from an
 * orbiting eye. `centreY` moves the plate up the picture (in clip units, 0
 * centre, 1 top) to leave room below it.
 */
export function plateCamera(orbit: Orbit, aspect: number, centreY: number): Mat4 {
  const viewProj = multiply(perspective(FOV, aspect, 0.1, 50), lookAt(plateEye(orbit, aspect, centreY), [0, 0, 0], [0, 1, 0]));
  // Slide the whole picture up: clip.y += centreY * clip.w
  const out = new Float32Array(viewProj);
  for (let c = 0; c < 4; c++) out[c * 4 + 1] += centreY * viewProj[c * 4 + 3];
  return out;
}

/** Project a world point with a view-projection matrix to clip x, y in -1..1, plus w. */
export function project(m: Mat4, x: number, y: number, z: number, out: Float32Array): Float32Array {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  out[0] = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
  out[1] = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
  out[2] = w;
  return out;
}
