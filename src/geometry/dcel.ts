import type { Vec2 } from './vec';
import { SNAP_EPS, type PlanarGraph, type PlanarVertex } from './planar';
import {
  computeBBox,
  pointInRingStrict,
  ringInteriorPoint,
  signedArea,
  type BBox,
} from './polygon';

export interface HalfEdge {
  id: number;
  from: number;
  to: number;
  twin: number;
  angle: number;
  wayIds: Set<string>;
}

export interface SimpleRing {
  vertexIds: number[];
  halfEdgeIds: number[];
  points: Vec2[];
  area: number;
  bbox: BBox;
  interiorPoint: Vec2;
  /** Canonical signature to deduplicate rings if needed */
  signature: string;
}

export interface PlanarSubdivision {
  graph: PlanarGraph;
  halfEdges: HalfEdge[];
  /** Bounded face outer boundaries (CCW, area > 0) */
  positiveRings: SimpleRing[];
  /** Hole / component exterior boundaries (CW, area < 0) */
  negativeRings: SimpleRing[];
}

const MIN_RING_AREA = 1e-4; // 0.0001 m^2 (~1 cm^2)

function canonicalRingSignature(vertexIds: readonly number[]): string {
  const n = vertexIds.length;
  if (n === 0) return '';
  let minIdx = 0;
  for (let i = 1; i < n; i++) {
    if (vertexIds[i]! < vertexIds[minIdx]!) {
      minIdx = i;
    }
  }
  const rotated: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    rotated[i] = vertexIds[(minIdx + i) % n]!;
  }
  return rotated.join(',');
}

function buildSimpleRing(
  halfEdgeIds: number[],
  halfEdges: readonly HalfEdge[],
  vertices: readonly PlanarVertex[],
): SimpleRing | null {
  if (halfEdgeIds.length < 3) return null;

  const vertexIds: number[] = new Array(halfEdgeIds.length);
  const points: Vec2[] = new Array(halfEdgeIds.length);
  for (let i = 0; i < halfEdgeIds.length; i++) {
    const he = halfEdges[halfEdgeIds[i]!]!;
    vertexIds[i] = he.from;
    const v = vertices[he.from]!;
    points[i] = [v.x, v.y];
  }

  const area = signedArea(points);
  if (Math.abs(area) <= MIN_RING_AREA) return null;

  return {
    vertexIds,
    halfEdgeIds,
    points,
    area,
    bbox: computeBBox(points),
    interiorPoint: ringInteriorPoint(points),
    signature: canonicalRingSignature(vertexIds),
  };
}

/**
 * Splits an Eulerian closed trail of half-edges at repeated (pinch) vertices
 * into guaranteed simple cycles.
 */
function decomposeTrailIntoSimpleCycles(
  trail: number[],
  halfEdges: readonly HalfEdge[],
): number[][] {
  const result: number[][] = [];
  const edgeStack: number[] = [];
  const vertexPos = new Map<number, number>();

  for (let i = 0; i < trail.length; i++) {
    const heId = trail[i]!;
    const v = halfEdges[heId]!.from;
    const prevIdx = vertexPos.get(v);
    if (prevIdx !== undefined) {
      const subCycle = edgeStack.splice(prevIdx);
      for (let k = 0; k < subCycle.length; k++) {
        vertexPos.delete(halfEdges[subCycle[k]!]!.from);
      }
      if (subCycle.length >= 3) {
        result.push(subCycle);
      }
    }
    vertexPos.set(v, edgeStack.length);
    edgeStack.push(heId);
  }

  if (edgeStack.length >= 3) {
    result.push(edgeStack);
  }

  return result;
}

/**
 * Builds a Doubly-Connected Edge List (DCEL) from a planar graph and extracts
 * all clean simple positive (bounded face outer) and negative (island/hole/exterior) rings.
 *
 * Automatically cancels dead-end spurs/filaments and bridges connecting islands to outer walls,
 * and decomposes pinch vertices into valid simple polygons.
 */
