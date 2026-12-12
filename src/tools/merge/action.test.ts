import { describe, expect, test } from 'bun:test';
import { mergeAreas } from '../../geometry/merge-area';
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
import { createSliceActions } from '../slice/action';
import { extractSliceTarget } from '../slice/input';
import { createMergeActions, mergeAreaTags } from './action';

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
  constructor(initial: IdEntity[] = []) {
    this.entities = {};
    for (const e of initial) {
      this.entities[e.id] = e;
    }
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
    if (entity.type !== 'node') return [];
    const out: IdWay[] = [];
    for (const e of Object.values(this.entities)) {
      if (e && e.type === 'way' && e.nodes.includes(entity.id)) {
        out.push(e);
      }
    }
    return out;
  }
  parentRelations(entity: IdEntity): IdRelation[] {
    const out: IdRelation[] = [];
    for (const e of Object.values(this.entities)) {
      if (
        e &&
        e.type === 'relation' &&
        e.members.some((m) => m.type === entity.type && m.id === entity.id)
      ) {
        out.push(e);
      }
    }
    return out;
  }
  replace(entity: IdEntity): IdGraph {
    const next = new MockGraph();
    next.entities = { ...this.entities, [entity.id]: entity };
    return next;
  }
  remove(entity: IdEntity): IdGraph {
    const next = new MockGraph();
    const copy = { ...this.entities };
    delete copy[entity.id];
    next.entities = copy;
    return next;
  }
}

const mockId = {
  osmNode: MockNode,
  osmWay: MockWay,
  osmRelation: MockRelation,
  actionAddEntity(entity: IdEntity): IdAction {
    return (g) => g.replace(entity);
  },
};

function applyActions(graph: IdGraph, actions: IdAction[]): IdGraph {
  return actions.reduce((g, act) => act(g), graph);
}

function makeRectWay(
  id: string,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  tags: Tags,
  nodePrefix = id,
): { nodes: MockNode[]; way: MockWay } {
  const n0 = new MockNode({ id: `${nodePrefix}_0`, loc: [x0, y0] });
  const n1 = new MockNode({ id: `${nodePrefix}_1`, loc: [x1, y0] });
  const n2 = new MockNode({ id: `${nodePrefix}_2`, loc: [x1, y1] });
  const n3 = new MockNode({ id: `${nodePrefix}_3`, loc: [x0, y1] });
  const way = new MockWay({
    id,
    nodes: [n0.id, n1.id, n2.id, n3.id, n0.id],
    tags,
  });
  return { nodes: [n0, n1, n2, n3], way };
}

