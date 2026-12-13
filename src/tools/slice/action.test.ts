import { describe, expect, test } from 'bun:test';
import { sliceArea } from '../../geometry/slice-area';
import type { Vec2 } from '../../geometry/vec';
import type {
  EntityId,
  IdAction,
  IdEntity,
  IdGraph,
  IdNode,
  IdRelation,
  IdRelationMember,
  IdWay,
  NodeId,
  Tags,
} from '../../types/id';
import { createSliceActions } from './action';
import { assembleMultipolygonRings, describeTarget, extractSliceTarget, extractVisibleSliceTargets } from './input';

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
    return this.isClosed();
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
    return this.isClosed() ? ('area' as const) : ('line' as const);
  }
  isDegenerate() {
    return this.nodes.length < 2;
  }
}

class MockRelation implements IdRelation {
  readonly type = 'relation' as const;
  readonly id: string;
  readonly members: IdRelationMember[];
  readonly tags: Tags;
  constructor(props?: { id?: string; members?: IdRelationMember[]; tags?: Tags }) {
    this.id = props?.id ?? `r-${idSeq++}`;
    this.members = props?.members ?? [];
    this.tags = props?.tags ?? {};
  }
  isMultipolygon() {
    return this.tags.type === 'multipolygon';
  }
  isComplete(graph: IdGraph) {
    return this.members.every((m) => graph.hasEntity(m.id));
  }
  update(attrs: Partial<{ members: IdRelationMember[]; tags: Tags }>) {
    return new MockRelation({
      id: this.id,
      members: attrs.members ?? this.members,
      tags: attrs.tags ?? this.tags,
    });
  }
  geometry() {
    return this.isMultipolygon() ? ('area' as const) : ('relation' as const);
  }
  isDegenerate() {
    return this.members.length === 0;
  }
}

class MockGraph implements IdGraph {
  entities: Record<EntityId, IdEntity | undefined>;
  constructor(entities: Record<EntityId, IdEntity | undefined> = {}) {
    this.entities = { ...entities };
  }
  hasEntity(id: EntityId) {
    return this.entities[id];
  }
  entity(id: EntityId) {
    const e = this.entities[id];
    if (!e) throw new Error(`Missing entity ${id}`);
    return e;
  }
  childNodes(way: IdWay) {
    return way.nodes.map((id) => this.entity(id) as IdNode);
  }
  parentWays(entity: IdEntity) {
    if (entity.type !== 'node') return [];
    const out: IdWay[] = [];
    for (const e of Object.values(this.entities)) {
      if (e && e.type === 'way' && e.nodes.includes(entity.id)) {
        out.push(e);
      }
    }
    return out;
  }
  parentRelations(entity: IdEntity) {
    const out: IdRelation[] = [];
    for (const e of Object.values(this.entities)) {
      if (e && e.type === 'relation' && e.members.some((m) => m.id === entity.id && m.type === entity.type)) {
        out.push(e);
      }
    }
    return out;
  }
  replace(entity: IdEntity) {
    return new MockGraph({ ...this.entities, [entity.id]: entity });
  }
  remove(entity: IdEntity) {
    const next = { ...this.entities };
    delete next[entity.id];
    return new MockGraph(next);
  }
}

const mockID = {
  osmNode: MockNode,
  osmWay: MockWay,
  osmRelation: MockRelation,
  actionAddEntity(entity: IdEntity): IdAction {
    return (g) => g.replace(entity);
  },
};

function runActions(graph: IdGraph, actions: IdAction[]): IdGraph {
  return actions.reduce((g, act) => act(g), graph);
}

function addClosedWay(
  graph: IdGraph,
  wayId: string,
  coords: Array<{ id: string; loc: Vec2 }>,
  tags: Tags = {},
): IdGraph {
  let g = graph;
  for (const c of coords) {
    if (!g.hasEntity(c.id)) {
      g = g.replace(new MockNode({ id: c.id, loc: c.loc }));
    }
  }
  const nodeIds = [...coords.map((c) => c.id), coords[0]!.id];
  return g.replace(new MockWay({ id: wayId, nodes: nodeIds, tags }));
}

