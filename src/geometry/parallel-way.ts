import { projectMercator, unprojectMercator } from './mercator';
import { signedArea } from './polygon';
import type { Vec2 } from './vec';

export type JoinStyle = 'miter' | 'round';
export type OffsetSide = 'left' | 'right' | 'outward' | 'inward';

export interface OffsetWayOptions {
  /** Signed offset distance in true ground meters (>0 = left of way direction, <0 = right). */
  distanceMeters: number;
  /** Whether the source polyline represents a closed loop (ring). */
  isClosed: boolean;
  /** Corner join style for outer (convex) corners (default: 'miter'). */
  joinStyle?: JoinStyle;
  /** Max miter length ratio before beveling sharp outer spikes (default: 2.5). */
  miterLimit?: number;
  /** Max angular step (radians) per arc segment in 'round' mode (default: PI/12 = 15 deg). */
  roundMaxAngleRad?: number;
}

export interface OffsetWayResult {
  status: 'ok' | 'zero' | 'collapsed' | 'invalid';
  /** Output [lon, lat] vertices (unique vertices; closed rings do NOT duplicate vertex 0). */
  coords: Vec2[];
  /** Output Web Mercator vertices corresponding 1-to-1 with `coords`. */
  mercatorCoords: Vec2[];
  isClosed: boolean;
  /** Signed offset in true ground meters. */
  distanceMeters: number;
  /** Semantic direction label ('left' | 'right' for open ways, 'outward' | 'inward' for closed). */
  side: OffsetSide;
}

export interface PolylineProjection {
  /** Signed perpendicular distance in true ground meters (>0 left, <0 right). */
  signedDistanceMeters: number;
  /** Unsigned distance in true ground meters. */
  distanceMeters: number;
  /** Closest point on the polyline in [lon, lat]. */
  anchorLonLat: Vec2;
  /** Closest point on the polyline in Web Mercator. */
  anchorMercator: Vec2;
  /** Index of the closest segment. */
  segmentIndex: number;
  /** Interpolation parameter t in [0, 1] along the closest segment. */
  segmentT: number;
}

export interface RulerGuide {
  fromLonLat: Vec2;
  toLonLat: Vec2;
}

const EARTH_RADIUS_M = 6378137;
const DEG2RAD = Math.PI / 180;
const POINT_EPS = 1e-6;
const PARALLEL_EPS = 1e-7;
const MIN_DISTANCE_METERS = 1e-4;
const DEFAULT_MITER_LIMIT = 2.5;
const DEFAULT_ROUND_MAX_ANGLE = Math.PI / 12; // 15 degrees

/** Great-circle (Haversine) distance in meters between two [lon, lat] points. */
export function haversineMeters(a: Vec2, b: Vec2): number {
  const lat1 = a[1] * DEG2RAD;
  const lat2 = b[1] * DEG2RAD;
  const dLat = lat2 - lat1;
  const dLon = (b[0] - a[0]) * DEG2RAD;
  const sinDLat = Math.sin(dLat * 0.5);
  const sinDLon = Math.sin(dLon * 0.5);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Computes Web Mercator local ground scale `cos(meanLat)` for a polyline.
 * `groundMeters = mercatorUnits * latScale`, `mercatorUnits = groundMeters / latScale`.
 */
export function computeLatScale(coordsLonLat: readonly Vec2[]): number {
  if (coordsLonLat.length === 0) return 1;
  let sumLat = 0;
  for (let i = 0; i < coordsLonLat.length; i++) {
    sumLat += coordsLonLat[i]![1];
  }
  const meanLat = sumLat / coordsLonLat.length;
  return Math.max(1e-4, Math.cos(meanLat * DEG2RAD));
}

function cleanMercatorPoints(rawPts: readonly Vec2[], isClosed: boolean): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i < rawPts.length; i++) {
    const p = rawPts[i]!;
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    if (pts.length > 0) {
      const prev = pts[pts.length - 1]!;
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) <= POINT_EPS) continue;
    }
    pts.push([p[0], p[1]]);
  }
  if (isClosed && pts.length >= 2) {
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) <= POINT_EPS) {
      pts.pop();
    }
  }
  return pts;
}

