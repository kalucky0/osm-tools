import type {
  BoundarySplit,
  SlicePiece,
  SliceResult,
  SliceRing,
} from '../../geometry/slice-area';
import type {
  EntityId,
  IdAction,
  IdGraph,
  IdNamespace,
  IdNode,
  IdRelation,
  IdRelationMember,
  IdWay,
  NodeId,
  Tags,
  WayId,
} from '../../types/id';
import type { SliceTarget } from './input';

export interface SliceActionResult {
  actions: IdAction[];
  /** Entity IDs of all resulting sliced areas (to select in iD) */
  resultEntityIds: EntityId[];
  /** Number of newly created OSM nodes (boundary intersections + interior cut bends) */
  createdNodeCount: number;
  /** Number of adjacent / tagged ways updated with newly inserted boundary split nodes */
  updatedNeighborWayCount: number;
}

type SplitSegmentMap = Map<string, { forwardNodeA: NodeId; nodeIds: NodeId[] }>;

function undirectedSegKey(a: NodeId, b: NodeId): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/**
 * Inserts newly created split nodes into a way's node list along any segment matching
 * `splitMap`. Works for both closed and open ways, preserving closure and ordering.
 * Returns `null` if no segment of `nodes` was affected.
 */
function applyBoundarySplitsToNodes(
  nodes: readonly NodeId[],
  splitMap: SplitSegmentMap,
): NodeId[] | null {
  if (nodes.length < 2 || splitMap.size === 0) return null;

  let changed = false;
  const out: NodeId[] = [nodes[0]!];

  for (let i = 0; i < nodes.length - 1; i++) {
    const a = nodes[i]!;
    const b = nodes[i + 1]!;
    const entry = splitMap.get(undirectedSegKey(a, b));
    if (entry && entry.nodeIds.length > 0) {
      changed = true;
      if (a === entry.forwardNodeA) {
        for (let k = 0; k < entry.nodeIds.length; k++) {
          out.push(entry.nodeIds[k]!);
        }
      } else {
        for (let k = entry.nodeIds.length - 1; k >= 0; k--) {
          out.push(entry.nodeIds[k]!);
        }
      }
    }
    out.push(b);
  }

  return changed ? out : null;
}

function updateWayAction(wayId: WayId, attrs: Partial<{ nodes: NodeId[]; tags: Tags }>): IdAction {
  return (g) => {
    const cur = g.hasEntity(wayId);
    if (!cur || cur.type !== 'way') return g;
    return g.replace(cur.update(attrs));
  };
}

function updateRelationAction(
  relId: EntityId,
  attrs: Partial<{ members: IdRelationMember[]; tags: Tags }>,
): IdAction {
  return (g) => {
    const cur = g.hasEntity(relId);
    if (!cur || cur.type !== 'relation') return g;
    return g.replace(cur.update(attrs));
  };
}

type PieceMember = { type: 'way' | 'relation'; id: EntityId };

/**
 * Adds `added` right after every membership of `original` in `rel`, with the same role.
 * Drops `original` itself when `keepOriginal` is false.
 */
function addPiecesToRelationAction(
  rel: IdRelation,
  original: PieceMember,
  keepOriginal: boolean,
  added: readonly PieceMember[],
): IdAction {
  const members: IdRelationMember[] = [];
  for (const m of rel.members) {
    if (m.type !== original.type || m.id !== original.id) {
      members.push(m);
      continue;
    }
    if (keepOriginal) members.push(m);
    for (const p of added) {
      members.push({ type: p.type, id: p.id, role: m.role });
    }
  }
  return updateRelationAction(rel.id, { members });
}

function removeEntityAction(id: EntityId): IdAction {
  return (g) => {
    const cur = g.hasEntity(id);
    return cur ? g.remove(cur) : g;
  };
}

function hasOnlyTypeTag(tags: Tags): boolean {
  const keys = Object.keys(tags);
  return keys.length === 0 || (keys.length === 1 && keys[0] === 'type');
}

