import { projectMercator, unprojectMercator } from './mercator';
import type { Vec2 } from './vec';

export interface InputNode {
  id: string;
  loc: Vec2; // [lon, lat]
}

export interface InputWay {
  id: string;
  nodes: InputNode[];
  isClosed: boolean;
}

/** Like InputWay, but a node with a null id is synthetic and never maps to an OSM node. */
export interface PlanarInputWay {
  id: string;
  nodes: Array<{ id: string | null; loc: Vec2 }>;
  isClosed: boolean;
}

export interface PlanarVertex {
  id: number;
  x: number;
  y: number;
  lonLat: Vec2;
  osmNodeIds: string[];
  /** Maps osmNodeId -> set of wayIds that reference that node at this vertex */
  osmNodeWays: Map<string, Set<string>>;
}

export interface PlanarEdge {
  u: number;
  v: number;
  wayIds: Set<string>;
}

export interface PlanarGraph {
  vertices: PlanarVertex[];
  edges: PlanarEdge[];
}

/** 0.1 mm in Web Mercator meters — merges coincident unshared nodes and endpoint snaps */
export const SNAP_EPS = 1e-4;
const VERTEX_GRID_CELL = 1e-2; // 1 cm cell for O(1) vertex deduplication
const MAX_CELLS_PER_SEG = 256;

interface RawSegment {
  u: number;
  v: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  wayIds: Set<string>;
  splits: Array<{ t: number; vertexId: number }>;
}

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function cellKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

/**
 * Converts a set of OSM ways into a clean planar embedded graph:
 * - Projects nodes to Web Mercator meters
 * - Merges coincident nodes within SNAP_EPS
 * - Splits all crossing segments, T-junctions, and collinear overlaps
 * - Deduplicates undirected edges while preserving originating wayIds
 */
