import { describe, expect, test } from 'bun:test';
import { mergeAreas } from './merge-area';
import { projectMercator } from './mercator';
import type { InputNode } from './planar';
import { signedArea } from './polygon';
import type { SliceAreaInput, SliceRingInput } from './slice-area';
import type { Vec2 } from './vec';

function makeRing(wayId: string, coords: Vec2[], nodeIds?: string[]): SliceRingInput {
  const nodes: InputNode[] = coords.map((loc, i) => ({
    id: nodeIds?.[i] ?? `${wayId}_n${i}`,
    loc,
  }));
  return {
    nodes,
    sourceWayIds: [wayId],
    sourceWays: [
      {
        id: wayId,
        nodes: [...nodes, nodes[0]!],
        isClosed: true,
      },
    ],
  };
}

function makeSimpleArea(wayId: string, coords: Vec2[], nodeIds?: string[]): SliceAreaInput {
  return {
    outerRings: [makeRing(wayId, coords, nodeIds)],
    innerRings: [],
  };
}

function rectCoords(x0: number, y0: number, x1: number, y1: number): Vec2[] {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
}

function mercatorArea(coords: Vec2[]): number {
  return Math.abs(signedArea(coords.map(projectMercator)));
}

describe('mergeAreas', () => {
  test('merges two adjacent rectangles sharing an edge (inverse of slice) and marks collinear seam endpoints', () => {
    const left = makeSimpleArea(
      'wA',
      rectCoords(0, 0, 0.005, 0.01),
      ['n0', 'nBot', 'nTop', 'n3'],
    );
    const right = makeSimpleArea(
      'wB',
      rectCoords(0.005, 0, 0.01, 0.01),
      ['nBot', 'n1', 'n2', 'nTop'],
    );

    const res = mergeAreas(left, [right]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    expect(res.pieces[0]!.holes).toHaveLength(0);
    expect(res.dissolvedSegments).toHaveLength(1);
    expect(res.overlapArea).toBeLessThan(1e-3);
    expect(res.fillsHole).toBe(false);

    const expectedArea = mercatorArea(rectCoords(0, 0, 0.01, 0.01));
    expect(res.pieces[0]!.netArea).toBeCloseTo(expectedArea, -1);

    const verts = res.pieces[0]!.outer.vertices;
    const collinearIds = verts
      .filter((v) => v.isCollinearSeamEndpoint)
      .map((v) => v.osmNodeId)
      .sort();
    expect(collinearIds).toEqual(['nBot', 'nTop']);

    const nonCollinearIds = verts
      .filter((v) => !v.isCollinearSeamEndpoint)
      .map((v) => v.osmNodeId)
      .sort();
    expect(nonCollinearIds).toEqual(['n0', 'n1', 'n2', 'n3']);
  });

  test('merges two adjacent rectangles with unshared coincident nodes', () => {
    const left = makeSimpleArea('wA', rectCoords(0, 0, 0.005, 0.01));
    const right = makeSimpleArea('wB', rectCoords(0.005, 0, 0.01, 0.01));

    const res = mergeAreas(left, [right]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    expect(res.dissolvedSegments).toHaveLength(1);
    const expectedArea = mercatorArea(rectCoords(0, 0, 0.01, 0.01));
    expect(res.pieces[0]!.netArea).toBeCloseTo(expectedArea, -1);
  });

  test('merges staggered adjacent rectangles (T-junction) into a clean 6-corner L-shape', () => {
    // Left is [0..0.005] x [0..0.01], Right is [0.005..0.01] x [0..0.005]
    const left = makeSimpleArea('wA', rectCoords(0, 0, 0.005, 0.01), ['a0', 'a1', 'a2', 'a3']);
    const right = makeSimpleArea(
      'wB',
      rectCoords(0.005, 0, 0.01, 0.005),
      ['a1', 'b1', 'b2', 'b3'],
    );

    const res = mergeAreas(left, [right]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    expect(res.dissolvedSegments).toHaveLength(1);

    const verts = res.pieces[0]!.outer.vertices;
    // a1 at (0.005, 0) is collinear along bottom [0..0.01]; b3 at (0.005, 0.005) is a real reflex corner!
    const collinearIds = verts
      .filter((v) => v.isCollinearSeamEndpoint)
      .map((v) => v.osmNodeId);
    expect(collinearIds).toEqual(['a1']);

    const corners = verts.filter((v) => !v.isCollinearSeamEndpoint);
    expect(corners).toHaveLength(6);
  });

  test('merges two partially overlapping squares and reports boundary splits', () => {
    const a = makeSimpleArea('wA', rectCoords(0, 0, 0.01, 0.01));
    const b = makeSimpleArea('wB', rectCoords(0.005, 0.005, 0.015, 0.015));

    const res = mergeAreas(a, [b]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    expect(res.pieces[0]!.holes).toHaveLength(0);
    expect(res.pieces[0]!.outer.vertices).toHaveLength(8);
    expect(res.overlapArea).toBeGreaterThan(0);

    const areaA = mercatorArea(rectCoords(0, 0, 0.01, 0.01));
    const areaB = mercatorArea(rectCoords(0.005, 0.005, 0.015, 0.015));
    const areaOverlap = mercatorArea(rectCoords(0.005, 0.005, 0.01, 0.01));
    expect(res.overlapArea).toBeCloseTo(areaOverlap, -1);
    expect(res.pieces[0]!.netArea).toBeCloseTo(areaA + areaB - areaOverlap, -1);

    // 2 crossing points, each splitting an edge of A and an edge of B -> 4 segment splits
    expect(res.boundarySplits.length).toBeGreaterThanOrEqual(4);
  });

  test('handles one area completely inside another (both directions)', () => {
    const big = makeSimpleArea('wBig', rectCoords(0, 0, 0.02, 0.02));
    const small = makeSimpleArea('wSmall', rectCoords(0.005, 0.005, 0.015, 0.015));

    const res1 = mergeAreas(big, [small]);
    expect(res1.status).toBe('ok');
    expect(res1.pieces).toHaveLength(1);
    expect(res1.pieces[0]!.originalOuterMatch).not.toBeNull();
    expect(res1.pieces[0]!.originalOuterMatch!.areaIndex).toBe(0);
    expect(res1.pieces[0]!.originalOuterMatch!.exactNodes).toBe(true);

    const res2 = mergeAreas(small, [big]);
    expect(res2.status).toBe('ok');
    expect(res2.pieces).toHaveLength(1);
    expect(res2.pieces[0]!.originalOuterMatch).not.toBeNull();
    expect(res2.pieces[0]!.originalOuterMatch!.areaIndex).toBe(1);
    expect(res2.pieces[0]!.originalOuterMatch!.exactNodes).toBe(true);
  });

  test('fills a multipolygon hole when merging with the area occupying that hole', () => {
    const holeCoords = rectCoords(0.003, 0.003, 0.007, 0.007);
    const holeNodeIds = ['h0', 'h1', 'h2', 'h3'];
    const forest: SliceAreaInput = {
      outerRings: [makeRing('wOuter', rectCoords(0, 0, 0.01, 0.01))],
      innerRings: [makeRing('wHole', holeCoords, holeNodeIds)],
    };
    const pond = makeSimpleArea('wHole', holeCoords, holeNodeIds);

    const res = mergeAreas(forest, [pond]);
    expect(res.status).toBe('ok');
    expect(res.fillsHole).toBe(true);
    expect(res.pieces).toHaveLength(1);
    expect(res.pieces[0]!.holes).toHaveLength(0);
    expect(res.pieces[0]!.originalOuterMatch?.areaIndex).toBe(0);
    expect(res.pieces[0]!.originalOuterMatch?.exactNodes).toBe(true);
    expect(res.dissolvedSegments).toHaveLength(4);
  });

  test('creates a new inner hole when two C-shaped areas enclose a courtyard', () => {
    // Left C-shape covering x=[0..0.006] with notch on right [0.003..0.006] x [0.003..0.007]
    const leftC = makeSimpleArea('wLeftC', [
      [0, 0],
      [0.006, 0],
      [0.006, 0.003],
      [0.003, 0.003],
      [0.003, 0.007],
      [0.006, 0.007],
      [0.006, 0.01],
      [0, 0.01],
    ]);
    // Right C-shape covering x=[0.006..0.012] with notch on left [0.006..0.009] x [0.003..0.007]
    const rightC = makeSimpleArea('wRightC', [
      [0.006, 0],
      [0.012, 0],
      [0.012, 0.01],
      [0.006, 0.01],
      [0.006, 0.007],
      [0.009, 0.007],
      [0.009, 0.003],
      [0.006, 0.003],
    ]);

    const res = mergeAreas(leftC, [rightC]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    expect(res.pieces[0]!.holes).toHaveLength(1);
    expect(res.pieces[0]!.holes[0]!.originalInnerMatch).toBeNull();
    expect(res.dissolvedSegments).toHaveLength(2);

    const outerArea = mercatorArea(rectCoords(0, 0, 0.012, 0.01));
    const holeArea = mercatorArea(rectCoords(0.003, 0.003, 0.009, 0.007));
    expect(res.pieces[0]!.netArea).toBeCloseTo(outerArea - holeArea, -1);
  });

  test('preserves untouched inner holes from both primary and secondary multipolygons', () => {
    const leftMp: SliceAreaInput = {
      outerRings: [makeRing('wL', rectCoords(0, 0, 0.01, 0.01))],
      innerRings: [makeRing('wHoleL', rectCoords(0.002, 0.002, 0.004, 0.004))],
    };
    const rightMp: SliceAreaInput = {
      outerRings: [makeRing('wR', rectCoords(0.01, 0, 0.02, 0.01))],
      innerRings: [makeRing('wHoleR', rectCoords(0.014, 0.004, 0.017, 0.007))],
    };

    const res = mergeAreas(leftMp, [rightMp]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    expect(res.pieces[0]!.holes).toHaveLength(2);

    const holeSources = res.pieces[0]!.holes
      .map((h) => h.originalInnerMatch?.areaIndex)
      .sort();
    expect(holeSources).toEqual([0, 1]);
  });

  test('merges 3 chained adjacent areas and marks all consecutive collinear seam endpoints', () => {
    const a = makeSimpleArea('wA', rectCoords(0, 0, 0.004, 0.01), ['n0', 's1b', 's1t', 'n3']);
    const b = makeSimpleArea(
      'wB',
      rectCoords(0.004, 0, 0.008, 0.01),
      ['s1b', 's2b', 's2t', 's1t'],
    );
    const c = makeSimpleArea('wC', rectCoords(0.008, 0, 0.012, 0.01), ['s2b', 'n1', 'n2', 's2t']);

    const res = mergeAreas(a, [b, c]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    expect(res.dissolvedSegments).toHaveLength(2);

    const collinearIds = res.pieces[0]!.outer.vertices
      .filter((v) => v.isCollinearSeamEndpoint)
      .map((v) => v.osmNodeId)
      .sort();
    expect(collinearIds).toEqual(['s1b', 's1t', 's2b', 's2t']);

    const corners = res.pieces[0]!.outer.vertices
      .filter((v) => !v.isCollinearSeamEndpoint)
      .map((v) => v.osmNodeId)
      .sort();
    expect(corners).toEqual(['n0', 'n1', 'n2', 'n3']);
  });

  test('returns disjoint for separated areas and for corner-only (0D pinch) touching areas', () => {
    const a = makeSimpleArea('wA', rectCoords(0, 0, 0.01, 0.01));
    const far = makeSimpleArea('wFar', rectCoords(0.02, 0, 0.03, 0.01));
    const cornerOnly = makeSimpleArea('wCorner', rectCoords(0.01, 0.01, 0.02, 0.02));

    const resFar = mergeAreas(a, [far]);
    expect(resFar.status).toBe('disjoint');
    expect(resFar.disconnectedIndices).toEqual([0]);

    const resCorner = mergeAreas(a, [cornerOnly]);
    expect(resCorner.status).toBe('disjoint');
    expect(resCorner.disconnectedIndices).toEqual([0]);
  });

  test('reports specific disconnected indices in multi-area merge', () => {
    const a = makeSimpleArea('wA', rectCoords(0, 0, 0.01, 0.01));
    const b = makeSimpleArea('wB', rectCoords(0.01, 0, 0.02, 0.01));
    const far = makeSimpleArea('wFar', rectCoords(0.05, 0, 0.06, 0.01));

    const res = mergeAreas(a, [b, far]);
    expect(res.status).toBe('disjoint');
    expect(res.disconnectedIndices).toEqual([1]);
  });

  test('merges one outer ring of a 2-outer multipolygon while keeping the untouched outer ring', () => {
    const mp: SliceAreaInput = {
      outerRings: [
        makeRing('wOuter1', rectCoords(0, 0, 0.01, 0.01)),
        makeRing('wOuter2', rectCoords(0.03, 0, 0.04, 0.01)),
      ],
      innerRings: [],
    };
    const ext = makeSimpleArea('wExt', rectCoords(0.01, 0, 0.02, 0.01));

    const res = mergeAreas(mp, [ext]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(2);
    const untouched = res.pieces.find((p) => p.originalOuterMatch !== null);
    expect(untouched).toBeDefined();
    expect(untouched!.originalOuterMatch!.areaIndex).toBe(0);
    expect(untouched!.originalOuterMatch!.ringIndex).toBe(1);
  });

  test('works accurately at high latitudes (Oslo ~60 deg N)', () => {
    const a = makeSimpleArea('wOsloA', rectCoords(10.75, 59.91, 10.755, 59.915));
    const b = makeSimpleArea('wOsloB', rectCoords(10.755, 59.91, 10.76, 59.915));

    const res = mergeAreas(a, [b]);
    expect(res.status).toBe('ok');
    expect(res.pieces).toHaveLength(1);
    const expected = mercatorArea(rectCoords(10.75, 59.91, 10.76, 59.915));
    expect(res.pieces[0]!.netArea).toBeCloseTo(expected, -1);
  });
});
