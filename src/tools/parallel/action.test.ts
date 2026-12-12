import { describe, expect, test } from 'bun:test';
import { projectMercator, unprojectMercator } from '../../geometry/mercator';
import { haversineMeters, offsetWay } from '../../geometry/parallel-way';
import type { Vec2 } from '../../geometry/vec';
import type {
  EntityId,
  IdAction,
  IdEntity,
  IdGraph,
  IdNode,
  IdProjection,
  IdRelation,
  IdWay,
  NodeId,
  Tags,
} from '../../types/id';
import { createParallelActions } from './action';
import {
  chainParallelWays,
  describeWay,
  extractParallelWay,
  extractVisibleParallelWays,
  findWaysAtScreenPoint,
} from './input';

let idSeq = 1;

class MockNode implements IdNode {
  readonly type = 'node' as const;
  readonly id: NodeId;
  readonly loc: Vec2;
  readonly tags: Tags;
  constructor(props?: { id?: NodeId; loc?: Vec2; tags?: Tags }) {
    this.id = props?.id ?? `n-${idSeq++}`;
    this.loc = props?.loc ?? [0, 0];
    this.tags = props?.tags ?? {};
  }
  geometry() {
    return 'vertex' as const;
  }
  isDegenerate() {
    return false;
  }
  move(loc: Vec2) {
    return new MockNode({ id: this.id, loc, tags: this.tags });
  }
  update(attrs: Partial<{ loc: Vec2; tags: Tags }>) {
    return new MockNode({
      id: this.id,
      loc: attrs.loc ?? this.loc,
      tags: attrs.tags ?? this.tags,
    });
  }
}

class MockWay implements IdWay {
  readonly type = 'way' as const;
  readonly id: string;
  readonly nodes: NodeId[];
  readonly tags: Tags;
  constructor(props?: { id?: string; nodes?: NodeId[]; tags?: Tags }) {
    this.id = props?.id ?? `w-${idSeq++}`;
    this.nodes = props?.nodes ?? [];
    this.tags = props?.tags ?? {};
  }
  isClosed() {
    return this.nodes.length >= 2 && this.nodes[0] === this.nodes[this.nodes.length - 1];
  }
  isArea() {
    return (
      this.isClosed() &&
      (this.tags.area === 'yes' || Boolean(this.tags.landuse) || Boolean(this.tags.building))
    );
  }
  first() {
    return this.nodes[0];
  }
  last() {
    return this.nodes[this.nodes.length - 1];
  }
  close() {
    return this;
  }
  addNode(id: NodeId) {
    return new MockWay({ id: this.id, nodes: [...this.nodes, id], tags: this.tags });
  }
  update(attrs: Partial<{ nodes: NodeId[]; tags: Tags }>) {
    return new MockWay({
      id: this.id,
      nodes: attrs.nodes ?? this.nodes,
      tags: attrs.tags ?? this.tags,
    });
  }
  geometry() {
    return this.isArea() ? ('area' as const) : ('line' as const);
  }
  isDegenerate() {
    return this.nodes.length < 2;
  }
}

class MockGraph implements IdGraph {
  entities: Record<EntityId, IdEntity | undefined> = {};
  constructor(entities: IdEntity[] = []) {
    for (const e of entities) this.entities[e.id] = e;
  }
  hasEntity(id: EntityId) {
    return this.entities[id];
  }
  entity(id: EntityId) {
    const e = this.entities[id];
    if (!e) throw new Error(`Missing entity ${id}`);
    return e;
  }
  childNodes(way: IdWay): IdNode[] {
    return way.nodes.map((nid) => this.entity(nid) as IdNode);
  }
  parentWays(entity: IdEntity): IdWay[] {
    return Object.values(this.entities).filter(
      (e): e is IdWay => e?.type === 'way' && e.nodes.includes(entity.id),
    );
  }
  parentRelations(): IdRelation[] {
    return [];
  }
  replace(entity: IdEntity): IdGraph {
    const next = new MockGraph(Object.values(this.entities).filter((e): e is IdEntity => Boolean(e)));
    next.entities[entity.id] = entity;
    return next;
  }
  remove(entity: IdEntity): IdGraph {
    const next = new MockGraph(Object.values(this.entities).filter((e): e is IdEntity => Boolean(e)));
    delete next.entities[entity.id];
    return next;
  }
}

