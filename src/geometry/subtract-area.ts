import {
  buildPlanarSubdivision,
  findSafeFaceInteriorPoint,
  type PlanarSubdivision,
  type SimpleRing,
} from './dcel';
import { projectMercator } from './mercator';
import {
  buildPlanarGraph,
  SNAP_EPS,
  type InputWay,
  type PlanarVertex,
} from './planar';
import {
  bboxContainsBBox,
  computeBBox,
  pointInRingStrict,
  signedArea,
  type BBox,
} from './polygon';
import {
  pointInAreaMercator,
  type SliceAreaInput,
  type SliceRingInput,
} from './slice-area';
import type { Vec2 } from './vec';

export interface SubtractRingVertex {
  lonLat: Vec2;
  /** Best existing OSM node ID across target & cutters (used in shared mode) */
  osmNodeId: string | null;
  /** Best existing OSM node ID belonging to `target` (used in detached mode when not on cutter) */
  targetOsmNodeId: string | null;
  /** True if this planar vertex lies on any cutter way or node */
  touchesCutter: boolean;
}

export interface SubtractRing {
  vertices: SubtractRingVertex[];
  planarVertexIds: number[];
  /** Signed area in Web Mercator m^2 (positive for outer, negative for inner) */
  area: number;
  /** Canonical planar vertex signature */
  signature: string;
  /** True if any edge of this ring comes from a cutter */
  touchesCutter: boolean;
}

export interface CutterRingMatch {
  cutterIndex: number;
  ringRole: 'outer' | 'inner';
  ringIndex: number;
  sourceWayIds: string[];
}

export interface SubtractHole {
  ring: SubtractRing;
  /** Index into `target.innerRings` when this hole is an untouched original hole of `target` */
  originalInnerIndex: number | null;
  /** Matching cutter outer ring when this hole can reuse the cutter's existing way(s) in shared mode */
  matchingCutterRing: CutterRingMatch | null;
}

export interface SubtractPiece {
  outer: SubtractRing;
  holes: SubtractHole[];
  /** Net area (outer - sum of holes) in Web Mercator m^2 */
  netArea: number;
  /** Index into `target.outerRings` when this outer ring is identical to an original outer ring */
  untouchedOuterIndex: number | null;
  /** Matching cutter inner ring (e.g. island inside a donut cutter) reusable in shared mode */
  matchingCutterRing: CutterRingMatch | null;
}

export interface SubtractBoundarySplit {
  /** Existing OSM node ID at segment start */
  nodeA: string;
  /** Existing OSM node ID at segment end */
  nodeB: string;
  /** True if this segment belongs to one of `target`'s source ways */
  onTarget: boolean;
  /** True if this segment belongs to one of the cutters' source ways */
  onCutter: boolean;
  /** Planar vertices lying strictly between nodeA and nodeB, sorted by t in (0, 1) */
  splits: Array<{
    planarVertexId: number;
    /** Existing OSM node ID at this split vertex (e.g. a corner of B landing on an edge of A), or null if brand new */
    osmNodeId: string | null;
    lonLat: Vec2;
    t: number;
  }>;
}

export type SubtractStatus = 'ok' | 'no-overlap' | 'engulfed';

export interface CarvedFace {
  outer: Vec2[];
  holes: Vec2[][];
}

export interface SubtractResult {
  status: SubtractStatus;
  /** Resulting remaining pieces of `target \ union(cutters)`, sorted by descending netArea */
  pieces: SubtractPiece[];
  /** Removed overlap faces (`target ∩ union(cutters)`) in lon/lat for preview rendering */
  carvedFaces: CarvedFace[];
  /** Total carved area in Web Mercator m^2 */
  carvedArea: number;
  /** Active newly carved border segments (between kept and carved faces) in lon/lat */
  cutSegments: Array<[Vec2, Vec2]>;
  /** Original segments of target/cutter ways where split vertices must be inserted */
  boundarySplits: SubtractBoundarySplit[];
  /** True when all target outer rings stayed completely untouched and cutters strictly punched holes */
  isPureHolePunch: boolean;
}