describe('mergeAreaTags', () => {
  test('merges non-conflicting secondary tags for compatible features and keeps primary on conflicts', () => {
    const a = makeRectWay('wA', 0, 0, 0.005, 0.01, { landuse: 'forest', name: 'North' });
    const b = makeRectWay('wB', 0.005, 0, 0.01, 0.01, {
      landuse: 'forest',
      name: 'South',
      leaf_type: 'mixed',
    });
    const g = new MockGraph([...a.nodes, a.way, ...b.nodes, b.way]);
    const tA = extractSliceTarget(a.way, g)!;
    const tB = extractSliceTarget(b.way, g)!;

    expect(mergeAreaTags(tA, [tB])).toEqual({
      landuse: 'forest',
      name: 'North',
      leaf_type: 'mixed',
    });
  });

  test('does not copy tags from incompatible feature types', () => {
    const forest = makeRectWay('wF', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const pond = makeRectWay('wP', 0.002, 0.002, 0.005, 0.005, {
      natural: 'water',
      water: 'pond',
      name: 'Duck Pond',
    });
    const meadow = makeRectWay('wM', 0.01, 0, 0.02, 0.01, {
      landuse: 'meadow',
      name: 'South Meadow',
    });
    const g = new MockGraph([
      ...forest.nodes,
      forest.way,
      ...pond.nodes,
      pond.way,
      ...meadow.nodes,
      meadow.way,
    ]);
    const tF = extractSliceTarget(forest.way, g)!;
    const tP = extractSliceTarget(pond.way, g)!;
    const tM = extractSliceTarget(meadow.way, g)!;

    expect(mergeAreaTags(tF, [tP])).toEqual({ landuse: 'forest' });
    expect(mergeAreaTags(tF, [tM])).toEqual({ landuse: 'forest' });
  });
});

describe('createMergeActions', () => {
  test('merges two sliced halves back into the exact 4-node rectangle and removes orphaned seam nodes', () => {
    const n0 = new MockNode({ id: 'n0', loc: [0, 0] });
    const nBot = new MockNode({ id: 'nBot', loc: [0.005, 0] });
    const n1 = new MockNode({ id: 'n1', loc: [0.01, 0] });
    const n2 = new MockNode({ id: 'n2', loc: [0.01, 0.01] });
    const nTop = new MockNode({ id: 'nTop', loc: [0.005, 0.01] });
    const n3 = new MockNode({ id: 'n3', loc: [0, 0.01] });
    const nMid = new MockNode({ id: 'nMid', loc: [0.005, 0.005] });

    const wLeft = new MockWay({
      id: 'wLeft',
      nodes: ['n0', 'nBot', 'nMid', 'nTop', 'n3', 'n0'],
      tags: { landuse: 'grass' },
    });
    const wRight = new MockWay({
      id: 'wRight',
      nodes: ['nBot', 'n1', 'n2', 'nTop', 'nMid', 'nBot'],
      tags: { landuse: 'grass', surface: 'grass' },
    });

    const g = new MockGraph([n0, nBot, n1, n2, nTop, n3, nMid, wLeft, wRight]);
    const tLeft = extractSliceTarget(wLeft, g)!;
    const tRight = extractSliceTarget(wRight, g)!;
    const mergeRes = mergeAreas(tLeft, [tRight]);

    const res = createMergeActions(mockId, g, tLeft, [tRight], mergeRes);
    expect(res.isMultipolygon).toBe(false);
    expect(res.resultEntityIds).toEqual(['wLeft']);
    expect(res.createdNodeCount).toBe(0);

    const g2 = applyActions(g, res.actions);
    expect(g2.hasEntity('wRight')).toBeUndefined();
    expect(g2.hasEntity('nMid')).toBeUndefined();
    expect(g2.hasEntity('nBot')).toBeUndefined();
    expect(g2.hasEntity('nTop')).toBeUndefined();

    const mergedWay = g2.entity('wLeft') as IdWay;
    expect(mergedWay.isClosed()).toBe(true);
    expect(mergedWay.nodes).toHaveLength(5); // 4 unique corners + closing node
    expect(new Set(mergedWay.nodes)).toEqual(new Set(['n0', 'n1', 'n2', 'n3']));
    expect(mergedWay.tags).toEqual({ landuse: 'grass', surface: 'grass' });
  });

  test('preserves seam endpoints that are shared with a neighbor way or tagged, and preserves tagged seam nodes', () => {
    const n0 = new MockNode({ id: 'n0', loc: [0, 0] });
    const nBot = new MockNode({ id: 'nBot', loc: [0.005, 0], tags: { barrier: 'gate' } });
    const n1 = new MockNode({ id: 'n1', loc: [0.01, 0] });
    const n2 = new MockNode({ id: 'n2', loc: [0.01, 0.01] });
    const nTop = new MockNode({ id: 'nTop', loc: [0.005, 0.01] });
    const n3 = new MockNode({ id: 'n3', loc: [0, 0.01] });
    const nTree = new MockNode({ id: 'nTree', loc: [0.005, 0.005], tags: { natural: 'tree' } });
    const nRoadEnd = new MockNode({ id: 'nRoadEnd', loc: [0.005, 0.02] });

    const wLeft = new MockWay({
      id: 'wLeft',
      nodes: ['n0', 'nBot', 'nTree', 'nTop', 'n3', 'n0'],
      tags: { landuse: 'meadow' },
    });
    const wRight = new MockWay({
      id: 'wRight',
      nodes: ['nBot', 'n1', 'n2', 'nTop', 'nTree', 'nBot'],
      tags: { landuse: 'meadow' },
    });
    const wRoad = new MockWay({
      id: 'wRoad',
      nodes: ['nTop', 'nRoadEnd'],
      tags: { highway: 'footway' },
    });

    const g = new MockGraph([n0, nBot, n1, n2, nTop, n3, nTree, nRoadEnd, wLeft, wRight, wRoad]);
    const tLeft = extractSliceTarget(wLeft, g)!;
    const tRight = extractSliceTarget(wRight, g)!;
    const mergeRes = mergeAreas(tLeft, [tRight]);

    const res = createMergeActions(mockId, g, tLeft, [tRight], mergeRes);
    const g2 = applyActions(g, res.actions);

    const mergedWay = g2.entity('wLeft') as IdWay;
    expect(mergedWay.nodes).toContain('nBot'); // tagged gate kept on outer way
    expect(mergedWay.nodes).toContain('nTop'); // road junction kept on outer way
    expect(mergedWay.nodes).not.toContain('nTree'); // removed from way...
    expect(g2.hasEntity('nTree')).toBeDefined(); // ...but tagged tree node still exists!
  });

  test('inserts new intersection nodes into adjacent neighboring ways on overlapping merge', () => {
    const a = makeRectWay('wA', 0, 0, 0.01, 0.01, { building: 'yes' });
    const b = makeRectWay('wB', 0.005, 0.005, 0.015, 0.015, { building: 'yes' });
    // Neighbor way sharing A's top edge (a_3 -> a_2), which B's left edge crosses at (0.005, 0.01)
    const nNorth = new MockNode({ id: 'nNorth', loc: [0, 0.02] });
    const wNeighbor = new MockWay({
      id: 'wNeighbor',
      nodes: ['wA_3', 'wA_2', 'nNorth'],
      tags: { highway: 'residential' },
    });

    const g = new MockGraph([...a.nodes, a.way, ...b.nodes, b.way, nNorth, wNeighbor]);
    const tA = extractSliceTarget(a.way, g)!;
    const tB = extractSliceTarget(b.way, g)!;
    const mergeRes = mergeAreas(tA, [tB]);

    const res = createMergeActions(mockId, g, tA, [tB], mergeRes);
    expect(res.createdNodeCount).toBe(2);
    expect(res.updatedNeighborWayCount).toBe(1);

    const g2 = applyActions(g, res.actions);
    const updatedNeighbor = g2.entity('wNeighbor') as IdWay;
    expect(updatedNeighbor.nodes).toHaveLength(4); // split node inserted between wA_3 and wA_2
    const mergedWay = g2.entity('wA') as IdWay;
    const insertedNode = updatedNeighbor.nodes[1]!;
    expect(mergedWay.nodes).toContain(insertedNode);
  });

  test('absorbing a pond hole into a forest multipolygon simplifies it cleanly into a single closed way', () => {
    const outer = makeRectWay('wOuter', 0, 0, 0.01, 0.01, {});
    const pond = makeRectWay('wPond', 0.003, 0.003, 0.007, 0.007, { natural: 'water' });
    const rel = new MockRelation({
      id: 'rForest',
      members: [
        { type: 'way', id: 'wOuter', role: 'outer' },
        { type: 'way', id: 'wPond', role: 'inner' },
      ],
      tags: { type: 'multipolygon', landuse: 'forest' },
    });

    const g = new MockGraph([...outer.nodes, outer.way, ...pond.nodes, pond.way, rel]);
    const tForest = extractSliceTarget(rel, g)!;
    const tPond = extractSliceTarget(pond.way, g)!;
    const mergeRes = mergeAreas(tForest, [tPond]);

    const res = createMergeActions(mockId, g, tForest, [tPond], mergeRes);
    expect(res.isMultipolygon).toBe(false);
    expect(res.resultEntityIds).toEqual(['wOuter']);

    const g2 = applyActions(g, res.actions);
    expect(g2.hasEntity('rForest')).toBeUndefined();
    expect(g2.hasEntity('wPond')).toBeUndefined();
    // Orphaned pond nodes cleaned up
    for (const n of pond.nodes) {
      expect(g2.hasEntity(n.id)).toBeUndefined();
    }
    const finalWay = g2.entity('wOuter') as IdWay;
    expect(finalWay.tags).toEqual({ landuse: 'forest' });
  });

  test('merging pond (primary) with enclosing forest multipolygon (other) keeps pond ID/tags with outer boundary', () => {
    const outer = makeRectWay('wOuter', 0, 0, 0.01, 0.01, {});
    const pond = makeRectWay('wPond', 0.003, 0.003, 0.007, 0.007, { natural: 'water' });
    const rel = new MockRelation({
      id: 'rForest',
      members: [
        { type: 'way', id: 'wOuter', role: 'outer' },
        { type: 'way', id: 'wPond', role: 'inner' },
      ],
      tags: { type: 'multipolygon', landuse: 'forest' },
    });

    const g = new MockGraph([...outer.nodes, outer.way, ...pond.nodes, pond.way, rel]);
    const tForest = extractSliceTarget(rel, g)!;
    const tPond = extractSliceTarget(pond.way, g)!;
    const mergeRes = mergeAreas(tPond, [tForest]);

    const res = createMergeActions(mockId, g, tPond, [tForest], mergeRes);
    expect(res.isMultipolygon).toBe(false);
    expect(res.resultEntityIds).toEqual(['wPond']);

    const g2 = applyActions(g, res.actions);
    expect(g2.hasEntity('rForest')).toBeUndefined();
    expect(g2.hasEntity('wOuter')).toBeUndefined();
    for (const n of pond.nodes) {
      expect(g2.hasEntity(n.id)).toBeUndefined();
    }
    const finalWay = g2.entity('wPond') as IdWay;
    expect(finalWay.tags).toEqual({ natural: 'water' });
    expect(new Set(finalWay.nodes)).toEqual(new Set(outer.nodes.map((n) => n.id)));
  });

  test('two C-shaped simple ways enclosing a courtyard convert into a multipolygon with a new inner way', () => {
    const ptsL: Vec2[] = [
      [0, 0],
      [0.006, 0],
      [0.006, 0.003],
      [0.003, 0.003],
      [0.003, 0.007],
      [0.006, 0.007],
      [0.006, 0.01],
      [0, 0.01],
    ];
    const ptsR: Vec2[] = [
      [0.006, 0],
      [0.012, 0],
      [0.012, 0.01],
      [0.006, 0.01],
      [0.006, 0.007],
      [0.009, 0.007],
      [0.009, 0.003],
      [0.006, 0.003],
    ];
    const nodesL = ptsL.map((loc, i) => new MockNode({ id: `l_${i}`, loc }));
    const nodesR = ptsR.map((loc, i) => new MockNode({ id: `r_${i}`, loc }));
    const wL = new MockWay({
      id: 'wL',
      nodes: [...nodesL.map((n) => n.id), nodesL[0]!.id],
      tags: { building: 'yes' },
    });
    const wR = new MockWay({
      id: 'wR',
      nodes: [...nodesR.map((n) => n.id), nodesR[0]!.id],
      tags: { building: 'yes' },
    });

    const g = new MockGraph([...nodesL, ...nodesR, wL, wR]);
    const tL = extractSliceTarget(wL, g)!;
    const tR = extractSliceTarget(wR, g)!;
    const mergeRes = mergeAreas(tL, [tR]);

    const res = createMergeActions(mockId, g, tL, [tR], mergeRes);
    expect(res.isMultipolygon).toBe(true);
    expect(res.resultEntityIds).toHaveLength(1);

    const g2 = applyActions(g, res.actions);
    expect(g2.hasEntity('wR')).toBeUndefined();

    const rel = g2.entity(res.resultEntityIds[0]!) as IdRelation;
    expect(rel.type).toBe('relation');
    expect(rel.tags).toEqual({ building: 'yes', type: 'multipolygon' });

    const outers = rel.members.filter((m) => m.role === 'outer');
    const inners = rel.members.filter((m) => m.role === 'inner');
    expect(outers).toHaveLength(1);
    expect(outers[0]!.id).toBe('wL');
    expect((g2.entity('wL') as IdWay).tags).toEqual({});
    expect(inners).toHaveLength(1);
    expect((g2.entity(inners[0]!.id) as IdWay).isClosed()).toBe(true);
  });

  test('merging simple way with adjacent multipolygon reuses the multipolygon tagged hole directly', () => {
    const left = makeRectWay('wLeft', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const rightOuter = makeRectWay('wRightOuter', 0.01, 0, 0.02, 0.01, {});
    const pond = makeRectWay('wPond', 0.013, 0.003, 0.017, 0.007, { natural: 'water' });
    const rightMp = new MockRelation({
      id: 'rRight',
      members: [
        { type: 'way', id: 'wRightOuter', role: 'outer' },
        { type: 'way', id: 'wPond', role: 'inner' },
      ],
      tags: { type: 'multipolygon', landuse: 'forest' },
    });

    const g = new MockGraph([
      ...left.nodes,
      left.way,
      ...rightOuter.nodes,
      rightOuter.way,
      ...pond.nodes,
      pond.way,
      rightMp,
    ]);
    const tLeft = extractSliceTarget(left.way, g)!;
    const tRight = extractSliceTarget(rightMp, g)!;
    const mergeRes = mergeAreas(tLeft, [tRight]);

    const res = createMergeActions(mockId, g, tLeft, [tRight], mergeRes);
    expect(res.isMultipolygon).toBe(true);

    const g2 = applyActions(g, res.actions);
    expect(g2.hasEntity('rRight')).toBeUndefined();
    expect(g2.hasEntity('wRightOuter')).toBeUndefined();
    expect(g2.hasEntity('wPond')).toBeDefined();
    expect((g2.entity('wPond') as IdWay).tags).toEqual({ natural: 'water' });

    const newRel = g2.entity(res.resultEntityIds[0]!) as IdRelation;
    expect(newRel.members).toContainEqual({ type: 'way', id: 'wLeft', role: 'outer' });
    expect(newRel.members).toContainEqual({ type: 'way', id: 'wPond', role: 'inner' });
  });

  test('merging two adjacent multipolygons updates primary relation in place and keeps both holes', () => {
    const lOut = makeRectWay('wLO', 0, 0, 0.01, 0.01, {});
    const lHole = makeRectWay('wLH', 0.002, 0.002, 0.004, 0.004, {});
    const rOut = makeRectWay('wRO', 0.01, 0, 0.02, 0.01, {});
    const rHole = makeRectWay('wRH', 0.014, 0.004, 0.017, 0.007, { natural: 'water' });
    const relL = new MockRelation({
      id: 'rL',
      members: [
        { type: 'way', id: 'wLO', role: 'outer' },
        { type: 'way', id: 'wLH', role: 'inner' },
      ],
      tags: { type: 'multipolygon', landuse: 'forest' },
    });
    const relR = new MockRelation({
      id: 'rR',
      members: [
        { type: 'way', id: 'wRO', role: 'outer' },
        { type: 'way', id: 'wRH', role: 'inner' },
      ],
      tags: { type: 'multipolygon', landuse: 'forest' },
    });

    const g = new MockGraph([
      ...lOut.nodes,
      lOut.way,
      ...lHole.nodes,
      lHole.way,
      ...rOut.nodes,
      rOut.way,
      ...rHole.nodes,
      rHole.way,
      relL,
      relR,
    ]);

    const tL = extractSliceTarget(relL, g)!;
    const tR = extractSliceTarget(relR, g)!;
    const mergeRes = mergeAreas(tL, [tR]);

    const res = createMergeActions(mockId, g, tL, [tR], mergeRes);
    expect(res.isMultipolygon).toBe(true);
    expect(res.resultEntityIds).toEqual(['rL']);

    const g2 = applyActions(g, res.actions);
    expect(g2.hasEntity('rR')).toBeUndefined();
    expect(g2.hasEntity('wRO')).toBeUndefined();

    const updatedRel = g2.entity('rL') as IdRelation;
    expect(updatedRel.members).toContainEqual({ type: 'way', id: 'wLO', role: 'outer' });
    expect(updatedRel.members).toContainEqual({ type: 'way', id: 'wLH', role: 'inner' });
    expect(updatedRel.members).toContainEqual({ type: 'way', id: 'wRH', role: 'inner' });
  });

  test('protects external parent multipolygons for both primary and absorbed ways', () => {
    const bigForestOuter = makeRectWay('wBigF', -0.01, -0.01, 0.03, 0.02, {});
    const wA = makeRectWay('wA', 0, 0, 0.01, 0.01, { landuse: 'meadow' });
    const wB = makeRectWay('wB', 0.01, 0, 0.02, 0.01, { landuse: 'meadow' });

    const extMpA = new MockRelation({
      id: 'rExtA',
      members: [
        { type: 'way', id: 'wBigF', role: 'outer' },
        { type: 'way', id: 'wA', role: 'inner' },
      ],
      tags: { type: 'multipolygon', landuse: 'forest' },
    });
    const extMpB = new MockRelation({
      id: 'rExtB',
      members: [
        { type: 'way', id: 'wBigF', role: 'outer' },
        { type: 'way', id: 'wB', role: 'inner' },
      ],
      tags: { type: 'multipolygon', landuse: 'wood' },
    });

    const g = new MockGraph([
      ...bigForestOuter.nodes,
      bigForestOuter.way,
      ...wA.nodes,
      wA.way,
      ...wB.nodes,
      wB.way,
      extMpA,
      extMpB,
    ]);
    const tA = extractSliceTarget(wA.way, g)!;
    const tB = extractSliceTarget(wB.way, g)!;
    const mergeRes = mergeAreas(tA, [tB]);

    const res = createMergeActions(mockId, g, tA, [tB], mergeRes);
    const g2 = applyActions(g, res.actions);

    // extMpA swapped wA to a fresh untagged perimeter shell way
    const relA2 = g2.entity('rExtA') as IdRelation;
    const innerAId = relA2.members.find((m) => m.role === 'inner')!.id;
    expect(innerAId).not.toBe('wA');
    expect((g2.entity(innerAId) as IdWay).tags).toEqual({});

    // extMpB kept wB as an untagged shell way (not deleted!)
    const relB2 = g2.entity('rExtB') as IdRelation;
    expect(relB2.members).toContainEqual({ type: 'way', id: 'wB', role: 'inner' });
    expect((g2.entity('wB') as IdWay).tags).toEqual({});
  });

  test('updates and deduplicates external non-multipolygon parent relations', () => {
    const a = makeRectWay('wA', 0, 0, 0.01, 0.01, { building: 'yes' });
    const b = makeRectWay('wB', 0.01, 0, 0.02, 0.01, { building: 'yes' });
    const siteRel = new MockRelation({
      id: 'rSite',
      members: [
        { type: 'way', id: 'wA', role: 'building' },
        { type: 'way', id: 'wB', role: 'building' },
      ],
      tags: { type: 'site', name: 'Campus' },
    });
    const onlyBRel = new MockRelation({
      id: 'rOnlyB',
      members: [{ type: 'way', id: 'wB', role: '' }],
      tags: { type: 'associatedStreet', name: 'Oak St' },
    });

    const g = new MockGraph([...a.nodes, a.way, ...b.nodes, b.way, siteRel, onlyBRel]);
    const tA = extractSliceTarget(a.way, g)!;
    const tB = extractSliceTarget(b.way, g)!;
    const mergeRes = mergeAreas(tA, [tB]);

    const res = createMergeActions(mockId, g, tA, [tB], mergeRes);
    const g2 = applyActions(g, res.actions);

    const site2 = g2.entity('rSite') as IdRelation;
    expect(site2.members).toEqual([{ type: 'way', id: 'wA', role: 'building' }]);

    const onlyB2 = g2.entity('rOnlyB') as IdRelation;
    expect(onlyB2.members).toEqual([{ type: 'way', id: 'wA', role: '' }]);
  });

  test('clears area tags on a shared old-style multipolygon outer way', () => {
    const outer = makeRectWay('wLegacy', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const hole = makeRectWay('wHole', 0.002, 0.002, 0.005, 0.005, {});
    const ext = makeRectWay('wExt', 0.01, 0, 0.02, 0.01, { landuse: 'forest' });

    const oldStyleMp = new MockRelation({
      id: 'rOld',
      members: [
        { type: 'way', id: 'wLegacy', role: 'outer' },
        { type: 'way', id: 'wHole', role: 'inner' },
      ],
      tags: { type: 'multipolygon' },
    });
    const otherRel = new MockRelation({
      id: 'rOther',
      members: [{ type: 'way', id: 'wLegacy', role: 'outer' }],
      tags: { type: 'boundary', boundary: 'protected_area' },
    });

    const g = new MockGraph([
      ...outer.nodes,
      outer.way,
      ...hole.nodes,
      hole.way,
      ...ext.nodes,
      ext.way,
      oldStyleMp,
      otherRel,
    ]);
    const tOld = extractSliceTarget(oldStyleMp, g)!;
    const tExt = extractSliceTarget(ext.way, g)!;
    const mergeRes = mergeAreas(tOld, [tExt]);

    const res = createMergeActions(mockId, g, tOld, [tExt], mergeRes);
    const g2 = applyActions(g, res.actions);

    // wLegacy is shared with rOther so it wasn't deleted, and its area tags were cleared!
    expect(g2.hasEntity('wLegacy')).toBeDefined();
    expect((g2.entity('wLegacy') as IdWay).tags).toEqual({});
    expect((g2.entity('rOld') as IdRelation).tags).toEqual({
      type: 'multipolygon',
      landuse: 'forest',
    });
  });

  test('merges 3 chained adjacent areas in one atomic action', () => {
    const n0 = new MockNode({ id: 'n0', loc: [0, 0] });
    const s1b = new MockNode({ id: 's1b', loc: [0.004, 0] });
    const s2b = new MockNode({ id: 's2b', loc: [0.008, 0] });
    const n1 = new MockNode({ id: 'n1', loc: [0.012, 0] });
    const n2 = new MockNode({ id: 'n2', loc: [0.012, 0.01] });
    const s2t = new MockNode({ id: 's2t', loc: [0.008, 0.01] });
    const s1t = new MockNode({ id: 's1t', loc: [0.004, 0.01] });
    const n3 = new MockNode({ id: 'n3', loc: [0, 0.01] });

    const wA = new MockWay({ id: 'wA', nodes: ['n0', 's1b', 's1t', 'n3', 'n0'], tags: { landuse: 'farmland' } });
    const wB = new MockWay({ id: 'wB', nodes: ['s1b', 's2b', 's2t', 's1t', 's1b'], tags: { landuse: 'farmland' } });
    const wC = new MockWay({ id: 'wC', nodes: ['s2b', 'n1', 'n2', 's2t', 's2b'], tags: { landuse: 'farmland' } });

    const g = new MockGraph([n0, s1b, s2b, n1, n2, s2t, s1t, n3, wA, wB, wC]);
    const tA = extractSliceTarget(wA, g)!;
    const tB = extractSliceTarget(wB, g)!;
    const tC = extractSliceTarget(wC, g)!;
    const mergeRes = mergeAreas(tA, [tB, tC]);

    const res = createMergeActions(mockId, g, tA, [tB, tC], mergeRes);
    const g2 = applyActions(g, res.actions);

    expect(g2.hasEntity('wB')).toBeUndefined();
    expect(g2.hasEntity('wC')).toBeUndefined();
    expect(g2.hasEntity('s1b')).toBeUndefined();
    expect(g2.hasEntity('s1t')).toBeUndefined();
    expect(g2.hasEntity('s2b')).toBeUndefined();
    expect(g2.hasEntity('s2t')).toBeUndefined();

    const finalWay = g2.entity('wA') as IdWay;
    expect(finalWay.nodes).toHaveLength(5);
    expect(new Set(finalWay.nodes)).toEqual(new Set(['n0', 'n1', 'n2', 'n3']));
  });

  test('round-trip: slicing a rectangle and merging the two halves restores the exact original 4-node rectangle', () => {
    const rect = makeRectWay('wRect', 0, 0, 0.01, 0.01, { landuse: 'orchard' });
    const g0 = new MockGraph([...rect.nodes, rect.way]);
    const t0 = extractSliceTarget(rect.way, g0)!;

    // Slice vertically through the middle with a bent cut line
    const sliceRes = sliceArea(t0, [
      [0.005, -0.002],
      [0.004, 0.005],
      [0.006, 0.012],
    ]);
    expect(sliceRes).not.toBeNull();
    const sliceAct = createSliceActions(mockId, g0, t0, sliceRes!);
    expect(sliceAct.resultEntityIds).toHaveLength(2);

    const g1 = applyActions(g0, sliceAct.actions);
    const halfA = extractSliceTarget(g1.entity(sliceAct.resultEntityIds[0]!), g1)!;
    const halfB = extractSliceTarget(g1.entity(sliceAct.resultEntityIds[1]!), g1)!;

    // Merge the two sliced halves back together
    const mergeRes = mergeAreas(halfA, [halfB]);
    expect(mergeRes.status).toBe('ok');
    const mergeAct = createMergeActions(mockId, g1, halfA, [halfB], mergeRes);
    const g2 = applyActions(g1, mergeAct.actions);

    expect(mergeAct.resultEntityIds).toEqual(['wRect']);
    const restored = g2.entity('wRect') as IdWay;
    expect(restored.tags).toEqual({ landuse: 'orchard' });
    expect(restored.nodes).toHaveLength(5);
    expect(new Set(restored.nodes)).toEqual(new Set(rect.nodes.map((n) => n.id)));

    // Zero leftover temporary ways or nodes from the slice!
    const remainingEntities = Object.values(g2.entities).filter(Boolean);
    expect(remainingEntities).toHaveLength(5); // 4 original corner nodes + 1 original way
  });
});

describe('createMergeActions primary way placement', () => {
  test('does not add a duplicate shell way when absorbing an area inside the primary', () => {
    const a = makeRectWay('wA', 0, 0, 0.01, 0.01, { landuse: 'grass' });
    const b = makeRectWay('wB', 0.003, 0, 0.006, 0.004, { landuse: 'grass' });
    const ext = new MockRelation({
      id: 'rExt',
      tags: { type: 'multipolygon', landuse: 'forest' },
      members: [{ type: 'way', id: 'wA', role: 'inner' }],
    });
    const g = new MockGraph([...a.nodes, a.way, ...b.nodes, b.way, ext]);
    const tA = extractSliceTarget(a.way, g)!;
    const tB = extractSliceTarget(b.way, g)!;

    const res = createMergeActions(mockId, g, tA, [tB], mergeAreas(tA, [tB]));
    const g2 = applyActions(g, res.actions);

    expect((g2.entity('rExt') as IdRelation).members).toEqual([
      { type: 'way', id: 'wA', role: 'inner' },
    ]);
    expect(g2.hasEntity('wB')).toBeUndefined();
    expect(new Set((g2.entity('wA') as IdWay).nodes)).toEqual(
      new Set(['wA_0', 'wA_1', 'wA_2', 'wA_3']),
    );
  });

  test('keeps the primary way on its own piece when a larger untouched outer exists', () => {
    const a = makeRectWay('wA', 0, 0, 0.002, 0.002, { landuse: 'forest' });
    const o1n1 = new MockNode({ id: 'o1_1', loc: [0.004, 0] });
    const o1n2 = new MockNode({ id: 'o1_2', loc: [0.004, 0.002] });
    const wO1 = new MockWay({ id: 'wO1', nodes: ['wA_1', 'o1_1', 'o1_2', 'wA_2', 'wA_1'] });
    const o2 = makeRectWay('wO2', 0.1, 0, 0.2, 0.1, {});
    const r = new MockRelation({
      id: 'rR',
      tags: { type: 'multipolygon', landuse: 'forest' },
      members: [
        { type: 'way', id: 'wO1', role: 'outer' },
        { type: 'way', id: 'wO2', role: 'outer' },
      ],
    });
    const g = new MockGraph([...a.nodes, a.way, o1n1, o1n2, wO1, ...o2.nodes, o2.way, r]);
    const tA = extractSliceTarget(a.way, g)!;
    const tR = extractSliceTarget(r, g)!;

    const res = createMergeActions(mockId, g, tA, [tR], mergeAreas(tA, [tR]));
    const g2 = applyActions(g, res.actions);

    expect((g2.entity('wO2') as IdWay).nodes).toEqual(o2.way.nodes);
    expect(new Set((g2.entity('wA') as IdWay).nodes)).toEqual(
      new Set(['wA_0', 'o1_1', 'o1_2', 'wA_3']),
    );
    const rel = g2.entity(res.resultEntityIds[0]!) as IdRelation;
    expect(rel.members.map((m) => m.id).sort()).toEqual(['wA', 'wO2']);
  });
});
