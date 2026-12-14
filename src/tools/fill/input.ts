import type { InputNode, InputWay } from '../../geometry/planar';
import type { Vec2 } from '../../geometry/vec';
import type { IdEntity, IdExtent, IdGraph, IdNode, IdWay } from '../../types/id';

export function extentContainsExtent(outer: [Vec2, Vec2], inner: IdExtent): boolean {
  return (
    inner[0][0] >= outer[0][0] && inner[0][1] >= outer[0][1] && inner[1][0] <= outer[1][0] && inner[1][1] <= outer[1][1]
  );
}

export function padExtentTuple(ext: IdExtent, ratio: number): [Vec2, Vec2] {
  const dx = Math.max(1e-5, ext[1][0] - ext[0][0]) * ratio;
  const dy = Math.max(1e-5, ext[1][1] - ext[0][1]) * ratio;
  return [
    [ext[0][0] - dx, ext[0][1] - dy],
    [ext[1][0] + dx, ext[1][1] + dy],
  ];
}

// Lifecycle values for ways that are not (or no longer) on the ground
const NOT_BUILT = new Set(['proposed', 'abandoned', 'razed', 'dismantled']);

function isRoad(way: IdWay): boolean {
  const kind = way.tags.highway || way.tags.railway;
  return kind !== undefined && kind !== '' && !NOT_BUILT.has(kind) && !way.isArea();
}

/**
 * Converts iD ways into the plain input the planar geometry code works on.
 * `roads` holds the highway and railway lines among `ways`.
 */
export function toInputWays(entities: readonly IdEntity[], graph: IdGraph): { ways: InputWay[]; roads: InputWay[] } {
  const ways: InputWay[] = [];
  const roads: InputWay[] = [];
  for (let i = 0; i < entities.length; i++) {
    const entity = entities[i]!;
    if (entity.type !== 'way') continue;
    const way = entity as IdWay;
    if (way.nodes.length < 2) continue;

    let childNodes: IdNode[];
    try {
      childNodes = graph.childNodes(way);
    } catch {
      continue;
    }

    const nodes: InputNode[] = [];
    for (let k = 0; k < childNodes.length; k++) {
      const n = childNodes[k];
      if (!n?.loc || n.isDegenerate()) continue;
      nodes.push({ id: n.id, loc: n.loc });
    }

    if (nodes.length >= 2) {
      const inputWay: InputWay = { id: way.id, nodes, isClosed: way.isClosed() };
      ways.push(inputWay);
      if (isRoad(way)) roads.push(inputWay);
    }
  }
  return { ways, roads };
}