const MIN_AREA = 1e-4;

function bboxesOverlap(a: BBox, b: BBox, eps = 0): boolean {
  return !(
    a[2] + eps < b[0] ||
    b[2] + eps < a[0] ||
    a[3] + eps < b[1] ||
    b[3] + eps < a[1]
  );
}

interface ProjectedArea {
  index: number;
  input: SliceAreaInput;
  outerMercator: Vec2[][];
  innerMercator: Vec2[][];
  outerAreas: number[];
  innerAreas: number[];
  bbox: BBox;
}

function projectArea(input: SliceAreaInput, index: number): ProjectedArea | null {
  if (input.outerRings.length === 0) return null;

  const outerMercator: Vec2[][] = [];
  const innerMercator: Vec2[][] = [];
  const outerAreas: number[] = [];
  const innerAreas: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < input.outerRings.length; i++) {
    const pts = input.outerRings[i]!.nodes.map((n) => projectMercator(n.loc));
    const area = Math.abs(signedArea(pts));
    if (pts.length < 3 || area <= MIN_AREA) return null;
    outerMercator.push(pts);
    outerAreas.push(area);
    const b = computeBBox(pts);
    if (b[0] < minX) minX = b[0];
    if (b[1] < minY) minY = b[1];
    if (b[2] > maxX) maxX = b[2];
    if (b[3] > maxY) maxY = b[3];
  }

  for (let i = 0; i < input.innerRings.length; i++) {
    const pts = input.innerRings[i]!.nodes.map((n) => projectMercator(n.loc));
    const area = Math.abs(signedArea(pts));
    if (pts.length >= 3 && area > MIN_AREA) {
      innerMercator.push(pts);
      innerAreas.push(area);
    } else {
      innerMercator.push([]);
      innerAreas.push(0);
    }
  }

  return {
    index,
    input,
    outerMercator,
    innerMercator,
    outerAreas,
    innerAreas,
    bbox: [minX, minY, maxX, maxY],
  };
}

function pickBestOsmNodeId(
  v: PlanarVertex,
  inWayIds: Set<string>,
  outWayIds: Set<string>,
  allowedWayIds?: Set<string>,
): string | null {
  let firstMatch: string | null = null;
  let partialMatch: string | null = null;

  for (let i = 0; i < v.osmNodeIds.length; i++) {
    const nid = v.osmNodeIds[i]!;
    const nodeWays = v.osmNodeWays.get(nid);
    if (!nodeWays) continue;

    if (allowedWayIds) {
      let inAllowed = false;
      for (const wid of nodeWays) {
        if (allowedWayIds.has(wid)) {
          inAllowed = true;
          break;
        }
      }
      if (!inAllowed) continue;
    }

    if (firstMatch === null) firstMatch = nid;

    let matchesIn = false;
    let matchesOut = false;
    for (const wid of nodeWays) {
      if (allowedWayIds && !allowedWayIds.has(wid)) continue;
      if (inWayIds.has(wid)) matchesIn = true;
      if (outWayIds.has(wid)) matchesOut = true;
    }

    if (matchesIn && matchesOut) return nid;
    if ((matchesIn || matchesOut) && partialMatch === null) {
      partialMatch = nid;
    }
  }

  return partialMatch ?? firstMatch;
}

function vertexTouchesWaySet(
  v: PlanarVertex,
  inWayIds: Set<string>,
  outWayIds: Set<string>,
  waySet: Set<string>,
): boolean {
  for (const wid of inWayIds) {
    if (waySet.has(wid)) return true;
  }
  for (const wid of outWayIds) {
    if (waySet.has(wid)) return true;
  }
  for (const nodeWays of v.osmNodeWays.values()) {
    for (const wid of nodeWays) {
      if (waySet.has(wid)) return true;
    }
  }
  return false;
}

