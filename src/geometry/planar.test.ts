import { describe, expect, test } from 'bun:test';
import { buildPlanarGraph, type InputWay } from './planar';

function makeWay(id: string, coords: Array<[string, number, number]>, isClosed = false): InputWay {
  return {
    id,
    isClosed,
    nodes: coords.map(([nid, lon, lat]) => ({ id: nid, loc: [lon, lat] })),
  };
}

describe('buildPlanarGraph', () => {
  test('builds a clean graph from 4 connected ways', () => {
    const ways: InputWay[] = [
      makeWay('w1', [
        ['n1', 0, 0],
        ['n2', 0.001, 0],
      ]),
      makeWay('w2', [
        ['n2', 0.001, 0],
        ['n3', 0.001, 0.001],
      ]),
      makeWay('w3', [
        ['n3', 0.001, 0.001],
        ['n4', 0, 0.001],
      ]),
      makeWay('w4', [
        ['n4', 0, 0.001],
        ['n1', 0, 0],
      ]),
    ];

    const g = buildPlanarGraph(ways);
    expect(g.vertices.length).toBe(4);
    expect(g.edges.length).toBe(4);
  });

  test('splits crossing segments without a shared OSM node', () => {
    const ways: InputWay[] = [
      makeWay('w1', [
        ['n1', 0, 0.0005],
        ['n2', 0.001, 0.0005],
      ]),
      makeWay('w2', [
        ['n3', 0.0005, 0],
        ['n4', 0.0005, 0.001],
      ]),
    ];

    const g = buildPlanarGraph(ways);
    expect(g.vertices.length).toBe(5);
    expect(g.edges.length).toBe(4);

    const synthetic = g.vertices.filter((v) => v.osmNodeIds.length === 0);
    expect(synthetic.length).toBe(1);
    expect(synthetic[0]!.lonLat[0]).toBeCloseTo(0.0005, 6);
    expect(synthetic[0]!.lonLat[1]).toBeCloseTo(0.0005, 6);
  });

  test('handles T-junction where a node lies on another segment', () => {
    const ways: InputWay[] = [
      makeWay('w1', [
        ['n1', 0, 0],
        ['n2', 0.002, 0],
      ]),
      makeWay('w2', [
        ['n3', 0.001, 0],
        ['n4', 0.001, 0.001],
      ]),
    ];

    const g = buildPlanarGraph(ways);
    expect(g.vertices.length).toBe(4);
    expect(g.edges.length).toBe(3);

    const junction = g.vertices.find((v) => v.osmNodeIds.includes('n3'));
    expect(junction).toBeDefined();
    // Junction should have degree 3 (split w1 into 2 edges + w2)
    const deg = g.edges.filter((e) => e.u === junction!.id || e.v === junction!.id).length;
    expect(deg).toBe(3);
  });

  test('handles collinear overlapping segments and deduplicates edges', () => {
    const ways: InputWay[] = [
      makeWay('w1', [
        ['n1', 0, 0],
        ['n2', 0.002, 0],
      ]),
      makeWay('w2', [
        ['n3', 0.001, 0],
        ['n4', 0.003, 0],
      ]),
    ];

    const g = buildPlanarGraph(ways);
    expect(g.vertices.length).toBe(4);
    expect(g.edges.length).toBe(3);

    // Middle shared edge between n3 (0.001) and n2 (0.002) should reference both w1 and w2
    const sharedEdges = g.edges.filter((e) => e.wayIds.has('w1') && e.wayIds.has('w2'));
    expect(sharedEdges.length).toBe(1);
  });

  test('merges coincident unshared OSM nodes within snap epsilon', () => {
    const ways: InputWay[] = [
      makeWay('w1', [
        ['n1', 0, 0],
        ['n2', 0.001, 0],
      ]),
      makeWay('w2', [
        ['n2_dup', 0.001, 0],
        ['n3', 0.001, 0.001],
      ]),
    ];

    const g = buildPlanarGraph(ways);
    expect(g.vertices.length).toBe(3);
    const merged = g.vertices.find((v) => v.osmNodeIds.includes('n2') && v.osmNodeIds.includes('n2_dup'));
    expect(merged).toBeDefined();
  });
});
