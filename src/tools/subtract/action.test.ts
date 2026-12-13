import { describe, expect, test } from 'bun:test';
import { subtractArea } from '../../geometry/subtract-area';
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
import { extractSliceTarget } from '../slice/input';
import { createSubtractActions } from './action';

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
      if (e && e.type === 'relation' && e.members.some((m) => m.type === entity.type && m.id === entity.id)) {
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
    next.entities = { ...this.entities };
    delete next.entities[entity.id];
    return next;
  }
}

const mockId = {
  osmNode: MockNode,
  osmWay: MockWay,
  osmRelation: MockRelation,
  actionAddEntity:
    (entity: IdEntity): IdAction =>
    (g) =>
      g.replace(entity),
};

function applyActions(graph: IdGraph, actions: IdAction[]): IdGraph {
  return actions.reduce((g, act) => act(g), graph);
}

function assertGraphIntegrity(graph: IdGraph): void {
  for (const ent of Object.values(graph.entities)) {
    if (!ent) continue;
    if (ent.type === 'way') {
      for (const nid of ent.nodes) {
        expect(graph.hasEntity(nid)?.type).toBe('node');
      }
    } else if (ent.type === 'relation') {
      for (const m of ent.members) {
        expect(graph.hasEntity(m.id)?.type).toBe(m.type);
      }
    }
  }
}

function addClosedRect(
  entities: IdEntity[],
  wayId: string,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  tags: Tags,
  nodePrefix = wayId,
): MockWay {
  const n0 = new MockNode({ id: `${nodePrefix}_0`, loc: [x0, y0] });
  const n1 = new MockNode({ id: `${nodePrefix}_1`, loc: [x1, y0] });
  const n2 = new MockNode({ id: `${nodePrefix}_2`, loc: [x1, y1] });
  const n3 = new MockNode({ id: `${nodePrefix}_3`, loc: [x0, y1] });
  const way = new MockWay({
    id: wayId,
    nodes: [n0.id, n1.id, n2.id, n3.id, n0.id],
    tags,
  });
  entities.push(n0, n1, n2, n3, way);
  return way;
}

