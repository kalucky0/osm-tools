import type { Vec2 } from './vec';

function distToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function farthestFrom(points: readonly Vec2[], from: number): number {
  let best = from;
  let bestDist = -1;
  for (let i = 0; i < points.length; i++) {
    const d = Math.hypot(points[i]![0] - points[from]![0], points[i]![1] - points[from]![1]);
    if (d > bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

/**
 * Douglas–Peucker on a closed ring that never drops a `fixed` point.
 * `points` has no repeated first point. Returns the kept indices in ring order.
 */
export function simplifyRing(points: readonly Vec2[], fixed: readonly boolean[], tolerance: number): number[] {
  const n = points.length;
  const all = points.map((_, i) => i);
  if (n <= 3) return all;

  const anchors = all.filter((i) => fixed[i]);
  if (anchors.length === 0) anchors.push(0);
  if (anchors.length === 1) {
    anchors.push(farthestFrom(points, anchors[0]!));
    anchors.sort((a, b) => a - b);
  }

  const keep = new Array<boolean>(n).fill(false);
  for (const a of anchors) keep[a] = true;

  // Run DP on the open run from anchor `a` forward to anchor `b` (indices taken mod n)
  const simplifyRun = (a: number, b: number): void => {
    let best = -1;
    let bestDist = tolerance;
    for (let k = a + 1; k < b; k++) {
      const d = distToSegment(points[k % n]!, points[a % n]!, points[b % n]!);
      if (d > bestDist) {
        bestDist = d;
        best = k;
      }
    }
    if (best === -1) return;
    keep[best % n] = true;
    simplifyRun(a, best);
    simplifyRun(best, b);
  };

  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i]!;
    const b = i + 1 < anchors.length ? anchors[i + 1]! : anchors[0]! + n;
    simplifyRun(a, b);
  }

  const kept = all.filter((i) => keep[i]);
  return kept.length >= 3 ? kept : all;
}
