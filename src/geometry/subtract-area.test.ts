import { describe, expect, test } from 'bun:test';
import { projectMercator } from './mercator';
import type { InputNode, InputWay } from './planar';
import { signedArea } from './polygon';
import type { SliceAreaInput, SliceRingInput } from './slice-area';
import { subtractArea } from './subtract-area';
import type { Vec2 } from './vec';

let nextNodeCounter = 1;

function makeRing(wayId: string, coords: Vec2[], nodeIds?: string[]): SliceRingInput {
  const nodes: InputNode[] = coords.map((loc, idx) => ({
    id: nodeIds?.[idx] ?? `${wayId}_n${idx}_${nextNodeCounter++}`,
    loc,
  }));
  const closedNodes = [...nodes, nodes[0]!];
  const way: InputWay = {
    id: wayId,
    nodes: closedNodes,
    isClosed: true,
  };
  return {
    nodes,
    sourceWayIds: [wayId],
    sourceWays: [way],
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

function areaOfRect(x0: number, y0: number, x1: number, y1: number): number {
  return Math.abs(signedArea(rectCoords(x0, y0, x1, y1).map(projectMercator)));
}

describe('subtractArea', () => {
  test('punches a clean hole when cutter sits strictly inside target (cookie-cutter)', () => {
    const target = makeSimpleArea('w_forest', rectCoords(0, 0, 0.01, 0.01), ['a0', 'a1', 'a2', 'a3']);
    const cutter = makeSimpleArea('w_pond', rectCoords(0.003, 0.003, 0.007, 0.007), ['b0', 'b1', 'b2', 'b3']);

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.isPureHolePunch).toBe(true);
    expect(res.pieces.length).toBe(1);

    const piece = res.pieces[0]!;
    expect(piece.untouchedOuterIndex).toBe(0);
    expect(piece.holes.length).toBe(1);
    expect(piece.holes[0]!.originalInnerIndex).toBeNull();
    expect(piece.holes[0]!.matchingCutterRing).toEqual({
      cutterIndex: 0,
      ringRole: 'outer',
      ringIndex: 0,
      sourceWayIds: ['w_pond'],
    });

    const expectedRemaining = areaOfRect(0, 0, 0.01, 0.01) - areaOfRect(0.003, 0.003, 0.007, 0.007);
    expect(piece.netArea).toBeCloseTo(expectedRemaining, 1);
    expect(res.carvedArea).toBeCloseTo(areaOfRect(0.003, 0.003, 0.007, 0.007), 1);
    expect(res.cutSegments.length).toBe(4);
    expect(res.boundarySplits.length).toBe(0);
  });

  test('clips an overlapping corner/side cleanly and reports boundary splits on both target and cutter', () => {
    const target = makeSimpleArea('w_target', rectCoords(0, 0, 0.01, 0.01), ['a0', 'a1', 'a2', 'a3']);
    const cutter = makeSimpleArea('w_cutter', rectCoords(0.005, 0.002, 0.014, 0.008), ['b0', 'b1', 'b2', 'b3']);

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.isPureHolePunch).toBe(false);
    expect(res.pieces.length).toBe(1);

    const piece = res.pieces[0]!;
    expect(piece.holes.length).toBe(0);
    expect(piece.untouchedOuterIndex).toBeNull();
    // C-shape has 8 vertices: 4 original target corners + 2 cutter corners + 2 intersection points
    expect(piece.outer.vertices.length).toBe(8);

    // Reuses cutter's interior corner nodes b0 and b3
    const osmIds = piece.outer.vertices.map((v) => v.osmNodeId).filter(Boolean);
    expect(osmIds).toContain('b0');
    expect(osmIds).toContain('b3');

    // Exact area check: 100 - 5*6 = 70% of full square
    const expected = areaOfRect(0, 0, 0.01, 0.01) - areaOfRect(0.005, 0.002, 0.01, 0.008);
    expect(piece.netArea).toBeCloseTo(expected, 1);

    // Target right edge (a1-a2) gets 2 splits, cutter bottom (b0-b1) and top (b2-b3) each get 1 split
    const targetSplits = res.boundarySplits.filter((s) => s.onTarget);
    const cutterSplits = res.boundarySplits.filter((s) => s.onCutter);
    expect(targetSplits.length).toBe(1);
    expect(targetSplits[0]!.splits.length).toBe(2);
    expect(cutterSplits.length).toBe(2);
    expect(res.cutSegments.length).toBe(3);
  });

  test('bisects target into 2 disjoint pieces when cutter runs completely across it', () => {
    const target = makeSimpleArea('w_meadow', rectCoords(0, 0, 0.01, 0.01), ['a0', 'a1', 'a2', 'a3']);
    const cutter = makeSimpleArea('w_river', rectCoords(0.004, -0.002, 0.007, 0.012), ['r0', 'r1', 'r2', 'r3']);

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(2);

    // Sorted largest first: left piece [0..0.004] (40%) > right piece [0.007..0.01] (30%)
    expect(res.pieces[0]!.netArea).toBeCloseTo(areaOfRect(0, 0, 0.004, 0.01), 1);
    expect(res.pieces[1]!.netArea).toBeCloseTo(areaOfRect(0.007, 0, 0.01, 0.01), 1);
    expect(res.pieces[0]!.holes.length).toBe(0);
    expect(res.pieces[1]!.holes.length).toBe(0);
  });

  test('handles collinear edge overlap with cutter corners landing on target edge (T-junction splits)', () => {
    const target = makeSimpleArea('w_target', rectCoords(0, 0, 0.01, 0.01), ['a0', 'a1', 'a2', 'a3']);
    // Cutter shares y=0 bottom edge from x=0.002 to x=0.008
    const cutter = makeSimpleArea('w_cutter', rectCoords(0.002, 0, 0.008, 0.004), ['b0', 'b1', 'b2', 'b3']);

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(1);
    expect(res.pieces[0]!.holes.length).toBe(0);

    // Target's bottom edge (a0-a1) must report b0 and b1 as boundary splits (with their existing OSM node IDs!)
    const bottomSplit = res.boundarySplits.find(
      (s) =>
        (s.nodeA === 'a0' && s.nodeB === 'a1') || (s.nodeA === 'a1' && s.nodeB === 'a0'),
    );
    expect(bottomSplit).toBeDefined();
    expect(bottomSplit!.onTarget).toBe(true);
    expect(bottomSplit!.splits.map((sp) => sp.osmNodeId).sort()).toEqual(['b0', 'b1']);
  });

  test('handles cutter touching target boundary at a single interior pinch vertex', () => {
    const target = makeSimpleArea('w_target', rectCoords(0, 0, 0.01, 0.01), ['a0', 'a1', 'a2', 'a3']);
    // Triangle inside target whose apex (0.005, 0) touches target's bottom edge
    const cutter = makeSimpleArea(
      'w_tri',
      [
        [0.005, 0],
        [0.008, 0.004],
        [0.002, 0.004],
      ],
      ['t0', 't1', 't2'],
    );

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(1);
    // Cleanly decomposes pinch vertex into valid outer ring (5 vertices with t0) + 1 inner hole (triangle)
    expect(res.pieces[0]!.outer.vertices.length).toBe(5);
    expect(res.pieces[0]!.holes.length).toBe(1);
    expect(res.pieces[0]!.holes[0]!.matchingCutterRing?.sourceWayIds).toEqual(['w_tri']);
  });

  test('returns engulfed when cutter completely covers target', () => {
    const target = makeSimpleArea('w_pond', rectCoords(0.003, 0.003, 0.007, 0.007));
    const cutter = makeSimpleArea('w_forest', rectCoords(0, 0, 0.01, 0.01));

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('engulfed');
    expect(res.pieces.length).toBe(0);
    expect(res.carvedArea).toBeCloseTo(areaOfRect(0.003, 0.003, 0.007, 0.007), 1);
    expect(res.carvedFaces.length).toBe(1);
  });

  test('returns no-overlap for disjoint areas and exterior edge-touching areas', () => {
    const a = makeSimpleArea('w_a', rectCoords(0, 0, 0.01, 0.01));
    const disjoint = makeSimpleArea('w_disjoint', rectCoords(0.02, 0, 0.03, 0.01));
    const adjacent = makeSimpleArea('w_adj', rectCoords(0.01, 0, 0.02, 0.01));

    expect(subtractArea(a, [disjoint]).status).toBe('no-overlap');
    expect(subtractArea(a, [adjacent]).status).toBe('no-overlap');
  });

  test('returns no-overlap when cutter is already an existing inner hole of target', () => {
    const holeRing = makeRing('w_pond', rectCoords(0.003, 0.003, 0.007, 0.007), ['p0', 'p1', 'p2', 'p3']);
    const target: SliceAreaInput = {
      outerRings: [makeRing('w_forest', rectCoords(0, 0, 0.01, 0.01))],
      innerRings: [holeRing],
    };
    const cutter: SliceAreaInput = {
      outerRings: [holeRing],
      innerRings: [],
    };

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('no-overlap');
  });

  test('expands an existing inner hole when cutter overlaps it inside target', () => {
    const target: SliceAreaInput = {
      outerRings: [makeRing('w_forest', rectCoords(0, 0, 0.01, 0.01))],
      innerRings: [makeRing('w_old_hole', rectCoords(0.002, 0.003, 0.005, 0.007))],
    };
    const cutter = makeSimpleArea('w_expand', rectCoords(0.004, 0.003, 0.008, 0.007));

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(1);
    // Merged hole spans [0.002..0.008] x [0.003..0.007]
    expect(res.pieces[0]!.holes.length).toBe(1);
    expect(res.pieces[0]!.holes[0]!.originalInnerIndex).toBeNull();
    const expectedNet = areaOfRect(0, 0, 0.01, 0.01) - areaOfRect(0.002, 0.003, 0.008, 0.007);
    expect(res.pieces[0]!.netArea).toBeCloseTo(expectedNet, 1);
  });

  test('swallows an existing inner hole when cutter carves from the outer edge through the hole', () => {
    const target: SliceAreaInput = {
      outerRings: [makeRing('w_forest', rectCoords(0, 0, 0.01, 0.01))],
      innerRings: [makeRing('w_hole', rectCoords(0.005, 0.003, 0.008, 0.007))],
    };
    // Cutter carves entire right half [0.004..0.012] x [-0.001..0.011]
    const cutter = makeSimpleArea('w_cut', rectCoords(0.004, -0.001, 0.012, 0.011));

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(1);
    expect(res.pieces[0]!.holes.length).toBe(0);
    expect(res.pieces[0]!.netArea).toBeCloseTo(areaOfRect(0, 0, 0.004, 0.01), 1);
  });

  test('handles a donut cutter (multipolygon with hole) inside target, preserving island piece', () => {
    const target = makeSimpleArea('w_forest', rectCoords(0, 0, 0.01, 0.01), ['a0', 'a1', 'a2', 'a3']);
    const donutCutter: SliceAreaInput = {
      outerRings: [makeRing('w_lake_outer', rectCoords(0.002, 0.002, 0.008, 0.008), ['lo0', 'lo1', 'lo2', 'lo3'])],
      innerRings: [makeRing('w_lake_island', rectCoords(0.004, 0.004, 0.006, 0.006), ['li0', 'li1', 'li2', 'li3'])],
    };

    const res = subtractArea(target, [donutCutter]);
    expect(res.status).toBe('ok');
    expect(res.isPureHolePunch).toBe(true);
    expect(res.pieces.length).toBe(2);

    // Piece 0: forest outer with lake_outer hole
    expect(res.pieces[0]!.untouchedOuterIndex).toBe(0);
    expect(res.pieces[0]!.holes.length).toBe(1);
    expect(res.pieces[0]!.holes[0]!.matchingCutterRing?.sourceWayIds).toEqual(['w_lake_outer']);

    // Piece 1: forested island inside the lake hole, matching cutter's inner ring!
    expect(res.pieces[1]!.holes.length).toBe(0);
    expect(res.pieces[1]!.matchingCutterRing).toEqual({
      cutterIndex: 0,
      ringRole: 'inner',
      ringIndex: 0,
      sourceWayIds: ['w_lake_island'],
    });

    // Carved preview face has the island hole punched out
    expect(res.carvedFaces.length).toBe(1);
    expect(res.carvedFaces[0]!.holes.length).toBe(1);

    const expectedTotal =
      areaOfRect(0, 0, 0.01, 0.01) -
      (areaOfRect(0.002, 0.002, 0.008, 0.008) - areaOfRect(0.004, 0.004, 0.006, 0.006));
    expect(res.pieces[0]!.netArea + res.pieces[1]!.netArea).toBeCloseTo(expectedTotal, 1);
  });

  test('supports multiple simultaneous cutters (separate + overlapping cutters merging into one hole)', () => {
    const target = makeSimpleArea('w_forest', rectCoords(0, 0, 0.01, 0.01));
    const c1 = makeSimpleArea('w_c1', rectCoords(0.001, 0.001, 0.003, 0.003));
    // c2 and c3 overlap each other inside target
    const c2 = makeSimpleArea('w_c2', rectCoords(0.005, 0.002, 0.007, 0.006));
    const c3 = makeSimpleArea('w_c3', rectCoords(0.006, 0.004, 0.009, 0.008));

    const res = subtractArea(target, [c1, c2, c3]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(1);
    // c1 is one hole, c2 ∪ c3 merges cleanly into a single combined hole!
    expect(res.pieces[0]!.holes.length).toBe(2);

    const areaC1 = areaOfRect(0.001, 0.001, 0.003, 0.003);
    const areaC2UnionC3 =
      areaOfRect(0.005, 0.002, 0.007, 0.006) +
      areaOfRect(0.006, 0.004, 0.009, 0.008) -
      areaOfRect(0.006, 0.004, 0.007, 0.006);
    const expectedNet = areaOfRect(0, 0, 0.01, 0.01) - areaC1 - areaC2UnionC3;
    expect(res.pieces[0]!.netArea).toBeCloseTo(expectedNet, 1);
  });

  test('preserves untouched outer ring of a multi-outer-ring multipolygon target', () => {
    const target: SliceAreaInput = {
      outerRings: [
        makeRing('w_o1', rectCoords(0, 0, 0.01, 0.01)),
        makeRing('w_o2', rectCoords(0.02, 0, 0.03, 0.01)),
      ],
      innerRings: [],
    };
    const cutter = makeSimpleArea('w_cut', rectCoords(0.005, -0.001, 0.012, 0.011));

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(2);
    // Piece 0 is untouched w_o2 (full 100% area), Piece 1 is carved w_o1 (50% area)
    expect(res.pieces[0]!.untouchedOuterIndex).toBe(1);
    expect(res.pieces[1]!.untouchedOuterIndex).toBeNull();
    expect(res.pieces[1]!.netArea).toBeCloseTo(areaOfRect(0, 0, 0.005, 0.01), 1);
  });

  test('works accurately at high latitudes (Oslo ~60 deg N)', () => {
    const target = makeSimpleArea('w_oslo_a', rectCoords(10.7, 59.9, 10.72, 59.91));
    const cutter = makeSimpleArea('w_oslo_b', rectCoords(10.71, 59.902, 10.725, 59.908));

    const res = subtractArea(target, [cutter]);
    expect(res.status).toBe('ok');
    expect(res.pieces.length).toBe(1);
    const expected =
      areaOfRect(10.7, 59.9, 10.72, 59.91) - areaOfRect(10.71, 59.902, 10.72, 59.908);
    expect(res.pieces[0]!.netArea).toBeCloseTo(expected, 1);
  });
});
