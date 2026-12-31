import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { Billboard, PerformanceMonitor, Stars } from '@react-three/drei';
import { Bloom, EffectComposer } from '@react-three/postprocessing';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { openGraph } from '../../shared/adapter';
import type { Graph, GraphNode } from '../../shared/types';
import { foldDone } from '../../shared/fold';
import { useMC, visibleIds } from '../store';
import { CRIT, INK, INK2, PALETTE, WARN, colorOf } from '../theme';
import { AGENT_STATES } from '../../shared/agents';
import { pickable } from '../components/Agents';
import { AgentBots } from './AgentBots';
import { Celebrations } from './Celebration';
import { FINISH, FINISH_STAGES, makeFinishMaterial, makeHaloMaterial } from './finish';
import { rig } from './rig';
import { raySpheres, writeSpin } from './instances';
import { VIEWS, easeInOut, layout, nodeRadius, perspectives, type Cluster, type V3 } from './layout';

const reduceMotion = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const FOV = 45;

/** Where the camera looks: the origin, or the node it was sent to. */
const LOOK = new THREE.Vector3();

/** p is where the layout puts the node now; w is where it is drawn this frame (p plus a gentle wobble). axis: what it spins about. */
interface NodeAnim { p: V3; from: V3; target: V3; phase: number; w: V3; axis: V3 }
const newAnim = (start: V3, target: V3): NodeAnim => {
  const phase = Math.random() * 6.28, ax = Math.sin(phase), ay = Math.cos(phase * 1.7), az = Math.sin(phase * 0.6), l = Math.hypot(ax, ay, az) || 1;
  return { p: [...start], from: [...start], target, phase, w: [...start], axis: [ax / l, ay / l, az / l] };
};

/**
 * Render quality, best first. Most of a frame's cost is pixels (retina resolution × antialiasing × bloom), so when the
 * frame rate drops the scene steps down a level, and back up when there is room.
 */
const QUALITY = [{ dpr: 1.5, samples: 2 }, { dpr: 1.25, samples: 0 }, { dpr: 1, samples: 0 }];

export function GraphCanvas() {
  const [level, setLevel] = useState(0);
  const q = QUALITY[level];
  return (
    <Canvas className="r3f" dpr={[1, q.dpr]} camera={{ fov: FOV, near: 1, far: 5000, position: [0, 0, 900] }} gl={{ antialias: false, powerPreference: 'high-performance' }}
      onCreated={({ gl }) => gl.setClearColor(new THREE.Color('#060A13'), 0)}>
      {/* Light for the faceted nodes (src/graph/finish.ts); everything else is unlit. */}
      <ambientLight intensity={0.45} />
      <directionalLight position={[300, 500, 400]} intensity={2.4} />
      <directionalLight position={[-400, -150, -300]} intensity={0.9} color="#7FA6FF" />
      <Stars radius={700} depth={300} count={1800} factor={5} saturation={0} fade speed={reduceMotion ? 0 : 0.4} />
      <PerformanceMonitor flipflops={3} onDecline={() => setLevel((l) => Math.min(QUALITY.length - 1, l + 1))} onIncline={() => setLevel((l) => Math.max(0, l - 1))}
        onFallback={() => setLevel(QUALITY.length - 1)} />
      <World />
      {/* Antialiasing happens here (the scene is drawn off-screen), so the canvas itself has none. */}
      <EffectComposer multisampling={q.samples}>
        <Bloom intensity={0.55} luminanceThreshold={0.32} luminanceSmoothing={0.25} mipmapBlur />
      </EffectComposer>
    </Canvas>
  );
}

