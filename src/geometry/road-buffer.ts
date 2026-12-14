import { projectMercator, unprojectMercator } from './mercator';
import {
  closestPointOnPolylineMercator,
  computeLatScale,
  emitRoundArc,
  type OffsetWayResult,
  offsetWay,
} from './parallel-way';
import type { InputWay, PlanarInputWay } from './planar';
import type { Vec2 } from './vec';

const ARC_MAX_ANGLE = Math.PI / 12;

function toSyntheticWay(id: string, ringMerc: readonly Vec2[]): PlanarInputWay {
  const nodes = ringMerc.map((p) => ({ id: null, loc: unprojectMercator(p) }));
  nodes.push(nodes[0]!);
  return { id, nodes, isClosed: true };
}

/** Left and right points at distance `d` from `center`, square to the direction `from` → `to`. */
function capEnds(center: Vec2, from: Vec2, to: Vec2, d: number): [Vec2, Vec2] {
  const len = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const nx = (-(to[1] - from[1]) / len) * d;
  const ny = ((to[0] - from[0]) / len) * d;
  return [
    [center[0] + nx, center[1] + ny],
    [center[0] - nx, center[1] - ny],
  ];
}

function openWayOutline(coords: readonly Vec2[], left: OffsetWayResult, right: OffsetWayResult): Vec2[] {
  const absDMerc = Math.abs(left.distanceMeters) / computeLatScale(coords);
  const pts = coords
    .map(projectMercator)
    .filter((p, i, all) => i === 0 || Math.hypot(p[0] - all[i - 1]![0], p[1] - all[i - 1]![1]) > 1e-6);
  const start = pts[0]!;
  const end = pts[pts.length - 1]!;
  // The offset sides can lose their first or last segment at a sharp inner corner, so the caps
  // start from the true ends of the road instead of from the ends of the offset sides
  const [startL, startR] = capEnds(start, start, pts[1]!, absDMerc);
  const [endL, endR] = capEnds(end, pts[pts.length - 2]!, end, absDMerc);

  // Left side forward, round cap around the end, right side backward, round cap around the start
  const out = [...left.mercatorCoords];
  emitRoundArc(end, endL, endR, absDMerc, false, ARC_MAX_ANGLE, out);
  for (let i = right.mercatorCoords.length - 1; i >= 0; i--) out.push(right.mercatorCoords[i]!);
  emitRoundArc(start, startR, startL, absDMerc, false, ARC_MAX_ANGLE, out);
  return out;
}

/**
 * Closed outlines of everything within `distanceMeters` of the given roads.
 * Added to the Fill index as extra lines, they make the filled face stop at that distance.
 */
export function roadBufferWays(roads: readonly InputWay[], distanceMeters: number): PlanarInputWay[] {
  const out: PlanarInputWay[] = [];
  for (const road of roads) {
    const coords = road.nodes.map((n) => n.loc);
    const opts = { isClosed: road.isClosed, joinStyle: 'round' as const, roundMaxAngleRad: ARC_MAX_ANGLE };
    const left = offsetWay(coords, { ...opts, distanceMeters });
    const right = offsetWay(coords, { ...opts, distanceMeters: -distanceMeters });

    if (road.isClosed) {
      // A small ring's inner side collapses: then only the outer side bounds the buffer
      if (left.status === 'ok') out.push(toSyntheticWay(`buffer:${road.id}:0`, left.mercatorCoords));
      if (right.status === 'ok') out.push(toSyntheticWay(`buffer:${road.id}:1`, right.mercatorCoords));
    } else if (left.status === 'ok' || right.status === 'ok') {
      // A collapsed side has no coords, so the outline runs from cap to cap on that side
      out.push(toSyntheticWay(`buffer:${road.id}:0`, openWayOutline(coords, left, right)));
    }
  }
  return out;
}

/** True when `lonLat` is closer than `distanceMeters` to any of the roads. */
export function isNearRoad(lonLat: Vec2, roads: readonly InputWay[], distanceMeters: number): boolean {
  const q = projectMercator(lonLat);
  const maxDistMerc = distanceMeters / computeLatScale([lonLat]);
  for (const road of roads) {
    const pts = road.nodes.map((n) => projectMercator(n.loc));
    if (closestPointOnPolylineMercator(q, pts, false).dist < maxDistMerc) return true;
  }
  return false;
}