export function buildPlanarGraph(ways: readonly PlanarInputWay[]): PlanarGraph {
  const vertices: PlanarVertex[] = [];
  const vertexGrid = new Map<string, number[]>();

  function getOrCreateVertex(x: number, y: number, lonLat?: Vec2, osmNodeId?: string, wayId?: string): number {
    const cx = Math.floor(x / VERTEX_GRID_CELL);
    const cy = Math.floor(y / VERTEX_GRID_CELL);
    const epsSq = SNAP_EPS * SNAP_EPS;

    let bestId = -1;
    let bestDistSq = epsSq;

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = vertexGrid.get(cellKey(cx + dx, cy + dy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const vid = bucket[i]!;
          const v = vertices[vid]!;
          const ddx = v.x - x;
          const ddy = v.y - y;
          const distSq = ddx * ddx + ddy * ddy;
          if (distSq <= bestDistSq) {
            bestDistSq = distSq;
            bestId = vid;
          }
        }
      }
    }

    if (bestId !== -1) {
      const existing = vertices[bestId]!;
      if (osmNodeId) {
        if (!existing.osmNodeWays.has(osmNodeId)) {
          existing.osmNodeIds.push(osmNodeId);
          existing.osmNodeWays.set(osmNodeId, new Set());
        }
        if (wayId) {
          existing.osmNodeWays.get(osmNodeId)!.add(wayId);
        }
      }
      return bestId;
    }

    const id = vertices.length;
    const osmNodeWays = new Map<string, Set<string>>();
    const osmNodeIds: string[] = [];
    if (osmNodeId) {
      osmNodeIds.push(osmNodeId);
      const set = new Set<string>();
      if (wayId) set.add(wayId);
      osmNodeWays.set(osmNodeId, set);
    }

    const vertex: PlanarVertex = {
      id,
      x,
      y,
      lonLat: lonLat ?? unprojectMercator([x, y]),
      osmNodeIds,
      osmNodeWays,
    };
    vertices.push(vertex);

    const key = cellKey(cx, cy);
    let bucket = vertexGrid.get(key);
    if (!bucket) {
      bucket = [];
      vertexGrid.set(key, bucket);
    }
    bucket.push(id);
    return id;
  }

  // Step 1: Extract deduplicated raw segments from all ways
  const rawSegMap = new Map<string, RawSegment>();
  const rawSegments: RawSegment[] = [];

  for (let wIdx = 0; wIdx < ways.length; wIdx++) {
    const way = ways[wIdx]!;
    const nodes = way.nodes;
    if (nodes.length < 2) continue;

    let prevVid = -1;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      const [x, y] = projectMercator(node.loc);
      const vid = getOrCreateVertex(x, y, node.loc, node.id ?? undefined, way.id);

      if (prevVid !== -1 && prevVid !== vid) {
        const key = edgeKey(prevVid, vid);
        let seg = rawSegMap.get(key);
        if (!seg) {
          const u = Math.min(prevVid, vid);
          const v = Math.max(prevVid, vid);
          const vu = vertices[u]!;
          const vv = vertices[v]!;
          seg = {
            u,
            v,
            minX: Math.min(vu.x, vv.x),
            minY: Math.min(vu.y, vv.y),
            maxX: Math.max(vu.x, vv.x),
            maxY: Math.max(vu.y, vv.y),
            wayIds: new Set([way.id]),
            splits: [],
          };
          rawSegMap.set(key, seg);
          rawSegments.push(seg);
        } else {
          seg.wayIds.add(way.id);
        }
      }
      prevVid = vid;
    }
  }

  if (rawSegments.length === 0) {
    return { vertices, edges: [] };
  }

  // Step 2: Spatial hash index for raw segments to find pairwise intersections fast
  let totalLen = 0;
  for (let i = 0; i < rawSegments.length; i++) {
    const s = rawSegments[i]!;
    totalLen += Math.hypot(s.maxX - s.minX, s.maxY - s.minY);
  }
  const avgLen = totalLen / rawSegments.length;
  const segCellSize = Math.max(1, avgLen * 1.5);

  const segGrid = new Map<string, number[]>();
  const largeSegments: number[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const s = rawSegments[i]!;
    const x0 = Math.floor((s.minX - SNAP_EPS) / segCellSize);
    const x1 = Math.floor((s.maxX + SNAP_EPS) / segCellSize);
    const y0 = Math.floor((s.minY - SNAP_EPS) / segCellSize);
    const y1 = Math.floor((s.maxY + SNAP_EPS) / segCellSize);
    const cellCount = (x1 - x0 + 1) * (y1 - y0 + 1);

    if (cellCount > MAX_CELLS_PER_SEG) {
      largeSegments.push(i);
      continue;
    }

    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = cellKey(cx, cy);
        let bucket = segGrid.get(key);
        if (!bucket) {
          bucket = [];
          segGrid.set(key, bucket);
        }
        bucket.push(i);
      }
    }
  }

  const testedPairs = new Set<string>();

  function testSegmentPair(i: number, j: number) {
    const aIdx = Math.min(i, j);
    const bIdx = Math.max(i, j);
    const pairKey = `${aIdx}:${bIdx}`;
    if (testedPairs.has(pairKey)) return;
    testedPairs.add(pairKey);

    const s1 = rawSegments[aIdx]!;
    const s2 = rawSegments[bIdx]!;

    // Fast AABB rejection
    if (
      s1.maxX + SNAP_EPS < s2.minX ||
      s2.maxX + SNAP_EPS < s1.minX ||
      s1.maxY + SNAP_EPS < s2.minY ||
      s2.maxY + SNAP_EPS < s1.minY
    ) {
      return;
    }

    const A = vertices[s1.u]!;
    const B = vertices[s1.v]!;
    const C = vertices[s2.u]!;
    const D = vertices[s2.v]!;

    const rx = B.x - A.x;
    const ry = B.y - A.y;
    const sx = D.x - C.x;
    const sy = D.y - C.y;

    const lenR = Math.hypot(rx, ry);
    const lenS = Math.hypot(sx, sy);
    if (lenR <= SNAP_EPS || lenS <= SNAP_EPS) return;

    const rxs = rx * sy - ry * sx;
    const qmpx = C.x - A.x;
    const qmpy = C.y - A.y;
    const qmpxr = qmpx * ry - qmpy * rx;

    const parallelEps = 1e-9 * lenR * lenS;
    if (Math.abs(rxs) <= parallelEps) {
      // Nearly parallel: check collinear overlap
      const perpDist = Math.abs(qmpxr) / lenR;
      if (perpDist > SNAP_EPS) return;

      const rDotR = rx * rx + ry * ry;
      const sDotS = sx * sx + sy * sy;
      const tEps = SNAP_EPS / lenR;
      const uEps = SNAP_EPS / lenS;

      const tC = ((C.x - A.x) * rx + (C.y - A.y) * ry) / rDotR;
      const tD = ((D.x - A.x) * rx + (D.y - A.y) * ry) / rDotR;
      const uA = ((A.x - C.x) * sx + (A.y - C.y) * sy) / sDotS;
      const uB = ((B.x - C.x) * sx + (B.y - C.y) * sy) / sDotS;

      if (tC > tEps && tC < 1 - tEps && s2.u !== s1.u && s2.u !== s1.v) {
        s1.splits.push({ t: tC, vertexId: s2.u });
      }
      if (tD > tEps && tD < 1 - tEps && s2.v !== s1.u && s2.v !== s1.v) {
        s1.splits.push({ t: tD, vertexId: s2.v });
      }
      if (uA > uEps && uA < 1 - uEps && s1.u !== s2.u && s1.u !== s2.v) {
        s2.splits.push({ t: uA, vertexId: s1.u });
      }
      if (uB > uEps && uB < 1 - uEps && s1.v !== s2.u && s1.v !== s2.v) {
        s2.splits.push({ t: uB, vertexId: s1.v });
      }
      return;
    }

    // If they already share an endpoint and are not parallel, they only meet at that endpoint
    if (s1.u === s2.u || s1.u === s2.v || s1.v === s2.u || s1.v === s2.v) {
      return;
    }

    const t = (qmpx * sy - qmpy * sx) / rxs;
    const u = qmpxr / rxs;
    const tEps = SNAP_EPS / lenR;
    const uEps = SNAP_EPS / lenS;

    if (t < -tEps || t > 1 + tEps || u < -uEps || u > 1 + uEps) {
      return;
    }

    const tClamped = Math.max(0, Math.min(1, t));
    const uClamped = Math.max(0, Math.min(1, u));
    const ix = A.x + tClamped * rx;
    const iy = A.y + tClamped * ry;

    const vInt = getOrCreateVertex(ix, iy);
    if (vInt !== s1.u && vInt !== s1.v) {
      s1.splits.push({ t: tClamped, vertexId: vInt });
    }
    if (vInt !== s2.u && vInt !== s2.v) {
      s2.splits.push({ t: uClamped, vertexId: vInt });
    }
  }

  for (const bucket of segGrid.values()) {
    const len = bucket.length;
    for (let a = 0; a < len; a++) {
      const si = bucket[a]!;
      for (let b = a + 1; b < len; b++) {
        testSegmentPair(si, bucket[b]!);
      }
    }
  }

  for (let a = 0; a < largeSegments.length; a++) {
    const si = largeSegments[a]!;
    for (let j = 0; j < rawSegments.length; j++) {
      if (si !== j) testSegmentPair(si, j);
    }
  }

  // Step 3: Split raw segments and emit deduplicated planar edges
  const finalEdgeMap = new Map<string, PlanarEdge>();
  const finalEdges: PlanarEdge[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    let chain: number[];
    if (seg.splits.length === 0) {
      chain = [seg.u, seg.v];
    } else {
      seg.splits.sort((a, b) => a.t - b.t);
      chain = [seg.u];
      for (let k = 0; k < seg.splits.length; k++) {
        const vid = seg.splits[k]!.vertexId;
        if (vid !== chain[chain.length - 1]) {
          chain.push(vid);
        }
      }
      if (seg.v !== chain[chain.length - 1]) {
        chain.push(seg.v);
      }
    }

    for (let k = 0; k < chain.length - 1; k++) {
      const a = chain[k]!;
      const b = chain[k + 1]!;
      if (a === b) continue;
      const key = edgeKey(a, b);
      let edge = finalEdgeMap.get(key);
      if (!edge) {
        edge = {
          u: Math.min(a, b),
          v: Math.max(a, b),
          wayIds: new Set(seg.wayIds),
        };
        finalEdgeMap.set(key, edge);
        finalEdges.push(edge);
      } else {
        for (const wid of seg.wayIds) {
          edge.wayIds.add(wid);
        }
      }
    }
  }

  return { vertices, edges: finalEdges };
}
