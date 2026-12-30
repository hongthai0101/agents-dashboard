import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { raySpheres, writeSpin } from './instances';
import type { V3 } from './layout';

describe('writeSpin', () => {
  it('writes the same matrix three.js composes', () => {
    const axis = new THREE.Vector3(1, -2, 0.5).normalize(), out = new Float32Array(32);
    writeSpin(out, 16, [3, 4, 5], axis.toArray() as V3, 1.3, 7);
    const want = new THREE.Matrix4().compose(new THREE.Vector3(3, 4, 5), new THREE.Quaternion().setFromAxisAngle(axis, 1.3), new THREE.Vector3(7, 7, 7));
    want.elements.forEach((v, i) => expect(out[16 + i]).toBeCloseTo(v, 4));
  });
});

describe('raySpheres', () => {
  const m = new Float32Array(48);
  ([[0, 0, -50], [0, 0, -20], [30, 0, -10]] as V3[]).forEach((p, i) => writeSpin(m, i * 16, p, [0, 1, 0], i, 5));
  const ray = (x: number, dz = -1) => new THREE.Ray(new THREE.Vector3(x, 0, 0), new THREE.Vector3(0, 0, dz));

  it('returns the nearest ball in front', () => {
    const hit = raySpheres(ray(0), m, 3)!;
    expect(hit.instanceId).toBe(1);
    expect(hit.distance).toBeCloseTo(15, 3);
  });
  it('misses beside and behind, and ignores instances past the count', () => {
    expect(raySpheres(ray(12), m, 3)).toBeNull();
    expect(raySpheres(ray(0, 1), m, 3)).toBeNull();
    expect(raySpheres(ray(30), m, 2)).toBeNull();
  });
});