function World() {
  const full = useMC((s) => s.graph);
  const showDone = useMC((s) => s.showDone);
  const openDone = useMC((s) => s.openDone);
  const openOnly = useMC((s) => s.openOnly);
  const partying = useMC((s) => s.celebrations);
  // Closed issues that still show with "Open" on: the selected one, and one whose robot is celebrating its merge.
  const selectedClosed = useMC((s) => (s.openOnly && s.selected && s.graph?.nodes.some((n) => n.id === s.selected && !n.open) ? s.selected : null));
  // With "All" on, finished milestones are drawn as one node each (shared/fold.ts); one with an issue celebrating stays open.
  const graph = useMemo(() => {
    const keep = partying.map((c) => c.id);
    if (!full) return full;
    return openOnly ? openGraph(full, selectedClosed ? [...keep, selectedClosed] : keep) : foldDone(full, { showDone, open: openDone, keep });
  }, [full, openOnly, selectedClosed, showDone, openDone, partying]);
  const groupBy = useMC((s) => s.groupBy);
  const anims = useRef(new Map<string, NodeAnim>());
  const nodeTween = useRef({ t0: 0, dur: 1 });
  const prevGroup = useRef<string | null>(null);
  const prevRepo = useRef<string | null>(null);

  // Recompute targets when the grouping, repo or data changes.
  const lay = useMemo(() => {
    if (!graph) return null;
    const views = perspectives(graph);
    return layout(graph, views.find((x) => x.id === groupBy) ?? views[0], full ?? graph);
  }, [graph, full, groupBy]);

  useEffect(() => {
    if (!graph || !lay) return;
    const repoChanged = prevRepo.current !== graph.config.repo;
    const groupChanged = prevGroup.current !== groupBy;
    const first = prevRepo.current === null;
    const m = anims.current;
    if (repoChanged) m.clear();
    for (const n of graph.nodes) {
      const target = lay.targets.get(n.id)!;
      const a = m.get(n.id);
      if (a) { a.from = [...a.p] as V3; a.target = target; }
      else {
        const start: V3 = first ? [...target] as V3 : [(Math.random() - 0.5) * 20, (Math.random() - 0.5) * 20, (Math.random() - 0.5) * 20];
        m.set(n.id, newAnim(start, target));
      }
    }
    const { byId } = indexOf(graph);
    for (const id of [...m.keys()]) if (!byId.has(id)) m.delete(id);
    rig.extent = Math.max(200, lay.extent);
    // A layout with its own camera angle is meant to be seen from there, so don't let the idle drift turn it edge-on.
    rig.noSpin = !!lay.view;
    const idx = Math.max(0, perspectives(graph).findIndex((x) => x.id === groupBy));
    const view = lay.view ?? VIEWS[idx % VIEWS.length];
    const now = performance.now();
    if (first) { rig.yaw = view[0]; rig.pitch = view[1]; nodeTween.current = { t0: now - 10_000, dur: 1 }; }
    else if (groupChanged || repoChanged) {
      // Swing the camera at least ~120° so a change of perspective reads as a rotation.
      let dy = ((view[0] - rig.yaw) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
      // A view with its own angle must land exactly on it; the others swing round.
      if (lay.view) { if (dy > Math.PI) dy -= 2 * Math.PI; } else if (dy < 2.2) dy += Math.PI * 0.5 + 1.2;
      const dur = reduceMotion ? 1 : 1900;
      rig.tween = { t0: now, dur, from: [rig.yaw, rig.pitch], to: [rig.yaw + dy, view[1]] };
      nodeTween.current = { t0: now, dur };
    } else nodeTween.current = { t0: now, dur: reduceMotion ? 1 : 1200 };
    prevGroup.current = groupBy; prevRepo.current = graph.config.repo;
  }, [graph, lay, groupBy]);

  /** Where a node is drawn this frame, for the robots and celebrations. */
  const pos = useCallback((id: string, _t: number, out: THREE.Vector3) => { const a = anims.current.get(id); if (!a) return false; drawnAt(a, out); return true; }, []);
  if (!graph) return null;
  return (
    <>
      {/* First, so everything after it reads this frame's positions. */}
      <Simulator anims={anims} tween={nodeTween} />
      <CameraRig anims={anims} />
      <Links graph={graph} anims={anims} glow={lay?.linkGlow ?? 1} />
      <Nodes graph={graph} anims={anims} />
      <Trophies graph={graph} anims={anims} />
      <Pulses graph={graph} anims={anims} />
      <Marks graph={graph} anims={anims} />
      <AgentBots graph={graph} pos={pos} />
      <Celebrations graph={graph} pos={pos} />
      {lay?.outlines && lay.outlines.length > 0 && <Outlines key={groupBy + lay.outlines.length} lines={lay.outlines} colors={lay.outlineColors} tween={nodeTween} />}
      <Labels graph={graph} clusters={lay?.clusters ?? []} anims={anims} tween={nodeTween} />
    </>
  );
}

/** Moves every node along its layout tween and works out where it is drawn, once per frame for everyone. */
function Simulator({ anims, tween }: { anims: React.MutableRefObject<Map<string, NodeAnim>>; tween: React.MutableRefObject<{ t0: number; dur: number }> }) {
  useFrame(({ clock }) => {
    const t = Math.min(1, (performance.now() - tween.current.t0) / tween.current.dur), time = clock.elapsedTime;
    let i = 0;
    for (const a of anims.current.values()) {
      const { p, from, target, w } = a;
      // Small per-node stagger so clusters assemble rather than jump.
      const e = t >= 1 ? 1 : easeInOut(Math.min(1, Math.max(0, t * 1.25 - ((i++ % 17) / 17) * 0.25)));
      p[0] = from[0] + (target[0] - from[0]) * e;
      p[1] = from[1] + (target[1] - from[1]) * e;
      p[2] = from[2] + (target[2] - from[2]) * e;
      w[0] = p[0] + Math.sin(time + a.phase) * 2; w[1] = p[1] + Math.cos(time * 0.8 + a.phase) * 2; w[2] = p[2];
    }
  });
  return null;
}

function CameraRig({ anims }: { anims: React.MutableRefObject<Map<string, NodeAnim>> }) {
  const { camera, gl } = useThree();
  useEffect(() => {
    const el = gl.domElement;
    const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), hit = new THREE.Vector3();
    /** Move the dragged node to where the pointer meets its drag plane. */
    const dragTo = (e: PointerEvent) => {
      const d = rig.drag!; const a = anims.current.get(d.id); if (!a) return;
      const r = el.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      if (!ray.ray.intersectPlane(d.plane, hit)) return;
      hit.add(d.offset);
      const p: V3 = [hit.x, hit.y, hit.z];
      a.p = [...p] as V3; a.from = [...p] as V3; a.target = [...p] as V3;
    };
    const pts = new Map<number, [number, number]>();
    let pinch: { d: number; z: number } | null = null;
    const down = (e: PointerEvent) => { pts.set(e.pointerId, [e.clientX, e.clientY]); rig.lastInteract = performance.now();
      if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), z: rig.zoom }; } };
    const move = (e: PointerEvent) => {
      const prev = pts.get(e.pointerId); if (!prev) return;
      pts.set(e.pointerId, [e.clientX, e.clientY]); rig.lastInteract = performance.now();
      if (rig.drag?.pointerId === e.pointerId) { dragTo(e); el.classList.add('dragnode'); return; }
      if (pts.size === 2 && pinch) { const [a, b] = [...pts.values()]; rig.zoom = clampZ(pinch.z * Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d); return; }
      rig.tween = null; rig.turning = true;
      rig.yaw += (e.clientX - prev[0]) * 0.006;
      rig.pitch = Math.max(-1.3, Math.min(1.3, rig.pitch + (e.clientY - prev[1]) * 0.006));
      el.classList.add('drag');
    };
    const up = (e: PointerEvent) => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; if (!pts.size) rig.turning = false; el.classList.remove('drag', 'dragnode');
      // Let the node's click handler see the drag first, then release it.
      if (rig.drag?.pointerId === e.pointerId) setTimeout(() => { rig.drag = null; }, 0); };
    const wheel = (e: WheelEvent) => { e.preventDefault(); rig.zoomTo = null; rig.zoom = clampZ(rig.zoom * Math.exp(-e.deltaY * 0.0015)); rig.lastInteract = performance.now(); };
    el.addEventListener('pointerdown', down); window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
    el.addEventListener('wheel', wheel, { passive: false });
    return () => { el.removeEventListener('pointerdown', down); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); el.removeEventListener('wheel', wheel); };
  }, [gl, camera, anims]);
  const goal = useMemo(() => new THREE.Vector3(), []);
  useFrame(({ size }, dt) => {
    const now = performance.now();
    if (rig.focus && useMC.getState().selected !== rig.focus) rig.focus = null;
    const fa = rig.focus ? anims.current.get(rig.focus) : null;
    if (fa) drawnAt(fa, goal); else goal.set(0, 0, 0);
    if (reduceMotion) LOOK.copy(goal); else LOOK.lerp(goal, 1 - Math.exp(-dt * 3.5));
    if (rig.zoomTo) {
      const t = Math.min(1, (now - rig.zoomTo.t0) / 1400);
      rig.zoom = rig.zoomTo.from + (rig.zoomTo.to - rig.zoomTo.from) * easeInOut(t);
      if (t >= 1) rig.zoomTo = null;
    }
    if (rig.tween) {
      const t = Math.min(1, (now - rig.tween.t0) / rig.tween.dur), e = easeInOut(t);
      rig.yaw = rig.tween.from[0] + (rig.tween.to[0] - rig.tween.from[0]) * e;
      rig.pitch = rig.tween.from[1] + (rig.tween.to[1] - rig.tween.from[1]) * e;
      if (t >= 1) rig.tween = null;
    } else if (!reduceMotion && !rig.noSpin && now - rig.lastInteract > 4000) rig.yaw += 0.0009;
    const aspect = size.width / Math.max(1, size.height);
    const fit = Math.min(1, aspect);
    const dist = (rig.extent * 1.12) / Math.sin((FOV * Math.PI) / 360) / fit / rig.zoom;
    camera.position.set(Math.sin(rig.yaw) * Math.cos(rig.pitch) * dist, Math.sin(rig.pitch) * dist, Math.cos(rig.yaw) * Math.cos(rig.pitch) * dist).add(LOOK);
    camera.lookAt(LOOK);
  });
  return null;
}
const clampZ = (z: number) => Math.max(0.35, Math.min(5, z));