/**
 * Closest point on a polyline (open or closed) in Web Mercator coordinates.
 */
export function closestPointOnPolylineMercator(
  pt: Vec2,
  pts: readonly Vec2[],
  isClosed: boolean,
): { point: Vec2; dist: number; segmentIndex: number; t: number } {
  const segCount = isClosed ? pts.length : pts.length - 1;
  let bestDistSq = Infinity;
  let bestPt: Vec2 = pts[0] ?? [0, 0];
  let bestSeg = 0;
  let bestT = 0;

  for (let i = 0; i < segCount; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;

    let t = 0;
    let cx = a[0];
    let cy = a[1];
    if (lenSq > POINT_EPS * POINT_EPS) {
      t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
      cx = a[0] + t * dx;
      cy = a[1] + t * dy;
    }

    const ex = pt[0] - cx;
    const ey = pt[1] - cy;
    const dSq = ex * ex + ey * ey;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestPt = [cx, cy];
      bestSeg = i;
      bestT = t;
    }
  }

  return {
    point: bestPt,
    dist: Math.sqrt(bestDistSq),
    segmentIndex: bestSeg,
    t: bestT,
  };
}

/**
 * Projects a cursor coordinate `[lon, lat]` onto a source polyline (given in Web Mercator)
 * and computes its signed perpendicular distance in true ground meters.
 */
export function projectPointOntoPolyline(
  lonLat: Vec2,
  polylineMercator: readonly Vec2[],
  isClosed: boolean,
  latScale: number,
): PolylineProjection | null {
  const n = polylineMercator.length;
  if (n < (isClosed ? 3 : 2)) return null;

  const q = projectMercator(lonLat);
  const closest = closestPointOnPolylineMercator(q, polylineMercator, isClosed);
  const segCount = isClosed ? n : n - 1;
  const segIdx = closest.segmentIndex;
  const t = closest.t;

  const a = polylineMercator[segIdx]!;
  const b = polylineMercator[(segIdx + 1) % n]!;

  let sign = 1;

  // Determine left (+1) vs right (-1) side robustly at both segment interiors and corners
  if (t > 1e-6 && t < 1 - 1e-6) {
    const cross = (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]);
    sign = cross >= 0 ? 1 : -1;
  } else {
    // At a vertex: check if it's an interior vertex between two segments
    const vIdx = t <= 0.5 ? segIdx : (segIdx + 1) % n;
    const hasPrev = isClosed || vIdx > 0;
    const hasNext = isClosed || vIdx < n - 1;

    if (hasPrev && hasNext) {
      const prevIdx = (vIdx - 1 + n) % n;
      const nextIdx = (vIdx + 1) % n;
      const pPrev = polylineMercator[prevIdx]!;
      const pCurr = polylineMercator[vIdx]!;
      const pNext = polylineMercator[nextIdx]!;

      const dx1 = pCurr[0] - pPrev[0];
      const dy1 = pCurr[1] - pPrev[1];
      const len1 = Math.hypot(dx1, dy1);
      const dx2 = pNext[0] - pCurr[0];
      const dy2 = pNext[1] - pCurr[1];
      const len2 = Math.hypot(dx2, dy2);

      if (len1 > POINT_EPS && len2 > POINT_EPS) {
        // Left normals of incoming and outgoing segments
        const n1x = -dy1 / len1;
        const n1y = dx1 / len1;
        const n2x = -dy2 / len2;
        const n2y = dx2 / len2;
        const bx = n1x + n2x;
        const by = n1y + n2y;
        const bLen = Math.hypot(bx, by);
        const vx = q[0] - pCurr[0];
        const vy = q[1] - pCurr[1];

        if (bLen > 1e-6) {
          const dotBisector = vx * bx + vy * by;
          if (Math.abs(dotBisector) > 1e-9) {
            sign = dotBisector >= 0 ? 1 : -1;
          } else {
            const cross = (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]);
            sign = cross >= 0 ? 1 : -1;
          }
        } else {
          // 180-degree hairpin vertex: use the active closest segment
          const cross = (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]);
          sign = cross >= 0 ? 1 : -1;
        }
      }
    } else {
      // Open endpoint (first or last vertex): use the adjacent segment's side
      const sIdx = Math.min(segCount - 1, Math.max(0, segIdx));
      const sa = polylineMercator[sIdx]!;
      const sb = polylineMercator[sIdx + 1]!;
      const cross = (sb[0] - sa[0]) * (q[1] - sa[1]) - (sb[1] - sa[1]) * (q[0] - sa[0]);
      sign = cross >= 0 ? 1 : -1;
    }
  }

  const distanceMeters = closest.dist * latScale;
  return {
    signedDistanceMeters: sign * distanceMeters,
    distanceMeters,
    anchorLonLat: unprojectMercator(closest.point),
    anchorMercator: closest.point,
    segmentIndex: segIdx,
    segmentT: t,
  };
}

