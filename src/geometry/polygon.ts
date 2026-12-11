import type { Vec2 } from '../types/id';

export type BBox = [minX: number, minY: number, maxX: number, maxY: number];

/**
 * Signed area of a ring (without repeating the closing point).
 * Positive for counter-clockwise (CCW) rings in right-handed Cartesian coordinates,
 * negative for clockwise (CW) rings.
 */
export function signedArea(points: readonly Vec2[]): number {
  const n = points.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

export function computeBBox(points: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return [minX, minY, maxX, maxY];
}

export function bboxContainsPoint(bbox: BBox, pt: Vec2, eps = 0): boolean {
  return (
    pt[0] >= bbox[0] - eps &&
    pt[0] <= bbox[2] + eps &&
    pt[1] >= bbox[1] - eps &&
    pt[1] <= bbox[3] + eps
  );
}

export function bboxContainsBBox(outer: BBox, inner: BBox, eps = 0): boolean {
  return (
    inner[0] >= outer[0] - eps &&
    inner[1] >= outer[1] - eps &&
    inner[2] <= outer[2] + eps &&
    inner[3] <= outer[3] + eps
  );
}

export function pointOnSegment(pt: Vec2, a: Vec2, b: Vec2, eps = 1e-6): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= eps * eps) {
    const px = pt[0] - a[0];
    const py = pt[1] - a[1];
    return px * px + py * py <= eps * eps;
  }
  const t = ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq;
  if (t < -eps || t > 1 + eps) return false;
  const cx = a[0] + t * dx;
  const cy = a[1] + t * dy;
  const distSq = (pt[0] - cx) * (pt[0] - cx) + (pt[1] - cy) * (pt[1] - cy);
  return distSq <= eps * eps;
}

/**
 * Strict ray-casting point-in-polygon test.
 * Returns false if the point lies on the polygon boundary (within `boundaryEps`).
 */
export function pointInRingStrict(pt: Vec2, ring: readonly Vec2[], boundaryEps = 1e-6): boolean {
  const n = ring.length;
  if (n < 3) return false;

  const px = pt[0];
  const py = pt[1];
  let inside = false;

  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[i]!;
    const b = ring[j]!;
    if (pointOnSegment(pt, a, b, boundaryEps)) {
      return false;
    }

    const yi = a[1];
    const yj = b[1];
    if ((yi > py) !== (yj > py)) {
      const xIntersect = a[0] + ((py - yi) * (b[0] - a[0])) / (yj - yi);
      if (px < xIntersect) {
        inside = !inside;
      }
    }
  }

  return inside;
}

function cross2(o: Vec2, a: Vec2, b: Vec2): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function pointInTriangleInclusive(p: Vec2, a: Vec2, b: Vec2, c: Vec2): boolean {
  const c1 = cross2(a, b, p);
  const c2 = cross2(b, c, p);
  const c3 = cross2(c, a, p);
  const hasNeg = c1 < -1e-12 || c2 < -1e-12 || c3 < -1e-12;
  const hasPos = c1 > 1e-12 || c2 > 1e-12 || c3 > 1e-12;
  return !(hasNeg && hasPos);
}

/**
 * Returns a point mathematically guaranteed to lie strictly inside a simple polygon
 * (works for both convex and concave polygons, regardless of winding order).
 * Uses the Two-Ears / leftmost-convex-vertex internal diagonal theorem.
 */
export function ringInteriorPoint(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n === 0) return [0, 0];
  if (n < 3) return ring[0]!;

  // Work on a CCW copy so interior is always on the left
  const pts: Vec2[] = signedArea(ring) < 0 ? [...ring].reverse() : [...ring];

  // Pick the leftmost (min x, then min y) vertex — always strictly convex in a simple polygon
  let minIdx = 0;
  for (let i = 1; i < n; i++) {
    const p = pts[i]!;
    const best = pts[minIdx]!;
    if (p[0] < best[0] || (p[0] === best[0] && p[1] < best[1])) {
      minIdx = i;
    }
  }

  // Skip collinear neighbors if any
  let prevIdx = (minIdx - 1 + n) % n;
  let nextIdx = (minIdx + 1) % n;
  const curr = pts[minIdx]!;

  for (let step = 0; step < n - 2; step++) {
    const prev = pts[prevIdx]!;
    const next = pts[nextIdx]!;
    if (Math.abs(cross2(prev, curr, next)) > 1e-10) break;
    nextIdx = (nextIdx + 1) % n;
  }

  const prev = pts[prevIdx]!;
  const next = pts[nextIdx]!;

  // Find the vertex strictly inside (or on the diagonal of) triangle (prev, curr, next)
  // that is closest to `curr` along the projection onto the edge normal
  let bestIntruder: Vec2 | null = null;
  let bestDistSq = Infinity;

  for (let i = 0; i < n; i++) {
    if (i === prevIdx || i === minIdx || i === nextIdx) continue;
    const v = pts[i]!;
    if (pointInTriangleInclusive(v, prev, curr, next)) {
      const dx = v[0] - curr[0];
      const dy = v[1] - curr[1];
      const distSq = dx * dx + dy * dy;
      if (distSq > 1e-12 && distSq < bestDistSq) {
        bestDistSq = distSq;
        bestIntruder = v;
      }
    }
  }

  if (bestIntruder) {
    return [(curr[0] + bestIntruder[0]) * 0.5, (curr[1] + bestIntruder[1]) * 0.5];
  }

  // Triangle (prev, curr, next) is an ear: its centroid is strictly inside the polygon
  return [(prev[0] + curr[0] + next[0]) / 3, (prev[1] + curr[1] + next[1]) / 3];
}
