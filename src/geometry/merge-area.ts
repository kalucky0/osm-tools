import {
  buildPlanarSubdivision,
  findSafeFaceInteriorPoint,
  traceHalfEdgeBoundaryRings,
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

export interface MergeRingVertex {
  lonLat: Vec2;
  /** Best existing OSM node ID across merged areas (preferring primary's nodes on ties) */
  osmNodeId: string | null;
  /** True if this planar vertex was incident to a dissolved internal seam edge */
  isSeamJunction: boolean;
  /**
   * True if this vertex is a seam junction lying strictly collinear along a straight
   * boundary segment (so the action layer may safely remove it if untagged & unshared).
   */
  isCollinearSeamEndpoint: boolean;
}

export interface MergeRing {
  vertices: MergeRingVertex[];
  planarVertexIds: number[];
  /** Signed area in Web Mercator m^2 (positive for outer, negative for inner) */
  area: number;
  /** Canonical planar vertex signature */
  signature: string;
}

export interface OriginalRingMatch {
  /** Index into `[primary, ...others]` (0 = primary) */
  areaIndex: number;
  ringRole: 'outer' | 'inner';
  ringIndex: number;
  sourceWayIds: string[];
  /** True when the ring has the exact same cyclic OSM node IDs without split changes */
  exactNodes: boolean;
}

export interface MergeHole {
  ring: MergeRing;
  /** Matching untouched/split-only original inner ring from primary or any merged area */
  originalInnerMatch: OriginalRingMatch | null;
}

export interface MergePiece {
  outer: MergeRing;
  holes: MergeHole[];
  /** Net area (outer - sum of holes) in Web Mercator m^2 */
  netArea: number;
  /** Matching untouched/split-only original outer ring from primary or any merged area */
  originalOuterMatch: OriginalRingMatch | null;
}

export interface MergeBoundarySplit {
  /** Existing OSM node ID at segment start */
  nodeA: string;
  /** Existing OSM node ID at segment end */
  nodeB: string;
  /** Planar vertices lying strictly between nodeA and nodeB, sorted by t in (0, 1) */
  splits: Array<{
    planarVertexId: number;
    /** Existing OSM node ID at this split vertex (e.g. a corner of B on an edge of A), or null if brand new */
    osmNodeId: string | null;
    lonLat: Vec2;
    t: number;
  }>;
}

export type MergeStatus = 'ok' | 'disjoint';

export interface MergeResult {
  status: MergeStatus;
  /** Resulting merged pieces of `primary ∪ others`, sorted by descending netArea */
  pieces: MergePiece[];
  /** Internal boundary segments dissolved by the merge (in lon/lat, for preview rendering) */
  dissolvedSegments: Array<[Vec2, Vec2]>;
  /** Total overlapping interior area between input areas in Web Mercator m^2 */
  overlapArea: number;
  /** Original segments of merged ways where split vertices were introduced on surviving boundaries */
  boundarySplits: MergeBoundarySplit[];
  /** True when the merge reduces the total number of holes (e.g. absorbs a hole-filling area) */
  fillsHole: boolean;
  /** Zero-based indices into `others` that are not connected (edge-touching/overlapping) to `primary` */
  disconnectedIndices: number[];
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
  primaryWayIds: Set<string>,
): string | null {
  let bestId: string | null = null;
  let bestScore = -1;

  for (let i = 0; i < v.osmNodeIds.length; i++) {
    const nid = v.osmNodeIds[i]!;
    const nodeWays = v.osmNodeWays.get(nid);
    if (!nodeWays) continue;

    let matchesIn = false;
    let matchesOut = false;
    let onPrimary = false;
    for (const wid of nodeWays) {
      if (inWayIds.has(wid)) matchesIn = true;
      if (outWayIds.has(wid)) matchesOut = true;
      if (primaryWayIds.has(wid)) onPrimary = true;
    }

    // Prefer nodes matching both incident boundary edges, then primary's nodes, then partial match
    const score =
      (matchesIn && matchesOut ? 4 : matchesIn || matchesOut ? 2 : 0) + (onPrimary ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestId = nid;
    }
  }

  return bestId;
}

function isPointStrictlyOnSegment(p: Vec2, a: Vec2, b: Vec2, eps: number): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  const len = Math.sqrt(lenSq);
  if (len <= eps * 2) return false;

  const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq;
  const tEps = (eps * 2) / len;
  if (t <= tEps || t >= 1 - tEps) return false;

  const projX = a[0] + t * dx;
  const projY = a[1] + t * dy;
  return Math.hypot(p[0] - projX, p[1] - projY) <= eps;
}

