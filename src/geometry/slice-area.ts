import { buildPlanarSubdivision, type PlanarSubdivision, type SimpleRing } from './dcel';
import type { ResolvedRingVertex } from './enclosed-region';
import { projectMercator } from './mercator';
import {
  buildPlanarGraph,
  SNAP_EPS,
  type InputNode,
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
import type { Vec2 } from './vec';

export const CUT_WAY_ID = '__osm_tools_slice_cut__';
const CUT_NODE_PREFIX = '__osm_tools_cut_pt_';

export interface SliceRingInput {
  /** Unique closed cycle vertices (not repeating the first vertex at the end) */
  nodes: InputNode[];
  /** Original OSM way ID(s) that formed this ring */
  sourceWayIds: string[];
  /** Original InputWay(s) representing the segments of this ring */
  sourceWays: InputWay[];
}

export interface SliceAreaInput {
  outerRings: SliceRingInput[];
  innerRings: SliceRingInput[];
}

export interface SliceRing {
  vertices: ResolvedRingVertex[];
  planarVertexIds: number[];
  /** Signed area in Web Mercator m^2 (positive for outer, negative for inner) */
  area: number;
  /** Canonical planar vertex signature */
  signature: string;
  /** True if any edge of this ring belongs to the cut line */
  touchesCut: boolean;
}

export interface SliceHole {
  ring: SliceRing;
  /** Index into `input.innerRings` when this hole is an untouched original hole */
  originalInnerIndex: number | null;
  /** Index into `result.pieces` when this hole matches another piece's outer ring (e.g. loop cut) */
  matchingPieceIndex: number | null;
}

export interface SlicePiece {
  outer: SliceRing;
  holes: SliceHole[];
  /** Net area (outer - sum of holes) in Web Mercator m^2 */
  netArea: number;
  /** Index into `input.outerRings` when this outer ring was untouched by the cut */
  untouchedOuterIndex: number | null;
}

export interface BoundarySplit {
  /** Existing OSM node ID at segment start */
  nodeA: string;
  /** Existing OSM node ID at segment end */
  nodeB: string;
  /** Newly created planar vertices lying strictly between nodeA and nodeB, sorted by t in (0, 1) */
  splits: Array<{
    planarVertexId: number;
    lonLat: Vec2;
    t: number;
  }>;
}

export interface SliceResult {
  /** All resulting pieces sorted by descending netArea */
  pieces: SlicePiece[];
  /** Active cut line segments inside the area (for overlay rendering) */
  cutSegments: Array<[Vec2, Vec2]>;
  /** Boundary segments of original ways where new split vertices were inserted */
  boundarySplits: BoundarySplit[];
}

function isRealOsmNodeId(id: string): boolean {
  return !id.startsWith(CUT_NODE_PREFIX);
}

function bboxesOverlap(a: BBox, b: BBox, eps = 0): boolean {
  return !(
    a[2] + eps < b[0] ||
    b[2] + eps < a[0] ||
    a[3] + eps < b[1] ||
    b[3] + eps < a[1]
  );
}

/**
 * Tests whether a Mercator point lies strictly inside a polygon defined by
 * outer rings and inner hole rings (supporting nested islands inside holes
 * via outerCount - innerCount > 0).
 */
export function pointInAreaMercator(
  ptXY: Vec2,
  outerRings: readonly (readonly Vec2[])[],
  innerRings: readonly (readonly Vec2[])[],
  eps = SNAP_EPS,
): boolean {
  let depth = 0;
  for (let i = 0; i < outerRings.length; i++) {
    if (pointInRingStrict(ptXY, outerRings[i]!, eps)) {
      depth++;
    }
  }
  if (depth === 0) return false;
  for (let i = 0; i < innerRings.length; i++) {
    if (pointInRingStrict(ptXY, innerRings[i]!, eps)) {
      depth--;
    }
  }
  return depth > 0;
}

/**
 * Finds a point strictly inside the open face bounded externally by `ring` and
 * internally by any holes/edges present in `subdivision`, by casting inward left-normal
 * rays from midpoints of `ring`'s longest half-edges and stopping halfway to the nearest edge.
 */
function findSafeFaceInteriorPoint(ring: SimpleRing, subdivision: PlanarSubdivision): Vec2 {
  const { graph, halfEdges } = subdivision;
  const vertices = graph.vertices;
  const edges = graph.edges;

  // Rank half-edges by length descending, test up to 8 longest edges
  const candidates: Array<{ heIdx: number; len: number }> = [];
  for (let i = 0; i < ring.halfEdgeIds.length; i++) {
    const he = halfEdges[ring.halfEdgeIds[i]!]!;
    const a = vertices[he.from]!;
    const b = vertices[he.to]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > SNAP_EPS * 4) {
      candidates.push({ heIdx: i, len });
    }
  }
  candidates.sort((x, y) => y.len - x.len);
  const limit = Math.min(8, candidates.length);

  let bestPoint: Vec2 | null = null;
  let bestClearance = 0;

  for (let c = 0; c < limit; c++) {
    const he = halfEdges[ring.halfEdgeIds[candidates[c]!.heIdx]!]!;
    const a = vertices[he.from]!;
    const b = vertices[he.to]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len <= SNAP_EPS) continue;

    // Midpoint & inward left unit normal (positiveRing is CCW)
    const mx = (a.x + b.x) * 0.5;
    const my = (a.y + b.y) * 0.5;
    const nx = -dy / len;
    const ny = dx / len;

    let tMin = Infinity;
    const edgeMinU = Math.min(he.from, he.to);
    const edgeMaxV = Math.max(he.from, he.to);

    for (let eIdx = 0; eIdx < edges.length; eIdx++) {
      const e = edges[eIdx]!;
      if (e.u === edgeMinU && e.v === edgeMaxV) continue;

      const p1 = vertices[e.u]!;
      const p2 = vertices[e.v]!;
      const segX = p2.x - p1.x;
      const segY = p2.y - p1.y;
      const segLen = Math.hypot(segX, segY);
      if (segLen <= SNAP_EPS) continue;

      const qx = p1.x - mx;
      const qy = p1.y - my;
      const denom = nx * segY - ny * segX;

      if (Math.abs(denom) <= 1e-12 * segLen) {
        // Ray is parallel to segment — check if segment lies on the ray
        const perp = Math.abs(qx * ny - qy * nx);
        if (perp <= SNAP_EPS) {
          const t1 = qx * nx + qy * ny;
          const t2 = (p2.x - mx) * nx + (p2.y - my) * ny;
          if (t1 > SNAP_EPS && t1 < tMin) tMin = t1;
          if (t2 > SNAP_EPS && t2 < tMin) tMin = t2;
        }
        continue;
      }

      const t = (qx * segY - qy * segX) / denom;
      if (t <= SNAP_EPS || t >= tMin) continue;

      const u = (qx * ny - qy * nx) / denom;
      const uEps = SNAP_EPS / segLen;
      if (u >= -uEps && u <= 1 + uEps) {
        tMin = t;
      }
    }

    if (tMin > SNAP_EPS * 2 && tMin < Infinity && tMin > bestClearance) {
      const q: Vec2 = [mx + 0.5 * tMin * nx, my + 0.5 * tMin * ny];
      if (pointInRingStrict(q, ring.points, SNAP_EPS)) {
        bestClearance = tMin;
        bestPoint = q;
      }
    }
  }

  return bestPoint ?? ring.interiorPoint;
}