function assertGraphIntegrity(graph: IdGraph): void {
  for (const ent of Object.values(graph.entities)) {
    if (!ent) continue;
    if (ent.type === 'way') {
      for (const nid of ent.nodes) {
        expect(graph.hasEntity(nid)).toBeDefined();
      }
    } else if (ent.type === 'relation') {
      for (const m of ent.members) {
        expect(graph.hasEntity(m.id)).toBeDefined();
      }
    }
  }
}

describe('extractSliceTarget & assembleMultipolygonRings', () => {
  test('assembles a multipolygon ring from 3 out-of-order open ways (with one reversed)', () => {
    const rings = assembleMultipolygonRings([
      {
        id: 'w1',
        isClosed: false,
        nodes: [
          { id: 'n1', loc: [0, 0] },
          { id: 'n2', loc: [0.002, 0] },
        ],
      },
      {
        id: 'w3',
        isClosed: false,
        nodes: [
          { id: 'n1', loc: [0, 0] },
          { id: 'n4', loc: [0, 0.002] },
          { id: 'n3', loc: [0.002, 0.002] },
        ],
      },
      {
        id: 'w2',
        isClosed: false,
        nodes: [
          { id: 'n2', loc: [0.002, 0] },
          { id: 'n3', loc: [0.002, 0.002] },
        ],
      },
    ]);

    expect(rings).not.toBeNull();
    expect(rings!.length).toBe(1);
    const ids = rings![0]!.nodes.map((n) => n.id);
    const start = ids.indexOf('n1');
    const rotated = [...ids.slice(start), ...ids.slice(0, start)];
    expect(rotated).toEqual(['n1', 'n2', 'n3', 'n4']);
    expect(rings![0]!.sourceWayIds.length).toBe(3);
  });

  test('returns null for an incomplete multipolygon with a missing member way', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_out', [
      { id: 'n1', loc: [0, 0] },
      { id: 'n2', loc: [0.002, 0] },
      { id: 'n3', loc: [0.002, 0.002] },
      { id: 'n4', loc: [0, 0.002] },
    ]);
    g = g.replace(
      new MockRelation({
        id: 'r_incomplete',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_out', role: 'outer' },
          { type: 'way', id: 'w_unloaded_hole', role: 'inner' },
        ],
      }),
    );

    expect(extractSliceTarget(g.entity('r_incomplete'), g)).toBeNull();
  });

  test('extractVisibleSliceTargets skips untagged multipolygon shell ways and sorts smallest-first', () => {
    let g: IdGraph = new MockGraph();
    // Large multipolygon forest
    g = addClosedWay(g, 'w_forest_shell', [
      { id: 'f1', loc: [0, 0] },
      { id: 'f2', loc: [0.01, 0] },
      { id: 'f3', loc: [0.01, 0.01] },
      { id: 'f4', loc: [0, 0.01] },
    ]);
    g = g.replace(
      new MockRelation({
        id: 'r_forest',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [{ type: 'way', id: 'w_forest_shell', role: 'outer' }],
      }),
    );
    // Small meadow inside
    g = addClosedWay(
      g,
      'w_meadow',
      [
        { id: 'm1', loc: [0.002, 0.002] },
        { id: 'm2', loc: [0.004, 0.002] },
        { id: 'm3', loc: [0.004, 0.004] },
        { id: 'm4', loc: [0.002, 0.004] },
      ],
      { landuse: 'meadow' },
    );

    const targets = extractVisibleSliceTargets(Object.values(g.entities) as IdEntity[], g);
    expect(targets.map((t) => t.entityId)).toEqual(['w_meadow', 'r_forest']);
    expect(describeTarget(targets[0]!)).toBe('landuse=meadow');
    expect(describeTarget(targets[1]!)).toBe('natural=wood');
  });
});