/**
 * Marks seam-junction vertices that lie strictly collinear along a straight edge of the
 * merged ring (including runs of 2+ consecutive seam junctions on the same straight side).
 */
function markCollinearSeamEndpoints(
  vertices: MergeRingVertex[],
  points: readonly Vec2[],
): void {
  const n = vertices.length;
  if (n <= 3) return;

  // Identify definite corner indices: any vertex that is NOT a seam junction, OR is not
  // locally collinear with its immediate neighbors.
  const isAnchor = new Uint8Array(n);
  let anchorCount = 0;

  for (let i = 0; i < n; i++) {
    if (!vertices[i]!.isSeamJunction) {
      isAnchor[i] = 1;
      anchorCount++;
      continue;
    }
    const prev = points[(i - 1 + n) % n]!;
    const curr = points[i]!;
    const next = points[(i + 1) % n]!;
    if (!isPointStrictlyOnSegment(curr, prev, next, SNAP_EPS)) {
      isAnchor[i] = 1;
      anchorCount++;
    }
  }

  if (anchorCount < 3) return;

  // For every maximal span between two consecutive anchors (start -> ... -> end),
  // verify each intermediate seam junction lies strictly on the chord (start, end)
  // so there is never cumulative angular drift.
  let firstAnchor = -1;
  for (let i = 0; i < n; i++) {
    if (isAnchor[i]) {
      firstAnchor = i;
      break;
    }
  }
  if (firstAnchor === -1) return;

  let prevAnchor = firstAnchor;
  for (let step = 1; step <= n; step++) {
    const idx = (firstAnchor + step) % n;
    if (!isAnchor[idx]) continue;

    // Check vertices strictly between prevAnchor and idx
    const aPt = points[prevAnchor]!;
    const bPt = points[idx]!;
    let k = (prevAnchor + 1) % n;
    while (k !== idx) {
      if (isPointStrictlyOnSegment(points[k]!, aPt, bPt, SNAP_EPS)) {
        vertices[k]!.isCollinearSeamEndpoint = true;
      }
      k = (k + 1) % n;
    }

    prevAnchor = idx;
  }
}

function resolveMergeRing(
  ring: SimpleRing,
  subdivision: PlanarSubdivision,
  primaryWayIds: Set<string>,
  seamJunctionVertexIds: ReadonlySet<number>,
): MergeRing {
  const { graph, halfEdges } = subdivision;
  const n = ring.halfEdgeIds.length;
  const vertices: MergeRingVertex[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const outHe = halfEdges[ring.halfEdgeIds[i]!]!;
    const inHe = halfEdges[ring.halfEdgeIds[(i - 1 + n) % n]!]!;
    const v = graph.vertices[outHe.from]!;
    const osmNodeId = pickBestOsmNodeId(v, inHe.wayIds, outHe.wayIds, primaryWayIds);

    vertices[i] = {
      lonLat: v.lonLat,
      osmNodeId,
      isSeamJunction: seamJunctionVertexIds.has(outHe.from),
      isCollinearSeamEndpoint: false,
    };
  }

  markCollinearSeamEndpoints(vertices, ring.points);

  return {
    vertices,
    planarVertexIds: ring.vertexIds,
    area: ring.area,
    signature: ring.signature,
  };
}

