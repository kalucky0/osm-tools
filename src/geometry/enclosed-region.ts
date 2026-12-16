import { buildPlanarSubdivision, type PlanarSubdivision, type SimpleRing } from './dcel';
import { projectMercator } from './mercator';
import { computeLatScale } from './parallel-way';
import { buildPlanarGraph, type PlanarInputWay, type PlanarVertex, SNAP_EPS } from './planar';
import { bboxContainsBBox, bboxContainsPoint, pointInRingStrict } from './polygon';
import { simplifyRing } from './simplify-ring';
import type { Vec2 } from './vec';

/** New nodes closer than this to the line between their neighbours do not change the shape. */
const SIMPLIFY_TOLERANCE_METERS = 0.3;

export interface ResolvedRingVertex {
  /** Exact [lon, lat] coordinate */
  lonLat: Vec2;
  /** Existing OSM node ID to share if available, or null for new crossing vertices */
  osmNodeId: string | null;
}

export interface ResolvedRing {
  vertices: ResolvedRingVertex[];
  /** Planar vertex IDs (internal) */
  planarVertexIds: number[];
  /** Signed area in Web Mercator m^2 (positive for outer, negative for inner) */
  area: number;
  /** If every edge of this ring belongs to a single common existing closed OSM way, its ID */
  matchingClosedWayId: string | null;
}

export interface EnclosedRegion {
  outer: ResolvedRing;
  inners: ResolvedRing[];
  /** Net area (outer - sum of inner holes) in Web Mercator m^2 */
  netArea: number;
}

export class FillIndex {
  readonly subdivision: PlanarSubdivision;
  private readonly closedWayNodeCount: Map<string, number>;

  constructor(ways: readonly PlanarInputWay[]) {
    this.closedWayNodeCount = new Map();
    for (const w of ways) {
      if (w.isClosed && w.nodes.length >= 4) {
        // Number of unique edges/vertices in a closed way (nodes[0] === nodes[last])
        this.closedWayNodeCount.set(w.id, w.nodes.length - 1);
      }
    }
    const graph = buildPlanarGraph(ways);
    this.subdivision = buildPlanarSubdivision(graph);
  }

  /**
   * Finds the enclosed planar face containing `queryLonLat`, including any direct
   * interior islands/holes (which become multipolygon inner rings).
   * Returns `null` if the point lies in an unenclosed exterior region or on an edge.
   */
  findEnclosedRegion(queryLonLat: Vec2): EnclosedRegion | null {
    const queryXY = projectMercator(queryLonLat);
    const { positiveRings, negativeRings } = this.subdivision;

    // positiveRings is sorted by ascending area, so the first ring strictly containing
    // queryXY is guaranteed to be the smallest (most immediate) enclosing face.
    let outerRing: SimpleRing | null = null;
    for (let i = 0; i < positiveRings.length; i++) {
      const ring = positiveRings[i]!;
      if (!bboxContainsPoint(ring.bbox, queryXY)) continue;
      if (pointInRingStrict(queryXY, ring.points, SNAP_EPS)) {
        outerRing = ring;
        break;
      }
    }

    if (!outerRing) return null;

    // Collect all negative rings strictly inside outerRing that do not contain queryXY
    const candidateHoles: SimpleRing[] = [];
    for (let i = 0; i < negativeRings.length; i++) {
      const hole = negativeRings[i]!;
      if (Math.abs(hole.area) >= outerRing.area - SNAP_EPS) continue;
      if (!bboxContainsBBox(outerRing.bbox, hole.bbox, SNAP_EPS)) continue;
      if (!pointInRingStrict(hole.interiorPoint, outerRing.points, SNAP_EPS)) continue;
      if (pointInRingStrict(queryXY, hole.points, SNAP_EPS)) continue;
      candidateHoles.push(hole);
    }

    // Keep only direct holes (exclude holes nested inside another larger hole inside outerRing)
    // candidateHoles is already sorted by descending |area|
    const directHoles: SimpleRing[] = [];
    for (let i = 0; i < candidateHoles.length; i++) {
      const hole = candidateHoles[i]!;
      let nestedInAnother = false;
      for (let j = 0; j < directHoles.length; j++) {
        const parentHole = directHoles[j]!;
        if (!bboxContainsBBox(parentHole.bbox, hole.bbox, SNAP_EPS)) continue;
        if (pointInRingStrict(hole.interiorPoint, parentHole.points, SNAP_EPS)) {
          nestedInAnother = true;
          break;
        }
      }
      if (!nestedInAnother) {
        directHoles.push(hole);
      }
    }

    const outer = this.resolveRing(outerRing);
    const inners = directHoles.map((h) => this.resolveRing(h));
    const innerAreaSum = inners.reduce((acc, r) => acc + Math.abs(r.area), 0);

    return {
      outer,
      inners,
      netArea: Math.max(0, outer.area - innerAreaSum),
    };
  }