const tmpM = new THREE.Matrix4(), tmpC = new THREE.Color(), tmpQ = new THREE.Quaternion(), tmpS = new THREE.Vector3(), tmpP = new THREE.Vector3();
/** Where the node is drawn this frame (worked out by the Simulator). */
const drawnAt = (a: NodeAnim, out: THREE.Vector3) => out.set(a.w[0], a.w[1], a.w[2]);

/**
 * Lookups built once per graph, so per-frame code never searches the node, status or link lists: those
 * searches grew with the issue count and ran 60 times a second.
 */
interface Index { byId: Map<string, GraphNode>; color: Map<string, string>; adj: Map<string, Set<string>> }
const indexes = new WeakMap<Graph, Index>();
export function indexOf(g: Graph): Index {
  let x = indexes.get(g);
  if (!x) {
    const adj = new Map<string, Set<string>>(g.nodes.map((n) => [n.id, new Set([n.id])]));
    for (const l of g.links) { adj.get(l.source)?.add(l.target); adj.get(l.target)?.add(l.source); }
    x = { byId: new Map(g.nodes.map((n) => [n.id, n])), color: new Map(g.config.statuses.map((st) => [st.id, colorOf(st.color)])), adj };
    indexes.set(g, x);
  }
  return x;
}
const statusColor = (g: Graph, status: string) => indexOf(g).color.get(status) ?? colorOf('backlog');
/** Whether a node passes search and filters; a folded milestone passes when any of its issues does. */
const shown = (vis: Set<string> | null, n: GraphNode | undefined) => !vis || !n || vis.has(n.id) || !!n.members?.some((m) => vis.has(m));

const ORIGIN: V3 = [0, 0, 0], UP: V3 = [0, 1, 0];
/** Picking treats each node as a ball: far cheaper than testing its triangles, and easier to hit. Off while the camera is being turned. */
function pickNode(this: THREE.Object3D, ray: THREE.Raycaster, hits: THREE.Intersection[]) {
  if (rig.turning) return;
  const mesh = this as THREE.InstancedMesh, hit = raySpheres(ray.ray, mesh.instanceMatrix.array, mesh.count);
  if (hit) hits.push({ ...hit, point: ray.ray.at(hit.distance, new THREE.Vector3()), object: mesh });
}