function ringMatchesExactNodeIds(ring: MergeRing, orig: SliceRingInput): boolean {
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

function findMatchingOriginalRing(
  simpleRing: SimpleRing,
  resolved: MergeRing,
  role: 'outer' | 'inner',
  projectedAreas: readonly ProjectedArea[],
  subdivision: PlanarSubdivision,
): OriginalRingMatch | null {
  // Check exact OSM node matches first (preferring primary = index 0)
  for (let a = 0; a < projectedAreas.length; a++) {
    const pa = projectedAreas[a]!;
    const rings = role === 'outer' ? pa.input.outerRings : pa.input.innerRings;
    for (let r = 0; r < rings.length; r++) {
      const orig = rings[r]!;
      if (ringMatchesExactNodeIds(resolved, orig)) {
        return {
          areaIndex: pa.index,
          ringRole: role,
          ringIndex: r,
          sourceWayIds: [...orig.sourceWayIds],
          exactNodes: true,
        };
      }
    }
  }

  // Fallback: geometry matches original ring's source ways (e.g. with split nodes inserted)
  for (let a = 0; a < projectedAreas.length; a++) {
    const pa = projectedAreas[a]!;
    const rings = role === 'outer' ? pa.input.outerRings : pa.input.innerRings;
    const areas = role === 'outer' ? pa.outerAreas : pa.innerAreas;
    for (let r = 0; r < rings.length; r++) {
      const orig = rings[r]!;
      if (ringMatchesSourceWaysAndArea(simpleRing, orig, areas[r]!, subdivision)) {
        return {
          areaIndex: pa.index,
          ringRole: role,
          ringIndex: r,
          sourceWayIds: [...orig.sourceWayIds],
          exactNodes: false,
        };
      }
    }
  }

  return null;
}

function findDirectHolesInSubdivision(
  face: SimpleRing,
  subdivision: PlanarSubdivision,
): SimpleRing[] {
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

function computeBoundarySplits(
  projectedAreas: readonly ProjectedArea[],
  pieces: readonly MergePiece[],
  subdivision: PlanarSubdivision,
): MergeBoundarySplit[] {
  // Collect planar vertices on surviving boundaries (skipping redundant collinear seam endpoints
  // that won't need to split neighbor edges — wait: if a neighbor edge ALREADY shares that node
  // it won't lie strictly between nodeA and nodeB anyway; skipping collinear seam endpoints
  // avoids needlessly splitting a neighbor way at an erased seam T-junction).
  const usedVertexInfo = new Map<number, { osmNodeId: string | null }>();

  const recordRing = (ring: MergeRing) => {
    for (let i = 0; i < ring.vertices.length; i++) {
      const rv = ring.vertices[i]!;
      if (rv.isCollinearSeamEndpoint) continue;
      const pvid = ring.planarVertexIds[i]!;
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

  interface SegEntry {
    nodeA: { id: string; loc: Vec2 };
    nodeB: { id: string; loc: Vec2 };
  }
  const segMap = new Map<string, SegEntry>();

  const addRingSegments = (rings: readonly SliceRingInput[]) => {
    for (let r = 0; r < rings.length; r++) {
      const sourceWays = rings[r]!.sourceWays;
      for (let w = 0; w < sourceWays.length; w++) {
        const nodes = sourceWays[w]!.nodes;
        for (let i = 0; i < nodes.length - 1; i++) {
          const na = nodes[i]!;
          const nb = nodes[i + 1]!;
          if (na.id === nb.id) continue;
          const key = na.id < nb.id ? `${na.id}:${nb.id}` : `${nb.id}:${na.id}`;
          if (!segMap.has(key)) {
            segMap.set(key, { nodeA: na, nodeB: nb });
          }
        }
      }
    }
  };

  for (let a = 0; a < projectedAreas.length; a++) {
    const inp = projectedAreas[a]!.input;
    addRingSegments(inp.outerRings);
    addRingSegments(inp.innerRings);
  }

  const result: MergeBoundarySplit[] = [];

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
        splits: segSplits,
      });
    }
  }

  return result;
}

function disjointResult(disconnectedIndices: number[]): MergeResult {
  return {
    status: 'disjoint',
    pieces: [],
    dissolvedSegments: [],
    overlapArea: 0,
    boundarySplits: [],
    fillsHole: false,
    disconnectedIndices,
  };
}

/**
 * Computes the planar boolean union `primary ∪ others[0] ∪ others[1] ...` using the DCEL
 * subdivision, dissolving shared seams and interior overlaps while preserving outer boundaries
 * and surviving inner holes.
 *
 * Requires every area in `others` to be connected to `primary` by sharing a 1D boundary segment
 * or overlapping in interior area (directly or transitively through other merged areas).
 * Disjoint or corner-only-touching areas return `status: 'disjoint'`.
 */
