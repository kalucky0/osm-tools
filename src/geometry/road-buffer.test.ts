import { describe, expect, test } from 'bun:test';
import { findEnclosedRegion } from './enclosed-region';
import { projectMercator, unprojectMercator } from './mercator';
import type { InputWay } from './planar';
import { pointInRingStrict } from './polygon';
import { isNearRoad, roadBufferWays } from './road-buffer';
import type { Vec2 } from './vec';

const ORIGIN: Vec2 = [19.94, 50.06];
const ORIGIN_MERC = projectMercator(ORIGIN);
const LAT_SCALE = Math.cos((ORIGIN[1] * Math.PI) / 180);

/** Local ground meters east/north of ORIGIN to [lon, lat]. */
function m(x: number, y: number): Vec2 {
  return unprojectMercator([ORIGIN_MERC[0] + x / LAT_SCALE, ORIGIN_MERC[1] + y / LAT_SCALE]);
}

/** [lon, lat] back to local ground meters. */
function toLocal(lonLat: Vec2): Vec2 {
  const [x, y] = projectMercator(lonLat);
  return [(x - ORIGIN_MERC[0]) * LAT_SCALE, (y - ORIGIN_MERC[1]) * LAT_SCALE];
}

function way(id: string, pts: Array<[string, number, number]>, isClosed = false): InputWay {
  return { id, isClosed, nodes: pts.map(([nid, x, y]) => ({ id: nid, loc: m(x, y) })) };
}

function groundArea(mercatorArea: number): number {
  return mercatorArea * LAT_SCALE * LAT_SCALE;
}

function fillWithOffset(ways: InputWay[], roads: InputWay[], d: number, at: Vec2) {
  return findEnclosedRegion([...ways, ...roadBufferWays(roads, d)], m(at[0], at[1]));
}

describe('roadBufferWays', () => {
  test('field enclosed by four roads shrinks by the offset on every side', () => {
    const roads = [
      way('s', [
        ['a', 0, 0],
        ['b', 100, 0],
      ]),
      way('e', [
        ['b', 100, 0],
        ['c', 100, 100],
      ]),
      way('n', [
        ['c', 100, 100],
        ['d', 0, 100],
      ]),
      way('w', [
        ['d', 0, 100],
        ['a', 0, 0],
      ]),
    ];
    const region = fillWithOffset(roads, roads, 5, [50, 50])!;

    expect(region.inners).toHaveLength(0);
    const corners = region.outer.vertices.map((v) => toLocal(v.lonLat));
    expect(corners).toHaveLength(4);
    for (const [x, y] of corners) {
      expect(Math.min(Math.abs(x - 5), Math.abs(x - 95))).toBeLessThan(0.01);
      expect(Math.min(Math.abs(y - 5), Math.abs(y - 95))).toBeLessThan(0.01);
    }
    expect(region.outer.vertices.every((v) => v.osmNodeId === null)).toBe(true);
    expect(groundArea(region.netArea)).toBeCloseTo(90 * 90, 0);
  });

  test('only the road side moves; other vertices keep their OSM nodes', () => {
    const road = way('road', [
      ['r0', -50, 0],
      ['a', 0, 0],
      ['b', 100, 0],
      ['r1', 150, 0],
    ]);
    const edge = way('edge', [
      ['a', 0, 0],
      ['u1', 0, 100],
      ['u2', 100, 100],
      ['b', 100, 0],
    ]);
    const region = fillWithOffset([road, edge], [road], 5, [50, 50])!;

    const verts = region.outer.vertices.map((v) => ({ id: v.osmNodeId, xy: toLocal(v.lonLat) }));
    expect(verts).toHaveLength(4);
    expect(
      verts
        .filter((v) => v.id !== null)
        .map((v) => v.id)
        .sort(),
    ).toEqual(['u1', 'u2']);
    for (const v of verts.filter((v) => v.id === null)) {
      expect(Math.min(Math.abs(v.xy[0]), Math.abs(v.xy[0] - 100))).toBeLessThan(0.01);
      expect(v.xy[1]).toBeCloseTo(5, 2);
    }
    expect(groundArea(region.netArea)).toBeCloseTo(100 * 95, 0);
  });

  test('dead-end road into a field cuts out its corridor', () => {
    const box = way(
      'box',
      [
        ['a', 0, 0],
        ['m', 50, 0],
        ['b', 100, 0],
        ['c', 100, 100],
        ['d', 0, 100],
        ['a', 0, 0],
      ],
      true,
    );
    const road = way('road', [
      ['m', 50, 0],
      ['e', 50, 60],
    ]);
    const region = fillWithOffset([box, road], [road], 5, [20, 50])!;

    expect(region.inners).toHaveLength(0);
    // Corridor 10 m × 60 m plus a half circle drawn as 12 chords of 15°
    const halfCircle = 6 * 25 * Math.sin(Math.PI / 12);
    expect(Math.abs(groundArea(region.netArea) - (10000 - 600 - halfCircle))).toBeLessThan(1);
  });

  test('roundabout inside a field becomes one hole when its inner side collapses', () => {
    const box = way(
      'box',
      [
        ['a', 0, 0],
        ['b', 100, 0],
        ['c', 100, 100],
        ['d', 0, 100],
        ['a', 0, 0],
      ],
      true,
    );
    const ringPts: Array<[string, number, number]> = [];
    for (let i = 0; i < 24; i++) {
      const ang = (i / 24) * 2 * Math.PI;
      ringPts.push([`r${i}`, 50 + 10 * Math.cos(ang), 50 + 10 * Math.sin(ang)]);
    }
    ringPts.push(ringPts[0]!);
    const roundabout = way('ring', ringPts, true);

    expect(roadBufferWays([roundabout], 15)).toHaveLength(1);
    const region = fillWithOffset([box, roundabout], [roundabout], 15, [10, 10])!;
    expect(region.inners).toHaveLength(1);
    const holeArea = groundArea(Math.abs(region.inners[0]!.area));
    expect(holeArea).toBeGreaterThan(Math.PI * 24 * 24);
    expect(holeArea).toBeLessThan(Math.PI * 25 * 25);
  });
});