function pickRealOsmNodeId(
  v: PlanarVertex,
  inWayIds: Set<string>,
  outWayIds: Set<string>,
): string | null {
  let firstReal: string | null = null;
  let partialMatch: string | null = null;

  for (let i = 0; i < v.osmNodeIds.length; i++) {
    const nid = v.osmNodeIds[i]!;
    if (!isRealOsmNodeId(nid)) continue;
    if (firstReal === null) firstReal = nid;

    const nodeWays = v.osmNodeWays.get(nid);
    if (!nodeWays) continue;

    let matchesIn = false;
    let matchesOut = false;
    for (const wid of nodeWays) {
      if (wid === CUT_WAY_ID) continue;
      if (inWayIds.has(wid)) matchesIn = true;
      if (outWayIds.has(wid)) matchesOut = true;
    }

    if (matchesIn && matchesOut) return nid;
    if ((matchesIn || matchesOut) && partialMatch === null) {
      partialMatch = nid;
    }
  }

  return partialMatch ?? firstReal;
}

function resolveSliceRing(ring: SimpleRing, subdivision: PlanarSubdivision): SliceRing {
  const { graph, halfEdges } = subdivision;
  const n = ring.halfEdgeIds.length;
  const vertices: ResolvedRingVertex[] = new Array(n);
  let touchesCut = false;

  for (let i = 0; i < n; i++) {
    const outHe = halfEdges[ring.halfEdgeIds[i]!]!;
    const inHe = halfEdges[ring.halfEdgeIds[(i - 1 + n) % n]!]!;
    if (outHe.wayIds.has(CUT_WAY_ID)) {
      touchesCut = true;
    }
    const v = graph.vertices[outHe.from]!;
    const osmNodeId = pickRealOsmNodeId(v, inHe.wayIds, outHe.wayIds);
    vertices[i] = {
      lonLat: v.lonLat,
      osmNodeId,
    };
  }

  return {
    vertices,
    planarVertexIds: ring.vertexIds,
    area: ring.area,
    signature: ring.signature,
    touchesCut,
  };
}