  private resolveRing(ring: SimpleRing): ResolvedRing {
    const { graph, halfEdges } = this.subdivision;
    const n = ring.halfEdgeIds.length;

    // Determine if all edges of this ring share a single existing closed OSM way
    // with the exact same vertex count (so an existing building/pond can be reused as an inner member)
    let commonWays: Set<string> | null = null;
    for (let i = 0; i < n; i++) {
      const he = halfEdges[ring.halfEdgeIds[i]!]!;
      if (commonWays === null) {
        commonWays = new Set(he.wayIds);
      } else {
        for (const wid of commonWays) {
          if (!he.wayIds.has(wid)) {
            commonWays.delete(wid);
          }
        }
      }
      if (commonWays.size === 0) break;
    }

    let matchingClosedWayId: string | null = null;
    if (commonWays && commonWays.size > 0) {
      for (const wid of commonWays) {
        if (this.closedWayNodeCount.get(wid) === n) {
          matchingClosedWayId = wid;
          break;
        }
      }
    }

    const resolvedVertices: ResolvedRingVertex[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const outHe = halfEdges[ring.halfEdgeIds[i]!]!;
      const inHe = halfEdges[ring.halfEdgeIds[(i - 1 + n) % n]!]!;
      const v = graph.vertices[outHe.from]!;
      const osmNodeId = this.pickBestOsmNodeId(v, inHe.wayIds, outHe.wayIds);
      resolvedVertices[i] = {
        lonLat: v.lonLat,
        osmNodeId,
      };
    }

    const tolerance = SIMPLIFY_TOLERANCE_METERS / computeLatScale(resolvedVertices.map((v) => v.lonLat));
    const fixed = resolvedVertices.map((v) => v.osmNodeId !== null);
    const kept = simplifyRing(ring.points, fixed, tolerance);

    return {
      vertices: kept.map((i) => resolvedVertices[i]!),
      planarVertexIds: kept.map((i) => ring.vertexIds[i]!),
      area: ring.area,
      matchingClosedWayId,
    };
  }

  private pickBestOsmNodeId(v: PlanarVertex, inWayIds: Set<string>, outWayIds: Set<string>): string | null {
    if (v.osmNodeIds.length === 0) return null;
    if (v.osmNodeIds.length === 1) return v.osmNodeIds[0]!;

    // Prefer an OSM node that belongs to BOTH adjacent boundary edges, then either adjacent edge
    let partialMatch: string | null = null;
    for (let i = 0; i < v.osmNodeIds.length; i++) {
      const nid = v.osmNodeIds[i]!;
      const nodeWays = v.osmNodeWays.get(nid);
      if (!nodeWays) continue;

      let matchesIn = false;
      let matchesOut = false;
      for (const wid of nodeWays) {
        if (inWayIds.has(wid)) matchesIn = true;
        if (outWayIds.has(wid)) matchesOut = true;
      }

      if (matchesIn && matchesOut) return nid;
      if ((matchesIn || matchesOut) && partialMatch === null) {
        partialMatch = nid;
      }
    }

    return partialMatch ?? v.osmNodeIds[0]!;
  }
}

export function findEnclosedRegion(ways: readonly PlanarInputWay[], queryLonLat: Vec2): EnclosedRegion | null {
  return new FillIndex(ways).findEnclosedRegion(queryLonLat);
}
