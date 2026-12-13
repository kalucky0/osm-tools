import { describe, expect, test } from 'bun:test';
import { findEnclosedRegion } from '../../geometry/enclosed-region';
import type { InputWay } from '../../geometry/planar';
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
import { createFillActions } from './action';

// Lightweight mock of iD entities & graph matching iD v2.42.3 semantics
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
  parentWays() {
    return [];
  }
  parentRelations() {
    return [];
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

function buildGraphFromWays(ways: InputWay[]): IdGraph {
  let g: IdGraph = new MockGraph();
  for (const w of ways) {
    for (const n of w.nodes) {
      if (!g.hasEntity(n.id)) {
        g = g.replace(new MockNode({ id: n.id, loc: n.loc }));
      }
    }
    g = g.replace(new MockWay({ id: w.id, nodes: w.nodes.map((n) => n.id) }));
  }
  return g;
}

describe('createFillActions', () => {
  test('creates a simple closed area way reusing existing vertices in shared mode', () => {
    const ways: InputWay[] = [
      {
        id: 'r1',
        isClosed: false,
        nodes: [
          { id: 'n1', loc: [0, 0] },
          { id: 'n2', loc: [0.001, 0] },
        ],
      },
      {
        id: 'r2',
        isClosed: false,
        nodes: [
          { id: 'n2', loc: [0.001, 0] },
          { id: 'n3', loc: [0.001, 0.001] },
        ],
      },
      {
        id: 'r3',
        isClosed: false,
        nodes: [
          { id: 'n3', loc: [0.001, 0.001] },
          { id: 'n4', loc: [0, 0.001] },
        ],
      },
      {
        id: 'r4',
        isClosed: false,
        nodes: [
          { id: 'n4', loc: [0, 0.001] },
          { id: 'n1', loc: [0, 0] },
        ],
      },
    ];
    const graph = buildGraphFromWays(ways);
    const region = findEnclosedRegion(ways, [0.0005, 0.0005])!;

    const result = createFillActions(mockID, graph, region, { shareVertices: true });
    expect(result.isMultipolygon).toBe(false);
    expect(result.reusedNodeCount).toBe(4);
    expect(result.createdNodeCount).toBe(0);

    const nextGraph = runActions(graph, result.actions);
    const way = nextGraph.entity(result.createdEntityId) as IdWay;
    expect(way.type).toBe('way');
    expect(way.isClosed()).toBe(true);
    expect(way.nodes.length).toBe(5);
    expect(way.tags).toEqual({ area: 'yes' });
  });

  test('creates fresh detached nodes when shareVertices is false', () => {
    const ways: InputWay[] = [
      {
        id: 'r1',
        isClosed: false,
        nodes: [
          { id: 'n1', loc: [0, 0] },
          { id: 'n2', loc: [0.001, 0] },
        ],
      },
      {
        id: 'r2',
        isClosed: false,
        nodes: [
          { id: 'n2', loc: [0.001, 0] },
          { id: 'n3', loc: [0.001, 0.001] },
        ],
      },
      {
        id: 'r3',
        isClosed: false,
        nodes: [
          { id: 'n3', loc: [0.001, 0.001] },
          { id: 'n4', loc: [0, 0.001] },
        ],
      },
      {
        id: 'r4',
        isClosed: false,
        nodes: [
          { id: 'n4', loc: [0, 0.001] },
          { id: 'n1', loc: [0, 0] },
        ],
      },
    ];
    const graph = buildGraphFromWays(ways);
    const region = findEnclosedRegion(ways, [0.0005, 0.0005])!;

    const result = createFillActions(mockID, graph, region, { shareVertices: false });
    expect(result.isMultipolygon).toBe(false);
    expect(result.reusedNodeCount).toBe(0);
    expect(result.createdNodeCount).toBe(4);

    const nextGraph = runActions(graph, result.actions);
    const way = nextGraph.entity(result.createdEntityId) as IdWay;
    expect(way.isClosed()).toBe(true);
    for (const nid of way.nodes) {
      expect(['n1', 'n2', 'n3', 'n4']).not.toContain(nid);
      expect(nextGraph.hasEntity(nid)).toBeDefined();
    }
  });

  test('creates a multipolygon relation reusing existing closed inner way in shared mode', () => {
    const ways: InputWay[] = [
      {
        id: 'outer_box',
        isClosed: true,
        nodes: [
          { id: 'o1', loc: [0, 0] },
          { id: 'o2', loc: [0.004, 0] },
          { id: 'o3', loc: [0.004, 0.004] },
          { id: 'o4', loc: [0, 0.004] },
          { id: 'o1', loc: [0, 0] },
        ],
      },
      {
        id: 'pond',
        isClosed: true,
        nodes: [
          { id: 'i1', loc: [0.001, 0.001] },
          { id: 'i2', loc: [0.002, 0.001] },
          { id: 'i3', loc: [0.002, 0.002] },
          { id: 'i4', loc: [0.001, 0.002] },
          { id: 'i1', loc: [0.001, 0.001] },
        ],
      },
    ];
    const graph = buildGraphFromWays(ways);
    const region = findEnclosedRegion(ways, [0.0005, 0.0005])!;

    const result = createFillActions(mockID, graph, region, { shareVertices: true });
    expect(result.isMultipolygon).toBe(true);
    expect(result.reusedInnerWayCount).toBe(1);
    expect(result.createdNodeCount).toBe(0);

    const nextGraph = runActions(graph, result.actions);
    const rel = nextGraph.entity(result.createdEntityId) as IdRelation;
    expect(rel.type).toBe('relation');
    expect(rel.tags).toEqual({ type: 'multipolygon' });
    expect(rel.members.length).toBe(2);

    const outerMember = rel.members.find((m) => m.role === 'outer')!;
    const innerMember = rel.members.find((m) => m.role === 'inner')!;
    expect(innerMember.id).toBe('pond');

    const outerWay = nextGraph.entity(outerMember.id) as IdWay;
    expect(outerWay.isClosed()).toBe(true);
    expect(outerWay.tags).toEqual({});
  });

  test('creates detached outer and inner ways for multipolygon when shareVertices is false', () => {
    const ways: InputWay[] = [
      {
        id: 'outer_box',
        isClosed: true,
        nodes: [
          { id: 'o1', loc: [0, 0] },
          { id: 'o2', loc: [0.004, 0] },
          { id: 'o3', loc: [0.004, 0.004] },
          { id: 'o4', loc: [0, 0.004] },
          { id: 'o1', loc: [0, 0] },
        ],
      },
      {
        id: 'pond',
        isClosed: true,
        nodes: [
          { id: 'i1', loc: [0.001, 0.001] },
          { id: 'i2', loc: [0.002, 0.001] },
          { id: 'i3', loc: [0.002, 0.002] },
          { id: 'i4', loc: [0.001, 0.002] },
          { id: 'i1', loc: [0.001, 0.001] },
        ],
      },
    ];
    const graph = buildGraphFromWays(ways);
    const region = findEnclosedRegion(ways, [0.0005, 0.0005])!;

    const result = createFillActions(mockID, graph, region, { shareVertices: false });
    expect(result.isMultipolygon).toBe(true);
    expect(result.reusedInnerWayCount).toBe(0);
    expect(result.reusedNodeCount).toBe(0);
    expect(result.createdNodeCount).toBe(8);

    const nextGraph = runActions(graph, result.actions);
    const rel = nextGraph.entity(result.createdEntityId) as IdRelation;
    const innerMember = rel.members.find((m) => m.role === 'inner')!;
    expect(innerMember.id).not.toBe('pond');
    const innerWay = nextGraph.entity(innerMember.id) as IdWay;
    expect(innerWay.isClosed()).toBe(true);
    expect(innerWay.tags).toEqual({});
  });

  test('creates new untagged inner way for composite island made of multiple ways', () => {
    const ways: InputWay[] = [
      {
        id: 'outer_box',
        isClosed: true,
        nodes: [
          { id: 'o1', loc: [0, 0] },
          { id: 'o2', loc: [0.005, 0] },
          { id: 'o3', loc: [0.005, 0.005] },
          { id: 'o4', loc: [0, 0.005] },
          { id: 'o1', loc: [0, 0] },
        ],
      },
      {
        id: 'b1',
        isClosed: true,
        nodes: [
          { id: 'a1', loc: [0.001, 0.001] },
          { id: 'a2', loc: [0.002, 0.001] },
          { id: 'a3', loc: [0.002, 0.003] },
          { id: 'a4', loc: [0.001, 0.003] },
          { id: 'a1', loc: [0.001, 0.001] },
        ],
      },
      {
        id: 'b2',
        isClosed: true,
        nodes: [
          { id: 'a2', loc: [0.002, 0.001] },
          { id: 'a5', loc: [0.003, 0.001] },
          { id: 'a6', loc: [0.003, 0.003] },
          { id: 'a3', loc: [0.002, 0.003] },
          { id: 'a2', loc: [0.002, 0.001] },
        ],
      },
    ];
    const graph = buildGraphFromWays(ways);
    const region = findEnclosedRegion(ways, [0.0005, 0.0005])!;

    const result = createFillActions(mockID, graph, region, { shareVertices: true });
    expect(result.isMultipolygon).toBe(true);
    expect(result.reusedInnerWayCount).toBe(0);
    expect(result.createdNodeCount).toBe(0);

    const nextGraph = runActions(graph, result.actions);
    const rel = nextGraph.entity(result.createdEntityId) as IdRelation;
    const innerMember = rel.members.find((m) => m.role === 'inner')!;
    const innerWay = nextGraph.entity(innerMember.id) as IdWay;
    expect(innerWay.isClosed()).toBe(true);
    expect(innerWay.nodes.length).toBe(7); // 6 unique perimeter nodes + closing node
    expect(innerWay.tags).toEqual({});
  });
});