/**
 * Checks whether a resolved `SliceRing` has the exact same cyclic node-ID sequence
 * (in either winding direction) as an original `SliceRingInput`.
 */
function ringMatchesOriginalInput(ring: SliceRing, orig: SliceRingInput): boolean {
  if (ring.touchesCut) return false;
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

  // Check forward direction
  let forwardMatch = true;
  for (let k = 0; k < n; k++) {
    if (ring.vertices[(startIdx + k) % n]!.osmNodeId !== orig.nodes[k]!.id) {
      forwardMatch = false;
      break;
    }
  }
  if (forwardMatch) return true;

  // Check reverse direction
  for (let k = 0; k < n; k++) {
    if (ring.vertices[(startIdx - k + n) % n]!.osmNodeId !== orig.nodes[k]!.id) {
      return false;
    }
  }
  return true;
}

/**
 * Checks if two rings share the exact same planar vertex cycle in opposite orientations
 * (used to detect when a hole inside one piece is the outer ring of another piece, e.g. loop cut).
 */
function ringsAreOppositeCycles(a: readonly number[], b: readonly number[]): boolean {
  const n = a.length;
  if (b.length !== n || n < 3) return false;
  const target = a[0]!;
  const start = b.indexOf(target);
  if (start === -1) return false;

  // Opposite orientation: b walked backwards from `start` matches a walked forwards
  for (let k = 0; k < n; k++) {
    if (b[(start - k + n) % n] !== a[k]) {
      return false;
    }
  }
  return true;
}

function dedupeCutPoints(cutLineLonLat: readonly Vec2[]): Vec2[] {
  const cleaned: Vec2[] = [];
  let prevXY: Vec2 | null = null;
  for (let i = 0; i < cutLineLonLat.length; i++) {
    const pt = cutLineLonLat[i]!;
    const xy = projectMercator(pt);
    if (prevXY) {
      const dist = Math.hypot(xy[0] - prevXY[0], xy[1] - prevXY[1]);
      if (dist <= SNAP_EPS) continue;
    }
    cleaned.push(pt);
    prevXY = xy;
  }
  return cleaned;
}

function computeBoundarySplits(
  input: SliceAreaInput,
  pieces: readonly SlicePiece[],
  subdivision: PlanarSubdivision,
): BoundarySplit[] {
  // Collect every new planar vertex (osmNodeId === null) that actually appears in the result
  const newVertexIds = new Set<number>();
  for (let p = 0; p < pieces.length; p++) {
    const piece = pieces[p]!;
    for (let i = 0; i < piece.outer.vertices.length; i++) {
      if (piece.outer.vertices[i]!.osmNodeId === null) {
        newVertexIds.add(piece.outer.planarVertexIds[i]!);
      }
    }
    for (let h = 0; h < piece.holes.length; h++) {
      const holeRing = piece.holes[h]!.ring;
      for (let i = 0; i < holeRing.vertices.length; i++) {
        if (holeRing.vertices[i]!.osmNodeId === null) {
          newVertexIds.add(holeRing.planarVertexIds[i]!);
        }
      }
    }
  }

  if (newVertexIds.size === 0) return [];

  const newVertices = Array.from(newVertexIds, (vid) => subdivision.graph.vertices[vid]!);
  const seenSegments = new Set<string>();
  const result: BoundarySplit[] = [];

  const allRingInputs = [...input.outerRings, ...input.innerRings];
  for (let r = 0; r < allRingInputs.length; r++) {
    const sourceWays = allRingInputs[r]!.sourceWays;
    for (let w = 0; w < sourceWays.length; w++) {
      const nodes = sourceWays[w]!.nodes;
      for (let i = 0; i < nodes.length - 1; i++) {
        const na = nodes[i]!;
        const nb = nodes[i + 1]!;
        if (na.id === nb.id) continue;

        const segKey = na.id < nb.id ? `${na.id}:${nb.id}` : `${nb.id}:${na.id}`;
        if (seenSegments.has(segKey)) continue;
        seenSegments.add(segKey);

        const aXY = projectMercator(na.loc);
        const bXY = projectMercator(nb.loc);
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

        const segSplits: Array<{ planarVertexId: number; lonLat: Vec2; t: number }> = [];
        for (let k = 0; k < newVertices.length; k++) {
          const v = newVertices[k]!;
          if (v.x < minX || v.x > maxX || v.y < minY || v.y > maxY) continue;

          const t = ((v.x - aXY[0]) * dx + (v.y - aXY[1]) * dy) / lenSq;
          if (t <= tEps || t >= 1 - tEps) continue;

          const projX = aXY[0] + t * dx;
          const projY = aXY[1] + t * dy;
          const perpDist = Math.hypot(v.x - projX, v.y - projY);
          if (perpDist <= SNAP_EPS * 2) {
            segSplits.push({ planarVertexId: v.id, lonLat: v.lonLat, t });
          }
        }

        if (segSplits.length > 0) {
          segSplits.sort((x, y) => x.t - y.t);
          result.push({
            nodeA: na.id,
            nodeB: nb.id,
            splits: segSplits,
          });
        }
      }
    }
  }

  return result;
}