/**
 * Nodes, one instanced mesh per stage so each stage has its own shape and finish (src/graph/finish.ts):
 * raw rock in the backlog, smoother as work moves on, a polished sphere once merged.
 */
function Nodes({ graph, anims }: { graph: Graph; anims: React.MutableRefObject<Map<string, NodeAnim>> }) {
  const halo = useRef<THREE.InstancedMesh>(null!);
  const meshes = useRef<(THREE.InstancedMesh | null)[]>([]);
  const nodes = graph.nodes;
  const haloGeo = useMemo(() => new THREE.CircleGeometry(1, 24), []), haloMat = useMemo(makeHaloMaterial, []);
  const kinds = useMemo(() => FINISH_STAGES.map((st) => ({ st, geo: FINISH[st].geo(), mat: makeFinishMaterial(FINISH[st]), spin: FINISH[st].spin })), []);
  // Folded milestones are drawn as trophies (<Trophies>), not as stage shapes.
  const byStage = useMemo(() => FINISH_STAGES.map((st) => nodes.filter((n) => !n.members && (FINISH_STAGES.includes(n.stage) ? n.stage : 'backlog') === st)), [nodes]);
  const select = useMC((s) => s.select);
  const setHover = (id: string | null) => useMC.setState({ hovered: id });
  const down = useRef<[number, number] | null>(null);
  /** What the colours were last worked out from: they are only redone when one of these changes. */
  const painted = useRef<unknown[]>([]);

  useFrame(({ clock }) => {
    const s = useMC.getState();
    const vis = visibleIds(s), focus = s.selected ?? s.hovered, t = clock.elapsedTime;
    const key = [byStage, vis, focus], repaint = key.some((x, i) => x !== painted.current[i]);
    if (repaint) painted.current = key;
    const nb = repaint && focus ? indexOf(graph).adj.get(focus) ?? null : null;
    const haloAt = halo.current.instanceMatrix.array as Float32Array;
    let h = 0;
    byStage.forEach((list, k) => {
      const mesh = meshes.current[k]; if (!mesh) return;
      const spin = reduceMotion ? 0 : kinds[k].spin, at = mesh.instanceMatrix.array as Float32Array;
      for (let i = 0; i < list.length; i++, h++) {
        const n = list[i], a = anims.current.get(n.id);
        // No position yet (the frame between a data change and its layout): drawn at size 0.
        const r = a ? nodeRadius(graph, n) : 0, w = a?.w ?? ORIGIN;
        // Faceted nodes turn slowly so their facets catch the light.
        writeSpin(at, i * 16, w, a?.axis ?? UP, a ? a.phase + t * spin : 0, r);
        const hr = r * 2.1 * (reduceMotion || !a ? 1 : 1 + Math.sin(t * 2 + a.phase) * 0.06), o = h * 16;
        haloAt[o] = haloAt[o + 5] = haloAt[o + 10] = hr;
        haloAt[o + 12] = w[0]; haloAt[o + 13] = w[1]; haloAt[o + 14] = w[2];
        if (!repaint) continue;
        const dim = !shown(vis, n) || (nb && !nb.has(n.id));
        const base = statusColor(graph, n.status);
        // Raw stages are lit more than they glow, so their facets read; merged ones glow brightest.
        tmpC.set(base).multiplyScalar((n.stage === 'merged' ? 1.3 : 1.05) * (dim ? 0.12 : 1));
        mesh.setColorAt(i, tmpC);
        tmpC.set(base).multiplyScalar(dim ? 0.015 : n.stage === 'backlog' ? 0.07 : 0.12);
        halo.current.setColorAt(h, tmpC);
      }
      mesh.count = list.length;
      mesh.instanceMatrix.needsUpdate = true; if (repaint && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    });
    halo.current.count = h;
    halo.current.instanceMatrix.needsUpdate = true; if (repaint && halo.current.instanceColor) halo.current.instanceColor.needsUpdate = true;
  });

  const handlers = (list: GraphNode[]) => {
    const idOf = (e: ThreeEvent<PointerEvent | MouseEvent>) => (e.instanceId != null ? list[e.instanceId]?.id ?? null : null);
    return {
      onPointerMove: (e: ThreeEvent<PointerEvent>) => { e.stopPropagation(); const id = idOf(e); if (useMC.getState().hovered !== id) setHover(id); document.body.style.cursor = rig.drag ? 'grabbing' : id ? 'grab' : ''; },
      onPointerOut: () => { if (rig.drag) return; setHover(null); document.body.style.cursor = ''; },
      onPointerDown: (e: ThreeEvent<PointerEvent>) => {
        down.current = [e.clientX, e.clientY];
        const id = idOf(e); const a = id ? anims.current.get(id) : null;
        if (!id || !a || e.nativeEvent.shiftKey || !e.nativeEvent.isPrimary) return;
        // Grab the node: it moves on a plane through its centre that faces the camera.
        const centre = new THREE.Vector3(...a.p);
        const normal = e.camera.getWorldDirection(new THREE.Vector3());
        const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, centre);
        const at = e.ray.intersectPlane(plane, new THREE.Vector3());
        rig.drag = { id, pointerId: e.pointerId, plane, offset: at ? centre.sub(at) : new THREE.Vector3() };
      },
      onClick: (e: ThreeEvent<MouseEvent>) => {
        e.stopPropagation(); if (down.current && Math.hypot(e.clientX - down.current[0], e.clientY - down.current[1]) > 5) return; const id = idOf(e); if (!id) return; rig.lastInteract = performance.now();
        if (rig.drag && rig.drag.id !== id) return;
        const st = useMC.getState(); const n = indexOf(graph).byId.get(id);
        // A folded milestone opens up to show its issues.
        if (n?.members && n.milestone) { st.unfold(n.milestone); return; }
        if (e.nativeEvent.shiftKey && st.graph?.config.agents?.dispatch && n && pickable(n)) { st.togglePick(id); return; }
        select(id);
      },
    };
  };
  return (
    <group>
      <instancedMesh ref={halo} args={[haloGeo, haloMat, Math.max(1, nodes.length)]} raycast={() => null} frustumCulled={false} />
      {kinds.map((k, i) => (
        <instancedMesh key={`${k.st}-${byStage[i].length}`} ref={(m) => { meshes.current[i] = m; }} args={[k.geo, k.mat, Math.max(1, byStage[i].length)]} {...handlers(byStage[i])} raycast={pickNode} frustumCulled={false} />
      ))}
    </group>
  );
}