interface OffsetSeg {
  a: Vec2;
  b: Vec2;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  oa: Vec2;
  ob: Vec2;
}

interface JoinResult {
  kind: 'miter' | 'collinear' | 'hairpin';
  point: Vec2;
  isOuter: boolean;
  miterRatio: number;
  cross: number;
  dot: number;
}

function buildOffsetSegments(pts: readonly Vec2[], isClosed: boolean, dMerc: number): OffsetSeg[] {
  const segCount = isClosed ? pts.length : pts.length - 1;
  const segs: OffsetSeg[] = [];
  for (let i = 0; i < segCount; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len <= POINT_EPS) continue;
    const tx = dx / len;
    const ty = dy / len;
    const nx = -ty;
    const ny = tx;
    segs.push({
      a,
      b,
      tx,
      ty,
      nx,
      ny,
      oa: [a[0] + dMerc * nx, a[1] + dMerc * ny],
      ob: [b[0] + dMerc * nx, b[1] + dMerc * ny],
    });
  }
  return segs;
}

function computeJoin(prev: OffsetSeg, curr: OffsetSeg, dMerc: number): JoinResult {
  const cross = prev.tx * curr.ty - prev.ty * curr.tx;
  const dot = Math.max(-1, Math.min(1, prev.tx * curr.tx + prev.ty * curr.ty));

  if (Math.abs(cross) < PARALLEL_EPS) {
    if (dot >= 0) {
      return {
        kind: 'collinear',
        point: [(prev.ob[0] + curr.oa[0]) * 0.5, (prev.ob[1] + curr.oa[1]) * 0.5],
        isOuter: false,
        miterRatio: 1,
        cross,
        dot,
      };
    }
    return {
      kind: 'hairpin',
      point: prev.ob,
      isOuter: true,
      miterRatio: Infinity,
      cross,
      dot,
    };
  }

  // Intersect offset line `prev.ob + s * prev.T` and `curr.oa + u * curr.T`
  const rx = curr.oa[0] - prev.ob[0];
  const ry = curr.oa[1] - prev.ob[1];
  const s = (rx * curr.ty - ry * curr.tx) / cross;
  const mx = prev.ob[0] + s * prev.tx;
  const my = prev.ob[1] + s * prev.ty;

  const isOuter = cross * dMerc < 0;
  const cosHalf = Math.sqrt(Math.max(1e-12, (1 + dot) * 0.5));
  const miterRatio = 1 / cosHalf;

  return {
    kind: 'miter',
    point: [mx, my],
    isOuter,
    miterRatio,
    cross,
    dot,
  };
}

