/** Small maths for the instanced nodes, writing straight into the matrix buffer: this runs for every node on every frame. */
import type { Ray } from 'three';
import type { V3 } from './layout';

/** Write the matrix "turn by `angle` about unit `axis`, scale by r, move to p" at offset o (column-major, 16 numbers). */
export function writeSpin(m: Float32Array, o: number, p: V3, axis: V3, angle: number, r: number): void {
  const [x, y, z] = axis, s = Math.sin(angle) * r, c = Math.cos(angle) * r, k = r - c;
  m[o] = x * x * k + c; m[o + 1] = x * y * k + z * s; m[o + 2] = x * z * k - y * s; m[o + 3] = 0;
  m[o + 4] = x * y * k - z * s; m[o + 5] = y * y * k + c; m[o + 6] = y * z * k + x * s; m[o + 7] = 0;
  m[o + 8] = x * z * k + y * s; m[o + 9] = y * z * k - x * s; m[o + 10] = z * z * k + c; m[o + 11] = 0;
  m[o + 12] = p[0]; m[o + 13] = p[1]; m[o + 14] = p[2]; m[o + 15] = 1;
}

/** The nearest ball a ray hits, taking each instance matrix as a ball (centre = its position, radius = its scale). */
export function raySpheres(ray: Ray, m: ArrayLike<number>, count: number): { distance: number; instanceId: number } | null {
  const { origin: a, direction: d } = ray;
  let best = Infinity, id = -1;
  for (let i = 0, o = 0; i < count; i++, o += 16) {
    const r2 = m[o] * m[o] + m[o + 1] * m[o + 1] + m[o + 2] * m[o + 2];
    const x = m[o + 12] - a.x, y = m[o + 13] - a.y, z = m[o + 14] - a.z;
    const along = x * d.x + y * d.y + z * d.z, off2 = x * x + y * y + z * z - along * along;
    if (r2 === 0 || off2 > r2) continue;
    const t = along - Math.sqrt(r2 - off2);
    if (t > 0 && t < best) { best = t; id = i; }
  }
  return id < 0 ? null : { distance: best, instanceId: id };
}