const mockId = {
  osmNode: MockNode,
  osmWay: MockWay,
  actionAddEntity: (entity: IdEntity): IdAction => (graph: IdGraph) => graph.replace(entity),
};

function applyActions(graph: IdGraph, actions: IdAction[]): IdGraph {
  let g = graph;
  for (const act of actions) g = act(g);
  return g;
}

function localMetersToLonLat(origin: Vec2, dx: number, dy: number): Vec2 {
  const o = projectMercator(origin);
  const scale = Math.cos((origin[1] * Math.PI) / 180);
  return unprojectMercator([o[0] + dx / scale, o[1] + dy / scale]);
}

const ORIGIN: Vec2 = [13.405, 52.52]; // Berlin

/** Simple 1px = 1m projection centered at ORIGIN */
function createMockProjection(): IdProjection {
  const o = projectMercator(ORIGIN);
  const scale = Math.cos((ORIGIN[1] * Math.PI) / 180);
  const fn = ((loc: Vec2): Vec2 => {
    const m = projectMercator(loc);
    return [(m[0] - o[0]) * scale, -(m[1] - o[1]) * scale];
  }) as IdProjection;
  fn.invert = (px: Vec2): Vec2 =>
    unprojectMercator([o[0] + px[0] / scale, o[1] - px[1] / scale]);
  fn.scale = () => 1;
  fn.translate = () => [0, 0];
  return fn;
}