export function mergeAreas(
  primary: SliceAreaInput,
  others: readonly SliceAreaInput[],
): MergeResult {
  if (others.length === 0) {
    return disjointResult([]);
  }

  const projPrimary = projectArea(primary, 0);
  if (!projPrimary) {
    return disjointResult(others.map((_, idx) => idx));
  }

  const projectedAreas: ProjectedArea[] = [projPrimary];
  for (let i = 0; i < others.length; i++) {
    const po = projectArea(others[i]!, i + 1);
    if (!po) {
      return disjointResult([i]);
    }
    projectedAreas.push(po);
  }

  // Fast bbox connectivity pre-check: if any area's bbox doesn't overlap the connected
  // component of primary's bbox, it cannot possibly touch or overlap.
  const nAreas = projectedAreas.length;
  {
    const bboxVisited = new Uint8Array(nAreas);
    bboxVisited[0] = 1;
    const queue = [0];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curBox = projectedAreas[cur]!.bbox;
      for (let j = 0; j < nAreas; j++) {
        if (bboxVisited[j]) continue;
        if (bboxesOverlap(curBox, projectedAreas[j]!.bbox, SNAP_EPS * 2)) {
          bboxVisited[j] = 1;
          queue.push(j);
        }
      }
    }
    const disconnected: number[] = [];
    for (let j = 1; j < nAreas; j++) {
      if (!bboxVisited[j]) disconnected.push(j - 1);
    }
    if (disconnected.length > 0) {
      return disjointResult(disconnected);
    }
  }

  // Collect all InputWays across primary & others
  const primaryWayIds = new Set<string>();
  const allWays: InputWay[] = [];
  const seenWayIds = new Set<string>();

  const collectWays = (rings: readonly SliceRingInput[], isPrimary: boolean) => {
    for (let r = 0; r < rings.length; r++) {
      const sourceWays = rings[r]!.sourceWays;
      for (let w = 0; w < sourceWays.length; w++) {
        const way = sourceWays[w]!;
        if (isPrimary) primaryWayIds.add(way.id);
        if (!seenWayIds.has(way.id)) {
          seenWayIds.add(way.id);
          allWays.push(way);
        }
      }
    }
  };

  for (let a = 0; a < projectedAreas.length; a++) {
    const inp = projectedAreas[a]!.input;
    const isPrimary = a === 0;
    collectWays(inp.outerRings, isPrimary);
    collectWays(inp.innerRings, isPrimary);
  }

  const graph = buildPlanarGraph(allWays);
  const subdivision = buildPlanarSubdivision(graph);
  const { halfEdges } = subdivision;

  // Classify every bounded DCEL face by which input areas contain its safe interior point.
  // Also record which input areas lie strictly to the left of each half-edge.
  const halfEdgeOwners = new Map<number, number[]>();
  const areaAdj: Set<number>[] = Array.from({ length: nAreas }, () => new Set<number>());
  let overlapArea = 0;

  for (let i = 0; i < subdivision.positiveRings.length; i++) {
    const face = subdivision.positiveRings[i]!;
    const probe = findSafeFaceInteriorPoint(face, subdivision);
    const owners: number[] = [];

    for (let a = 0; a < nAreas; a++) {
      const pa = projectedAreas[a]!;
      if (
        probe[0] < pa.bbox[0] - SNAP_EPS ||
        probe[0] > pa.bbox[2] + SNAP_EPS ||
        probe[1] < pa.bbox[1] - SNAP_EPS ||
        probe[1] > pa.bbox[3] + SNAP_EPS
      ) {
        continue;
      }
      if (pointInAreaMercator(probe, pa.outerMercator, pa.innerMercator, SNAP_EPS)) {
        owners.push(a);
      }
    }

    if (owners.length === 0) continue;

    // Direct holes of this face also have `face` strictly on their LEFT
    const directHoles = findDirectHolesInSubdivision(face, subdivision);

    if (owners.length >= 2) {
      const holeArea = directHoles.reduce((acc, h) => acc + Math.abs(h.area), 0);
      overlapArea += Math.max(0, face.area - holeArea);
      for (let x = 0; x < owners.length; x++) {
        for (let y = x + 1; y < owners.length; y++) {
          areaAdj[owners[x]!]!.add(owners[y]!);
          areaAdj[owners[y]!]!.add(owners[x]!);
        }
      }
    }

    for (let k = 0; k < face.halfEdgeIds.length; k++) {
      halfEdgeOwners.set(face.halfEdgeIds[k]!, owners);
    }
    for (let h = 0; h < directHoles.length; h++) {
      const hole = directHoles[h]!;
      for (let k = 0; k < hole.halfEdgeIds.length; k++) {
        halfEdgeOwners.set(hole.halfEdgeIds[k]!, owners);
      }
    }
  }

  // Partition union half-edges into:
  // - Surviving boundary half-edges: union on LEFT, exterior on RIGHT
  // - Dissolved internal seam edges: union on BOTH sides
  const survivingHalfEdges = new Set<number>();
  const dissolvedEdgeKeys = new Set<string>();
  const dissolvedSegments: Array<[Vec2, Vec2]> = [];
  const seamJunctionVertexIds = new Set<number>();

  for (const [heId, leftOwners] of halfEdgeOwners) {
    const he = halfEdges[heId]!;
    const rightOwners = halfEdgeOwners.get(he.twin);

    if (rightOwners) {
      // Both sides of this edge belong to the union -> internal seam to dissolve!
      for (let x = 0; x < leftOwners.length; x++) {
        for (let y = 0; y < rightOwners.length; y++) {
          const a = leftOwners[x]!;
          const b = rightOwners[y]!;
          if (a !== b) {
            areaAdj[a]!.add(b);
            areaAdj[b]!.add(a);
          }
        }
      }

      seamJunctionVertexIds.add(he.from);
      seamJunctionVertexIds.add(he.to);

      const u = Math.min(he.from, he.to);
      const v = Math.max(he.from, he.to);
      const key = `${u}:${v}`;
      if (!dissolvedEdgeKeys.has(key)) {
        dissolvedEdgeKeys.add(key);
        dissolvedSegments.push([graph.vertices[u]!.lonLat, graph.vertices[v]!.lonLat]);
      }
    } else {
      survivingHalfEdges.add(heId);
    }
  }

  // Verify every `other` area is connected to `primary` (0) via shared edge or overlap
  const visitedAreas = new Uint8Array(nAreas);
  visitedAreas[0] = 1;
  const bfsQueue = [0];
  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    for (const next of areaAdj[cur]!) {
      if (!visitedAreas[next]) {
        visitedAreas[next] = 1;
        bfsQueue.push(next);
      }
    }
  }

  const disconnectedIndices: number[] = [];
  for (let a = 1; a < nAreas; a++) {
    if (!visitedAreas[a]) {
      disconnectedIndices.push(a - 1);
    }
  }
  if (disconnectedIndices.length > 0) {
    return disjointResult(disconnectedIndices);
  }

  // Trace clean simple outer (CCW) and hole (CW) rings from the surviving boundary half-edges
  const { positiveRings: unionOuters, negativeRings: unionHoles } = traceHalfEdgeBoundaryRings(
    subdivision,
    survivingHalfEdges,
  );

  if (unionOuters.length === 0) {
    return disjointResult(others.map((_, idx) => idx));
  }

  // Assign each union hole to its direct parent outer ring (smallest outer containing it)
  // `unionOuters` is already sorted ascending by area from `traceHalfEdgeBoundaryRings`.
  const holesByOuter: SimpleRing[][] = unionOuters.map(() => []);
  for (let h = 0; h < unionHoles.length; h++) {
    const hole = unionHoles[h]!;
    const holeAbsArea = Math.abs(hole.area);
    for (let o = 0; o < unionOuters.length; o++) {
      const outer = unionOuters[o]!;
      if (outer.area <= holeAbsArea + SNAP_EPS) continue;
      if (!bboxContainsBBox(outer.bbox, hole.bbox, SNAP_EPS)) continue;
      if (pointInRingStrict(hole.interiorPoint, outer.points, SNAP_EPS)) {
        holesByOuter[o]!.push(hole);
        break;
      }
    }
  }

  // Build resolved MergePieces
  const pieces: MergePiece[] = [];
  let totalResultHoles = 0;

  for (let o = 0; o < unionOuters.length; o++) {
    const outerSimple = unionOuters[o]!;
    const resolvedOuter = resolveMergeRing(
      outerSimple,
      subdivision,
      primaryWayIds,
      seamJunctionVertexIds,
    );
    const originalOuterMatch = findMatchingOriginalRing(
      outerSimple,
      resolvedOuter,
      'outer',
      projectedAreas,
      subdivision,
    );

    const directHoles = holesByOuter[o]!;
    const holes: MergeHole[] = directHoles.map((holeSimple) => {
      const resolvedHole = resolveMergeRing(
        holeSimple,
        subdivision,
        primaryWayIds,
        seamJunctionVertexIds,
      );
      const originalInnerMatch = findMatchingOriginalRing(
        holeSimple,
        resolvedHole,
        'inner',
        projectedAreas,
        subdivision,
      );
      return {
        ring: resolvedHole,
        originalInnerMatch,
      };
    });

    totalResultHoles += holes.length;
    const holeAreaSum = holes.reduce((acc, h) => acc + Math.abs(h.ring.area), 0);
    pieces.push({
      outer: resolvedOuter,
      holes,
      netArea: Math.max(0, resolvedOuter.area - holeAreaSum),
      originalOuterMatch,
    });
  }

  pieces.sort((a, b) => b.netArea - a.netArea);

  const totalInputHoles = projectedAreas.reduce((acc, pa) => acc + pa.input.innerRings.length, 0);
  const fillsHole = totalInputHoles > 0 && totalResultHoles < totalInputHoles;

  const boundarySplits = computeBoundarySplits(projectedAreas, pieces, subdivision);

  return {
    status: 'ok',
    pieces,
    dissolvedSegments,
    overlapArea,
    boundarySplits,
    fillsHole,
    disconnectedIndices: [],
  };
}
