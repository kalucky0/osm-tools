import { describe, expect, test } from 'bun:test';
import { projectMercator } from './mercator';
import type { InputNode, InputWay } from './planar';
import { signedArea } from './polygon';
import { sliceArea, type SliceAreaInput, type SliceRingInput } from './slice-area';
import type { Vec2 } from './vec';

function makeClosedRing(wayId: string, coords: Vec2[], nodePrefix = 'n'): SliceRingInput {
  const nodes: InputNode[] = coords.map((loc, i) => ({
    id: `${nodePrefix}${i + 1}`,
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

function areaOfCoords(coords: Vec2[]): number {
  return Math.abs(signedArea(coords.map(projectMercator)));
}

describe('sliceArea', () => {
  test('splits a simple rectangle cleanly in half with a straight outside-to-outside cut', () => {
    const rect: Vec2[] = [
      [0, 0],
      [0.002, 0],
      [0.002, 0.001],
      [0, 0.001],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', rect)],
      innerRings: [],
    };

    const result = sliceArea(input, [
      [0.001, -0.0005],
      [0.001, 0.0015],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);
    expect(result!.pieces[0]!.holes.length).toBe(0);
    expect(result!.pieces[1]!.holes.length).toBe(0);

    // Total area is conserved
    const totalOrig = areaOfCoords(rect);
    const totalAfter = result!.pieces[0]!.netArea + result!.pieces[1]!.netArea;
    expect(Math.abs(totalAfter - totalOrig) / totalOrig).toBeLessThan(1e-6);

    // Both pieces share the exact 2 new intersection planar vertices
    const p0New = result!.pieces[0]!.outer.planarVertexIds.filter(
      (_, i) => result!.pieces[0]!.outer.vertices[i]!.osmNodeId === null,
    );
    const p1New = result!.pieces[1]!.outer.planarVertexIds.filter(
      (_, i) => result!.pieces[1]!.outer.vertices[i]!.osmNodeId === null,
    );
    expect(p0New.length).toBe(2);
    expect(p1New.length).toBe(2);
    expect(new Set(p0New)).toEqual(new Set(p1New));

    // Boundary splits recorded on top & bottom edges
    expect(result!.boundarySplits.length).toBe(2);
    expect(result!.cutSegments.length).toBe(1);
  });

  test('splits diagonally between two existing corner vertices with zero new nodes', () => {
    const square: Vec2[] = [
      [0, 0],
      [0.002, 0],
      [0.002, 0.002],
      [0, 0.002],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', square)],
      innerRings: [],
    };

    const result = sliceArea(input, [
      [0, 0],
      [0.002, 0.002],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);
    expect(result!.pieces[0]!.outer.vertices.length).toBe(3);
    expect(result!.pieces[1]!.outer.vertices.length).toBe(3);
    // Every vertex reuses an existing OSM node
    for (const p of result!.pieces) {
      for (const v of p.outer.vertices) {
        expect(v.osmNodeId).not.toBeNull();
      }
    }
    expect(result!.boundarySplits.length).toBe(0);
  });

  test('supports multi-segment curved cut line sharing interior bend vertices', () => {
    const box: Vec2[] = [
      [0, 0],
      [0.004, 0],
      [0.004, 0.004],
      [0, 0.004],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', box)],
      innerRings: [],
    };

    // 4-point zig-zag cut with 2 interior vertices
    const result = sliceArea(input, [
      [0.002, -0.001],
      [0.001, 0.0015],
      [0.003, 0.0025],
      [0.002, 0.005],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);
    expect(result!.cutSegments.length).toBe(3);

    // 2 boundary crossing nodes + 2 interior bend nodes = 4 shared new vertices
    const newVerts0 = new Set(
      result!.pieces[0]!.outer.planarVertexIds.filter(
        (_, i) => result!.pieces[0]!.outer.vertices[i]!.osmNodeId === null,
      ),
    );
    const newVerts1 = new Set(
      result!.pieces[1]!.outer.planarVertexIds.filter(
        (_, i) => result!.pieces[1]!.outer.vertices[i]!.osmNodeId === null,
      ),
    );
    expect(newVerts0.size).toBe(4);
    expect(newVerts0).toEqual(newVerts1);
  });

  test('returns null for a dead-end cut that does not fully cross the polygon', () => {
    const box: Vec2[] = [
      [0, 0],
      [0.002, 0],
      [0.002, 0.002],
      [0, 0.002],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', box)],
      innerRings: [],
    };

    const result = sliceArea(input, [
      [0.001, -0.001],
      [0.001, 0.001], // stops in middle
    ]);

    expect(result).toBeNull();
  });

  test('returns null when cut line runs entirely outside or along an existing boundary edge', () => {
    const box: Vec2[] = [
      [0, 0],
      [0.002, 0],
      [0.002, 0.002],
      [0, 0.002],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', box)],
      innerRings: [],
    };

    expect(
      sliceArea(input, [
        [0.005, 0],
        [0.005, 0.002],
      ]),
    ).toBeNull();

    // Along bottom edge
    expect(
      sliceArea(input, [
        [0, 0],
        [0.002, 0],
      ]),
    ).toBeNull();
  });

  test('splits a U-shaped concave polygon into 3 pieces with a single straight cut', () => {
    const uShape: Vec2[] = [
      [0, 0],
      [0.005, 0],
      [0.005, 0.004],
      [0.004, 0.004],
      [0.004, 0.001],
      [0.001, 0.001],
      [0.001, 0.004],
      [0, 0.004],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', uShape)],
      innerRings: [],
    };

    const result = sliceArea(input, [
      [-0.001, 0.0025],
      [0.006, 0.0025],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(3);

    const totalOrig = areaOfCoords(uShape);
    const totalAfter = result!.pieces.reduce((s, p) => s + p.netArea, 0);
    expect(Math.abs(totalAfter - totalOrig) / totalOrig).toBeLessThan(1e-6);
  });

  test('assigns untouched inner hole to the side that contains it', () => {
    const outer: Vec2[] = [
      [0, 0],
      [0.006, 0],
      [0.006, 0.004],
      [0, 0.004],
    ];
    const pond: Vec2[] = [
      [0.004, 0.001],
      [0.005, 0.001],
      [0.005, 0.003],
      [0.004, 0.003],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w_out', outer, 'o')],
      innerRings: [makeClosedRing('w_pond', pond, 'i')],
    };

    // Cut vertically at x = 0.002 (left half has no hole, right half contains pond)
    const result = sliceArea(input, [
      [0.002, -0.001],
      [0.002, 0.005],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);

    const withHole = result!.pieces.find((p) => p.holes.length === 1);
    const withoutHole = result!.pieces.find((p) => p.holes.length === 0);
    expect(withHole).toBeDefined();
    expect(withoutHole).toBeDefined();
    expect(withHole!.holes[0]!.originalInnerIndex).toBe(0);

    const expectedNet = areaOfCoords(outer) - areaOfCoords(pond);
    const actualNet = withHole!.netArea + withoutHole!.netArea;
    expect(Math.abs(actualNet - expectedNet) / expectedNet).toBeLessThan(1e-6);
  });

  test('handles a huge inner hole that covers the polygon ear centroid', () => {
    const outer: Vec2[] = [
      [0, 0],
      [0.01, 0],
      [0.01, 0.01],
      [0, 0.01],
    ];
    // Huge hole leaving a thin frame on the left half
    const hugeHole: Vec2[] = [
      [0.0005, 0.0005],
      [0.0045, 0.0005],
      [0.0045, 0.0095],
      [0.0005, 0.0095],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w_out', outer, 'o')],
      innerRings: [makeClosedRing('w_hole', hugeHole, 'i')],
    };

    const result = sliceArea(input, [
      [0.006, -0.001],
      [0.006, 0.011],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);
    const withHole = result!.pieces.find((p) => p.holes.length === 1);
    expect(withHole).toBeDefined();
    expect(withHole!.holes[0]!.originalInnerIndex).toBe(0);
  });

  test('slices straight through an inner hole, producing 2 simple hole-free pieces wrapping around it', () => {
    const outer: Vec2[] = [
      [0, 0],
      [0.006, 0],
      [0.006, 0.006],
      [0, 0.006],
    ];
    const hole: Vec2[] = [
      [0.002, 0.002],
      [0.004, 0.002],
      [0.004, 0.004],
      [0.002, 0.004],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w_out', outer, 'o')],
      innerRings: [makeClosedRing('w_hole', hole, 'i')],
    };

    // Horizontal cut at y = 0.003 straight through the center hole
    const result = sliceArea(input, [
      [-0.001, 0.003],
      [0.007, 0.003],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);
    expect(result!.pieces[0]!.holes.length).toBe(0);
    expect(result!.pieces[1]!.holes.length).toBe(0);

    // Total area still excludes the hole!
    const expectedNet = areaOfCoords(outer) - areaOfCoords(hole);
    const actualNet = result!.pieces[0]!.netArea + result!.pieces[1]!.netArea;
    expect(Math.abs(actualNet - expectedNet) / expectedNet).toBeLessThan(1e-6);

    // Boundary splits should include both outer edges AND both hole edges (4 split segments)
    expect(result!.boundarySplits.length).toBe(4);
    // Active cut segments inside the area are the 2 segments on left & right of the hole (not inside hole)
    expect(result!.cutSegments.length).toBe(2);
  });

  test('splits a multipolygon with 2 disjoint outer rings, marking untouched outer ring', () => {
    const outer1: Vec2[] = [
      [0, 0],
      [0.002, 0],
      [0.002, 0.002],
      [0, 0.002],
    ];
    const outer2: Vec2[] = [
      [0.005, 0],
      [0.007, 0],
      [0.007, 0.002],
      [0.005, 0.002],
    ];
    const input: SliceAreaInput = {
      outerRings: [
        makeClosedRing('w_out1', outer1, 'a'),
        makeClosedRing('w_out2', outer2, 'b'),
      ],
      innerRings: [],
    };

    // Slice only outer1 vertically
    const result = sliceArea(input, [
      [0.001, -0.001],
      [0.001, 0.003],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(3);

    const untouched = result!.pieces.filter((p) => p.untouchedOuterIndex !== null);
    expect(untouched.length).toBe(1);
    expect(untouched[0]!.untouchedOuterIndex).toBe(1);
  });

  test('supports closed-loop cut inside an area (cutting out an interior patch)', () => {
    const outer: Vec2[] = [
      [0, 0],
      [0.006, 0],
      [0.006, 0.006],
      [0, 0.006],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', outer)],
      innerRings: [],
    };

    const result = sliceArea(input, [
      [0.002, 0.002],
      [0.004, 0.002],
      [0.004, 0.004],
      [0.002, 0.004],
      [0.002, 0.002],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);

    // Larger piece (outer frame) has 1 hole linking to smaller piece (index 1)
    expect(result!.pieces[0]!.holes.length).toBe(1);
    expect(result!.pieces[0]!.holes[0]!.originalInnerIndex).toBeNull();
    expect(result!.pieces[0]!.holes[0]!.matchingPieceIndex).toBe(1);
    expect(result!.pieces[1]!.holes.length).toBe(0);

    const totalOrig = areaOfCoords(outer);
    const totalAfter = result!.pieces[0]!.netArea + result!.pieces[1]!.netArea;
    expect(Math.abs(totalAfter - totalOrig) / totalOrig).toBeLessThan(1e-6);
  });

  test('works accurately at high latitudes (Oslo ~60 deg N)', () => {
    const rect: Vec2[] = [
      [10.74, 59.91],
      [10.76, 59.91],
      [10.76, 59.92],
      [10.74, 59.92],
    ];
    const input: SliceAreaInput = {
      outerRings: [makeClosedRing('w1', rect)],
      innerRings: [],
    };

    const result = sliceArea(input, [
      [10.75, 59.905],
      [10.75, 59.925],
    ]);

    expect(result).not.toBeNull();
    expect(result!.pieces.length).toBe(2);
    expect(Math.abs(result!.pieces[0]!.netArea - result!.pieces[1]!.netArea) / result!.pieces[0]!.netArea).toBeLessThan(1e-4);
  });
});
