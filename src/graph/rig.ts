import type * as THREE from 'three';

const reduceMotion = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Shared, mutable animation state, apart from the scene so the controls around it don't need three.js. Lives outside React so useFrame can run without re-renders. */
export const rig = { yaw: 0.35, pitch: 0.32, zoom: 1, extent: 360, lastInteract: 0, tween: null as null | { t0: number; dur: number; from: [number, number]; to: [number, number] },
  /** The node being dragged: the plane it moves on (facing the camera) and where on it the pointer grabbed. */
  drag: null as null | { id: string; pointerId: number; plane: THREE.Plane; offset: THREE.Vector3 },
  /** The node the camera was sent to, while it stays selected. */
  focus: null as string | null, noSpin: false,
  /** The pointer is turning the camera, so nothing under it needs picking. */
  turning: false, zoomTo: null as null | { t0: number; from: number; to: number } };

/** Fly the camera to a node: centre on it and zoom in. Ends when the selection changes. */
export function focusNode(id: string) {
  rig.focus = id; rig.lastInteract = performance.now();
  const to = Math.max(rig.zoom, 2.8);
  rig.zoomTo = reduceMotion ? null : { t0: performance.now(), from: rig.zoom, to };
  if (reduceMotion) rig.zoom = to;
}