describe('createSliceActions', () => {
  test('slices a simple closed area way, preserving original ID/tags and sharing cut nodes', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(
      g,
      'w_farm',
      [
        { id: 'n1', loc: [0, 0] },
        { id: 'n2', loc: [0.004, 0] },
        { id: 'n3', loc: [0.004, 0.002] },
        { id: 'n4', loc: [0, 0.002] },
      ],
      { landuse: 'farmland', name: 'North Field' },
    );

    const target = extractSliceTarget(g.entity('w_farm'), g)!;
    const sliced = sliceArea(target, [
      [0.001, -0.001],
      [0.001, 0.003],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    expect(res.resultEntityIds.length).toBe(2);
    expect(res.resultEntityIds[0]).toBe('w_farm'); // largest piece keeps original ID
    expect(res.createdNodeCount).toBe(2);
    expect(res.updatedNeighborWayCount).toBe(0);

    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    const w1 = next.entity(res.resultEntityIds[0]!) as IdWay;
    const w2 = next.entity(res.resultEntityIds[1]!) as IdWay;
    expect(w1.isClosed()).toBe(true);
    expect(w2.isClosed()).toBe(true);
    expect(w1.tags).toEqual({ landuse: 'farmland', name: 'North Field' });
    expect(w2.tags).toEqual({ landuse: 'farmland', name: 'North Field' });

    // Exactly 2 shared new nodes between w1 and w2
    const set1 = new Set(w1.nodes);
    const shared = w2.nodes.filter((id) => set1.has(id) && !['n1', 'n2', 'n3', 'n4'].includes(id));
    expect(new Set(shared).size).toBe(2);
  });

  test('inserts boundary split nodes into adjacent ways sharing the split edge', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(
      g,
      'w_left',
      [
        { id: 'n1', loc: [0, 0] },
        { id: 'n2', loc: [0.002, 0] },
        { id: 'n3', loc: [0.002, 0.002] },
        { id: 'n4', loc: [0, 0.002] },
      ],
      { landuse: 'farmland' },
    );
    // Adjacent area sharing edge n2-n3 (in reverse direction n3 -> n2)
    g = addClosedWay(
      g,
      'w_right',
      [
        { id: 'n3', loc: [0.002, 0.002] },
        { id: 'n2', loc: [0.002, 0] },
        { id: 'n5', loc: [0.004, 0] },
        { id: 'n6', loc: [0.004, 0.002] },
      ],
      { natural: 'wood' },
    );

    const target = extractSliceTarget(g.entity('w_left'), g)!;
    // Horizontal cut at y = 0.001 splits shared edge n2-n3
    const sliced = sliceArea(target, [
      [-0.001, 0.001],
      [0.003, 0.001],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    expect(res.updatedNeighborWayCount).toBe(1);

    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    const wRight = next.entity('w_right') as IdWay;
    expect(wRight.isClosed()).toBe(true);
    // Original 5 nodes (4 unique + close) + 1 inserted split node = 6
    expect(wRight.nodes.length).toBe(6);
    // Split node inserted right between n3 and n2
    expect(wRight.nodes[0]).toBe('n3');
    expect(wRight.nodes[2]).toBe('n2');
    const insertedId = wRight.nodes[1]!;

    // Both sliced halves of w_left also contain that exact split node
    const half1 = next.entity(res.resultEntityIds[0]!) as IdWay;
    const half2 = next.entity(res.resultEntityIds[1]!) as IdWay;
    expect(half1.nodes).toContain(insertedId);
    expect(half2.nodes).toContain(insertedId);
  });

  test('does not offer an old-style multipolygon outer way as a slice target', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(
      g,
      'w_outer',
      [
        { id: 'o1', loc: [0, 0] },
        { id: 'o2', loc: [0.01, 0] },
        { id: 'o3', loc: [0.01, 0.01] },
        { id: 'o4', loc: [0, 0.01] },
      ],
      { landuse: 'forest' },
    );
    g = addClosedWay(g, 'w_hole', [
      { id: 'h1', loc: [0.004, 0.004] },
      { id: 'h2', loc: [0.006, 0.004] },
      { id: 'h3', loc: [0.006, 0.006] },
      { id: 'h4', loc: [0.004, 0.006] },
    ]);
    g = g.replace(
      new MockRelation({
        id: 'r_legacy',
        tags: { type: 'multipolygon' },
        members: [
          { type: 'way', id: 'w_outer', role: 'outer' },
          { type: 'way', id: 'w_hole', role: 'inner' },
        ],
      }),
    );

    expect(extractSliceTarget(g.entity('w_outer'), g)).toBeNull();
    expect(extractSliceTarget(g.entity('r_legacy'), g)!.areaTags).toEqual({ landuse: 'forest' });
  });

  test('protects a parent multipolygon when slicing one of its tagged inner ways', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_outer', [
      { id: 'o1', loc: [0, 0] },
      { id: 'o2', loc: [0.01, 0] },
      { id: 'o3', loc: [0.01, 0.01] },
      { id: 'o4', loc: [0, 0.01] },
    ]);
    g = addClosedWay(
      g,
      'w_island',
      [
        { id: 'i1', loc: [0.002, 0.002] },
        { id: 'i2', loc: [0.006, 0.002] },
        { id: 'i3', loc: [0.006, 0.006] },
        { id: 'i4', loc: [0.002, 0.006] },
      ],
      { natural: 'wood' },
    );
    g = g.replace(
      new MockRelation({
        id: 'r_parent',
        tags: { type: 'multipolygon', landuse: 'farmland' },
        members: [
          { type: 'way', id: 'w_outer', role: 'outer' },
          { type: 'way', id: 'w_island', role: 'inner' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('w_island'), g)!;
    const sliced = sliceArea(target, [
      [0.004, 0.001],
      [0.004, 0.007],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    // Parent multipolygon now references a dedicated untagged perimeter way with the 2 split nodes
    const parentRel = next.entity('r_parent') as IdRelation;
    const innerMember = parentRel.members.find((m) => m.role === 'inner')!;
    expect(innerMember.id).not.toBe('w_island');
    const perimeterWay = next.entity(innerMember.id) as IdWay;
    expect(perimeterWay.tags).toEqual({});
    expect(perimeterWay.isClosed()).toBe(true);
    expect(perimeterWay.nodes.length).toBe(7); // 4 original + 2 split nodes + close
  });

  test('slices a multipolygon with 1 hole: hole-containing half keeps relation, hole-free half becomes simple way', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_out', [
      { id: 'o1', loc: [0, 0] },
      { id: 'o2', loc: [0.006, 0] },
      { id: 'o3', loc: [0.006, 0.004] },
      { id: 'o4', loc: [0, 0.004] },
    ]);
    g = addClosedWay(
      g,
      'w_pond',
      [
        { id: 'p1', loc: [0.004, 0.001] },
        { id: 'p2', loc: [0.005, 0.001] },
        { id: 'p3', loc: [0.005, 0.003] },
        { id: 'p4', loc: [0.004, 0.003] },
      ],
      { natural: 'water' },
    );
    g = g.replace(
      new MockRelation({
        id: 'r_wood',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_out', role: 'outer' },
          { type: 'way', id: 'w_pond', role: 'inner' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('r_wood'), g)!;
    const sliced = sliceArea(target, [
      [0.002, -0.001],
      [0.002, 0.005],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    expect(res.resultEntityIds.length).toBe(2);
    expect(res.resultEntityIds).toContain('r_wood');

    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    // Original relation is preserved for the half with the pond
    const rel = next.entity('r_wood') as IdRelation;
    expect(rel.tags).toEqual({ type: 'multipolygon', natural: 'wood' });
    expect(rel.members.find((m) => m.role === 'inner')!.id).toBe('w_pond');

    // Other half is a simple closed way with natural=wood (no type=multipolygon)
    const simpleId = res.resultEntityIds.find((id) => id !== 'r_wood')!;
    const simpleWay = next.entity(simpleId) as IdWay;
    expect(simpleWay.type).toBe('way');
    expect(simpleWay.isClosed()).toBe(true);
    expect(simpleWay.tags).toEqual({ natural: 'wood' });

    // Pond is completely untouched
    const pond = next.entity('w_pond') as IdWay;
    expect(pond.nodes.length).toBe(5);
    expect(pond.tags).toEqual({ natural: 'water' });
  });

  test('slices straight through a tagged pond hole: converts both halves to simple ways, deletes relation, keeps pond intact with split nodes', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_out', [
      { id: 'o1', loc: [0, 0] },
      { id: 'o2', loc: [0.006, 0] },
      { id: 'o3', loc: [0.006, 0.006] },
      { id: 'o4', loc: [0, 0.006] },
    ]);
    g = addClosedWay(
      g,
      'w_pond',
      [
        { id: 'p1', loc: [0.002, 0.002] },
        { id: 'p2', loc: [0.004, 0.002] },
        { id: 'p3', loc: [0.004, 0.004] },
        { id: 'p4', loc: [0.002, 0.004] },
      ],
      { natural: 'water' },
    );
    g = g.replace(
      new MockRelation({
        id: 'r_wood',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_out', role: 'outer' },
          { type: 'way', id: 'w_pond', role: 'inner' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('r_wood'), g)!;
    const sliced = sliceArea(target, [
      [-0.001, 0.003],
      [0.007, 0.003],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    // Relation removed since neither half has any holes left
    expect(next.hasEntity('r_wood')).toBeUndefined();

    // Both resulting halves are simple closed ways tagged natural=wood (one reused w_out)
    expect(res.resultEntityIds.length).toBe(2);
    expect(res.resultEntityIds).toContain('w_out');
    for (const id of res.resultEntityIds) {
      const w = next.entity(id) as IdWay;
      expect(w.type).toBe('way');
      expect(w.isClosed()).toBe(true);
      expect(w.tags).toEqual({ natural: 'wood' });
    }

    // Tagged pond is preserved and has the 2 intersection split nodes inserted
    const pond = next.entity('w_pond') as IdWay;
    expect(pond.tags).toEqual({ natural: 'water' });
    expect(pond.isClosed()).toBe(true);
    expect(pond.nodes.length).toBe(7); // 4 original + 2 split + close
  });

  test('slices straight through an untagged clearing hole: removes orphaned untagged clearing way', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_out', [
      { id: 'o1', loc: [0, 0] },
      { id: 'o2', loc: [0.006, 0] },
      { id: 'o3', loc: [0.006, 0.006] },
      { id: 'o4', loc: [0, 0.006] },
    ]);
    g = addClosedWay(g, 'w_clearing', [
      { id: 'c1', loc: [0.002, 0.002] },
      { id: 'c2', loc: [0.004, 0.002] },
      { id: 'c3', loc: [0.004, 0.004] },
      { id: 'c4', loc: [0.002, 0.004] },
    ]);
    g = g.replace(
      new MockRelation({
        id: 'r_wood',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_out', role: 'outer' },
          { type: 'way', id: 'w_clearing', role: 'inner' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('r_wood'), g)!;
    const sliced = sliceArea(target, [
      [-0.001, 0.003],
      [0.007, 0.003],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    expect(next.hasEntity('r_wood')).toBeUndefined();
    expect(next.hasEntity('w_clearing')).toBeUndefined();
    expect(res.resultEntityIds.length).toBe(2);
  });

  test('slices multipolygon with 2 holes between them -> updates original relation + creates 2nd multipolygon', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_out', [
      { id: 'o1', loc: [0, 0] },
      { id: 'o2', loc: [0.008, 0] },
      { id: 'o3', loc: [0.008, 0.004] },
      { id: 'o4', loc: [0, 0.004] },
    ]);
    g = addClosedWay(
      g,
      'w_h1',
      [
        { id: 'a1', loc: [0.001, 0.001] },
        { id: 'a2', loc: [0.002, 0.001] },
        { id: 'a3', loc: [0.002, 0.003] },
        { id: 'a4', loc: [0.001, 0.003] },
      ],
      { building: 'yes' },
    );
    g = addClosedWay(
      g,
      'w_h2',
      [
        { id: 'b1', loc: [0.006, 0.001] },
        { id: 'b2', loc: [0.007, 0.001] },
        { id: 'b3', loc: [0.007, 0.003] },
        { id: 'b4', loc: [0.006, 0.003] },
      ],
      { building: 'yes' },
    );
    g = g.replace(
      new MockRelation({
        id: 'r_park',
        tags: { type: 'multipolygon', leisure: 'park' },
        members: [
          { type: 'way', id: 'w_out', role: 'outer' },
          { type: 'way', id: 'w_h1', role: 'inner' },
          { type: 'way', id: 'w_h2', role: 'inner' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('r_park'), g)!;
    const sliced = sliceArea(target, [
      [0.004, -0.001],
      [0.004, 0.005],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    expect(res.resultEntityIds.length).toBe(2);
    expect(res.resultEntityIds).toContain('r_park');

    const r1 = next.entity(res.resultEntityIds[0]!) as IdRelation;
    const r2 = next.entity(res.resultEntityIds[1]!) as IdRelation;
    expect(r1.type).toBe('relation');
    expect(r2.type).toBe('relation');
    expect(r1.tags).toEqual({ type: 'multipolygon', leisure: 'park' });
    expect(r2.tags).toEqual({ type: 'multipolygon', leisure: 'park' });

    const inners = [
      r1.members.find((m) => m.role === 'inner')!.id,
      r2.members.find((m) => m.role === 'inner')!.id,
    ].sort();
    expect(inners).toEqual(['w_h1', 'w_h2']);
  });

  test('preserves tagged highway outer border way when slicing a multi-way multipolygon', () => {
    let g: IdGraph = new MockGraph();
    for (const [id, loc] of [
      ['n1', [0, 0]],
      ['n2', [0.004, 0]],
      ['n3', [0.004, 0.002]],
      ['n4', [0, 0.002]],
    ] as Array<[string, Vec2]>) {
      g = g.replace(new MockNode({ id, loc }));
    }
    // Top border is a tagged highway=track; remaining 3 sides are an untagged open way
    g = g.replace(new MockWay({ id: 'w_road', nodes: ['n4', 'n3'], tags: { highway: 'track' } }));
    g = g.replace(new MockWay({ id: 'w_border', nodes: ['n3', 'n2', 'n1', 'n4'], tags: {} }));
    g = g.replace(
      new MockRelation({
        id: 'r_wood',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_road', role: 'outer' },
          { type: 'way', id: 'w_border', role: 'outer' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('r_wood'), g)!;
    const sliced = sliceArea(target, [
      [0.002, -0.001],
      [0.002, 0.003],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    // The highway=track is NEVER deleted and receives the split node in the middle
    const road = next.entity('w_road') as IdWay;
    expect(road.tags).toEqual({ highway: 'track' });
    expect(road.nodes.length).toBe(3);
    expect(road.nodes[0]).toBe('n4');
    expect(road.nodes[2]).toBe('n3');

    // Both wood halves are clean closed ways sharing the road's split node
    expect(res.resultEntityIds.length).toBe(2);
    for (const id of res.resultEntityIds) {
      const w = next.entity(id) as IdWay;
      expect(w.tags).toEqual({ natural: 'wood' });
      expect(w.nodes).toContain(road.nodes[1]!);
    }
  });

  test('closed-loop cut inside a simple area converts outer into multipolygon reusing inner patch way', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(
      g,
      'w_wood',
      [
        { id: 'n1', loc: [0, 0] },
        { id: 'n2', loc: [0.006, 0] },
        { id: 'n3', loc: [0.006, 0.006] },
        { id: 'n4', loc: [0, 0.006] },
      ],
      { natural: 'wood' },
    );

    const target = extractSliceTarget(g.entity('w_wood'), g)!;
    const sliced = sliceArea(target, [
      [0.002, 0.002],
      [0.004, 0.002],
      [0.004, 0.004],
      [0.002, 0.004],
      [0.002, 0.002],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    expect(res.resultEntityIds.length).toBe(2);
    const outerRel = next.entity(res.resultEntityIds[0]!) as IdRelation;
    const innerPatch = next.entity(res.resultEntityIds[1]!) as IdWay;

    expect(outerRel.type).toBe('relation');
    expect(outerRel.tags).toEqual({ natural: 'wood', type: 'multipolygon' });
    expect(innerPatch.type).toBe('way');
    expect(innerPatch.tags).toEqual({ natural: 'wood' });

    // Outer relation reuses w_wood (now untagged) as outer and innerPatch directly as inner!
    expect(outerRel.members.find((m) => m.role === 'outer')!.id).toBe('w_wood');
    expect(outerRel.members.find((m) => m.role === 'inner')!.id).toBe(innerPatch.id);
    expect((next.entity('w_wood') as IdWay).tags).toEqual({});
  });

  test('closed-loop cut around a multipolygon hole splits off the patch as its own multipolygon', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_out', [
      { id: 'o1', loc: [0, 0] },
      { id: 'o2', loc: [0.01, 0] },
      { id: 'o3', loc: [0.01, 0.01] },
      { id: 'o4', loc: [0, 0.01] },
    ]);
    g = addClosedWay(g, 'w_hole', [
      { id: 'h1', loc: [0.004, 0.004] },
      { id: 'h2', loc: [0.006, 0.004] },
      { id: 'h3', loc: [0.006, 0.006] },
      { id: 'h4', loc: [0.004, 0.006] },
    ]);
    g = g.replace(
      new MockRelation({
        id: 'r_wood',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_out', role: 'outer' },
          { type: 'way', id: 'w_hole', role: 'inner' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('r_wood'), g)!;
    const sliced = sliceArea(target, [
      [0.002, 0.002],
      [0.008, 0.002],
      [0.008, 0.008],
      [0.002, 0.008],
      [0.002, 0.002],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    expect(res.resultEntityIds.length).toBe(2);
    const frame = next.entity(res.resultEntityIds[0]!) as IdRelation;
    const patch = next.entity(res.resultEntityIds[1]!) as IdRelation;
    expect(frame.type).toBe('relation');
    expect(patch.type).toBe('relation');
    expect(frame.members.filter((m) => m.role === 'outer').length).toBe(1);

    // The frame's loop hole is the patch's outer way, not a duplicate
    const patchOuterId = patch.members.find((m) => m.role === 'outer')!.id;
    const frameInnerIds = frame.members.filter((m) => m.role === 'inner').map((m) => m.id);
    expect(frameInnerIds).toEqual([patchOuterId]);
    expect(patch.members.find((m) => m.role === 'inner')!.id).toBe('w_hole');
  });

  test('adds pieces split off a multipolygon to its parent relations', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_out', [
      { id: 'o1', loc: [0, 0] },
      { id: 'o2', loc: [0.006, 0] },
      { id: 'o3', loc: [0.006, 0.004] },
      { id: 'o4', loc: [0, 0.004] },
    ]);
    g = addClosedWay(g, 'w_pond', [
      { id: 'p1', loc: [0.004, 0.001] },
      { id: 'p2', loc: [0.005, 0.001] },
      { id: 'p3', loc: [0.005, 0.003] },
      { id: 'p4', loc: [0.004, 0.003] },
    ]);
    g = g.replace(
      new MockRelation({
        id: 'r_wood',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_out', role: 'outer' },
          { type: 'way', id: 'w_pond', role: 'inner' },
        ],
      }),
    );
    g = g.replace(
      new MockRelation({
        id: 'r_site',
        tags: { type: 'site' },
        members: [{ type: 'relation', id: 'r_wood', role: 'perimeter' }],
      }),
    );

    const target = extractSliceTarget(g.entity('r_wood'), g)!;
    const sliced = sliceArea(target, [
      [0.002, -0.001],
      [0.002, 0.005],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    const site = next.entity('r_site') as IdRelation;
    expect(site.members.map((m) => m.id).sort()).toEqual([...res.resultEntityIds].sort());
    expect(site.members.every((m) => m.role === 'perimeter')).toBe(true);
  });

  test('slices one outer ring of a 2-outer-ring multipolygon while keeping untouched outer ring intact', () => {
    let g: IdGraph = new MockGraph();
    g = addClosedWay(g, 'w_patch1', [
      { id: 'a1', loc: [0, 0] },
      { id: 'a2', loc: [0.002, 0] },
      { id: 'a3', loc: [0.002, 0.002] },
      { id: 'a4', loc: [0, 0.002] },
    ]);
    g = addClosedWay(g, 'w_patch2', [
      { id: 'b1', loc: [0.005, 0] },
      { id: 'b2', loc: [0.007, 0] },
      { id: 'b3', loc: [0.007, 0.002] },
      { id: 'b4', loc: [0.005, 0.002] },
    ]);
    g = g.replace(
      new MockRelation({
        id: 'r_forest',
        tags: { type: 'multipolygon', natural: 'wood' },
        members: [
          { type: 'way', id: 'w_patch1', role: 'outer' },
          { type: 'way', id: 'w_patch2', role: 'outer' },
        ],
      }),
    );

    const target = extractSliceTarget(g.entity('r_forest'), g)!;
    const sliced = sliceArea(target, [
      [0.001, -0.001],
      [0.001, 0.003],
    ])!;

    const res = createSliceActions(mockID, g, target, sliced);
    const next = runActions(g, res.actions);
    assertGraphIntegrity(next);

    // Original relation keeps untouched w_patch2 + one half of w_patch1; second half becomes new simple way
    expect(res.resultEntityIds.length).toBe(2);
    expect(res.resultEntityIds[0]).toBe('r_forest');
    const rel = next.entity('r_forest') as IdRelation;
    const outerIds = rel.members.filter((m) => m.role === 'outer').map((m) => m.id);
    expect(outerIds).toContain('w_patch2');
    expect(outerIds.length).toBe(2);

    const standalone = next.entity(res.resultEntityIds[1]!) as IdWay;
    expect(standalone.type).toBe('way');
    expect(standalone.tags).toEqual({ natural: 'wood' });
    expect(standalone.isClosed()).toBe(true);
  });
});
