import { describe, expect, test } from 'bun:test';
import { projectMercator, unprojectMercator } from './mercator';
import {
  computeLatScale,
  computeRulerGuide,
  formatMeters,
  haversineMeters,
  offsetWay,
  projectPointOntoPolyline,
  snapDistanceMeters,
} from './parallel-way';
import { signedArea } from './polygon';
import type { Vec2 } from './vec';

/** Helper: converts local metric (dx, dy) around an origin [lon, lat] into [lon, lat]. */
function localMetersToLonLat(originLonLat: Vec2, dxMeters: number, dyMeters: number): Vec2 {
  const originMerc = projectMercator(originLonLat);
  const scale = Math.cos((originLonLat[1] * Math.PI) / 180);
  return unprojectMercator([originMerc[0] + dxMeters / scale, originMerc[1] + dyMeters / scale]);
}

/** Helper: converts [lon, lat] back into local ground meters relative to origin. */
function lonLatToLocalMeters(originLonLat: Vec2, pt: Vec2): Vec2 {
  const o = projectMercator(originLonLat);
  const p = projectMercator(pt);
  const scale = Math.cos((originLonLat[1] * Math.PI) / 180);
  return [(p[0] - o[0]) * scale, (p[1] - o[1]) * scale];
}

const ORIGIN_EQUATOR: Vec2 = [0, 0];
const ORIGIN_OSLO: Vec2 = [10.7522, 59.9139];
const ORIGIN_SYDNEY: Vec2 = [151.2093, -33.8688];