function emitRoundArc(
  center: Vec2,
  startPt: Vec2,
  endPt: Vec2,
  radius: number,
  sweepCCW: boolean,
  maxAngleRad: number,
  out: Vec2[],
): void {
  const startAngle = Math.atan2(startPt[1] - center[1], startPt[0] - center[0]);
  const endAngle = Math.atan2(endPt[1] - center[1], endPt[0] - center[0]);

  let delta = endAngle - startAngle;
  if (sweepCCW) {
    while (delta <= 0) delta += 2 * Math.PI;
    if (delta > 2 * Math.PI - 1e-6) delta = Math.PI;
  } else {
    while (delta >= 0) delta -= 2 * Math.PI;
    if (delta < -2 * Math.PI + 1e-6) delta = -Math.PI;
  }

  const steps = Math.max(1, Math.ceil(Math.abs(delta) / maxAngleRad));
  out.push(startPt);
  for (let k = 1; k < steps; k++) {
    const ang = startAngle + (delta * k) / steps;
    out.push([center[0] + radius * Math.cos(ang), center[1] + radius * Math.sin(ang)]);
  }
  out.push(endPt);
}

/**
 * Segment-segment intersection returning the intersection point `X` if segments
 * `(a, b)` and `(c, d)` strictly intersect (excluding shared endpoints).
 */
function segmentIntersection(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const rX = b[0] - a[0];
  const rY = b[1] - a[1];
  const sX = d[0] - c[0];
  const sY = d[1] - c[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-10) return null;

  const qpX = c[0] - a[0];
  const qpY = c[1] - a[1];
  const t = (qpX * sY - qpY * sX) / denom;
  const u = (qpX * rY - qpY * rX) / denom;

  if (t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6) {
    return [a[0] + t * rX, a[1] + t * rY];
  }
  return null;
}

/**
 * Checks if any vertex or edge midpoint in `loopPts` intrudes strictly inside
 * the forbidden `|dMerc|` buffer around `srcPts` (identifying a bowtie / self-intersection artifact).
 */
function loopViolatesOffsetDistance(
  loopPts: readonly Vec2[],
  srcPts: readonly Vec2[],
  srcClosed: boolean,
  absDMerc: number,
): boolean {
  const threshold = absDMerc * 0.99;
  for (let i = 0; i < loopPts.length; i++) {
    const p = loopPts[i]!;
    if (closestPointOnPolylineMercator(p, srcPts, srcClosed).dist < threshold) {
      return true;
    }
    if (i + 1 < loopPts.length) {
      const next = loopPts[i + 1]!;
      const mid: Vec2 = [(p[0] + next[0]) * 0.5, (p[1] + next[1]) * 0.5];
      if (closestPointOnPolylineMercator(mid, srcPts, srcClosed).dist < threshold) {
        return true;
      }
    }
  }
  return false;
}

function pruneOpenSelfIntersections(
  pts: Vec2[],
  srcPts: readonly Vec2[],
  absDMerc: number,
): Vec2[] {
  let curr = pts;
  const maxPasses = Math.min(64, curr.length * 2);

  for (let pass = 0; pass < maxPasses; pass++) {
    const segCount = curr.length - 1;
    let pruned = false;

    for (let i = 0; i < segCount - 2 && !pruned; i++) {
      const a = curr[i]!;
      const b = curr[i + 1]!;
      for (let j = i + 2; j < segCount; j++) {
        const c = curr[j]!;
        const d = curr[j + 1]!;
        const x = segmentIntersection(a, b, c, d);
        if (!x) continue;

        const loopPts = curr.slice(i + 1, j + 1);
        if (loopViolatesOffsetDistance(loopPts, srcPts, false, absDMerc)) {
          curr = [...curr.slice(0, i + 1), x, ...curr.slice(j + 1)];
          pruned = true;
          break;
        }
      }
    }

    if (!pruned) break;
  }

  return curr;
}

