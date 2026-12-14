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

function openWayOutline(coords: readonly Vec2[], left: OffsetWayResult, right: OffsetWayResult): Vec2[] {
  const absDMerc = Math.abs(left.distanceMeters) / computeLatScale(coords);
  const startCenter = projectMercator(coords[0]!);
  const endCenter = projectMercator(coords[coords.length - 1]!);
  const l = left.mercatorCoords;
  const r = right.mercatorCoords;

  // Left side forward, round cap around the end, right side backward, round cap around the start
  const out = l.slice(0, -1);
  emitRoundArc(endCenter, l[l.length - 1]!, r[r.length - 1]!, absDMerc, false, ARC_MAX_ANGLE, out);
  for (let i = r.length - 2; i > 0; i--) out.push(r[i]!);
  emitRoundArc(startCenter, r[0]!, l[0]!, absDMerc, false, ARC_MAX_ANGLE, out);
  out.pop();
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
    } else if (left.status === 'ok' && right.status === 'ok') {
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