describe('offsetWay', () => {
  test('offsets a straight 2-node road left and right by exact ground meters', () => {
    const road: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 100, 0),
    ];

    const leftRes = offsetWay(road, { distanceMeters: 4, isClosed: false });
    expect(leftRes.status).toBe('ok');
    expect(leftRes.side).toBe('left');
    expect(leftRes.coords.length).toBe(2);
    expect(haversineMeters(road[0]!, leftRes.coords[0]!)).toBeCloseTo(4, 2);
    expect(haversineMeters(road[1]!, leftRes.coords[1]!)).toBeCloseTo(4, 2);

    const p0 = lonLatToLocalMeters(ORIGIN_EQUATOR, leftRes.coords[0]!);
    const p1 = lonLatToLocalMeters(ORIGIN_EQUATOR, leftRes.coords[1]!);
    expect(p0[0]).toBeCloseTo(0, 2);
    expect(p0[1]).toBeCloseTo(4, 2);
    expect(p1[0]).toBeCloseTo(100, 2);
    expect(p1[1]).toBeCloseTo(4, 2);

    const rightRes = offsetWay(road, { distanceMeters: -3.5, isClosed: false });
    expect(rightRes.status).toBe('ok');
    expect(rightRes.side).toBe('right');
    const r0 = lonLatToLocalMeters(ORIGIN_EQUATOR, rightRes.coords[0]!);
    expect(r0[1]).toBeCloseTo(-3.5, 2);
  });

  test('is accurate in true ground meters at high latitude (Oslo ~60N) and Southern Hemisphere (Sydney ~34S)', () => {
    for (const origin of [ORIGIN_OSLO, ORIGIN_SYDNEY]) {
      const road: Vec2[] = [
        localMetersToLonLat(origin, 0, 0),
        localMetersToLonLat(origin, 80, 30),
        localMetersToLonLat(origin, 160, 0),
      ];

      const res = offsetWay(road, { distanceMeters: 10, isClosed: false });
      expect(res.status).toBe('ok');
      expect(res.coords.length).toBe(3);

      // Start & end points should be almost exactly 10.0m away in Haversine distance
      expect(Math.abs(haversineMeters(road[0]!, res.coords[0]!) - 10)).toBeLessThan(0.05);
      expect(Math.abs(haversineMeters(road[2]!, res.coords[2]!) - 10)).toBeLessThan(0.05);
    }
  });

  test('offsets a 90-degree L-shaped road with crisp miter corner and smooth round outer corner', () => {
    const road: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 50, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 50, 50),
    ];

    // Right offset (outer corner of left turn) in Miter mode: crisp 90° corner at (55, -5)
    const outerMiter = offsetWay(road, { distanceMeters: -5, isClosed: false, joinStyle: 'miter' });
    expect(outerMiter.status).toBe('ok');
    expect(outerMiter.coords.length).toBe(3);
    const cornerMiter = lonLatToLocalMeters(ORIGIN_EQUATOR, outerMiter.coords[1]!);
    expect(cornerMiter[0]).toBeCloseTo(55, 2);
    expect(cornerMiter[1]).toBeCloseTo(-5, 2);

    // Right offset (outer corner) in Round mode: circular arc of radius 5m around (50, 0)
    const outerRound = offsetWay(road, { distanceMeters: -5, isClosed: false, joinStyle: 'round' });
    expect(outerRound.status).toBe('ok');
    expect(outerRound.coords.length).toBeGreaterThan(4);
    for (let i = 1; i < outerRound.coords.length - 1; i++) {
      const pt = lonLatToLocalMeters(ORIGIN_EQUATOR, outerRound.coords[i]!);
      const radiusFromCorner = Math.hypot(pt[0] - 50, pt[1] - 0);
      expect(radiusFromCorner).toBeCloseTo(5, 2);
    }

    // Left offset (inner corner of left turn): crisp inner corner at (45, 5) in both modes
    const inner = offsetWay(road, { distanceMeters: 5, isClosed: false, joinStyle: 'round' });
    expect(inner.status).toBe('ok');
    expect(inner.coords.length).toBe(3);
    const cornerInner = lonLatToLocalMeters(ORIGIN_EQUATOR, inner.coords[1]!);
    expect(cornerInner[0]).toBeCloseTo(45, 2);
    expect(cornerInner[1]).toBeCloseTo(5, 2);
  });

  test('bevels extreme sharp outer hairpin spikes beyond miterLimit', () => {
    // Nearly 170-degree sharp V hairpin
    const hairpin: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 50, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 4),
    ];

    const res = offsetWay(hairpin, { distanceMeters: -5, isClosed: false, joinStyle: 'miter' });
    expect(res.status).toBe('ok');
    // Bevel inserts 2 vertices instead of a huge 100m miter spike
    expect(res.coords.length).toBe(4);
    for (const c of res.coords) {
      const m = lonLatToLocalMeters(ORIGIN_EQUATOR, c);
      // No vertex should shoot way past x = 55m
      expect(m[0]).toBeLessThan(56);
    }
  });

  test('eliminates inverted inner segment collapse without bowties', () => {
    // Road with a short 2.8m diagonal transition between East and North, offset inward by 5m
    const road: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 20, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 22, 2),
      localMetersToLonLat(ORIGIN_EQUATOR, 22, 25),
    ];

    const res = offsetWay(road, { distanceMeters: 5, isClosed: false });
    expect(res.status).toBe('ok');
    // Short diagonal collapses; East (y=5) meets North (x=17) cleanly at (17, 5)
    expect(res.coords.length).toBe(3);
    const mid = lonLatToLocalMeters(ORIGIN_EQUATOR, res.coords[1]!);
    expect(mid[0]).toBeCloseTo(17, 2);
    expect(mid[1]).toBeCloseTo(5, 2);
  });

  test('prunes self-intersecting bowtie loop on a narrow converging C-bend', () => {
    const cBend: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 20, 1),
      localMetersToLonLat(ORIGIN_EQUATOR, 20, 4),
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 5),
    ];

    // Gap at the right end is only 3m; offsetting inward by 2m causes top & bottom arms to cross
    const res = offsetWay(cBend, { distanceMeters: 2, isClosed: false });
    expect(res.status).toBe('ok');
    // Should trim to a clean non-self-intersecting wedge (3 points)
    expect(res.coords.length).toBe(3);
    const tip = lonLatToLocalMeters(ORIGIN_EQUATOR, res.coords[1]!);
    expect(tip[0]).toBeGreaterThan(0);
    expect(tip[0]).toBeLessThan(20);
    expect(tip[1]).toBeCloseTo(2.5, 1);
  });

  test('expands and shrinks a closed polygon cleanly and detects full inward collapse', () => {
    // 20m x 40m CCW rectangle
    const rect: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 20, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 20, 40),
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 40),
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0), // closing duplicate
    ];

    // Outward (right of CCW -> negative distance) by 3m => 26m x 46m
    const expanded = offsetWay(rect, { distanceMeters: -3, isClosed: true });
    expect(expanded.status).toBe('ok');
    expect(expanded.side).toBe('outward');
    expect(expanded.coords.length).toBe(4);
    expect(signedArea(expanded.mercatorCoords)).toBeGreaterThan(0);
    const expPts = expanded.coords.map((c) => lonLatToLocalMeters(ORIGIN_EQUATOR, c));
    expect(Math.max(...expPts.map((p) => p[0])) - Math.min(...expPts.map((p) => p[0]))).toBeCloseTo(
      26,
      1,
    );
    expect(Math.max(...expPts.map((p) => p[1])) - Math.min(...expPts.map((p) => p[1]))).toBeCloseTo(
      46,
      1,
    );

    // Inward (left of CCW -> positive distance) by 4m => 12m x 32m
    const shrunk = offsetWay(rect, { distanceMeters: 4, isClosed: true });
    expect(shrunk.status).toBe('ok');
    expect(shrunk.side).toBe('inward');
    expect(shrunk.coords.length).toBe(4);
    const shrPts = shrunk.coords.map((c) => lonLatToLocalMeters(ORIGIN_EQUATOR, c));
    expect(Math.max(...shrPts.map((p) => p[0])) - Math.min(...shrPts.map((p) => p[0]))).toBeCloseTo(
      12,
      1,
    );
    expect(Math.max(...shrPts.map((p) => p[1])) - Math.min(...shrPts.map((p) => p[1]))).toBeCloseTo(
      32,
      1,
    );

    // Inward by 11m (> half of 20m width) => collapsed!
    const collapsed = offsetWay(rect, { distanceMeters: 11, isClosed: true });
    expect(collapsed.status).toBe('collapsed');
  });

  test('handles clockwise (CW) closed rings and collinear intermediate vertices cleanly', () => {
    // 20m x 20m CW square (outward = +d, inward = -d)
    const cwSquare: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 20),
      localMetersToLonLat(ORIGIN_EQUATOR, 20, 20),
      localMetersToLonLat(ORIGIN_EQUATOR, 20, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
    ];

    const expanded = offsetWay(cwSquare, { distanceMeters: 5, isClosed: true });
    expect(expanded.status).toBe('ok');
    expect(expanded.side).toBe('outward');
    expect(signedArea(expanded.mercatorCoords)).toBeLessThan(0);

    const shrunk = offsetWay(cwSquare, { distanceMeters: -4, isClosed: true });
    expect(shrunk.status).toBe('ok');
    expect(shrunk.side).toBe('inward');
    expect(signedArea(shrunk.mercatorCoords)).toBeLessThan(0);

    const collapsed = offsetWay(cwSquare, { distanceMeters: -12, isClosed: true });
    expect(collapsed.status).toBe('collapsed');

    // Straight way with collinear intermediate node preserves all 3 nodes cleanly
    const collinearRoad: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 25, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 50, 0),
    ];
    const colRes = offsetWay(collinearRoad, { distanceMeters: 3, isClosed: false });
    expect(colRes.status).toBe('ok');
    expect(colRes.coords.length).toBe(3);
    const mid = lonLatToLocalMeters(ORIGIN_EQUATOR, colRes.coords[1]!);
    expect(mid[0]).toBeCloseTo(25, 2);
    expect(mid[1]).toBeCloseTo(3, 2);
  });

  test('returns zero status for near-zero distance', () => {
    const road: Vec2[] = [
      localMetersToLonLat(ORIGIN_EQUATOR, 0, 0),
      localMetersToLonLat(ORIGIN_EQUATOR, 50, 0),
    ];
    const res = offsetWay(road, { distanceMeters: 0, isClosed: false });
    expect(res.status).toBe('zero');
  });
});