function pruneClosedSelfIntersections(
  pts: Vec2[],
  srcPts: readonly Vec2[],
  origAreaSign: number,
  absDMerc: number,
): Vec2[] | null {
  let curr = pts;
  const maxPasses = Math.min(64, curr.length * 2);

  for (let pass = 0; pass < maxPasses; pass++) {
    const n = curr.length;
    if (n < 3) return null;

    let pruned = false;
    for (let i = 0; i < n && !pruned; i++) {
      const a = curr[i]!;
      const b = curr[(i + 1) % n]!;
      for (let j = i + 2; j < n; j++) {
        // Skip wrapping adjacent pair (0 and n-1)
        if (i === 0 && j === n - 1) continue;
        const c = curr[j]!;
        const d = curr[(j + 1) % n]!;
        const x = segmentIntersection(a, b, c, d);
        if (!x) continue;

        // Splitting at X produces two candidate closed rings
        const ringA: Vec2[] = [x, ...curr.slice(i + 1, j + 1)];
        const ringB: Vec2[] = [x, ...curr.slice(j + 1), ...curr.slice(0, i + 1)];

        const areaA = signedArea(ringA);
        const areaB = signedArea(ringB);
        const validA = ringA.length >= 3 && areaA * origAreaSign > 1e-6;
        const validB = ringB.length >= 3 && areaB * origAreaSign > 1e-6;

        if (validA && !validB) {
          curr = ringA;
          pruned = true;
          break;
        }
        if (validB && !validA) {
          curr = ringB;
          pruned = true;
          break;
        }
        if (validA && validB) {
          // Both share winding (e.g. pinched figure-8): prefer the larger ring that stays valid
          const violA = loopViolatesOffsetDistance(ringA, srcPts, true, absDMerc);
          const violB = loopViolatesOffsetDistance(ringB, srcPts, true, absDMerc);
          if (violA && !violB) {
            curr = ringB;
          } else if (violB && !violA) {
            curr = ringA;
          } else {
            curr = Math.abs(areaA) >= Math.abs(areaB) ? ringA : ringB;
          }
          pruned = true;
          break;
        }
        return null;
      }
    }

    if (!pruned) break;
  }

  if (curr.length < 3) return null;
  if (signedArea(curr) * origAreaSign <= 1e-6) return null;
  return curr;
}

function dedupeMercator(pts: readonly Vec2[], isClosed: boolean): Vec2[] {
  const out: Vec2[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    if (out.length > 0) {
      const prev = out[out.length - 1]!;
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) <= 1e-5) continue;
    }
    out.push(p);
  }
  if (isClosed && out.length >= 2) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) <= 1e-5) {
      out.pop();
    }
  }
  return out;
}

function resolveSide(
  distanceMeters: number,
  isClosed: boolean,
  origArea: number,
): OffsetSide {
  if (!isClosed) {
    return distanceMeters >= 0 ? 'left' : 'right';
  }
  // For CCW (origArea > 0), left (+d) is inward; for CW (origArea < 0), left (+d) is outward
  const isInward = distanceMeters * origArea > 0;
  return isInward ? 'inward' : 'outward';
}

/**
 * Offsets an open or closed polyline `[lon, lat][]` by `distanceMeters` (true ground meters).
 * Positive `distanceMeters` offsets to the left of the polyline's direction; negative to the right.
 *
 * Handles:
 * - True latitude-compensated metric scaling (`cos(meanLat)`) in conformal Web Mercator
 * - Miter joins (1-to-1 node preservation with miter-limit bevel protection) & Round outer corners
 * - Iterative inner-segment collapse elimination (prevents bowties on tight bends & shrunk rings)
 * - Self-intersection loop pruning via the medial-axis offset-distance invariant
 */
