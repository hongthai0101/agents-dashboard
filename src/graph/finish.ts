/**
 * How a node looks at each stage: rough and raw when nobody has started it, polished when it's done.
 *
 *   backlog   raw ore: jagged low-poly rock, matte, dull glow
 *   progress  being cut: fewer, cleaner facets, a little sheen
 *   pr        nearly there: fine facets, glossy
 *   merged    finished: a smooth polished sphere, bright and metallic
 *
 * Faceted shapes need light to read, so these use a lit material; their own status colour is added
 * back as emissive glow (see makeFinishMaterial) so they still bloom like before.
 */
import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Stage } from '../../shared/types';

export const FINISH_STAGES: Stage[] = ['backlog', 'progress', 'pr', 'merged'];

interface Finish { geo: () => THREE.BufferGeometry; flat: boolean; rough: number; metal: number; emit: number; spin: number }
export const FINISH: Record<Stage, Finish> = {
  backlog: { geo: () => rock(1, 0.24, 7), flat: true, rough: 1, metal: 0, emit: 0.3, spin: 0.18 },
  progress: { geo: () => rock(1, 0.1, 13), flat: true, rough: 0.65, metal: 0.1, emit: 0.5, spin: 0.25 },
  pr: { geo: () => weld(new THREE.IcosahedronGeometry(1, 2)), flat: true, rough: 0.35, metal: 0.2, emit: 0.65, spin: 0.3 },
  merged: { geo: () => new THREE.SphereGeometry(1, 16, 10), flat: false, rough: 0.12, metal: 0.3, emit: 1.15, spin: 0 },
};

/**
 * An icosahedron with each corner pushed in or out: a rough stone. The offset is a function of the
 * corner's position, so faces that share a corner still meet (no cracks).
 */
function rock(r: number, rough: number, seed: number): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(r, 1);
  const p = g.attributes.position as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const h = Math.sin(Math.round(v.x * 1e3) * 12.9898 + Math.round(v.y * 1e3) * 78.233 + Math.round(v.z * 1e3) * 37.719 + seed) * 43758.5453;
    const k = 1 + (h - Math.floor(h) - 0.5) * 2 * rough;
    p.setXYZ(i, v.x * k, v.y * k, v.z * k);
  }
  return weld(g);
}

/** Share the corners faces have in common: the same shape with about a sixth of the vertices for the GPU to transform. */
function weld(g: THREE.BufferGeometry): THREE.BufferGeometry {
  g.deleteAttribute('normal'); g.deleteAttribute('uv');
  const w = mergeVertices(g, 1e-3);
  w.computeVertexNormals();
  return w;
}

/**
 * The glow around a node: a flat additive disc that always faces the camera, moved to the front of the ball it stands
 * for so it also tints the node. Looks like the sphere it replaces, with a fraction of the triangles.
 */
export function makeHaloMaterial(): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace('#include <project_vertex>', `
	vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
	float haloR = instanceMatrix[0][0];
	mvPosition.xy *= (mvPosition.z + haloR) / mvPosition.z; // nearer, but at the same place and size on screen
	mvPosition.xy += position.xy * haloR * (mvPosition.z + haloR) / mvPosition.z;
	mvPosition.z += haloR;
	gl_Position = projectionMatrix * mvPosition;`);
  };
  m.customProgramCacheKey = () => 'halo';
  return m;
}

/** Lit material whose per-instance colour also glows (emissive = colour × emit), so bloom still picks it up. */
export function makeFinishMaterial(f: Finish): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ roughness: f.rough, metalness: f.metal, flatShading: f.flat, toneMapped: false });
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += diffuseColor.rgb * ${f.emit.toFixed(3)};`);
  };
  m.customProgramCacheKey = () => `finish-${f.emit}`;
  return m;
}