/**
 * Builds an atomic list of iD graph actions to slice `target` (a simple closed area way
 * or a multipolygon relation) into its resulting adjacent areas sharing the cut boundary.
 *
 * Guarantees:
 * - Preserves existing entity ID/history for the largest (or hole-retaining) piece
 * - Shares every cut vertex & intersection node between adjacent pieces
 * - Inserts boundary split nodes into adjacent ways sharing split edges (and tagged
 *   inner/outer ways that were crossed by the cut) so OSM topology stays intact
 * - Protects parent multipolygon relations if the sliced way is an inner/outer member
 * - Cleans up orphaned untagged outer/inner ways and unnecessary multipolygon relations
 * - Orders all actions (nodes -> ways -> relations -> removals) for clean graph integrity
 */
export function createSliceActions(
  iD: Pick<IdNamespace, 'osmNode' | 'osmWay' | 'osmRelation' | 'actionAddEntity'>,
  graph: IdGraph,
  target: SliceTarget,
  sliceResult: SliceResult,
): SliceActionResult {
  const nodeActions: IdAction[] = [];
  const wayActions: IdAction[] = [];
  const relationActions: IdAction[] = [];
  const cleanupActions: IdAction[] = [];

  const createdByPlanarVertex = new Map<number, IdNode>();
  let createdNodeCount = 0;

  function ensurePlanarNode(planarVertexId: number, lonLat: [number, number]): NodeId {
    const existing = createdByPlanarVertex.get(planarVertexId);
    if (existing) return existing.id;
    const node = new iD.osmNode({ loc: [lonLat[0], lonLat[1]] });
    nodeActions.push(iD.actionAddEntity(node));
    createdByPlanarVertex.set(planarVertexId, node);
    createdNodeCount++;
    return node.id;
  }

  function resolveRingNodeIds(ring: SliceRing): NodeId[] {
    const nodeIds: NodeId[] = [];
    for (let i = 0; i < ring.vertices.length; i++) {
      const rv = ring.vertices[i]!;
      const pvid = ring.planarVertexIds[i]!;
      if (rv.osmNodeId && graph.hasEntity(rv.osmNodeId)) {
        nodeIds.push(rv.osmNodeId);
      } else {
        nodeIds.push(ensurePlanarNode(pvid, rv.lonLat));
      }
    }
    if (nodeIds.length > 0) {
      nodeIds.push(nodeIds[0]!);
    }
    return nodeIds;
  }

  // Pre-resolve every ring's node IDs so all new nodes exist in `createdByPlanarVertex`
  const pieces = sliceResult.pieces;
  const resolvedOuterNodes: NodeId[][] = pieces.map((p) => resolveRingNodeIds(p.outer));
  const resolvedHoleNodes: NodeId[][][] = pieces.map((p) =>
    p.holes.map((h) => resolveRingNodeIds(h.ring)),
  );

  // Build lookup map of resolved boundary splits for updating sibling/tagged ways
  const splitMap: SplitSegmentMap = new Map();
  for (let i = 0; i < sliceResult.boundarySplits.length; i++) {
    const bs: BoundarySplit = sliceResult.boundarySplits[i]!;
    const splitNodeIds: NodeId[] = [];
    for (let k = 0; k < bs.splits.length; k++) {
      const s = bs.splits[k]!;
      const created = createdByPlanarVertex.get(s.planarVertexId);
      if (created) {
        splitNodeIds.push(created.id);
      }
    }
    if (splitNodeIds.length > 0) {
      splitMap.set(undirectedSegKey(bs.nodeA, bs.nodeB), {
        forwardNodeA: bs.nodeA,
        nodeIds: splitNodeIds,
      });
    }
  }

  const replacedOrDeletedWayIds = new Set<WayId>();
  const resultEntityIds: EntityId[] = [];

  if (target.entityType === 'way') {
    const origWay = graph.entity(target.entityId) as IdWay;
    replacedOrDeletedWayIds.add(origWay.id);
    const areaTags: Tags = { ...origWay.tags };

    // Protect parent relations referencing `origWay`
    const parentRels = graph.parentRelations(origWay);
    const parentMultipolygons = parentRels.filter((rel) => rel.isMultipolygon());
    const parentOtherRels = parentRels.filter((rel) => !rel.isMultipolygon());

    // If `origWay` is a member (e.g. `inner` hole) of a parent multipolygon, keep the parent
    // multipolygon valid by creating a dedicated untagged perimeter way with the split nodes.
    if (parentMultipolygons.length > 0) {
      const perimeterNodes =
        applyBoundarySplitsToNodes(origWay.nodes, splitMap) ?? [...origWay.nodes];
      const perimeterWay = new iD.osmWay({ nodes: perimeterNodes, tags: {} });
      wayActions.push(iD.actionAddEntity(perimeterWay));

      for (let i = 0; i < parentMultipolygons.length; i++) {
        const parentRel = parentMultipolygons[i]!;
        const updatedMembers = parentRel.members.map((m) =>
          m.type === 'way' && m.id === origWay.id ? { ...m, id: perimeterWay.id } : m,
        );
        relationActions.push(updateRelationAction(parentRel.id, { members: updatedMembers }));
      }
    }

    // Build piece entities: build hole-free pieces first so loop-cut holes can reuse their way IDs
    const pieceEntityIds: Array<EntityId | null> = new Array(pieces.length).fill(null);
    const pieceSimpleWayIds: Array<WayId | null> = new Array(pieces.length).fill(null);

    // Choose which piece reuses `origWay.id`: prefer piece 0 (largest)
    const origWayOwnerIdx = 0;

    // Pass 1: hole-free pieces -> simple closed ways
    for (let i = 0; i < pieces.length; i++) {
      if (pieces[i]!.holes.length > 0) continue;
      if (i === origWayOwnerIdx) {
        wayActions.push(updateWayAction(origWay.id, { nodes: resolvedOuterNodes[i]! }));
        pieceEntityIds[i] = origWay.id;
        pieceSimpleWayIds[i] = origWay.id;
      } else {
        const newWay = new iD.osmWay({
          nodes: resolvedOuterNodes[i]!,
          tags: { ...areaTags },
        });
        wayActions.push(iD.actionAddEntity(newWay));
        pieceEntityIds[i] = newWay.id;
        pieceSimpleWayIds[i] = newWay.id;
      }
    }

    // Pass 2: pieces with holes (e.g., closed-loop cut inside simple way) -> multipolygon relations
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.holes.length === 0) continue;

      let outerWayId: WayId;
      if (i === origWayOwnerIdx) {
        // Move tags from origWay onto the new multipolygon relation
        wayActions.push(
          updateWayAction(origWay.id, { nodes: resolvedOuterNodes[i]!, tags: {} }),
        );
        outerWayId = origWay.id;
      } else {
        const outerWay = new iD.osmWay({ nodes: resolvedOuterNodes[i]!, tags: {} });
        wayActions.push(iD.actionAddEntity(outerWay));
        outerWayId = outerWay.id;
      }

      const members: IdRelationMember[] = [{ type: 'way', id: outerWayId, role: 'outer' }];
      for (let h = 0; h < piece.holes.length; h++) {
        const hole = piece.holes[h]!;
        const matchedWayId =
          hole.matchingPieceIndex !== null ? pieceSimpleWayIds[hole.matchingPieceIndex] : null;
        if (matchedWayId) {
          members.push({ type: 'way', id: matchedWayId, role: 'inner' });
        } else {
          const innerWay = new iD.osmWay({ nodes: resolvedHoleNodes[i]![h]!, tags: {} });
          wayActions.push(iD.actionAddEntity(innerWay));
          members.push({ type: 'way', id: innerWay.id, role: 'inner' });
        }
      }

      const rel = new iD.osmRelation({
        members,
        tags: { ...areaTags, type: 'multipolygon' },
      });
      relationActions.push(iD.actionAddEntity(rel));
      pieceEntityIds[i] = rel.id;
    }

    for (let i = 0; i < pieceEntityIds.length; i++) {
      if (pieceEntityIds[i]) resultEntityIds.push(pieceEntityIds[i]!);
    }

    // Add the new pieces to any non-multipolygon parent relations (e.g. `type=site`).
    // If `origWay` became the untagged outer of a new multipolygon, that relation replaces it.
    const keepsOrigWay = pieceEntityIds.includes(origWay.id);
    const addedPieces: PieceMember[] = [];
    for (let i = 0; i < pieceEntityIds.length; i++) {
      const eid = pieceEntityIds[i];
      if (!eid || eid === origWay.id) continue;
      addedPieces.push({ type: pieceSimpleWayIds[i] ? 'way' : 'relation', id: eid });
    }
    for (const rel of parentOtherRels) {
      relationActions.push(
        addPiecesToRelationAction(rel, { type: 'way', id: origWay.id }, keepsOrigWay, addedPieces),
      );
    }
  } else {
    // Target is a Multipolygon Relation
    const origRel = graph.entity(target.entityId) as IdRelation;
    const areaTags: Tags = { ...target.areaTags };
    const relTags: Tags = hasOnlyTypeTag(origRel.tags)
      ? { ...areaTags, type: 'multipolygon' }
      : { ...origRel.tags, type: 'multipolygon' };

    const nonWayMembers = origRel.members.filter((m) => m.type !== 'way');

    // Track which original member ways are kept unchanged by untouched outer/inner rings
    const keptWayIds = new Set<WayId>();
    const untouchedPieceIndices: number[] = [];
    const slicedPieceIndices: number[] = [];

    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      // An outer ring that only gained a loop-cut hole still matches its original ring
      const isUntouched =
        piece.untouchedOuterIndex !== null &&
        piece.holes.every((h) => h.originalInnerIndex !== null);
      if (isUntouched) {
        untouchedPieceIndices.push(i);
        for (const wid of target.outerRings[piece.untouchedOuterIndex!]!.sourceWayIds) {
          keptWayIds.add(wid);
        }
      } else {
        slicedPieceIndices.push(i);
      }

      for (let h = 0; h < piece.holes.length; h++) {
        const origInnerIdx = piece.holes[h]!.originalInnerIndex;
        if (origInnerIdx !== null) {
          for (const wid of target.innerRings[origInnerIdx]!.sourceWayIds) {
            keptWayIds.add(wid);
          }
        }
      }
    }

    // Collect reusable/deletable untagged ways that belonged exclusively to `origRel`
    const isOldStyleSingleOuter =
      hasOnlyTypeTag(origRel.tags) &&
      target.outerRings.length === 1 &&
      target.outerRings[0]!.sourceWayIds.length === 1;

    const isExclusiveDisposableWay = (wayId: WayId, allowLegacyOuterTags: boolean): boolean => {
      if (keptWayIds.has(wayId)) return false;
      const ent = graph.hasEntity(wayId);
      if (!ent || ent.type !== 'way') return false;
      const hasTags = Object.keys(ent.tags).length > 0;
      if (hasTags && !allowLegacyOuterTags) return false;
      const parentRels = graph.parentRelations(ent);
      return parentRels.length === 1 && parentRels[0]!.id === origRel.id;
    };

    const reusableWayPool: WayId[] = [];
    const disposableInnerWays: WayId[] = [];
    const seenPool = new Set<WayId>();

    for (const ring of target.outerRings) {
      for (const wid of ring.sourceWayIds) {
        if (seenPool.has(wid)) continue;
        if (isExclusiveDisposableWay(wid, isOldStyleSingleOuter)) {
          seenPool.add(wid);
          reusableWayPool.push(wid);
          replacedOrDeletedWayIds.add(wid);
        }
      }
    }
    for (const ring of target.innerRings) {
      for (const wid of ring.sourceWayIds) {
        if (seenPool.has(wid)) continue;
        if (isExclusiveDisposableWay(wid, false)) {
          seenPool.add(wid);
          disposableInnerWays.push(wid);
          replacedOrDeletedWayIds.add(wid);
        }
      }
    }

    const takeReusableOrCreateWay = (nodes: NodeId[], tags: Tags): WayId => {
      const reusedId = reusableWayPool.shift();
      if (reusedId) {
        wayActions.push(updateWayAction(reusedId, { nodes, tags }));
        return reusedId;
      }
      const newWay = new iD.osmWay({ nodes, tags });
      wayActions.push(iD.actionAddEntity(newWay));
      return newWay.id;
    };

    const buildHoleMembers = (
      pieceIndex: number,
      pieceOuterWayIds: Array<WayId | null>,
    ): IdRelationMember[] => {
      const piece = pieces[pieceIndex]!;
      const members: IdRelationMember[] = [];
      for (let h = 0; h < piece.holes.length; h++) {
        const hole = piece.holes[h]!;
        if (hole.originalInnerIndex !== null) {
          for (const wid of target.innerRings[hole.originalInnerIndex]!.sourceWayIds) {
            members.push({ type: 'way', id: wid, role: 'inner' });
          }
        } else if (
          hole.matchingPieceIndex !== null &&
          pieceOuterWayIds[hole.matchingPieceIndex]
        ) {
          members.push({
            type: 'way',
            id: pieceOuterWayIds[hole.matchingPieceIndex]!,
            role: 'inner',
          });
        } else {
          const innerWay = new iD.osmWay({ nodes: resolvedHoleNodes[pieceIndex]![h]!, tags: {} });
          wayActions.push(iD.actionAddEntity(innerWay));
          members.push({ type: 'way', id: innerWay.id, role: 'inner' });
        }
      }
      return members;
    };

    const hasUntouchedOuters = untouchedPieceIndices.length > 0;
    const origRelParents = graph.parentRelations(origRel);
    const origRelHasParents = origRelParents.length > 0;
    const addedPieces: PieceMember[] = [];

    if (hasUntouchedOuters) {
      // Keep all untouched outer rings + largest sliced piece in `origRel`;
      // emit remaining sliced pieces as standalone areas/multipolygons.
      const primarySlicedIdx = slicedPieceIndices[0]!;
      const standaloneIndices = slicedPieceIndices.slice(1);

      const pieceOuterWayIds: Array<WayId | null> = new Array(pieces.length).fill(null);
      const standaloneEntityIds: EntityId[] = [];

      // Pass 1: hole-free standalone pieces
      for (const idx of standaloneIndices) {
        if (pieces[idx]!.holes.length > 0) continue;
        const wayId = takeReusableOrCreateWay(resolvedOuterNodes[idx]!, { ...areaTags });
        pieceOuterWayIds[idx] = wayId;
        standaloneEntityIds.push(wayId);
        addedPieces.push({ type: 'way', id: wayId });
      }

      // Create every outer way before building holes, so loop-cut holes can reuse them
      const holedStandaloneIndices = standaloneIndices.filter((idx) => pieces[idx]!.holes.length > 0);
      for (const idx of holedStandaloneIndices) {
        pieceOuterWayIds[idx] = takeReusableOrCreateWay(resolvedOuterNodes[idx]!, {});
      }
      pieceOuterWayIds[primarySlicedIdx] = takeReusableOrCreateWay(
        resolvedOuterNodes[primarySlicedIdx]!,
        {},
      );

      // Pass 2: standalone pieces with holes
      for (const idx of holedStandaloneIndices) {
        const members: IdRelationMember[] = [
          { type: 'way', id: pieceOuterWayIds[idx]!, role: 'outer' },
          ...buildHoleMembers(idx, pieceOuterWayIds),
        ];
        const newRel = new iD.osmRelation({ members, tags: { ...relTags } });
        relationActions.push(iD.actionAddEntity(newRel));
        standaloneEntityIds.push(newRel.id);
        addedPieces.push({ type: 'relation', id: newRel.id });
      }

      // Update `origRel` with untouched outers + primary sliced piece
      const updatedMembers: IdRelationMember[] = [];
      for (const idx of untouchedPieceIndices) {
        const origOuterIdx = pieces[idx]!.untouchedOuterIndex!;
        for (const wid of target.outerRings[origOuterIdx]!.sourceWayIds) {
          updatedMembers.push({ type: 'way', id: wid, role: 'outer' });
        }
        updatedMembers.push(...buildHoleMembers(idx, pieceOuterWayIds));
      }

      updatedMembers.push({ type: 'way', id: pieceOuterWayIds[primarySlicedIdx]!, role: 'outer' });
      updatedMembers.push(...buildHoleMembers(primarySlicedIdx, pieceOuterWayIds));
      updatedMembers.push(...nonWayMembers);

      relationActions.push(
        updateRelationAction(origRel.id, { members: updatedMembers, tags: relTags }),
      );

      resultEntityIds.push(origRel.id, ...standaloneEntityIds);
    } else {
      // Every outer ring was sliced.
      // Prefer keeping `origRel` for the largest piece that still has holes.
      let relOwnerIdx = pieces.findIndex((p) => p.holes.length > 0);
      if (relOwnerIdx === -1 && origRelHasParents) {
        // Original relation is referenced by a parent relation — keep it on piece 0
        relOwnerIdx = 0;
      }

      const pieceEntityIds: Array<EntityId | null> = new Array(pieces.length).fill(null);
      const pieceOuterWayIds: Array<WayId | null> = new Array(pieces.length).fill(null);

      // Pass 1: hole-free pieces (that don't keep `origRel`) -> simple closed ways
      for (let i = 0; i < pieces.length; i++) {
        if (i === relOwnerIdx || pieces[i]!.holes.length > 0) continue;
        const wayId = takeReusableOrCreateWay(resolvedOuterNodes[i]!, { ...areaTags });
        pieceEntityIds[i] = wayId;
        pieceOuterWayIds[i] = wayId;
        addedPieces.push({ type: 'way', id: wayId });
      }

      // Create every outer way before building holes, so loop-cut holes can reuse them
      const relationIndices: number[] = [];
      for (let i = 0; i < pieces.length; i++) {
        if (pieceEntityIds[i] !== null) continue;
        relationIndices.push(i);
        pieceOuterWayIds[i] = takeReusableOrCreateWay(resolvedOuterNodes[i]!, {});
      }

      // Pass 2: pieces with holes (or `relOwnerIdx`) -> multipolygon relations
      for (const i of relationIndices) {
        const members: IdRelationMember[] = [
          { type: 'way', id: pieceOuterWayIds[i]!, role: 'outer' },
          ...buildHoleMembers(i, pieceOuterWayIds),
        ];

        if (i === relOwnerIdx) {
          members.push(...nonWayMembers);
          relationActions.push(
            updateRelationAction(origRel.id, { members, tags: relTags }),
          );
          pieceEntityIds[i] = origRel.id;
        } else {
          const newRel = new iD.osmRelation({ members, tags: { ...relTags } });
          relationActions.push(iD.actionAddEntity(newRel));
          pieceEntityIds[i] = newRel.id;
          addedPieces.push({ type: 'relation', id: newRel.id });
        }
      }

      if (relOwnerIdx === -1) {
        // Neither piece needs a multipolygon relation anymore -> remove `origRel`
        cleanupActions.push(removeEntityAction(origRel.id));
      }

      for (let i = 0; i < pieceEntityIds.length; i++) {
        if (pieceEntityIds[i]) resultEntityIds.push(pieceEntityIds[i]!);
      }
    }

    // `origRel` is only removed when it has no parents, so it always stays next to the new pieces
    for (const parent of origRelParents) {
      relationActions.push(
        addPiecesToRelationAction(parent, { type: 'relation', id: origRel.id }, true, addedPieces),
      );
    }

    // Remove any leftover unused untagged outer/inner ways that belonged solely to `origRel`
    for (const wid of reusableWayPool) {
      cleanupActions.push(removeEntityAction(wid));
    }
    for (const wid of disposableInnerWays) {
      cleanupActions.push(removeEntityAction(wid));
    }
  }

  // Insert boundary split nodes into all other ways sharing split segments
  // (adjacent landuse/road ways, tagged inner holes that were crossed, tagged outer borders)
  let updatedNeighborWayCount = 0;
  if (splitMap.size > 0) {
    const candidateNeighborWays = new Map<WayId, IdWay>();
    for (let i = 0; i < sliceResult.boundarySplits.length; i++) {
      const bs = sliceResult.boundarySplits[i]!;
      const entA = graph.hasEntity(bs.nodeA);
      if (!entA) continue;
      const parents = graph.parentWays(entA);
      for (let p = 0; p < parents.length; p++) {
        const w = parents[p]!;
        if (replacedOrDeletedWayIds.has(w.id)) continue;
        candidateNeighborWays.set(w.id, w);
      }
    }

    for (const neighborWay of candidateNeighborWays.values()) {
      const updatedNodes = applyBoundarySplitsToNodes(neighborWay.nodes, splitMap);
      if (updatedNodes) {
        wayActions.push(updateWayAction(neighborWay.id, { nodes: updatedNodes }));
        updatedNeighborWayCount++;
      }
    }
  }

  return {
    actions: [...nodeActions, ...wayActions, ...relationActions, ...cleanupActions],
    resultEntityIds,
    createdNodeCount,
    updatedNeighborWayCount,
  };
}