export function offsetWay(
  coordsLonLat: readonly Vec2[],
  options: OffsetWayOptions,
): OffsetWayResult {
  const {
    distanceMeters,
    isClosed,
    joinStyle = 'miter',
    miterLimit = DEFAULT_MITER_LIMIT,
    roundMaxAngleRad = DEFAULT_ROUND_MAX_ANGLE,
  } = options;

  const rawMerc = coordsLonLat.map(projectMercator);
  const srcPts = cleanMercatorPoints(rawMerc, isClosed);
  const minPts = isClosed ? 3 : 2;
  const origArea = isClosed && srcPts.length >= 3 ? signedArea(srcPts) : 0;
  const side = resolveSide(distanceMeters, isClosed, origArea);

  if (srcPts.length < minPts || (isClosed && Math.abs(origArea) <= 1e-6)) {
    return {
      status: 'invalid',
      coords: [],
      mercatorCoords: [],
      isClosed,
      distanceMeters,
      side,
    };
  }

  if (Math.abs(distanceMeters) < MIN_DISTANCE_METERS) {
    return {
      status: 'zero',
      coords: srcPts.map(unprojectMercator),
      mercatorCoords: srcPts,
      isClosed,
      distanceMeters: 0,
      side,
    };
  }

  const latScale = computeLatScale(coordsLonLat);
  const dMerc = distanceMeters / latScale;
  const absDMerc = Math.abs(dMerc);

  let segs = buildOffsetSegments(srcPts, isClosed, dMerc);
  if (segs.length < (isClosed ? 3 : 1)) {
    return {
      status: 'invalid',
      coords: [],
      mercatorCoords: [],
      isClosed,
      distanceMeters,
      side,
    };
  }

  // Step 1: Iteratively eliminate segments whose offset length becomes <= 0 (inner corner collapse)
  const maxCollapseIter = segs.length;
  for (let iter = 0; iter < maxCollapseIter; iter++) {
    const m = segs.length;
    if (isClosed && m < 3) {
      return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
    }
    if (!isClosed && m <= 1) break;

    let worstIdx = -1;
    let worstProj = 1e-6;

    for (let i = 0; i < m; i++) {
      const seg = segs[i]!;
      let startPt = seg.oa;
      let endPt = seg.ob;

      if (isClosed || i > 0) {
        const prev = segs[(i - 1 + m) % m]!;
        const j = computeJoin(prev, seg, dMerc);
        if (
          j.kind === 'collinear' ||
          (j.kind === 'miter' &&
            (!j.isOuter || (joinStyle === 'miter' && j.miterRatio <= miterLimit)))
        ) {
          startPt = j.point;
        }
      }

      if (isClosed || i < m - 1) {
        const next = segs[(i + 1) % m]!;
        const j = computeJoin(seg, next, dMerc);
        if (
          j.kind === 'collinear' ||
          (j.kind === 'miter' &&
            (!j.isOuter || (joinStyle === 'miter' && j.miterRatio <= miterLimit)))
        ) {
          endPt = j.point;
        }
      }

      const projLen = (endPt[0] - startPt[0]) * seg.tx + (endPt[1] - startPt[1]) * seg.ty;
      if (projLen < worstProj) {
        worstProj = projLen;
        worstIdx = i;
      }
    }

    if (worstIdx === -1) break;

    segs.splice(worstIdx, 1);
    if (isClosed && segs.length < 3) {
      return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
    }
  }

  // Step 2: Emit vertices for all surviving segment joins
  const outMerc: Vec2[] = [];
  const m = segs.length;

  if (!isClosed) {
    outMerc.push(segs[0]!.oa);
  }

  const joinCount = isClosed ? m : m - 1;
  for (let i = 0; i < joinCount; i++) {
    const prev = segs[i]!;
    const curr = segs[(i + 1) % m]!;
    const j = computeJoin(prev, curr, dMerc);

    if (j.kind === 'collinear') {
      outMerc.push(j.point);
    } else if (j.kind === 'hairpin') {
      const center: Vec2 = [(prev.b[0] + curr.a[0]) * 0.5, (prev.b[1] + curr.a[1]) * 0.5];
      if (joinStyle === 'round') {
        emitRoundArc(center, prev.ob, curr.oa, absDMerc, dMerc < 0, roundMaxAngleRad, outMerc);
      } else {
        outMerc.push(prev.ob, curr.oa);
      }
    } else if (!j.isOuter) {
      // Inner (concave) miter corner
      outMerc.push(j.point);
    } else {
      // Outer (convex) corner
      const turnAngle = Math.acos(Math.max(-1, Math.min(1, j.dot)));
      if (joinStyle === 'round' && turnAngle > roundMaxAngleRad) {
        const center: Vec2 = [(prev.b[0] + curr.a[0]) * 0.5, (prev.b[1] + curr.a[1]) * 0.5];
        // Left turn (cross > 0) with right offset (d < 0) sweeps CCW around outer vertex;
        // Right turn (cross < 0) with left offset (d > 0) sweeps CW around outer vertex.
        const sweepCCW = j.cross > 0;
        emitRoundArc(center, prev.ob, curr.oa, absDMerc, sweepCCW, roundMaxAngleRad, outMerc);
      } else if (j.miterRatio <= miterLimit) {
        outMerc.push(j.point);
      } else {
        // Bevel sharp outer spike beyond miterLimit
        outMerc.push(prev.ob, curr.oa);
      }
    }
  }

  if (!isClosed) {
    outMerc.push(segs[m - 1]!.ob);
  }

  // Step 3: Prune any remaining self-intersection loops
  let cleaned = dedupeMercator(outMerc, isClosed);
  if (isClosed) {
    if (cleaned.length < 3 || signedArea(cleaned) * origArea <= 1e-6) {
      return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
    }
    const pruned = pruneClosedSelfIntersections(cleaned, srcPts, Math.sign(origArea), absDMerc);
    if (!pruned) {
      return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
    }
    cleaned = dedupeMercator(pruned, true);
    if (cleaned.length < 3 || signedArea(cleaned) * origArea <= 1e-6) {
      return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
    }
    // Final sanity check: if inward offset shrunk ring so every vertex is strictly inside buffer, collapse
    if (side === 'inward') {
      let maxDist = 0;
      for (let i = 0; i < cleaned.length; i++) {
        const dist = closestPointOnPolylineMercator(cleaned[i]!, srcPts, true).dist;
        if (dist > maxDist) maxDist = dist;
      }
      if (maxDist < absDMerc * 0.95) {
        return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
      }
    }
  } else {
    if (cleaned.length < 2) {
      return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
    }
    cleaned = dedupeMercator(pruneOpenSelfIntersections(cleaned, srcPts, absDMerc), false);
    if (cleaned.length < 2) {
      return { status: 'collapsed', coords: [], mercatorCoords: [], isClosed, distanceMeters, side };
    }
  }

  return {
    status: 'ok',
    coords: cleaned.map(unprojectMercator),
    mercatorCoords: cleaned,
    isClosed,
    distanceMeters,
    side,
  };
}