describe('parallel input: extraction, chaining, hit-testing & descriptions', () => {
  test('chains 3 connected open ways (including a reversed middle segment) into one continuous polyline', () => {
    const n1 = new MockNode({ id: 'n1', loc: localMetersToLonLat(ORIGIN, 0, 0) });
    const n2 = new MockNode({ id: 'n2', loc: localMetersToLonLat(ORIGIN, 20, 0) });
    const n3 = new MockNode({ id: 'n3', loc: localMetersToLonLat(ORIGIN, 40, 0) });
    const n4 = new MockNode({ id: 'n4', loc: localMetersToLonLat(ORIGIN, 40, 30) });

    const w1 = new MockWay({ id: 'w1', nodes: ['n1', 'n2'], tags: { highway: 'residential', name: 'Oak St' } });
    // Reversed orientation: n3 -> n2
    const w2 = new MockWay({ id: 'w2', nodes: ['n3', 'n2'], tags: { highway: 'residential' } });
    const w3 = new MockWay({ id: 'w3', nodes: ['n3', 'n4'], tags: { highway: 'residential' } });

    const graph = new MockGraph([n1, n2, n3, n4, w1, w2, w3]);
    const c1 = extractParallelWay(w1, graph)!;
    const c2 = extractParallelWay(w2, graph)!;
    const c3 = extractParallelWay(w3, graph)!;

    const chain = chainParallelWays([c1, c3, c2]); // passed out-of-order!
    expect(chain).not.toBeNull();
    expect(chain!.isClosed).toBe(false);
    expect(chain!.coords.length).toBe(4);
    expect(chain!.headNodeId).toBe('n1');
    expect(chain!.tailNodeId).toBe('n4');
    expect(chain!.label).toBe('Oak St (+2)');
  });

  test('rejects disconnected ways in chainParallelWays', () => {
    const n1 = new MockNode({ id: 'n1', loc: localMetersToLonLat(ORIGIN, 0, 0) });
    const n2 = new MockNode({ id: 'n2', loc: localMetersToLonLat(ORIGIN, 20, 0) });
    const n3 = new MockNode({ id: 'n3', loc: localMetersToLonLat(ORIGIN, 50, 0) });
    const n4 = new MockNode({ id: 'n4', loc: localMetersToLonLat(ORIGIN, 70, 0) });
    const w1 = new MockWay({ id: 'w1', nodes: ['n1', 'n2'], tags: { highway: 'primary' } });
    const w2 = new MockWay({ id: 'w2', nodes: ['n3', 'n4'], tags: { highway: 'primary' } });

    const graph = new MockGraph([n1, n2, n3, n4, w1, w2]);
    expect(
      chainParallelWays([extractParallelWay(w1, graph)!, extractParallelWay(w2, graph)!]),
    ).toBeNull();
  });

  test('findWaysAtScreenPoint prefers linear road over an overlapping landuse area border', () => {
    const n1 = new MockNode({ id: 'n1', loc: localMetersToLonLat(ORIGIN, 0, 0) });
    const n2 = new MockNode({ id: 'n2', loc: localMetersToLonLat(ORIGIN, 50, 0) });
    const n3 = new MockNode({ id: 'n3', loc: localMetersToLonLat(ORIGIN, 50, 40) });
    const n4 = new MockNode({ id: 'n4', loc: localMetersToLonLat(ORIGIN, 0, 40) });

    const road = new MockWay({ id: 'w-road', nodes: ['n1', 'n2'], tags: { highway: 'secondary' } });
    const park = new MockWay({
      id: 'w-park',
      nodes: ['n1', 'n2', 'n3', 'n4', 'n1'],
      tags: { landuse: 'grass' },
    });

    const graph = new MockGraph([n1, n2, n3, n4, road, park]);
    const candidates = extractVisibleParallelWays([park, road], graph);
    const proj = createMockProjection();

    // Cursor right on the shared edge at (25, 0)
    const hits = findWaysAtScreenPoint(candidates, [25, 0], proj, 10);
    expect(hits.length).toBe(2);
    expect(hits[0]!.way.wayId).toBe('w-road');
    expect(hits[1]!.way.wayId).toBe('w-park');
  });

  test('describeWay formats names, refs, and tag fallbacks cleanly', () => {
    expect(describeWay({ highway: 'residential', name: 'Elm St' }, false, false)).toBe('Elm St');
    expect(describeWay({ highway: 'motorway', ref: 'A1' }, false, false)).toBe('A1');
    expect(describeWay({ railway: 'rail' }, false, false)).toBe('railway=rail');
    expect(describeWay({ waterway: 'river' }, false, false)).toBe('waterway=river');
    expect(describeWay({}, true, true)).toBe('area');
    expect(describeWay({}, false, false)).toBe('way');
  });
});