export function buildPlanarSubdivision(graph: PlanarGraph): PlanarSubdivision {
  const { vertices, edges } = graph;
  const halfEdges: HalfEdge[] = [];
  const outgoing: number[][] = Array.from({ length: vertices.length }, () => []);

  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]!;
    const vu = vertices[e.u]!;
    const vv = vertices[e.v]!;
    const id1 = halfEdges.length;
    const id2 = id1 + 1;

    halfEdges.push({
      id: id1,
      from: e.u,
      to: e.v,
      twin: id2,
      angle: Math.atan2(vv.y - vu.y, vv.x - vu.x),
      wayIds: e.wayIds,
    });
    halfEdges.push({
      id: id2,
      from: e.v,
      to: e.u,
      twin: id1,
      angle: Math.atan2(vu.y - vv.y, vu.x - vv.x),
      wayIds: e.wayIds,
    });

    outgoing[e.u]!.push(id1);
    outgoing[e.v]!.push(id2);
  }

  // Sort outgoing half-edges CCW (ascending angle) around each vertex
  const outIndex = new Int32Array(halfEdges.length);
  for (let v = 0; v < outgoing.length; v++) {
    const out = outgoing[v]!;
    out.sort((a, b) => halfEdges[a]!.angle - halfEdges[b]!.angle);
    for (let k = 0; k < out.length; k++) {
      outIndex[out[k]!] = k;
    }
  }

  // Compute DCEL next(h): keeps the face strictly on the LEFT of every half-edge
  const nextHe = new Int32Array(halfEdges.length);
  for (let i = 0; i < halfEdges.length; i++) {
    const he = halfEdges[i]!;
    const out = outgoing[he.to]!;
    const k = outIndex[he.twin]!;
    nextHe[i] = out[(k - 1 + out.length) % out.length]!;
  }

  // Trace all disjoint DCEL half-edge cycles
  const visited = new Uint8Array(halfEdges.length);
  const positiveRings: SimpleRing[] = [];
  const negativeRings: SimpleRing[] = [];
  const seenPositive = new Set<string>();
  const seenNegative = new Set<string>();

  for (let start = 0; start < halfEdges.length; start++) {
    if (visited[start]) continue;

    const rawCycle: number[] = [];
    let curr = start;
    while (!visited[curr]) {
      visited[curr] = 1;
      rawCycle.push(curr);
      curr = nextHe[curr]!;
    }

    // Remove twin pairs (spurs, filaments, and bridges that have this face on BOTH sides)
    const inCycle = new Set<number>(rawCycle);
    const remaining: number[] = [];
    for (let i = 0; i < rawCycle.length; i++) {
      const heId = rawCycle[i]!;
      const twinId = halfEdges[heId]!.twin;
      if (!inCycle.has(twinId)) {
        remaining.push(heId);
      }
    }

    if (remaining.length < 3) continue;

    // Walk remaining half-edges into planar non-crossing closed trails
    const remSet = new Set<number>(remaining);
    const remUsed = new Set<number>();

    for (let i = 0; i < remaining.length; i++) {
      const trailStart = remaining[i]!;
      if (remUsed.has(trailStart)) continue;

      const trail: number[] = [];
      let curHeId = trailStart;

      while (!remUsed.has(curHeId)) {
        remUsed.add(curHeId);
        trail.push(curHeId);

        const curHe = halfEdges[curHeId]!;
        const v = curHe.to;
        const out = outgoing[v]!;
        const startIdx = outIndex[curHe.twin]!;

        // Step CW around vertex v starting from curHe.twin to pick the next remaining edge
        let chosen = -1;
        for (let step = 1; step <= out.length; step++) {
          const candidate = out[(startIdx - step + out.length) % out.length]!;
          if (remSet.has(candidate) && !remUsed.has(candidate)) {
            chosen = candidate;
            break;
          }
        }
        if (chosen === -1) break;
        curHeId = chosen;
      }

      if (trail.length < 3) continue;

      const simpleCycles = decomposeTrailIntoSimpleCycles(trail, halfEdges);
      for (let c = 0; c < simpleCycles.length; c++) {
        const ring = buildSimpleRing(simpleCycles[c]!, halfEdges, vertices);
        if (!ring) continue;

        if (ring.area > 0) {
          if (!seenPositive.has(ring.signature)) {
            seenPositive.add(ring.signature);
            positiveRings.push(ring);
          }
        } else {
          if (!seenNegative.has(ring.signature)) {
            seenNegative.add(ring.signature);
            negativeRings.push(ring);
          }
        }
      }
    }
  }

  // Sort positive rings by ascending area so smallest enclosing face can be found quickly
  positiveRings.sort((a, b) => a.area - b.area);
  // Sort negative rings by descending absolute area (largest potential enclosing holes first)
  negativeRings.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));

  return {
    graph,
    halfEdges,
    positiveRings,
    negativeRings,
  };
}