function Links({ graph, anims, glow }: { graph: Graph; anims: React.MutableRefObject<Map<string, NodeAnim>>; glow: number }) {
  const ref = useRef<THREE.LineSegments>(null!);
  const { positions, colors } = useMemo(() => ({ positions: new Float32Array(graph.links.length * 6), colors: new Float32Array(graph.links.length * 6) }), [graph]);
  const painted = useRef<unknown[]>([]);
  useFrame(() => {
    const s = useMC.getState();
    const vis = visibleIds(s), focus = s.selected ?? s.hovered, m = anims.current;
    const key = [colors, vis, focus, glow], repaint = key.some((x, i) => x !== painted.current[i]);
    if (repaint) painted.current = key;
    const { byId } = indexOf(graph), { links } = graph;
    for (let i = 0, o = 0; i < links.length; i++, o += 6) {
      const l = links[i], a = m.get(l.source)?.w, b = m.get(l.target)?.w;
      if (a && b) { positions[o] = a[0]; positions[o + 1] = a[1]; positions[o + 2] = a[2]; positions[o + 3] = b[0]; positions[o + 4] = b[1]; positions[o + 5] = b[2]; }
      if (!repaint) continue;
      const on = focus && (l.source === focus || l.target === focus);
      if (on) {
        const other = byId.get(l.source === focus ? l.target : l.source);
        tmpC.set(statusColor(graph, other?.status ?? '')).multiplyScalar(1.4);
      } else {
        const dim = vis && !(shown(vis, byId.get(l.source)) && shown(vis, byId.get(l.target)));
        tmpC.copy(LINK_RGB).multiplyScalar(glow * (dim || focus ? 0.05 : l.kind === 'ref' ? 0.32 : 0.2));
      }
      colors[o] = colors[o + 3] = tmpC.r; colors[o + 1] = colors[o + 4] = tmpC.g; colors[o + 2] = colors[o + 5] = tmpC.b;
    }
    const g = ref.current.geometry;
    (g.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    if (repaint) (g.attributes.color as THREE.BufferAttribute).needsUpdate = true;
  });
  return (
    <lineSegments ref={ref} raycast={() => null} frustumCulled={false}>
      <bufferGeometry>
        <bufferAttribute attach="attributes-position" args={[positions, 3]} />
        <bufferAttribute attach="attributes-color" args={[colors, 3]} />
      </bufferGeometry>
      <lineBasicMaterial vertexColors transparent opacity={0.9} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
    </lineSegments>
  );
}

/** The links' soft blue, shared with the layout's guide lines so both read as connectors. */
const LINK_RGB = new THREE.Color().setRGB(0.51, 0.63, 0.82);

const MAX_PULSES = 48;
function Pulses({ graph, anims }: { graph: Graph; anims: React.MutableRefObject<Map<string, NodeAnim>>}) {
  const mesh = useRef<THREE.InstancedMesh>(null!);
  const pulses = useRef<{ link: number; t: number; speed: number; rev: boolean }[]>([]);
  const geo = useMemo(() => new THREE.SphereGeometry(1, 8, 6), []);
  const live = useMemo(() => graph.links.map((l, i) => [l, i] as const).filter(([l]) => {
    const { byId } = indexOf(graph), a = byId.get(l.source), b = byId.get(l.target);
    return a?.stage !== 'backlog' || b?.stage !== 'backlog';
  }).map(([, i]) => i), [graph]);
  const p1 = useMemo(() => new THREE.Vector3(), []), p2 = useMemo(() => new THREE.Vector3(), []);
  useFrame(() => {
    if (reduceMotion) { mesh.current.count = 0; return; }
    const P = pulses.current;
    if (live.length && P.length < MAX_PULSES && Math.random() < 0.22) P.push({ link: live[Math.floor(Math.random() * live.length)], t: 0, speed: 0.008 + Math.random() * 0.012, rev: Math.random() < 0.5 });
    let k = 0;
    for (let i = P.length - 1; i >= 0; i--) {
      const p = P[i]; p.t += p.speed;
      const l = graph.links[p.link];
      if (p.t >= 1 || !l) { P.splice(i, 1); continue; }
      const a = anims.current.get(p.rev ? l.target : l.source), b = anims.current.get(p.rev ? l.source : l.target); if (!a || !b) continue;
      drawnAt(a, p1); drawnAt(b, p2); p1.lerp(p2, p.t);
      tmpM.compose(p1, tmpQ, tmpS.setScalar(1.6)); mesh.current.setMatrixAt(k, tmpM);
      const dest = indexOf(graph).byId.get(p.rev ? l.source : l.target);
      tmpC.set(statusColor(graph, dest?.status ?? '')).multiplyScalar(2.2 * Math.sin(Math.PI * p.t) + 0.2);
      mesh.current.setColorAt(k, tmpC); k++;
    }
    mesh.current.count = k;
    mesh.current.instanceMatrix.needsUpdate = true;
    if (mesh.current.instanceColor) mesh.current.instanceColor.needsUpdate = true;
  });
  return (
    <instancedMesh ref={mesh} args={[geo, undefined, MAX_PULSES]} raycast={() => null}>
      <meshBasicMaterial toneMapped={false} />
    </instancedMesh>
  );
}

/** Failing-test rings, stale markers, selection ring, labels and status-change shock waves. */
function Marks({ graph, anims }: { graph: Graph; anims: React.MutableRefObject<Map<string, NodeAnim>> }) {
  const selected = useMC((s) => s.selected);
  const picked = useMC((s) => s.picked);
  const lastEvent = useMC((s) => s.lastEvent);
  useMC((s) => s.version);
  const failing = graph.nodes.filter((n) => n.fail > 0 && n.stage !== 'merged');
  const stale = graph.nodes.filter((n) => n.stage !== 'merged' && n.age > 45);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const attention = graph.nodes.filter((n) => n.agent.state && (AGENT_STATES[n.agent.state].attention || n.agent.state === 'blocked') && n.stage !== 'merged');
  const queued = graph.nodes.filter((n) => n.agent.queued);
  return (
    <>
      {attention.map((n) => <Follow key={'a' + n.id} a={anims} id={n.id}><Beacon r={nodeRadius(graph, n) + 5} color={n.agent.state === 'ready' ? PALETTE.merged : n.agent.state === 'blocked' ? INK2 : WARN} /></Follow>)}
      <MarkBatch graph={graph} anims={anims} nodes={queued} kind="queued" />
      {picked.map((id) => byId.get(id) && <Follow key={'p' + id} a={anims} id={id}><SelectRing r={nodeRadius(graph, byId.get(id)!) + 5} color={PALETTE.progress} /></Follow>)}
      <MarkBatch graph={graph} anims={anims} nodes={failing} kind="failing" />
      <MarkBatch graph={graph} anims={anims} nodes={stale} kind="stale" />
      {selected && byId.get(selected) && <Follow a={anims} id={selected}><SelectRing r={nodeRadius(graph, byId.get(selected)!) + 7} /></Follow>}
      {lastEvent && Date.now() - lastEvent.at < 3000 && <Follow key={'e' + lastEvent.at} a={anims} id={lastEvent.id}><Shock color={colorOf(graph.config.statuses.find((s) => s.id === byId.get(lastEvent.id)?.status)?.color ?? 'progress')} /></Follow>}
    </>
  );
}

/**
 * A finished milestone, folded into one node (shared/fold.ts), is drawn as a gold trophy cup that turns slowly, with
 * its name and done count always shown under it. Click it to unfold the milestone's issues.
 */
const TROPHY_GOLD = new THREE.Color('#FFC94A');
function trophyGeometry(): THREE.BufferGeometry[] {
  // Profile of the cup (x = radius, y = height), turned on a lathe: base, stem, bowl and its rim. Height about 2.
  const profile = [[0, -1], [0.72, -1], [0.72, -0.86], [0.3, -0.76], [0.14, -0.5], [0.14, -0.2], [0.32, -0.08],
    [0.72, 0.22], [0.86, 0.62], [0.9, 1], [0.8, 1], [0.74, 0.62], [0.6, 0.28], [0, 0.12]].map(([x, y]) => new THREE.Vector2(x, y));
  const cup = new THREE.LatheGeometry(profile, 28);
  // Two handles: half rings on either side of the bowl.
  const handle = (side: number) => {
    const g = new THREE.TorusGeometry(0.3, 0.07, 8, 16, Math.PI);
    g.rotateZ(side > 0 ? -Math.PI / 2 : Math.PI / 2); g.translate(side * 0.84, 0.5, 0);
    return g;
  };
  return [cup, handle(1), handle(-1)];
}
function Trophies({ graph, anims }: { graph: Graph; anims: React.MutableRefObject<Map<string, NodeAnim>> }) {
  const list = useMemo(() => graph.nodes.filter((n) => n.members), [graph]);
  const geos = useMemo(trophyGeometry, []);
  const mat = useMemo(() => new THREE.MeshStandardMaterial({ color: TROPHY_GOLD, metalness: 0.85, roughness: 0.28, emissive: TROPHY_GOLD, emissiveIntensity: 0.35, toneMapped: false }), []);
  const refs = useRef<(THREE.Group | null)[]>([]);
  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    list.forEach((n, i) => {
      const g = refs.current[i], a = anims.current.get(n.id); if (!g || !a) return;
      drawnAt(a, g.position);
      g.rotation.y = reduceMotion ? 0.4 : a.phase + t * 0.5;
      g.scale.setScalar(nodeRadius(graph, n));
    });
  });
  const over = (id: string | null) => { useMC.setState({ hovered: id }); document.body.style.cursor = id ? 'pointer' : ''; };
  return (
    <>{list.map((n, i) => (
      <group key={n.id} ref={(g) => { refs.current[i] = g; }}
        onPointerOver={(e) => { e.stopPropagation(); over(n.id); }} onPointerOut={() => over(null)}
        onClick={(e) => { e.stopPropagation(); if (n.milestone) useMC.getState().unfold(n.milestone); over(null); }}>
        {geos.map((g, k) => <mesh key={k} geometry={g} material={mat} />)}
      </group>
    ))}</>
  );
}