/**
 * Computes a clean perpendicular ruler line connecting `anchorMercator` on the source way
 * to the closest point on the offset way.
 */
export function computeRulerGuide(
  anchorMercator: Vec2,
  offsetResult: OffsetWayResult,
): RulerGuide | null {
  if (offsetResult.status !== 'ok' || offsetResult.mercatorCoords.length < 2) return null;
  const target = closestPointOnPolylineMercator(
    anchorMercator,
    offsetResult.mercatorCoords,
    offsetResult.isClosed,
  );
  return {
    fromLonLat: unprojectMercator(anchorMercator),
    toLonLat: unprojectMercator(target.point),
  };
}

/**
 * Snaps an offset distance in meters to clean metric increments when Shift is held.
 * Smaller offsets snap finely (0.5 m), larger offsets snap to 1 m or 5 m.
 */
export function snapDistanceMeters(signedMeters: number): number {
  const abs = Math.abs(signedMeters);
  const sign = signedMeters < 0 ? -1 : 1;
  let step: number;
  if (abs < 15) {
    step = 0.5;
  } else if (abs < 100) {
    step = 1;
  } else if (abs < 500) {
    step = 5;
  } else {
    step = 10;
  }
  const snapped = Math.round(abs / step) * step;
  return snapped === 0 ? sign * step : sign * snapped;
}

/** Formats a distance in meters into a crisp, human-readable readout (e.g. `3.5 m`, `14.2 m`, `1.25 km`). */
export function formatMeters(meters: number): string {
  const abs = Math.abs(meters);
  if (abs >= 1000) {
    return `${(abs / 1000).toFixed(2)} km`;
  }
  if (abs >= 100) {
    return `${Math.round(abs)} m`;
  }
  if (abs >= 10) {
    return `${abs.toFixed(1)} m`;
  }
  if (abs >= 1) {
    return `${abs.toFixed(2).replace(/0$/, '')} m`;
  }
  return `${abs.toFixed(2)} m`;
}