function resolveSubtractRing(
  ring: SimpleRing,
  subdivision: PlanarSubdivision,
  targetWayIds: Set<string>,
  cutterWayIds: Set<string>,
): SubtractRing {
  const { graph, halfEdges } = subdivision;
  const n = ring.halfEdgeIds.length;
  const vertices: SubtractRingVertex[] = new Array(n);
  let touchesCutter = false;

  for (let i = 0; i < n; i++) {
    const outHe = halfEdges[ring.halfEdgeIds[i]!]!;
    const inHe = halfEdges[ring.halfEdgeIds[(i - 1 + n) % n]!]!;
    let edgeFromCutter = false;
    for (const wid of outHe.wayIds) {
      if (cutterWayIds.has(wid)) {
        edgeFromCutter = true;
        break;
      }
    }
    if (edgeFromCutter) touchesCutter = true;

    const v = graph.vertices[outHe.from]!;
    const osmNodeId = pickBestOsmNodeId(v, inHe.wayIds, outHe.wayIds);
    const targetOsmNodeId = pickBestOsmNodeId(v, inHe.wayIds, outHe.wayIds, targetWayIds);
    const vTouchesCutter = vertexTouchesWaySet(v, inHe.wayIds, outHe.wayIds, cutterWayIds);

    vertices[i] = {
      lonLat: v.lonLat,
      osmNodeId,
      targetOsmNodeId,
      touchesCutter: vTouchesCutter,
    };
  }

  return {
    vertices,
    planarVertexIds: ring.vertexIds,
    area: ring.area,
    signature: ring.signature,
    touchesCutter,
  };
}

/**
 * Checks whether a resolved `SubtractRing` has the exact same cyclic OSM node-ID sequence
 * (in either winding direction) as an original `SliceRingInput`.
 */