/**
 * Markers that can be on many issues at once (failing tests, queued, open 45d+), drawn as one instanced mesh per
 * kind: one draw call for all of them, instead of a mesh, a draw call and a per-frame update for each issue.
 */
const MARK = {
  // Rings face the camera; the unit ring is scaled to sit just outside the node.
  failing: { geo: () => new THREE.RingGeometry(1, 1.13, 32), color: CRIT, opacity: 0.9, billboard: true, pad: 3.6, offset: 0 },
  queued: { geo: () => new THREE.RingGeometry(1, 1.1, 32, 1, 0, Math.PI * 1.5), color: INK2, opacity: 0.8, billboard: true, pad: 3.4, offset: 0 },
  // A small dot at the node's upper right.
  stale: { geo: () => new THREE.SphereGeometry(1.6, 8, 6), color: WARN, opacity: 1, billboard: false, pad: 0, offset: 0.8 },
} as const;
function MarkBatch({ graph, anims, nodes, kind }: { graph: Graph; anims: React.MutableRefObject<Map<string, NodeAnim>>; nodes: GraphNode[]; kind: keyof typeof MARK }) {
  const mesh = useRef<THREE.InstancedMesh>(null!);
  const spec = MARK[kind];
  const geo = useMemo(() => spec.geo(), [spec]);
  const { camera } = useThree();
  useFrame(() => {
    const m = mesh.current; if (!m) return;
    let k = 0;
    for (const n of nodes) {
      const a = anims.current.get(n.id); if (!a) continue;
      const r = nodeRadius(graph, n);
      drawnAt(a, tmpP);
      tmpP.x += r * spec.offset; tmpP.y += r * spec.offset;
      tmpM.compose(tmpP, spec.billboard ? camera.quaternion : tmpQ, tmpS.setScalar(spec.billboard ? r + spec.pad : 1));
      m.setMatrixAt(k++, tmpM);
    }
    m.count = k;
    m.instanceMatrix.needsUpdate = true;
  });
  if (!nodes.length) return null;
  return (
    <instancedMesh key={nodes.length} ref={mesh} args={[geo, undefined, nodes.length]} raycast={() => null} frustumCulled={false}>
      <meshBasicMaterial color={spec.color} toneMapped={false} transparent={spec.opacity < 1} opacity={spec.opacity} side={THREE.DoubleSide} />
    </instancedMesh>
  );
}