describe('projectPointOntoPolyline & computeRulerGuide', () => {
  test('computes signed ground distance accurately at segment interior, corners, and high latitude', () => {
    const road: Vec2[] = [
      localMetersToLonLat(ORIGIN_OSLO, 0, 0),
      localMetersToLonLat(ORIGIN_OSLO, 50, 0),
      localMetersToLonLat(ORIGIN_OSLO, 50, 50),
    ];
    const merc = road.map(projectMercator);
    const scale = computeLatScale(road);

    // 7m north (left) of first segment
    const ptLeft = localMetersToLonLat(ORIGIN_OSLO, 25, 7);
    const projLeft = projectPointOntoPolyline(ptLeft, merc, false, scale);
    expect(projLeft).not.toBeNull();
    expect(projLeft!.signedDistanceMeters).toBeCloseTo(7, 1);

    // 6m south-east (outside/right) of the 90-degree corner (50, 0)
    const ptCornerRight = localMetersToLonLat(ORIGIN_OSLO, 53, -4);
    const projCorner = projectPointOntoPolyline(ptCornerRight, merc, false, scale);
    expect(projCorner).not.toBeNull();
    expect(projCorner!.signedDistanceMeters).toBeCloseTo(-5, 1);

    // Ruler guide connects source anchor cleanly to offset way
    const offset = offsetWay(road, { distanceMeters: 7, isClosed: false });
    const guide = computeRulerGuide(projLeft!.anchorMercator, offset);
    expect(guide).not.toBeNull();
    expect(haversineMeters(guide!.fromLonLat, guide!.toLonLat)).toBeCloseTo(7, 1);
  });
});

describe('snapDistanceMeters & formatMeters', () => {
  test('snaps cleanly to 0.5m, 1m, 5m, 10m increments preserving sign', () => {
    expect(snapDistanceMeters(3.24)).toBe(3);
    expect(snapDistanceMeters(3.26)).toBe(3.5);
    expect(snapDistanceMeters(-7.8)).toBe(-8);
    expect(snapDistanceMeters(0.1)).toBe(0.5);
    expect(snapDistanceMeters(-0.1)).toBe(-0.5);
    expect(snapDistanceMeters(24.6)).toBe(25);
    expect(snapDistanceMeters(143)).toBe(145);
  });

  test('formats meters cleanly across magnitudes', () => {
    expect(formatMeters(0.45)).toBe('0.45 m');
    expect(formatMeters(3.5)).toBe('3.5 m');
    expect(formatMeters(3.25)).toBe('3.25 m');
    expect(formatMeters(14.23)).toBe('14.2 m');
    expect(formatMeters(152.4)).toBe('152 m');
    expect(formatMeters(1250)).toBe('1.25 km');
  });
});