/**
 * Traces a clean set of simple CCW positive rings and CW negative rings from a subset
 * of directed boundary half-edges in `subdivision` (where the interior region lies strictly
 * to the LEFT of every half-edge in `survivingHalfEdgeIds` and no twin pairs remain).
 *
 * Handles pinch vertices (outer-outer, hole-hole, and outer-hole) by always taking the
 * tightest CW turn around each vertex (keeping the interior strictly on the left) and
 * decomposing figure-8 trails into valid simple cycles.
 */
export function traceHalfEdgeBoundaryRings(
  subdivision: PlanarSubdivision,
  survivingHalfEdgeIds: ReadonlySet<number>,
): { positiveRings: SimpleRing[]; negativeRings: SimpleRing[] } {
  const { graph, halfEdges } = subdivision;
  const { vertices } = graph;

  if (survivingHalfEdgeIds.size < 3) {
    return { positiveRings: [], negativeRings: [] };
  }

  // Collect angularly-ordered rays around each active vertex (both surviving outgoing edges
  // and twins of surviving incoming edges so we can step CW from curHe.twin).
  const adj = new Map<number, number[]>();
  const pushRay = (v: number, heId: number) => {
    let list = adj.get(v);
    if (!list) {
      list = [];
      adj.set(v, list);
    }
    list.push(heId);
  };

  for (const heId of survivingHalfEdgeIds) {
    const he = halfEdges[heId]!;
    pushRay(he.from, heId);
    pushRay(he.to, he.twin);
  }

  const rayIndex = new Map<number, number>();
  for (const list of adj.values()) {
    list.sort((a, b) => halfEdges[a]!.angle - halfEdges[b]!.angle);
    for (let i = 0; i < list.length; i++) {
      rayIndex.set(list[i]!, i);
    }
  }

  // Compute deterministic next half-edge for each surviving half-edge:
  // immediate next surviving outgoing ray stepping CW from curHe.twin.
  const nextHe = new Map<number, number>();
  for (const heId of survivingHalfEdgeIds) {
    const he = halfEdges[heId]!;
    const rays = adj.get(he.to);
    const startIdx = rayIndex.get(he.twin);
    if (!rays || startIdx === undefined) continue;

    for (let step = 1; step <= rays.length; step++) {
      const cand = rays[(startIdx - step + rays.length) % rays.length]!;
      if (survivingHalfEdgeIds.has(cand)) {
        nextHe.set(heId, cand);
        break;
      }
    }
  }

  const visited = new Set<number>();
  const positiveRings: SimpleRing[] = [];
  const negativeRings: SimpleRing[] = [];
  const seenPositive = new Set<string>();
  const seenNegative = new Set<string>();

  for (const startId of survivingHalfEdgeIds) {
    if (visited.has(startId)) continue;

    const trail: number[] = [];
    let cur: number | undefined = startId;
    while (cur !== undefined && !visited.has(cur)) {
      visited.add(cur);
      trail.push(cur);
      cur = nextHe.get(cur);
    }

    if (trail.length < 3) continue;

    const simpleCycles = decomposeTrailIntoSimpleCycles(trail, halfEdges);
    for (let c = 0; c < simpleCycles.length; c++) {
      const ring = buildSimpleRing(simpleCycles[c]!, halfEdges, vertices);
      if (!ring) continue;

      if (ring.area > 0) {
        if (!seenPositive.has(ring.signature)) {
          seenPositive.add(ring.signature);
          positiveRings.push(ring);
        }
      } else {
        if (!seenNegative.has(ring.signature)) {
          seenNegative.add(ring.signature);
          negativeRings.push(ring);
        }
      }
    }
  }

  positiveRings.sort((a, b) => a.area - b.area);
  negativeRings.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));

  return { positiveRings, negativeRings };
}

/**
 * Finds a point strictly inside the open face bounded externally by `ring` and
 * internally by any holes/edges present in `subdivision`, by casting inward left-normal
 * rays from midpoints of `ring`'s longest half-edges and stopping halfway to the nearest edge.
 */
export function findSafeFaceInteriorPoint(
  ring: SimpleRing,
  subdivision: PlanarSubdivision,
): Vec2 {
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
