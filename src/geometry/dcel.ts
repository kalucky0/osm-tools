import type { Vec2 } from '../types/id';
import type { PlanarGraph, PlanarVertex } from './planar';
import { computeBBox, ringInteriorPoint, signedArea, type BBox } from './polygon';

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
