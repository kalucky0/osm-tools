import type { EnclosedRegion, ResolvedRing } from '../../geometry/enclosed-region';
import type {
  EntityId,
  IdAction,
  IdGraph,
  IdNamespace,
  IdNode,
  IdRelationMember,
  NodeId,
} from '../../types/id';

export interface FillActionOptions {
  /** When true, reuse existing OSM vertices (and existing closed inner ways for multipolygons). */
  shareVertices: boolean;
}

export interface FillActionResult {
  actions: IdAction[];
  createdEntityId: EntityId;
  isMultipolygon: boolean;
  reusedNodeCount: number;
  createdNodeCount: number;
  reusedInnerWayCount: number;
}

/**
 * Builds an atomic list of iD graph actions to create either:
 * - A simple closed area way (`area=yes`) when there are no interior islands, OR
 * - A multipolygon relation (`type=multipolygon`) with outer and inner way members
 *   when interior islands are enclosed inside the region.
 */
export function createFillActions(
  iD: Pick<IdNamespace, 'osmNode' | 'osmWay' | 'osmRelation' | 'actionAddEntity'>,
  graph: IdGraph,
  region: EnclosedRegion,
  options: FillActionOptions,
): FillActionResult {
  const actions: IdAction[] = [];
  const createdByPlanarVertex = new Map<number, IdNode>();
  let reusedNodeCount = 0;
  let createdNodeCount = 0;
  let reusedInnerWayCount = 0;

  function resolveRingNodeIds(ring: ResolvedRing): NodeId[] {
    const nodeIds: NodeId[] = [];
    for (let i = 0; i < ring.vertices.length; i++) {
      const rv = ring.vertices[i]!;
      const pvid = ring.planarVertexIds[i]!;

      if (options.shareVertices && rv.osmNodeId && graph.hasEntity(rv.osmNodeId)) {
        nodeIds.push(rv.osmNodeId);
        reusedNodeCount++;
        continue;
      }

      const existingNew = createdByPlanarVertex.get(pvid);
      if (existingNew) {
        nodeIds.push(existingNew.id);
        continue;
      }

      const newNode = new iD.osmNode({ loc: [rv.lonLat[0], rv.lonLat[1]] });
      actions.push(iD.actionAddEntity(newNode));
      createdByPlanarVertex.set(pvid, newNode);
      nodeIds.push(newNode.id);
      createdNodeCount++;
    }

    // Close the ring by repeating the first node ID
    if (nodeIds.length > 0) {
      nodeIds.push(nodeIds[0]!);
    }
    return nodeIds;
  }

  // Simple closed area way (no inner holes)
  if (region.inners.length === 0) {
    const outerNodes = resolveRingNodeIds(region.outer);
    const way = new iD.osmWay({
      nodes: outerNodes,
      tags: { area: 'yes' },
    });
    actions.push(iD.actionAddEntity(way));

    return {
      actions,
      createdEntityId: way.id,
      isMultipolygon: false,
      reusedNodeCount,
      createdNodeCount,
      reusedInnerWayCount: 0,
    };
  }

  // Multipolygon relation with outer ring + inner hole rings
  const members: IdRelationMember[] = [];

  const outerNodes = resolveRingNodeIds(region.outer);
  const outerWay = new iD.osmWay({
    nodes: outerNodes,
    tags: {},
  });
  actions.push(iD.actionAddEntity(outerWay));
  members.push({ type: 'way', id: outerWay.id, role: 'outer' });

  for (let i = 0; i < region.inners.length; i++) {
    const innerRing = region.inners[i]!;

    // In shared mode, reuse an existing closed OSM way directly as the `inner` member
    // (standard OSM multipolygon practice — avoids duplicating buildings/ponds)
    if (
      options.shareVertices &&
      innerRing.matchingClosedWayId &&
      graph.hasEntity(innerRing.matchingClosedWayId)
    ) {
      members.push({
        type: 'way',
        id: innerRing.matchingClosedWayId,
        role: 'inner',
      });
      reusedInnerWayCount++;
    } else {
      const innerNodes = resolveRingNodeIds(innerRing);
      const innerWay = new iD.osmWay({
        nodes: innerNodes,
        tags: {},
      });
      actions.push(iD.actionAddEntity(innerWay));
      members.push({ type: 'way', id: innerWay.id, role: 'inner' });
    }
  }

  const relation = new iD.osmRelation({
    members,
    tags: { type: 'multipolygon' },
  });
  actions.push(iD.actionAddEntity(relation));

  return {
    actions,
    createdEntityId: relation.id,
    isMultipolygon: true,
    reusedNodeCount,
    createdNodeCount,
    reusedInnerWayCount,
  };
}