function ringMatchesExactNodeIds(ring: SubtractRing, orig: SliceRingInput): boolean {
  const n = orig.nodes.length;
  if (ring.vertices.length !== n || n < 3) return false;

  const firstId = orig.nodes[0]!.id;
  let startIdx = -1;
  for (let i = 0; i < n; i++) {
    if (ring.vertices[i]!.osmNodeId === firstId) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === -1) return false;

  let forwardMatch = true;
  for (let k = 0; k < n; k++) {
    if (ring.vertices[(startIdx + k) % n]!.osmNodeId !== orig.nodes[k]!.id) {
      forwardMatch = false;
      break;
    }
  }
  if (forwardMatch) return true;

  for (let k = 0; k < n; k++) {
    if (ring.vertices[(startIdx - k + n) % n]!.osmNodeId !== orig.nodes[k]!.id) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a DCEL ring covers the exact same geometry as `orig` (either untouched,
 * or with boundary split nodes inserted along `orig`'s edges). Used to detect when an
 * existing cutter closed/multi-way ring can be reused directly as a multipolygon member
 * in shared mode without creating duplicate overlapping ways.
 */
function ringMatchesSourceWaysAndArea(
  simpleRing: SimpleRing,
  orig: SliceRingInput,
  origArea: number,
  subdivision: PlanarSubdivision,
): boolean {
  if (origArea <= MIN_AREA) return false;
  const areaTol = Math.max(1e-3, origArea * 1e-6);
  if (Math.abs(Math.abs(simpleRing.area) - origArea) > areaTol) return false;

  const sourceSet = new Set(orig.sourceWayIds);
  const covered = new Set<string>();

  for (let i = 0; i < simpleRing.halfEdgeIds.length; i++) {
    const he = subdivision.halfEdges[simpleRing.halfEdgeIds[i]!]!;
    let matchedAny = false;
    for (const wid of he.wayIds) {
      if (sourceSet.has(wid)) {
        matchedAny = true;
        covered.add(wid);
      }
    }
    if (!matchedAny) return false;
  }

  return covered.size === sourceSet.size;
}

function findMatchingCutterRing(
  simpleRing: SimpleRing,
  resolved: SubtractRing,
  role: 'outer' | 'inner',
  projectedCutters: readonly ProjectedArea[],
  subdivision: PlanarSubdivision,
): CutterRingMatch | null {
  for (let c = 0; c < projectedCutters.length; c++) {
    const pc = projectedCutters[c]!;
    const rings = role === 'outer' ? pc.input.outerRings : pc.input.innerRings;
    const areas = role === 'outer' ? pc.outerAreas : pc.innerAreas;
    for (let r = 0; r < rings.length; r++) {
      const orig = rings[r]!;
      if (
        ringMatchesExactNodeIds(resolved, orig) ||
        ringMatchesSourceWaysAndArea(simpleRing, orig, areas[r]!, subdivision)
      ) {
        return {
          cutterIndex: pc.index,
          ringRole: role,
          ringIndex: r,
          sourceWayIds: [...orig.sourceWayIds],
        };
      }
    }
  }
  return null;
}

function computeBoundarySplits(
  target: SliceAreaInput,
  overlappingCutters: readonly ProjectedArea[],
  pieces: readonly SubtractPiece[],
  subdivision: PlanarSubdivision,
): SubtractBoundarySplit[] {
  // Collect every planar vertex that appears in any resulting ring (both new intersection
  // vertices and existing OSM nodes that may lie strictly inside another way's segment!)
  const usedVertexInfo = new Map<number, { osmNodeId: string | null }>();

  const recordRing = (ring: SubtractRing) => {
    for (let i = 0; i < ring.vertices.length; i++) {
      const pvid = ring.planarVertexIds[i]!;
      const rv = ring.vertices[i]!;
      const existing = usedVertexInfo.get(pvid);
      if (!existing) {
        usedVertexInfo.set(pvid, { osmNodeId: rv.osmNodeId });
      } else if (existing.osmNodeId === null && rv.osmNodeId !== null) {
        existing.osmNodeId = rv.osmNodeId;
      }
    }
  };

  for (let p = 0; p < pieces.length; p++) {
    const piece = pieces[p]!;
    recordRing(piece.outer);
    for (let h = 0; h < piece.holes.length; h++) {
      recordRing(piece.holes[h]!.ring);
    }
  }

  if (usedVertexInfo.size === 0) return [];

  const candidateVertices: Array<{
    vertex: PlanarVertex;
    osmNodeId: string | null;
  }> = [];
  for (const [vid, info] of usedVertexInfo) {
    candidateVertices.push({
      vertex: subdivision.graph.vertices[vid]!,
      osmNodeId: info.osmNodeId,
    });
  }

  // Deduplicate segments across target & cutters while tracking whether each segment is on target / cutter
  interface SegEntry {
    nodeA: { id: string; loc: Vec2 };
    nodeB: { id: string; loc: Vec2 };
    onTarget: boolean;
    onCutter: boolean;
  }
  const segMap = new Map<string, SegEntry>();

  const addRingSegments = (rings: readonly SliceRingInput[], isTarget: boolean) => {
    for (let r = 0; r < rings.length; r++) {
      const sourceWays = rings[r]!.sourceWays;
      for (let w = 0; w < sourceWays.length; w++) {
        const nodes = sourceWays[w]!.nodes;
        for (let i = 0; i < nodes.length - 1; i++) {
          const na = nodes[i]!;
          const nb = nodes[i + 1]!;
          if (na.id === nb.id) continue;
          const key = na.id < nb.id ? `${na.id}:${nb.id}` : `${nb.id}:${na.id}`;
          let entry = segMap.get(key);
          if (!entry) {
            entry = {
              nodeA: na,
              nodeB: nb,
              onTarget: isTarget,
              onCutter: !isTarget,
            };
            segMap.set(key, entry);
          } else {
            if (isTarget) entry.onTarget = true;
            else entry.onCutter = true;
          }
        }
      }
    }
  };

  addRingSegments(target.outerRings, true);
  addRingSegments(target.innerRings, true);
  for (let c = 0; c < overlappingCutters.length; c++) {
    const inp = overlappingCutters[c]!.input;
    addRingSegments(inp.outerRings, false);
    addRingSegments(inp.innerRings, false);
  }

  const result: SubtractBoundarySplit[] = [];

  for (const seg of segMap.values()) {
    const aXY = projectMercator(seg.nodeA.loc);
    const bXY = projectMercator(seg.nodeB.loc);
    const dx = bXY[0] - aXY[0];
    const dy = bXY[1] - aXY[1];
    const lenSq = dx * dx + dy * dy;
    const len = Math.sqrt(lenSq);
    if (len <= SNAP_EPS * 2) continue;

    const minX = Math.min(aXY[0], bXY[0]) - SNAP_EPS * 2;
    const maxX = Math.max(aXY[0], bXY[0]) + SNAP_EPS * 2;
    const minY = Math.min(aXY[1], bXY[1]) - SNAP_EPS * 2;
    const maxY = Math.max(aXY[1], bXY[1]) + SNAP_EPS * 2;
    const tEps = (SNAP_EPS * 2) / len;

    const segSplits: Array<{
      planarVertexId: number;
      osmNodeId: string | null;
      lonLat: Vec2;
      t: number;
    }> = [];

    for (let k = 0; k < candidateVertices.length; k++) {
      const { vertex: v, osmNodeId } = candidateVertices[k]!;
      if (v.x < minX || v.x > maxX || v.y < minY || v.y > maxY) continue;
      if (osmNodeId === seg.nodeA.id || osmNodeId === seg.nodeB.id) continue;

      const t = ((v.x - aXY[0]) * dx + (v.y - aXY[1]) * dy) / lenSq;
      if (t <= tEps || t >= 1 - tEps) continue;

      const projX = aXY[0] + t * dx;
      const projY = aXY[1] + t * dy;
      const perpDist = Math.hypot(v.x - projX, v.y - projY);
      if (perpDist <= SNAP_EPS * 2) {
        segSplits.push({
          planarVertexId: v.id,
          osmNodeId,
          lonLat: v.lonLat,
          t,
        });
      }
    }

    if (segSplits.length > 0) {
      segSplits.sort((x, y) => x.t - y.t);
      result.push({
        nodeA: seg.nodeA.id,
        nodeB: seg.nodeB.id,
        onTarget: seg.onTarget,
        onCutter: seg.onCutter,
        splits: segSplits,
      });
    }
  }

  return result;
}

function findDirectHoles(face: SimpleRing, subdivision: PlanarSubdivision): SimpleRing[] {
  const candidateHoles: SimpleRing[] = [];

  for (let i = 0; i < subdivision.negativeRings.length; i++) {
    const hole = subdivision.negativeRings[i]!;
    if (Math.abs(hole.area) >= face.area - SNAP_EPS) continue;
    if (!bboxContainsBBox(face.bbox, hole.bbox, SNAP_EPS)) continue;
    if (!pointInRingStrict(hole.interiorPoint, face.points, SNAP_EPS)) continue;
    candidateHoles.push(hole);
  }

  candidateHoles.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
  const directHoles: SimpleRing[] = [];
  for (let i = 0; i < candidateHoles.length; i++) {
    const hole = candidateHoles[i]!;
    let nested = false;
    for (let j = 0; j < directHoles.length; j++) {
      const parentHole = directHoles[j]!;
      if (!bboxContainsBBox(parentHole.bbox, hole.bbox, SNAP_EPS)) continue;
      if (pointInRingStrict(hole.interiorPoint, parentHole.points, SNAP_EPS)) {
        nested = true;
        break;
      }
    }
    if (!nested) {
      directHoles.push(hole);
    }
  }
  return directHoles;
}

function emptyResult(
  status: 'no-overlap' | 'engulfed',
  carvedFaces: CarvedFace[] = [],
  carvedArea = 0,
): SubtractResult {
  return {
    status,
    pieces: [],
    carvedFaces,
    carvedArea,
    cutSegments: [],
    boundarySplits: [],
    isPureHolePunch: false,
  };
}

/**
 * Computes the planar boolean difference `target \ union(cutters)` using the DCEL subdivision.
 *
 * Handles:
 * - Cookie-cutter hole punches (cutter strictly inside target)
 * - Partial edge clipping / trimming without gaps or overlaps
 * - Bisecting splits (producing 2+ disjoint remaining pieces)
 * - Multipolygon targets and multipolygon cutters (including donut cutters leaving islands!)
 * - Multiple simultaneous cutters (separate or overlapping)
 * - Collinear shared edges, vertex-on-edge T-junctions, and pinch vertices
 * - Existing inner holes overlapped, expanded, or swallowed by cutters
 */
export function subtractArea(
  target: SliceAreaInput,
  cutters: readonly SliceAreaInput[],
): SubtractResult {
  const projTarget = projectArea(target, -1);
  if (!projTarget || cutters.length === 0) {
    return emptyResult('no-overlap');
  }

  const overlappingCutters: ProjectedArea[] = [];
  for (let i = 0; i < cutters.length; i++) {
    const pc = projectArea(cutters[i]!, i);
    if (!pc) continue;
    if (!bboxesOverlap(projTarget.bbox, pc.bbox, SNAP_EPS * 2)) continue;
    overlappingCutters.push(pc);
  }

  if (overlappingCutters.length === 0) {
    return emptyResult('no-overlap');
  }

  // Assemble all InputWays and track provenance (target vs cutter)
  const targetWayIds = new Set<string>();
  const cutterWayIds = new Set<string>();
  const allWays: InputWay[] = [];
  const seenWayIds = new Set<string>();

  const collectWays = (rings: readonly SliceRingInput[], trackSet: Set<string>) => {
    for (let r = 0; r < rings.length; r++) {
      const sourceWays = rings[r]!.sourceWays;
      for (let w = 0; w < sourceWays.length; w++) {
        const way = sourceWays[w]!;
        trackSet.add(way.id);
        if (!seenWayIds.has(way.id)) {
          seenWayIds.add(way.id);
          allWays.push(way);
        }
      }
    }
  };

  collectWays(target.outerRings, targetWayIds);
  collectWays(target.innerRings, targetWayIds);
  for (let c = 0; c < overlappingCutters.length; c++) {
    const inp = overlappingCutters[c]!.input;
    collectWays(inp.outerRings, cutterWayIds);
    collectWays(inp.innerRings, cutterWayIds);
  }

  const graph = buildPlanarGraph(allWays);
  const subdivision = buildPlanarSubdivision(graph);

  // Classify every bounded DCEL face inside `target` as KEPT (`target \ cutters`) or CARVED (`target ∩ cutters`)
  const keptFaces: SimpleRing[] = [];
  const carvedSimpleFaces: SimpleRing[] = [];

  for (let i = 0; i < subdivision.positiveRings.length; i++) {
    const ring = subdivision.positiveRings[i]!;
    if (!bboxesOverlap(projTarget.bbox, ring.bbox, SNAP_EPS)) continue;

    const probe = findSafeFaceInteriorPoint(ring, subdivision);
    if (!pointInAreaMercator(probe, projTarget.outerMercator, projTarget.innerMercator, SNAP_EPS)) {
      continue;
    }

    let inAnyCutter = false;
    for (let c = 0; c < overlappingCutters.length; c++) {
      const pc = overlappingCutters[c]!;
      if (
        probe[0] < pc.bbox[0] - SNAP_EPS ||
        probe[0] > pc.bbox[2] + SNAP_EPS ||
        probe[1] < pc.bbox[1] - SNAP_EPS ||
        probe[1] > pc.bbox[3] + SNAP_EPS
      ) {
        continue;
      }
      if (pointInAreaMercator(probe, pc.outerMercator, pc.innerMercator, SNAP_EPS)) {
        inAnyCutter = true;
        break;
      }
    }

    if (inAnyCutter) {
      carvedSimpleFaces.push(ring);
    } else {
      keptFaces.push(ring);
    }
  }

  let carvedArea = 0;
  const carvedFaces: CarvedFace[] = carvedSimpleFaces.map((face) => {
    const directHoles = findDirectHoles(face, subdivision);
    const holeArea = directHoles.reduce((acc, h) => acc + Math.abs(h.area), 0);
    carvedArea += Math.max(0, face.area - holeArea);
    return {
      outer: face.vertexIds.map((vid) => graph.vertices[vid]!.lonLat),
      holes: directHoles.map((h) => h.vertexIds.map((vid) => graph.vertices[vid]!.lonLat)),
    };
  });

  // Zero carved area -> cutter(s) did not overlap target's interior (disjoint, exterior touch, or already a hole)
  if (carvedArea <= MIN_AREA) {
    return emptyResult('no-overlap');
  }

  // Entire target was carved away (`target ⊆ union(cutters)`)
  if (keptFaces.length === 0) {
    return emptyResult('engulfed', carvedFaces, carvedArea);
  }

  // Attach direct negative-ring holes to each kept face and collect newly carved border segments
  const pieces: SubtractPiece[] = [];
  const activeCutEdgeKeys = new Set<string>();
  const cutSegments: Array<[Vec2, Vec2]> = [];

  const collectCutEdgesFromRing = (simpleRing: SimpleRing) => {
    for (let i = 0; i < simpleRing.halfEdgeIds.length; i++) {
      const he = subdivision.halfEdges[simpleRing.halfEdgeIds[i]!]!;
      let hasCutter = false;
      let hasTarget = false;
      for (const wid of he.wayIds) {
        if (cutterWayIds.has(wid)) hasCutter = true;
        if (targetWayIds.has(wid)) hasTarget = true;
      }
      if (!hasCutter || hasTarget) continue;

      const u = Math.min(he.from, he.to);
      const v = Math.max(he.from, he.to);
      const key = `${u}:${v}`;
      if (!activeCutEdgeKeys.has(key)) {
        activeCutEdgeKeys.add(key);
        cutSegments.push([graph.vertices[u]!.lonLat, graph.vertices[v]!.lonLat]);
      }
    }
  };

  for (let f = 0; f < keptFaces.length; f++) {
    const face = keptFaces[f]!;
    const directHoles = findDirectHoles(face, subdivision);

    const outer = resolveSubtractRing(face, subdivision, targetWayIds, cutterWayIds);
    collectCutEdgesFromRing(face);

    const holes: SubtractHole[] = directHoles.map((h) => {
      const resolved = resolveSubtractRing(h, subdivision, targetWayIds, cutterWayIds);
      collectCutEdgesFromRing(h);

      let originalInnerIndex: number | null = null;
      for (let idx = 0; idx < target.innerRings.length; idx++) {
        if (ringMatchesExactNodeIds(resolved, target.innerRings[idx]!)) {
          originalInnerIndex = idx;
          break;
        }
      }

      const matchingCutterRing =
        originalInnerIndex === null
          ? findMatchingCutterRing(h, resolved, 'outer', overlappingCutters, subdivision)
          : null;

      return {
        ring: resolved,
        originalInnerIndex,
        matchingCutterRing,
      };
    });

    let untouchedOuterIndex: number | null = null;
    for (let idx = 0; idx < target.outerRings.length; idx++) {
      if (ringMatchesExactNodeIds(outer, target.outerRings[idx]!)) {
        untouchedOuterIndex = idx;
        break;
      }
    }

    const matchingCutterRing =
      untouchedOuterIndex === null
        ? findMatchingCutterRing(face, outer, 'inner', overlappingCutters, subdivision)
        : null;

    const holeAreaSum = holes.reduce((acc, h) => acc + Math.abs(h.ring.area), 0);
    pieces.push({
      outer,
      holes,
      netArea: Math.max(0, outer.area - holeAreaSum),
      untouchedOuterIndex,
      matchingCutterRing,
    });
  }

  pieces.sort((a, b) => b.netArea - a.netArea);

  const boundarySplits = computeBoundarySplits(target, overlappingCutters, pieces, subdivision);

  const isPureHolePunch =
    pieces.length >= target.outerRings.length &&
    pieces.every((p) => p.untouchedOuterIndex !== null || p.matchingCutterRing !== null) &&
    pieces.some((p) => p.holes.some((h) => h.originalInnerIndex === null));

  return {
    status: 'ok',
    pieces,
    carvedFaces,
    carvedArea,
    cutSegments,
    boundarySplits,
    isPureHolePunch,
  };
}