describe('createSubtractActions', () => {
  test('cookie-cutter hole punch in shared mode creates multipolygon reusing cutter way with zero new nodes', () => {
    const entities: IdEntity[] = [];
    const forestWay = addClosedRect(entities, 'w_forest', 0, 0, 0.01, 0.01, {
      landuse: 'forest',
      name: 'Greenwood',
    });
    const pondWay = addClosedRect(entities, 'w_pond', 0.003, 0.003, 0.007, 0.007, {
      natural: 'water',
    });
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(forestWay, graph)!;
    const cutter = extractSliceTarget(pondWay, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    expect(actRes.isMultipolygon).toBe(true);
    expect(actRes.createdNodeCount).toBe(0);
    expect(actRes.resultEntityIds.length).toBe(1);

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    const rel = next.entity(actRes.resultEntityIds[0]!) as IdRelation;
    expect(rel.type).toBe('relation');
    expect(rel.tags).toEqual({ landuse: 'forest', name: 'Greenwood', type: 'multipolygon' });
    expect(rel.members).toEqual([
      { type: 'way', id: 'w_forest', role: 'outer' },
      { type: 'way', id: 'w_pond', role: 'inner' },
    ]);

    // Tags moved off outer way, pond keeps its tags intact
    expect((next.entity('w_forest') as IdWay).tags).toEqual({});
    expect((next.entity('w_pond') as IdWay).tags).toEqual({ natural: 'water' });
  });

  test('cookie-cutter hole punch in detached mode creates fresh detached inner way leaving cutter untouched', () => {
    const entities: IdEntity[] = [];
    const forestWay = addClosedRect(entities, 'w_forest', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const bldgWay = addClosedRect(entities, 'w_bldg', 0.003, 0.003, 0.007, 0.007, {
      building: 'yes',
    });
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(forestWay, graph)!;
    const cutter = extractSliceTarget(bldgWay, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: false,
    });
    expect(actRes.isMultipolygon).toBe(true);
    expect(actRes.createdNodeCount).toBe(4);
    expect(actRes.updatedNeighborWayCount).toBe(0);

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    const rel = next.entity(actRes.resultEntityIds[0]!) as IdRelation;
    const innerMember = rel.members.find((m) => m.role === 'inner')!;
    expect(innerMember.id).not.toBe('w_bldg');

    // Inner way shares zero nodes with building
    const innerWay = next.entity(innerMember.id) as IdWay;
    const bldgNodeSet = new Set(bldgWay.nodes);
    for (const nid of innerWay.nodes) {
      expect(bldgNodeSet.has(nid)).toBe(false);
    }
    // Outer way kept its original nodes intact
    expect((next.entity('w_forest') as IdWay).nodes).toEqual(forestWay.nodes);
  });

  test('clips overlapping area in shared mode, updating target, cutter, and adjacent neighbor ways', () => {
    const entities: IdEntity[] = [];
    const forestWay = addClosedRect(entities, 'w_forest', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const lakeWay = addClosedRect(entities, 'w_lake', 0.005, 0.002, 0.014, 0.008, {
      natural: 'water',
    });
    // Adjacent road sharing forest's right edge (w_forest_1 -> w_forest_2)
    const roadWay = new MockWay({
      id: 'w_road',
      nodes: ['w_forest_1', 'w_forest_2'],
      tags: { highway: 'track' },
    });
    entities.push(roadWay);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(forestWay, graph)!;
    const cutter = extractSliceTarget(lakeWay, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    expect(actRes.isMultipolygon).toBe(false);
    expect(actRes.createdNodeCount).toBe(2); // 2 intersection points
    expect(actRes.resultEntityIds).toEqual(['w_forest']);
    expect(actRes.updatedNeighborWayCount).toBe(2); // w_lake + w_road

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    const updatedForest = next.entity('w_forest') as IdWay;
    const updatedLake = next.entity('w_lake') as IdWay;
    const updatedRoad = next.entity('w_road') as IdWay;

    // Forest preserves ID & tags, now has 8 unique vertices (9 closed nodes)
    expect(updatedForest.tags).toEqual({ landuse: 'forest' });
    expect(updatedForest.nodes.length).toBe(9);
    // Shares lake's interior corners
    expect(updatedForest.nodes).toContain('w_lake_0');
    expect(updatedForest.nodes).toContain('w_lake_3');

    // Lake got both intersection nodes inserted (4 -> 6 unique vertices, 7 closed nodes)
    expect(updatedLake.nodes.length).toBe(7);

    // Adjacent road got both intersection nodes inserted along its segment
    expect(updatedRoad.nodes.length).toBe(4);
    expect(updatedRoad.nodes[0]).toBe('w_forest_1');
    expect(updatedRoad.nodes[3]).toBe('w_forest_2');
  });

  test('clips overlapping area in detached mode without modifying cutter way', () => {
    const entities: IdEntity[] = [];
    const forestWay = addClosedRect(entities, 'w_forest', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const lakeWay = addClosedRect(entities, 'w_lake', 0.005, 0.002, 0.014, 0.008, {
      natural: 'water',
    });
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(forestWay, graph)!;
    const cutter = extractSliceTarget(lakeWay, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: false,
    });
    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    // Lake way completely untouched!
    expect((next.entity('w_lake') as IdWay).nodes).toEqual(lakeWay.nodes);

    // Forest kept its 4 original corners and created 4 fresh detached nodes along lake border
    const updatedForest = next.entity('w_forest') as IdWay;
    expect(updatedForest.nodes).toContain('w_forest_0');
    expect(updatedForest.nodes).toContain('w_forest_1');
    expect(updatedForest.nodes).toContain('w_forest_2');
    expect(updatedForest.nodes).toContain('w_forest_3');
    const lakeNodeSet = new Set(lakeWay.nodes);
    for (const nid of updatedForest.nodes) {
      expect(lakeNodeSet.has(nid)).toBe(false);
    }
  });

  test('bisects a simple way into 2 simple closed ways sharing borders with cutter', () => {
    const entities: IdEntity[] = [];
    const meadow = addClosedRect(entities, 'w_meadow', 0, 0, 0.01, 0.01, { landuse: 'meadow' });
    const river = addClosedRect(entities, 'w_river', 0.004, -0.002, 0.007, 0.012, {
      natural: 'water',
      water: 'river',
    });
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(meadow, graph)!;
    const cutter = extractSliceTarget(river, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    expect(actRes.isMultipolygon).toBe(false);
    expect(actRes.resultEntityIds.length).toBe(2);
    expect(actRes.resultEntityIds[0]).toBe('w_meadow');

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    const piece1 = next.entity(actRes.resultEntityIds[0]!) as IdWay;
    const piece2 = next.entity(actRes.resultEntityIds[1]!) as IdWay;
    expect(piece1.tags).toEqual({ landuse: 'meadow' });
    expect(piece2.tags).toEqual({ landuse: 'meadow' });
    // River received all 4 intersection nodes (2 on left bank, 2 on right bank)
    expect((next.entity('w_river') as IdWay).nodes.length).toBe(9);
  });

  test('inserts existing cutter corner nodes into adjacent neighbor on collinear T-junction overlap', () => {
    const entities: IdEntity[] = [];
    const meadow = addClosedRect(entities, 'w_meadow', 0, 0, 0.01, 0.01, { landuse: 'meadow' });
    const bldg = addClosedRect(entities, 'w_bldg', 0.002, 0, 0.008, 0.004, { building: 'yes' });
    // Road running along meadow's bottom edge (w_meadow_0 -> w_meadow_1)
    const road = new MockWay({
      id: 'w_road',
      nodes: ['w_meadow_0', 'w_meadow_1'],
      tags: { highway: 'residential' },
    });
    entities.push(road);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(meadow, graph)!;
    const cutter = extractSliceTarget(bldg, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    expect(actRes.createdNodeCount).toBe(0);

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    // Road now includes building's bottom corner nodes w_bldg_0 and w_bldg_1 in order!
    const updatedRoad = next.entity('w_road') as IdWay;
    expect(updatedRoad.nodes).toEqual(['w_meadow_0', 'w_bldg_0', 'w_bldg_1', 'w_meadow_1']);
  });

  test('donut cutter inside simple way reuses cutter outer as inner and cutter inner as outer in multipolygon', () => {
    const entities: IdEntity[] = [];
    const forest = addClosedRect(entities, 'w_forest', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const lakeOuter = addClosedRect(entities, 'w_lake_outer', 0.002, 0.002, 0.008, 0.008, {});
    const lakeIsland = addClosedRect(entities, 'w_lake_island', 0.004, 0.004, 0.006, 0.006, {});
    const lakeRel = new MockRelation({
      id: 'r_lake',
      tags: { type: 'multipolygon', natural: 'water' },
      members: [
        { type: 'way', id: lakeOuter.id, role: 'outer' },
        { type: 'way', id: lakeIsland.id, role: 'inner' },
      ],
    });
    entities.push(lakeRel);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(forest, graph)!;
    const cutter = extractSliceTarget(lakeRel, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    expect(actRes.isMultipolygon).toBe(true);
    expect(actRes.createdNodeCount).toBe(0);

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    const forestRel = next.entity(actRes.resultEntityIds[0]!) as IdRelation;
    expect(forestRel.members).toEqual([
      { type: 'way', id: 'w_forest', role: 'outer' },
      { type: 'way', id: 'w_lake_outer', role: 'inner' },
      { type: 'way', id: 'w_lake_island', role: 'outer' },
    ]);
  });

  test('donut cutter with island larger than the remaining target keeps target way on its own boundary', () => {
    const entities: IdEntity[] = [];
    const forest = addClosedRect(entities, 'w_forest', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const lakeOuter = addClosedRect(entities, 'w_lake_outer', 0.001, 0.001, 0.009, 0.009, {});
    const lakeIsland = addClosedRect(entities, 'w_lake_island', 0.0015, 0.0015, 0.0085, 0.0085, {});
    const lakeRel = new MockRelation({
      id: 'r_lake',
      tags: { type: 'multipolygon', natural: 'water' },
      members: [
        { type: 'way', id: lakeOuter.id, role: 'outer' },
        { type: 'way', id: lakeIsland.id, role: 'inner' },
      ],
    });
    entities.push(lakeRel);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(forest, graph)!;
    const cutter = extractSliceTarget(lakeRel, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    const forestRel = next.entity(actRes.resultEntityIds[0]!) as IdRelation;
    expect(forestRel.members).toEqual([
      { type: 'way', id: 'w_forest', role: 'outer' },
      { type: 'way', id: 'w_lake_outer', role: 'inner' },
      { type: 'way', id: 'w_lake_island', role: 'outer' },
    ]);
    expect((next.entity('w_forest') as IdWay).nodes).toEqual(forest.nodes);
  });

  test('old-style multipolygon outer shared with another relation loses its area tags', () => {
    const entities: IdEntity[] = [];
    const outer = addClosedRect(entities, 'w_outer', 0, 0, 0.01, 0.01, { landuse: 'forest' });
    const hole = addClosedRect(entities, 'w_hole', 0.003, 0.003, 0.004, 0.004, {});
    const mp = new MockRelation({
      id: 'r_forest',
      tags: { type: 'multipolygon' },
      members: [
        { type: 'way', id: outer.id, role: 'outer' },
        { type: 'way', id: hole.id, role: 'inner' },
      ],
    });
    const site = new MockRelation({
      id: 'r_site',
      tags: { type: 'site' },
      members: [{ type: 'way', id: outer.id, role: '' }],
    });
    const cutter = addClosedRect(entities, 'w_cut', 0.006, -0.001, 0.012, 0.011, {
      landuse: 'farmland',
    });
    entities.push(mp, site);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(mp, graph)!;
    const cutterTarget = extractSliceTarget(cutter, graph)!;
    const subRes = subtractArea(target, [cutterTarget]);

    const actRes = createSubtractActions(mockId, graph, target, [cutterTarget], subRes, {
      shareVertices: true,
    });
    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    expect((next.entity('r_forest') as IdRelation).tags).toEqual({
      landuse: 'forest',
      type: 'multipolygon',
    });
    expect((next.entity('w_outer') as IdWay).tags).toEqual({});
  });

  test('swallowing a multipolygon hole simplifies it cleanly back into a simple closed way', () => {
    const entities: IdEntity[] = [];
    const outer = addClosedRect(entities, 'w_outer', 0, 0, 0.01, 0.01, {});
    const hole = addClosedRect(entities, 'w_hole', 0.005, 0.003, 0.008, 0.007, {});
    const mp = new MockRelation({
      id: 'r_forest',
      tags: { type: 'multipolygon', landuse: 'forest' },
      members: [
        { type: 'way', id: outer.id, role: 'outer' },
        { type: 'way', id: hole.id, role: 'inner' },
      ],
    });
    const cutter = addClosedRect(entities, 'w_cut', 0.004, -0.001, 0.012, 0.011, {
      landuse: 'residential',
    });
    entities.push(mp);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(mp, graph)!;
    const cutterTarget = extractSliceTarget(cutter, graph)!;
    const subRes = subtractArea(target, [cutterTarget]);

    const actRes = createSubtractActions(mockId, graph, target, [cutterTarget], subRes, {
      shareVertices: true,
    });
    expect(actRes.isMultipolygon).toBe(false);
    expect(actRes.resultEntityIds).toEqual(['w_outer']);

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    // Multipolygon relation and orphaned untagged hole way are cleaned up
    expect(next.hasEntity('r_forest')).toBeUndefined();
    expect(next.hasEntity('w_hole')).toBeUndefined();
    const finalWay = next.entity('w_outer') as IdWay;
    expect(finalWay.tags).toEqual({ landuse: 'forest' });
  });

  test('protects a parent multipolygon when trimming its tagged inner member way', () => {
    const entities: IdEntity[] = [];
    const bigForest = addClosedRect(entities, 'w_big_forest', -0.01, -0.01, 0.02, 0.02, {});
    const clearing = addClosedRect(entities, 'w_clearing', 0, 0, 0.01, 0.01, {
      natural: 'grassland',
    });
    const parentMp = new MockRelation({
      id: 'r_parent_forest',
      tags: { type: 'multipolygon', landuse: 'forest' },
      members: [
        { type: 'way', id: bigForest.id, role: 'outer' },
        { type: 'way', id: clearing.id, role: 'inner' },
      ],
    });
    const pond = addClosedRect(entities, 'w_pond', 0.006, 0.002, 0.014, 0.008, {
      natural: 'water',
    });
    entities.push(parentMp);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(clearing, graph)!;
    const cutter = extractSliceTarget(pond, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    // Parent multipolygon switched to a dedicated untagged perimeter way so its hole stays intact
    const updatedParent = next.entity('r_parent_forest') as IdRelation;
    const innerMember = updatedParent.members.find((m) => m.role === 'inner')!;
    expect(innerMember.id).not.toBe('w_clearing');
    const perimeterWay = next.entity(innerMember.id) as IdWay;
    expect(perimeterWay.tags).toEqual({});
    // Perimeter way includes the 2 intersection split nodes along clearing's right edge
    expect(perimeterWay.nodes.length).toBe(7);
  });

  test('adds a second hole cleanly to an existing multipolygon without disturbing existing holes', () => {
    const entities: IdEntity[] = [];
    const outer = addClosedRect(entities, 'w_outer', 0, 0, 0.01, 0.01, {});
    const pond1 = addClosedRect(entities, 'w_pond1', 0.001, 0.001, 0.003, 0.003, {
      natural: 'water',
    });
    const pond2 = addClosedRect(entities, 'w_pond2', 0.006, 0.006, 0.009, 0.009, {
      natural: 'water',
    });
    const mp = new MockRelation({
      id: 'r_forest',
      tags: { type: 'multipolygon', landuse: 'forest' },
      members: [
        { type: 'way', id: outer.id, role: 'outer' },
        { type: 'way', id: pond1.id, role: 'inner' },
      ],
    });
    entities.push(mp);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(mp, graph)!;
    const cutter = extractSliceTarget(pond2, graph)!;
    const subRes = subtractArea(target, [cutter]);

    const actRes = createSubtractActions(mockId, graph, target, [cutter], subRes, {
      shareVertices: true,
    });
    expect(actRes.isMultipolygon).toBe(true);
    expect(actRes.createdNodeCount).toBe(0);
    expect(actRes.resultEntityIds).toEqual(['r_forest']);

    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    const updatedRel = next.entity('r_forest') as IdRelation;
    expect(updatedRel.members).toEqual([
      { type: 'way', id: 'w_outer', role: 'outer' },
      { type: 'way', id: 'w_pond1', role: 'inner' },
      { type: 'way', id: 'w_pond2', role: 'inner' },
    ]);
  });

  test('removes orphaned untagged nodes from carved-away boundary while preserving tagged and shared nodes', () => {
    const entities: IdEntity[] = [];
    // Multi-vertex target whose entire right side (x > 0.005) will be carved away by cutter
    const n0 = new MockNode({ id: 'c_0', loc: [0, 0] });
    const n1 = new MockNode({ id: 'c_1', loc: [0.008, 0] }); // untagged orphan -> should be deleted
    const n2 = new MockNode({ id: 'c_2', loc: [0.01, 0.003], tags: { natural: 'tree' } }); // tagged -> must survive
    const n3 = new MockNode({ id: 'c_3', loc: [0.01, 0.007] }); // shared with path -> must survive
    const n4 = new MockNode({ id: 'c_4', loc: [0.008, 0.01] }); // untagged orphan -> should be deleted
    const n5 = new MockNode({ id: 'c_5', loc: [0, 0.01] });
    const circle = new MockWay({
      id: 'w_circle',
      nodes: [n0.id, n1.id, n2.id, n3.id, n4.id, n5.id, n0.id],
      tags: { landuse: 'meadow' },
    });
    const pathEnd = new MockNode({ id: 'p_end', loc: [0.015, 0.007] });
    const footpath = new MockWay({
      id: 'w_path',
      nodes: [n3.id, pathEnd.id],
      tags: { highway: 'footway' },
    });
    entities.push(n0, n1, n2, n3, n4, n5, circle, pathEnd, footpath);

    const cutter = addClosedRect(entities, 'w_forest', 0.005, -0.002, 0.014, 0.012, {
      landuse: 'forest',
    });
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(circle, graph)!;
    const cutterTarget = extractSliceTarget(cutter, graph)!;
    const subRes = subtractArea(target, [cutterTarget]);

    const actRes = createSubtractActions(mockId, graph, target, [cutterTarget], subRes, {
      shareVertices: true,
    });
    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    // Untagged carved-away vertices are removed (no stray empty points!)
    expect(next.hasEntity('c_1')).toBeUndefined();
    expect(next.hasEntity('c_4')).toBeUndefined();

    // Surviving boundary vertices, tagged nodes, and shared nodes remain intact
    expect(next.hasEntity('c_0')).toBeDefined();
    expect(next.hasEntity('c_5')).toBeDefined();
    expect(next.hasEntity('c_2')).toBeDefined();
    expect(next.hasEntity('c_3')).toBeDefined();
  });

  test('removes orphaned untagged nodes of a swallowed untagged multipolygon hole', () => {
    const entities: IdEntity[] = [];
    const outer = addClosedRect(entities, 'w_outer', 0, 0, 0.01, 0.01, {});
    const hole = addClosedRect(entities, 'w_hole', 0.005, 0.003, 0.008, 0.007, {});
    const mp = new MockRelation({
      id: 'r_forest',
      tags: { type: 'multipolygon', landuse: 'forest' },
      members: [
        { type: 'way', id: outer.id, role: 'outer' },
        { type: 'way', id: hole.id, role: 'inner' },
      ],
    });
    const cutter = addClosedRect(entities, 'w_cut', 0.004, -0.001, 0.012, 0.011, {
      landuse: 'residential',
    });
    entities.push(mp);
    const graph = new MockGraph(entities);

    const target = extractSliceTarget(mp, graph)!;
    const cutterTarget = extractSliceTarget(cutter, graph)!;
    const subRes = subtractArea(target, [cutterTarget]);

    const actRes = createSubtractActions(mockId, graph, target, [cutterTarget], subRes, {
      shareVertices: true,
    });
    const next = applyActions(graph, actRes.actions);
    assertGraphIntegrity(next);

    // All 4 untagged vertices of the deleted hole way are cleaned up
    expect(next.hasEntity('w_hole_0')).toBeUndefined();
    expect(next.hasEntity('w_hole_1')).toBeUndefined();
    expect(next.hasEntity('w_hole_2')).toBeUndefined();
    expect(next.hasEntity('w_hole_3')).toBeUndefined();
    // Carved-away corners of the outer way are cleaned up too
    expect(next.hasEntity('w_outer_1')).toBeUndefined();
    expect(next.hasEntity('w_outer_2')).toBeUndefined();
  });
});