/** A layout's faint guide lines (the module view's figure). They fade in as the nodes fly into place. */
function Outlines({ lines, colors, tween }: { lines: V3[][]; colors?: string[]; tween: React.MutableRefObject<{ t0: number; dur: number }> }) {
  const mat = useRef<THREE.LineBasicMaterial>(null!);
  // Drawn like the links between issues: thin 1 px segments in the same soft blue, or in a line's own colour
  // (the module view's tower frames and done lines).
  const geo = useMemo(() => {
    const pts: number[] = [], cols: number[] = [], base = LINK_RGB.clone().multiplyScalar(0.32), c = new THREE.Color();
    lines.forEach((l, k) => {
      if (colors?.[k]) c.set(colors[k]).multiplyScalar(0.95); else c.copy(base);
      for (let i = 1; i < l.length; i++) { pts.push(...l[i - 1], ...l[i]); cols.push(c.r, c.g, c.b, c.r, c.g, c.b); }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    return g;
  }, [lines, colors]);
  useFrame(() => {
    const t = Math.min(1, (performance.now() - tween.current.t0) / tween.current.dur);
    mat.current.opacity = Math.max(0, (t - 0.5) / 0.5);
  });
  return (
    <lineSegments geometry={geo} raycast={() => null}>
      <lineBasicMaterial ref={mat} vertexColors transparent opacity={0} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
    </lineSegments>
  );
}

function Follow({ a, id, children, offset = [0, 0, 0] }: { a: React.MutableRefObject<Map<string, NodeAnim>>; id: string; children: React.ReactNode; offset?: V3 }) {
  const g = useRef<THREE.Group>(null!);
  useFrame(() => { const n = a.current.get(id); if (n) { drawnAt(n, g.current.position); g.current.position.x += offset[0]; g.current.position.y += offset[1]; } });
  return <group ref={g}>{children}</group>;
}
function Beacon({ r, color }: { r: number; color: string }) {
  const m = useRef<THREE.Mesh>(null!); const mat = useRef<THREE.MeshBasicMaterial>(null!);
  useFrame(({ clock }) => { const t = reduceMotion ? 0.5 : (clock.elapsedTime * 0.8) % 1; m.current.scale.setScalar(1 + t * 0.9); mat.current.opacity = 0.9 * (1 - t); });
  return <Billboard><mesh ref={m}><ringGeometry args={[r, r + 1.6, 48]} /><meshBasicMaterial ref={mat} color={color} transparent toneMapped={false} /></mesh></Billboard>;
}
function SelectRing({ r, color }: { r: number; color?: string }) {
  const m = useRef<THREE.Mesh>(null!);
  useFrame((_, dt) => { m.current.rotation.z += dt * 1.5; });
  return <Billboard><mesh ref={m}><ringGeometry args={[r, r + 1.2, 48, 1, 0, Math.PI * 0.55]} /><meshBasicMaterial color={color ?? INK} toneMapped={false} side={THREE.DoubleSide} /></mesh>
    <mesh rotation={[0, 0, Math.PI]}><ringGeometry args={[r, r + 1.2, 48, 1, 0, Math.PI * 0.55]} /><meshBasicMaterial color={color ?? INK2} toneMapped={false} side={THREE.DoubleSide} /></mesh></Billboard>;
}
function Shock({ color }: { color: string }) {
  const m = useRef<THREE.Mesh>(null!); const mat = useRef<THREE.MeshBasicMaterial>(null!); const t0 = useRef(performance.now());
  useFrame(() => { const t = Math.min(1, (performance.now() - t0.current) / 1500); m.current.scale.setScalar(8 + t * 55); mat.current.opacity = 1 - t; });
  return <Billboard><mesh ref={m}><ringGeometry args={[1, 1.06, 64]} /><meshBasicMaterial ref={mat} color={color} transparent toneMapped={false} /></mesh></Billboard>;
}

/**
 * Labels are plain DOM elements in an overlay (#labels), positioned by projecting
 * 3D points every frame. Cheaper and more robust than one portal per label.
 */
function Labels({ graph, clusters, anims, tween }: { graph: Graph; clusters: Cluster[]; anims: React.MutableRefObject<Map<string, NodeAnim>>; tween: React.MutableRefObject<{ t0: number; dur: number }> }) {
  const { camera, size } = useThree();
  const els = useRef(new Map<string, HTMLDivElement>());
  const v = useMemo(() => new THREE.Vector3(), []);
  const groupBy = useMC((s) => s.groupBy);
  const statusDim = graph.config.dimensions.find((d) => d.from === 'status')?.id;
  useEffect(() => () => { els.current.forEach((el) => el.remove()); els.current.clear(); }, []);
  useFrame(() => {
    const layer = document.getElementById('labels'); if (!layer) return;
    const s = useMC.getState();
    const want = new Map<string, { pos: THREE.Vector3; html: string; cls: string; color?: string; dx: number; solid?: boolean }>();
    const t = Math.min(1, (performance.now() - tween.current.t0) / tween.current.dur);
    const fade = Math.max(0, (t - 0.6) / 0.4);
    if (fade > 0.02) for (const c of clusters) {
      v.set(c.center[0], c.labelBelow ? c.center[1] - c.radius - 22 : c.center[1] + c.radius + 14, c.center[2]);
      const color = c.color ?? (groupBy === statusDim ? colorOf(graph.config.statuses.find((x) => x.id === c.key)?.color ?? 'backlog') : INK2);
      want.set('c:' + c.key, { pos: v.clone(), html: `<b>${esc(c.name)}</b><span>${c.done != null ? `${c.done}/${c.count} done` : `${c.count} issues`}</span>`, cls: 'clabel', color, dx: 0, solid: c.done != null });
    }
    const ids = new Set<string>([s.selected, s.hovered].filter(Boolean) as string[]);
    // Trophies (folded milestones) always carry their name and done count.
    if (fade > 0.02) for (const n of graph.nodes) if (n.members) ids.add(n.id);
    if (s.query) visibleIds(s)?.forEach((id) => ids.size < 25 && ids.add(id));
    for (const id of ids) {
      const a = anims.current.get(id); const n = indexOf(graph).byId.get(id); if (!a || !n) continue;
      drawnAt(a, v);
      const on = id === s.selected || id === s.hovered;
      if (n.members) {
        // Under the trophy, centred.
        v.y -= nodeRadius(graph, n) + 4;
        want.set('n:' + id, { pos: v.clone(), html: `<b>${esc(n.milestone ?? '')}</b><span>${n.members.length} done${on ? ' · click to open' : ''}</span>`, cls: 'nlabel trophy' + (on ? ' on' : ''), dx: 0 });
        continue;
      }
      want.set('n:' + id, { pos: v.clone(), html: `<b>${esc(id)}</b>${on ? `<span>${esc(n.title)}</span>` : ''}`, cls: 'nlabel' + (on ? ' on' : ''), dx: 14 });
    }
    for (const [k, el] of els.current) if (!want.has(k)) { el.remove(); els.current.delete(k); }
    for (const [k, w] of want) {
      let el = els.current.get(k);
      if (!el) { el = document.createElement('div'); layer.appendChild(el); els.current.set(k, el); }
      if (el.dataset.html !== w.html) { el.innerHTML = w.html; el.dataset.html = w.html; }
      el.className = w.cls;
      if (w.color) el.style.color = w.color;
      const p = w.pos.project(camera);
      const behind = p.z > 1;
      const x = (p.x * 0.5 + 0.5) * size.width + w.dx, y = (-p.y * 0.5 + 0.5) * size.height;
      el.style.transform = `translate(${x}px, ${y}px) translate(${w.cls === 'clabel' || w.cls.includes('trophy') ? '-50%' : '0'}, ${w.cls.includes('trophy') ? '0' : '-50%'})`;
      el.style.opacity = behind ? '0' : k.startsWith('c:') ? w.solid ? String(fade) : String(fade * (0.45 + 0.55 * (1 - Math.min(1, Math.max(0, (p.z - 0.9) * 10))))) : '1';
    }
  });
  return null;
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export type { GraphNode };