describe('createParallelActions', () => {
  test('creates a detached parallel open way with empty tags by default (for preset picker)', () => {
    const n1 = new MockNode({ id: 'n1', loc: localMetersToLonLat(ORIGIN, 0, 0) });
    const n2 = new MockNode({ id: 'n2', loc: localMetersToLonLat(ORIGIN, 50, 0) });
    const road = new MockWay({
      id: 'w1',
      nodes: ['n1', 'n2'],
      tags: { highway: 'residential', name: 'Main St' },
    });
    const graph = new MockGraph([n1, n2, road]);
    const chain = chainParallelWays([extractParallelWay(road, graph)!])!;
    const offset = offsetWay(chain.coords, { distanceMeters: 4, isClosed: false });

    const res = createParallelActions(mockId, chain, offset, { copyTags: false });
    expect(res.createdWayId).not.toBeNull();
    expect(res.nodeCount).toBe(2);
    expect(res.hasTags).toBe(false);

    const nextGraph = applyActions(graph, res.actions);
    const createdWay = nextGraph.entity(res.createdWayId!) as IdWay;
    expect(createdWay.nodes.length).toBe(2);
    expect(createdWay.tags).toEqual({});
    // Original road is untouched and nodes are brand-new (detached)
    expect(createdWay.nodes[0]).not.toBe('n1');
    expect(createdWay.nodes[1]).not.toBe('n2');

    const newN0 = nextGraph.entity(createdWay.nodes[0]!) as IdNode;
    expect(haversineMeters(n1.loc, newN0.loc)).toBeCloseTo(4, 1);
  });

  test('copies tags when copyTags is true (dual carriageways / parallel rail)', () => {
    const n1 = new MockNode({ id: 'n1', loc: localMetersToLonLat(ORIGIN, 0, 0) });
    const n2 = new MockNode({ id: 'n2', loc: localMetersToLonLat(ORIGIN, 60, 0) });
    const rail = new MockWay({
      id: 'w-rail',
      nodes: ['n1', 'n2'],
      tags: { railway: 'rail', gauge: '1435', electrified: 'contact_line' },
    });
    const graph = new MockGraph([n1, n2, rail]);
    const chain = chainParallelWays([extractParallelWay(rail, graph)!])!;
    const offset = offsetWay(chain.coords, { distanceMeters: -4.5, isClosed: false });

    const res = createParallelActions(mockId, chain, offset, { copyTags: true });
    expect(res.hasTags).toBe(true);

    const nextGraph = applyActions(graph, res.actions);
    const createdWay = nextGraph.entity(res.createdWayId!) as IdWay;
    expect(createdWay.tags).toEqual({
      railway: 'rail',
      gauge: '1435',
      electrified: 'contact_line',
    });
  });

  test('creates a properly closed parallel way when offsetting a closed way', () => {
    const n1 = new MockNode({ id: 'n1', loc: localMetersToLonLat(ORIGIN, 0, 0) });
    const n2 = new MockNode({ id: 'n2', loc: localMetersToLonLat(ORIGIN, 20, 0) });
    const n3 = new MockNode({ id: 'n3', loc: localMetersToLonLat(ORIGIN, 20, 20) });
    const n4 = new MockNode({ id: 'n4', loc: localMetersToLonLat(ORIGIN, 0, 20) });
    const park = new MockWay({
      id: 'w-park',
      nodes: ['n1', 'n2', 'n3', 'n4', 'n1'],
      tags: { leisure: 'park' },
    });
    const graph = new MockGraph([n1, n2, n3, n4, park]);
    const chain = chainParallelWays([extractParallelWay(park, graph)!])!;
    const offset = offsetWay(chain.coords, { distanceMeters: -2, isClosed: true });

    const res = createParallelActions(mockId, chain, offset, { copyTags: false });
    const nextGraph = applyActions(graph, res.actions);
    const createdWay = nextGraph.entity(res.createdWayId!) as IdWay;

    expect(createdWay.isClosed()).toBe(true);
    expect(createdWay.nodes.length).toBe(5);
    expect(createdWay.nodes[0]).toBe(createdWay.nodes[4]);
  });

  test('returns empty actions when offset collapsed or zero', () => {
    const n1 = new MockNode({ id: 'n1', loc: localMetersToLonLat(ORIGIN, 0, 0) });
    const n2 = new MockNode({ id: 'n2', loc: localMetersToLonLat(ORIGIN, 10, 0) });
    const n3 = new MockNode({ id: 'n3', loc: localMetersToLonLat(ORIGIN, 10, 10) });
    const n4 = new MockNode({ id: 'n4', loc: localMetersToLonLat(ORIGIN, 0, 10) });
    const box = new MockWay({
      id: 'w-box',
      nodes: ['n1', 'n2', 'n3', 'n4', 'n1'],
      tags: { building: 'yes' },
    });
    const graph = new MockGraph([n1, n2, n3, n4, box]);
    const chain = chainParallelWays([extractParallelWay(box, graph)!])!;
    const collapsed = offsetWay(chain.coords, { distanceMeters: 8, isClosed: true });

    const res = createParallelActions(mockId, chain, collapsed, { copyTags: true });
    expect(res.actions.length).toBe(0);
    expect(res.createdWayId).toBeNull();
  });
});