/**
 * Slices a polygon or multipolygon (`input`) along a drawn polyline (`cutLineLonLat`).
 *
 * Handles:
 * - Simple closed polygons (convex & concave)
 * - Multipolygons with single or multiple outer rings and arbitrary inner holes
 * - Cuts starting/ending outside, on edges, or on existing vertices
 * - Multi-segment / curved cuts and multi-way splits (3+ pieces)
 * - Cuts passing straight through inner holes (merging the hole into the split boundary)
 * - Closed-loop cuts inside an area (cutting out an interior patch as a hole + piece)
 * - Dead-end / partial cuts (cancelled cleanly -> returns null)
 *
 * Returns `null` if the cut line does not cleanly split the area into more pieces than before.
 */
export function sliceArea(
  input: SliceAreaInput,
  cutLineLonLat: readonly Vec2[],
): SliceResult | null {
  if (input.outerRings.length === 0) return null;

  const cutPts = dedupeCutPoints(cutLineLonLat);
  if (cutPts.length < 2) return null;

  // Precompute Mercator polygons & bboxes for original area containment checks
  const outerMercator: Vec2[][] = [];
  const innerMercator: Vec2[][] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < input.outerRings.length; i++) {
    const pts = input.outerRings[i]!.nodes.map((n) => projectMercator(n.loc));
    if (pts.length < 3 || Math.abs(signedArea(pts)) <= 1e-4) return null;
    outerMercator.push(pts);
    const b = computeBBox(pts);
    if (b[0] < minX) minX = b[0];
    if (b[1] < minY) minY = b[1];
    if (b[2] > maxX) maxX = b[2];
    if (b[3] > maxY) maxY = b[3];
  }

  for (let i = 0; i < input.innerRings.length; i++) {
    const pts = input.innerRings[i]!.nodes.map((n) => projectMercator(n.loc));
    if (pts.length >= 3 && Math.abs(signedArea(pts)) > 1e-4) {
      innerMercator.push(pts);
    }
  }

  const areaBBox: BBox = [minX, minY, maxX, maxY];
  const cutMercator = cutPts.map((p) => projectMercator(p));
  const cutBBox = computeBBox(cutMercator);
  if (!bboxesOverlap(areaBBox, cutBBox, SNAP_EPS * 2)) {
    return null;
  }

  // Assemble all InputWays: original boundary ways + synthetic cut polyline
  const allWays: InputWay[] = [];
  const seenWayIds = new Set<string>();
  for (const ring of input.outerRings) {
    for (const w of ring.sourceWays) {
      if (!seenWayIds.has(w.id)) {
        seenWayIds.add(w.id);
        allWays.push(w);
      }
    }
  }
  for (const ring of input.innerRings) {
    for (const w of ring.sourceWays) {
      if (!seenWayIds.has(w.id)) {
        seenWayIds.add(w.id);
        allWays.push(w);
      }
    }
  }

  allWays.push({
    id: CUT_WAY_ID,
    isClosed: false,
    nodes: cutPts.map((loc, idx) => ({ id: `${CUT_NODE_PREFIX}${idx}`, loc })),
  });

  const graph = buildPlanarGraph(allWays);
  const subdivision = buildPlanarSubdivision(graph);

  // Filter positiveRings to those strictly inside the original area
  const insideFaces: SimpleRing[] = [];
  for (let i = 0; i < subdivision.positiveRings.length; i++) {
    const ring = subdivision.positiveRings[i]!;
    if (!bboxesOverlap(areaBBox, ring.bbox, SNAP_EPS)) continue;
    const probe = findSafeFaceInteriorPoint(ring, subdivision);
    if (pointInAreaMercator(probe, outerMercator, innerMercator, SNAP_EPS)) {
      insideFaces.push(ring);
    }
  }

  // The cut must increase the number of pieces beyond the original outer ring count
  if (insideFaces.length <= input.outerRings.length) {
    return null;
  }

  // Attach direct negative-ring holes to each resulting face
  const rawPieces: SlicePiece[] = [];
  const activeCutEdgeKeys = new Set<string>();
  const cutSegments: Array<[Vec2, Vec2]> = [];

  for (let f = 0; f < insideFaces.length; f++) {
    const face = insideFaces[f]!;
    const candidateHoles: SimpleRing[] = [];

    for (let i = 0; i < subdivision.negativeRings.length; i++) {
      const hole = subdivision.negativeRings[i]!;
      if (Math.abs(hole.area) >= face.area - SNAP_EPS) continue;
      if (!bboxContainsBBox(face.bbox, hole.bbox, SNAP_EPS)) continue;
      if (!pointInRingStrict(hole.interiorPoint, face.points, SNAP_EPS)) continue;
      candidateHoles.push(hole);
    }

    // Keep only direct holes (exclude holes nested inside a larger hole inside `face`).
    // Largest first, so a parent hole is always accepted before the rings nested in it.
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

    const outer = resolveSliceRing(face, subdivision);
    const holes: SliceHole[] = directHoles.map((h) => {
      const resolved = resolveSliceRing(h, subdivision);
      let originalInnerIndex: number | null = null;
      for (let idx = 0; idx < input.innerRings.length; idx++) {
        if (ringMatchesOriginalInput(resolved, input.innerRings[idx]!)) {
          originalInnerIndex = idx;
          break;
        }
      }
      return {
        ring: resolved,
        originalInnerIndex,
        matchingPieceIndex: null,
      };
    });

    let untouchedOuterIndex: number | null = null;
    for (let idx = 0; idx < input.outerRings.length; idx++) {
      if (ringMatchesOriginalInput(outer, input.outerRings[idx]!)) {
        untouchedOuterIndex = idx;
        break;
      }
    }

    const holeAreaSum = holes.reduce((acc, h) => acc + Math.abs(h.ring.area), 0);
    rawPieces.push({
      outer,
      holes,
      netArea: Math.max(0, outer.area - holeAreaSum),
      untouchedOuterIndex,
    });

    // Collect active cut edges bordering this piece
    for (let i = 0; i < face.halfEdgeIds.length; i++) {
      const he = subdivision.halfEdges[face.halfEdgeIds[i]!]!;
      if (!he.wayIds.has(CUT_WAY_ID)) continue;
      const u = Math.min(he.from, he.to);
      const v = Math.max(he.from, he.to);
      const key = `${u}:${v}`;
      if (!activeCutEdgeKeys.has(key)) {
        activeCutEdgeKeys.add(key);
        cutSegments.push([graph.vertices[u]!.lonLat, graph.vertices[v]!.lonLat]);
      }
    }
  }

  // Sort pieces by descending netArea (largest piece first -> preserves original entity ID)
  rawPieces.sort((a, b) => b.netArea - a.netArea);

  // Link any loop-cut holes back to the matching piece index
  for (let i = 0; i < rawPieces.length; i++) {
    const piece = rawPieces[i]!;
    for (let h = 0; h < piece.holes.length; h++) {
      const hole = piece.holes[h]!;
      if (hole.originalInnerIndex !== null) continue;
      for (let j = 0; j < rawPieces.length; j++) {
        if (i === j) continue;
        if (ringsAreOppositeCycles(hole.ring.planarVertexIds, rawPieces[j]!.outer.planarVertexIds)) {
          hole.matchingPieceIndex = j;
          break;
        }
      }
    }
  }

  // Verify at least one piece actually touches the cut (sanity guard)
  if (cutSegments.length === 0) {
    return null;
  }

  const boundarySplits = computeBoundarySplits(input, rawPieces, subdivision);

  return {
    pieces: rawPieces,
    cutSegments,
    boundarySplits,
  };
}