describe('fill with road offset drops new nodes that do not change the shape', () => {
  test('nodes on a straight road add no nodes to the area', () => {
    const road = way('road', [
      ['r0', -50, 0],
      ['a', 0, 0],
      ['x1', 30, 0],
      ['x2', 70, 0],
      ['b', 100, 0],
      ['r1', 150, 0],
    ]);
    const edge = way('edge', [
      ['a', 0, 0],
      ['u1', 0, 100],
      ['u2', 100, 100],
      ['b', 100, 0],
    ]);
    const region = fillWithOffset([road, edge], [road], 5, [50, 50])!;
    expect(region.outer.vertices).toHaveLength(4);
  });

  test('a road bend gets fewer arc nodes and the area still keeps the offset', () => {
    const box = way(
      'box',
      [
        ['a', -50, -50],
        ['b', 150, -50],
        ['c', 150, 150],
        ['d', -50, 150],
        ['a', -50, -50],
      ],
      true,
    );
    const road = way('road', [
      ['p', 0, 0],
      ['q', 100, 0],
      ['s', 100, 100],
    ]);
    const outlineCount = roadBufferWays([road], 5)[0]!.nodes.length - 1;
    const region = fillWithOffset([box, road], [road], 5, [-20, 50])!;

    expect(region.inners).toHaveLength(1);
    const hole = region.inners[0]!.vertices.map((v) => v.lonLat);
    expect(hole.length).toBeLessThan(outlineCount * 0.75);
    for (let i = 0; i < hole.length; i++) {
      const [a, b] = [hole[i]!, hole[(i + 1) % hole.length]!];
      const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      expect(isNearRoad(mid, [road], 5 - 0.3 - 0.01)).toBe(false);
    }
  });
});

test('short first segment before a sharp turn still gets a full round cap', () => {
  const road = way('road', [
    ['a', 0, 0],
    ['b', 2, 0],
    ['c', 2, 100],
  ]);
  const ring = roadBufferWays([road], 3)[0]!.nodes.map((n) => projectMercator(n.loc));
  expect(pointInRingStrict(projectMercator(m(-2, 1)), ring, 1e-9)).toBe(true);
});

test('open road with a collapsed inner side still gets an outline', () => {
  const road = way('road', [
    ['a', 0, 0],
    ['b', 10.00001, 0],
    ['c', 10.00001, 10.00001],
  ]);
  const buffers = roadBufferWays([road], 10);
  expect(buffers).toHaveLength(1);
  const ring = buffers[0]!.nodes.map((n) => projectMercator(n.loc));
  expect(pointInRingStrict(projectMercator(m(5, -5)), ring, 1e-9)).toBe(true);
  expect(pointInRingStrict(projectMercator(m(5, 5)), ring, 1e-9)).toBe(true);
});

describe('isNearRoad', () => {
  const road = way('road', [
    ['a', 0, 0],
    ['b', 100, 0],
  ]);

  test('is true inside the offset and false outside it', () => {
    expect(isNearRoad(m(50, 2), [road], 5)).toBe(true);
    expect(isNearRoad(m(50, -8), [road], 5)).toBe(false);
    expect(isNearRoad(m(103, 0), [road], 5)).toBe(true);
  });
});
