import type { OffsetWayResult } from '../../geometry/parallel-way';
import type { IdAction, IdNamespace, NodeId, Tags, WayId } from '../../types/id';
import type { ParallelChain } from './input';

export interface ParallelActionOptions {
  /** When true, copy tags from the primary source way; when false, leave tags empty for iD's preset picker. */
  copyTags: boolean;
}

export interface ParallelActionResult {
  actions: IdAction[];
  createdWayId: WayId | null;
  nodeCount: number;
  hasTags: boolean;
}

/**
 * Builds an atomic list of iD graph actions to create a parallel copy of the source way/chain.
 * Creates brand-new detached OSM nodes and a single new OSM way (closed if the offset is closed).
 */
export function createParallelActions(
  iD: Pick<IdNamespace, 'osmNode' | 'osmWay' | 'actionAddEntity'>,
  chain: ParallelChain,
  offsetResult: OffsetWayResult,
  options: ParallelActionOptions,
): ParallelActionResult {
  const minVerts = offsetResult.isClosed ? 3 : 2;
  if (offsetResult.status !== 'ok' || offsetResult.coords.length < minVerts) {
    return {
      actions: [],
      createdWayId: null,
      nodeCount: 0,
      hasTags: false,
    };
  }

  const actions: IdAction[] = [];
  const nodeIds: NodeId[] = [];

  for (let i = 0; i < offsetResult.coords.length; i++) {
    const loc = offsetResult.coords[i]!;
    const node = new iD.osmNode({ loc: [loc[0], loc[1]] });
    actions.push(iD.actionAddEntity(node));
    nodeIds.push(node.id);
  }

  if (offsetResult.isClosed && nodeIds.length >= 3) {
    nodeIds.push(nodeIds[0]!);
  }

  const tags: Tags = options.copyTags ? { ...chain.primaryTags } : {};
  const way = new iD.osmWay({
    nodes: nodeIds,
    tags,
  });
  actions.push(iD.actionAddEntity(way));

  return {
    actions,
    createdWayId: way.id,
    nodeCount: offsetResult.coords.length,
    hasTags: Object.keys(tags).length > 0,
  };
}
