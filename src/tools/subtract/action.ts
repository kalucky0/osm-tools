import type {
  SubtractBoundarySplit,
  SubtractResult,
  SubtractRing,
} from '../../geometry/subtract-area';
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
import type { SliceTarget } from '../slice/input';

export interface SubtractActionOptions {
  /**
   * When true (default), shares vertices with cutter ways, reuses closed cutter rings
   * directly as `inner`/`outer` multipolygon members, and inserts boundary intersection
   * nodes into cutter & adjacent ways.
   * When false (detached), keeps `target`'s untouched vertices but creates fresh detached
   * nodes along cutter borders and leaves cutter ways completely unmodified.
   */
  shareVertices: boolean;
}

export interface SubtractActionResult {
  actions: IdAction[];
  /** Entity IDs of all resulting areas/multipolygons (to select in iD) */
  resultEntityIds: EntityId[];
  /** Number of newly created OSM nodes */
  createdNodeCount: number;
  /** Number of cutter/adjacent ways updated with boundary split nodes */
  updatedNeighborWayCount: number;
  /** True when the result is (or became) a multipolygon relation */
  isMultipolygon: boolean;
}

type SplitSegmentMap = Map<string, { forwardNodeA: NodeId; nodeIds: NodeId[] }>;

function undirectedSegKey(a: NodeId, b: NodeId): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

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
      const toInsert =
        a === entry.forwardNodeA ? entry.nodeIds : [...entry.nodeIds].reverse();
      for (let k = 0; k < toInsert.length; k++) {
        const nid = toInsert[k]!;
        if (nid !== a && nid !== b && nid !== out[out.length - 1]) {
          out.push(nid);
          changed = true;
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

function removeEntityAction(id: EntityId): IdAction {
  return (g) => {
    const cur = g.hasEntity(id);
    return cur ? g.remove(cur) : g;
  };
}

/**
 * Removes any untagged node from `candidateNodeIds` that is no longer referenced
 * by any way or relation in the resulting graph (prevents orphaned empty points
 * along carved-away portions of a target boundary or deleted inner/outer ways).
 */
function removeOrphanedNodesAction(candidateNodeIds: readonly NodeId[]): IdAction {
  return (g) => {
    let next = g;
    for (let i = 0; i < candidateNodeIds.length; i++) {
      const ent = next.hasEntity(candidateNodeIds[i]!);
      if (!ent || ent.type !== 'node') continue;
      if (Object.keys(ent.tags).length > 0) continue;
      if (next.parentWays(ent).length > 0) continue;
      if (next.parentRelations(ent).length > 0) continue;
      next = next.remove(ent);
    }
    return next;
  };
}

type PieceMember = { type: 'way' | 'relation'; id: EntityId };

function updateParentRelationMembershipAction(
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

function hasOnlyTypeTag(tags: Tags): boolean {
  const keys = Object.keys(tags);
  return keys.length === 0 || (keys.length === 1 && keys[0] === 'type');
}

/**
 * Builds an atomic list of iD graph actions to subtract `cutters` from `target`
 * (`target \ union(cutters)`).
 */
export function createSubtractActions(
  iD: Pick<IdNamespace, 'osmNode' | 'osmWay' | 'osmRelation' | 'actionAddEntity'>,
  graph: IdGraph,
  target: SliceTarget,
  cutters: readonly SliceTarget[],
  subtractResult: SubtractResult,
  options: SubtractActionOptions = { shareVertices: true },
): SubtractActionResult {
  const { shareVertices } = options;

  if (subtractResult.status !== 'ok' || subtractResult.pieces.length === 0) {
    return {
      actions: [],
      resultEntityIds: [],
      createdNodeCount: 0,
      updatedNeighborWayCount: 0,
      isMultipolygon: false,
    };
  }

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

  function resolveRingNodeIds(ring: SubtractRing): NodeId[] {
    const nodeIds: NodeId[] = [];
    for (let i = 0; i < ring.vertices.length; i++) {
      const rv = ring.vertices[i]!;
      const pvid = ring.planarVertexIds[i]!;
      if (shareVertices) {
        if (rv.osmNodeId && graph.hasEntity(rv.osmNodeId)) {
          nodeIds.push(rv.osmNodeId);
        } else {
          nodeIds.push(ensurePlanarNode(pvid, rv.lonLat));
        }
      } else {
        // Detached mode: preserve target's untouched vertices, but create fresh nodes on cutter borders
        if (!rv.touchesCutter && rv.targetOsmNodeId && graph.hasEntity(rv.targetOsmNodeId)) {
          nodeIds.push(rv.targetOsmNodeId);
        } else {
          nodeIds.push(ensurePlanarNode(pvid, rv.lonLat));
        }
      }
    }
    if (nodeIds.length > 0) {
      nodeIds.push(nodeIds[0]!);
    }
    return nodeIds;
  }

  const cutterWayIds = new Set<WayId>();
  for (let c = 0; c < cutters.length; c++) {
    const cutter = cutters[c]!;
    for (const r of cutter.outerRings) {
      for (const wid of r.sourceWayIds) cutterWayIds.add(wid);
    }
    for (const r of cutter.innerRings) {
      for (const wid of r.sourceWayIds) cutterWayIds.add(wid);
    }
  }

  const pieces = subtractResult.pieces;

  const isRingDetachedFromCutter = (ring: SubtractRing): boolean =>
    !ring.vertices.some((v) => v.touchesCutter);

  const canKeepOriginalOuter = (pieceIdx: number): boolean => {
    const p = pieces[pieceIdx]!;
    if (p.untouchedOuterIndex === null) return false;
    return shareVertices || isRingDetachedFromCutter(p.outer);
  };

  const canKeepOriginalInner = (pieceIdx: number, holeIdx: number): boolean => {
    const h = pieces[pieceIdx]!.holes[holeIdx]!;
    if (h.originalInnerIndex === null) return false;
    return shareVertices || isRingDetachedFromCutter(h.ring);
  };

  // Pre-resolve node IDs ONLY for rings whose ways will actually be created/rewritten
  const resolvedOuterNodes: Array<NodeId[] | null> = pieces.map((p, idx) => {
    if (canKeepOriginalOuter(idx)) return null;
    if (shareVertices && p.matchingCutterRing !== null) return null;
    return resolveRingNodeIds(p.outer);
  });
  const resolvedHoleNodes: Array<Array<NodeId[] | null>> = pieces.map((p, pIdx) =>
    p.holes.map((h, hIdx) => {
      if (canKeepOriginalInner(pIdx, hIdx)) return null;
      if (shareVertices && h.matchingCutterRing !== null) return null;
      return resolveRingNodeIds(h.ring);
    }),
  );

  // Build boundary split lookup map
  const splitMap: SplitSegmentMap = new Map();
  for (let i = 0; i < subtractResult.boundarySplits.length; i++) {
    const bs: SubtractBoundarySplit = subtractResult.boundarySplits[i]!;
    if (!shareVertices && !bs.onTarget) continue;

    const splitNodeIds: NodeId[] = [];
    for (let k = 0; k < bs.splits.length; k++) {
      const s = bs.splits[k]!;
      if (shareVertices) {
        if (s.osmNodeId && graph.hasEntity(s.osmNodeId)) {
          splitNodeIds.push(s.osmNodeId);
        } else {
          const created = createdByPlanarVertex.get(s.planarVertexId);
          if (created) splitNodeIds.push(created.id);
        }
      } else {
        const created = createdByPlanarVertex.get(s.planarVertexId);
        if (created) splitNodeIds.push(created.id);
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
  let isMultipolygon = false;

  if (target.entityType === 'way') {
    const origWay = graph.entity(target.entityId) as IdWay;
    const areaTags: Tags = { ...origWay.tags };

    const parentRels = graph.parentRelations(origWay);
    const parentMultipolygons = parentRels.filter((rel) => rel.isMultipolygon());
    const parentOtherRels = parentRels.filter((rel) => !rel.isMultipolygon());

    const needsMultipolygon =
      pieces.some((p) => p.holes.length > 0) ||
      (shareVertices && pieces.some((p) => p.matchingCutterRing !== null));

    // Pieces are sorted by area, so a donut cutter's island can come before the piece that
    // holds origWay's own boundary. origWay must stay on that piece, not on an island.
    let primaryIdx = pieces.findIndex((p) => p.untouchedOuterIndex !== null);
    if (primaryIdx === -1) {
      primaryIdx = pieces.findIndex((p) => !(shareVertices && p.matchingCutterRing !== null));
    }
    if (primaryIdx === -1) primaryIdx = 0;

    const outerUnchanged = needsMultipolygon && canKeepOriginalOuter(primaryIdx);

    // Protect parent multipolygons if `origWay`'s outer geometry is changing
    if (!outerUnchanged && parentMultipolygons.length > 0) {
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

    if (!needsMultipolygon) {
      // 1 or more hole-free simple closed ways
      replacedOrDeletedWayIds.add(origWay.id);
      const nodes0 = resolvedOuterNodes[0] ?? resolveRingNodeIds(pieces[0]!.outer);
      wayActions.push(updateWayAction(origWay.id, { nodes: nodes0 }));
      resultEntityIds.push(origWay.id);

      const addedPieces: PieceMember[] = [];
      for (let i = 1; i < pieces.length; i++) {
        const nodesI = resolvedOuterNodes[i] ?? resolveRingNodeIds(pieces[i]!.outer);
        const newWay = new iD.osmWay({
          nodes: nodesI,
          tags: { ...areaTags },
        });
        wayActions.push(iD.actionAddEntity(newWay));
        resultEntityIds.push(newWay.id);
        addedPieces.push({ type: 'way', id: newWay.id });
      }

      if (addedPieces.length > 0) {
        for (const rel of parentOtherRels) {
          relationActions.push(
            updateParentRelationMembershipAction(
              rel,
              { type: 'way', id: origWay.id },
              true,
              addedPieces,
            ),
          );
        }
      }
    } else {
      // Convert simple way into a single multipolygon relation containing all pieces & holes
      isMultipolygon = true;
      const members: IdRelationMember[] = [];

      const pieceOrder = [primaryIdx, ...pieces.map((_, i) => i).filter((i) => i !== primaryIdx)];
      for (const i of pieceOrder) {
        const piece = pieces[i]!;
        if (i === primaryIdx) {
          if (canKeepOriginalOuter(i)) {
            // Keep origWay's exact geometry, move tags onto the multipolygon relation
            wayActions.push(updateWayAction(origWay.id, { tags: {} }));
          } else {
            replacedOrDeletedWayIds.add(origWay.id);
            const nodes0 = resolvedOuterNodes[i] ?? resolveRingNodeIds(piece.outer);
            wayActions.push(updateWayAction(origWay.id, { nodes: nodes0, tags: {} }));
          }
          members.push({ type: 'way', id: origWay.id, role: 'outer' });
        } else if (shareVertices && piece.matchingCutterRing) {
          for (const wid of piece.matchingCutterRing.sourceWayIds) {
            members.push({ type: 'way', id: wid, role: 'outer' });
          }
        } else {
          const nodesI = resolvedOuterNodes[i] ?? resolveRingNodeIds(piece.outer);
          const outerWay = new iD.osmWay({ nodes: nodesI, tags: {} });
          wayActions.push(iD.actionAddEntity(outerWay));
          members.push({ type: 'way', id: outerWay.id, role: 'outer' });
        }

        for (let h = 0; h < piece.holes.length; h++) {
          const hole = piece.holes[h]!;
          if (shareVertices && hole.matchingCutterRing) {
            for (const wid of hole.matchingCutterRing.sourceWayIds) {
              members.push({ type: 'way', id: wid, role: 'inner' });
            }
          } else {
            const innerNodes = resolvedHoleNodes[i]![h] ?? resolveRingNodeIds(hole.ring);
            const innerWay = new iD.osmWay({ nodes: innerNodes, tags: {} });
            wayActions.push(iD.actionAddEntity(innerWay));
            members.push({ type: 'way', id: innerWay.id, role: 'inner' });
          }
        }
      }

      const newRel = new iD.osmRelation({
        members,
        tags: { ...areaTags, type: 'multipolygon' },
      });
      relationActions.push(iD.actionAddEntity(newRel));
      resultEntityIds.push(newRel.id);

      for (const rel of parentOtherRels) {
        relationActions.push(
          updateParentRelationMembershipAction(
            rel,
            { type: 'way', id: origWay.id },
            false,
            [{ type: 'relation', id: newRel.id }],
          ),
        );
      }
    }
  } else {
    // Target is a Multipolygon Relation
    const origRel = graph.entity(target.entityId) as IdRelation;
    const areaTags: Tags = { ...target.areaTags };
    const relTags: Tags = hasOnlyTypeTag(origRel.tags)
      ? { ...areaTags, type: 'multipolygon' }
      : { ...origRel.tags, type: 'multipolygon' };

    const nonWayMembers = origRel.members.filter((m) => m.type !== 'way');
    const origRelParents = graph.parentRelations(origRel);

    const isOldStyleSingleOuter =
      hasOnlyTypeTag(origRel.tags) &&
      target.outerRings.length === 1 &&
      target.outerRings[0]!.sourceWayIds.length === 1;
    // The area tags move onto the relation, so the old tagged outer way must lose them
    // even when it is not exclusive to origRel and so is neither reused nor deleted.
    const legacyOuterId = isOldStyleSingleOuter ? target.outerRings[0]!.sourceWayIds[0]! : null;

    const isExclusiveWay = (wayId: WayId, allowLegacyOuterTags: boolean): boolean => {
      const ent = graph.hasEntity(wayId);
      if (!ent || ent.type !== 'way') return false;
      const hasTags = Object.keys(ent.tags).length > 0;
      if (hasTags && !allowLegacyOuterTags) return false;
      const parentRels = graph.parentRelations(ent);
      return parentRels.length === 1 && parentRels[0]!.id === origRel.id;
    };

    // Check if result simplifies cleanly to a single simple closed way
    const singleUntouchedOuter =
      pieces.length === 1 && canKeepOriginalOuter(0)
        ? target.outerRings[pieces[0]!.untouchedOuterIndex!]!
        : null;

    const canSimplifyToSimpleWay =
      pieces.length === 1 &&
      pieces[0]!.holes.length === 0 &&
      origRelParents.length === 0 &&
      nonWayMembers.length === 0 &&
      !(shareVertices && pieces[0]!.matchingCutterRing !== null) &&
      (singleUntouchedOuter === null ||
        (singleUntouchedOuter.sourceWayIds.length === 1 &&
          isExclusiveWay(singleUntouchedOuter.sourceWayIds[0]!, isOldStyleSingleOuter)));

    if (canSimplifyToSimpleWay) {
      // Collect all exclusive ways from origRel to reuse one and clean up the rest
      const exclusiveOuterPool: WayId[] = [];
      const disposableInnerWays: WayId[] = [];
      const seenPool = new Set<WayId>();

      for (const ring of target.outerRings) {
        for (const wid of ring.sourceWayIds) {
          if (seenPool.has(wid)) continue;
          if (isExclusiveWay(wid, isOldStyleSingleOuter)) {
            seenPool.add(wid);
            exclusiveOuterPool.push(wid);
          }
        }
      }
      for (const ring of target.innerRings) {
        for (const wid of ring.sourceWayIds) {
          if (seenPool.has(wid)) continue;
          if (isExclusiveWay(wid, false)) {
            seenPool.add(wid);
            disposableInnerWays.push(wid);
            replacedOrDeletedWayIds.add(wid);
          }
        }
      }

      const nodes0 = resolvedOuterNodes[0] ?? resolveRingNodeIds(pieces[0]!.outer);
      let finalWayId: WayId;
      if (singleUntouchedOuter) {
        const untouchedId = singleUntouchedOuter.sourceWayIds[0]!;
        const idx = exclusiveOuterPool.indexOf(untouchedId);
        if (idx !== -1) exclusiveOuterPool.splice(idx, 1);
        wayActions.push(updateWayAction(untouchedId, { tags: { ...areaTags } }));
        finalWayId = untouchedId;
      } else {
        const reusedId = exclusiveOuterPool.shift();
        if (reusedId) {
          replacedOrDeletedWayIds.add(reusedId);
          wayActions.push(updateWayAction(reusedId, { nodes: nodes0, tags: { ...areaTags } }));
          finalWayId = reusedId;
        } else {
          const newWay = new iD.osmWay({ nodes: nodes0, tags: { ...areaTags } });
          wayActions.push(iD.actionAddEntity(newWay));
          finalWayId = newWay.id;
        }
      }

      if (legacyOuterId && legacyOuterId !== finalWayId && !seenPool.has(legacyOuterId)) {
        wayActions.push(updateWayAction(legacyOuterId, { tags: {} }));
      }

      cleanupActions.push(removeEntityAction(origRel.id));
      for (const wid of exclusiveOuterPool) {
        replacedOrDeletedWayIds.add(wid);
        cleanupActions.push(removeEntityAction(wid));
      }
      for (const wid of disposableInnerWays) {
        cleanupActions.push(removeEntityAction(wid));
      }

      resultEntityIds.push(finalWayId);
    } else {
      // Keep & update the multipolygon relation in place
      isMultipolygon = true;

      const keptWayIds = new Set<WayId>();
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]!;
        if (canKeepOriginalOuter(i)) {
          for (const wid of target.outerRings[piece.untouchedOuterIndex!]!.sourceWayIds) {
            keptWayIds.add(wid);
          }
        }
        for (let h = 0; h < piece.holes.length; h++) {
          if (canKeepOriginalInner(i, h)) {
            const origInnerIdx = piece.holes[h]!.originalInnerIndex!;
            for (const wid of target.innerRings[origInnerIdx]!.sourceWayIds) {
              keptWayIds.add(wid);
            }
          }
        }
      }

      const reusableWayPool: WayId[] = [];
      const disposableInnerWays: WayId[] = [];
      const seenPool = new Set<WayId>();

      for (const ring of target.outerRings) {
        for (const wid of ring.sourceWayIds) {
          if (seenPool.has(wid) || keptWayIds.has(wid)) continue;
          if (isExclusiveWay(wid, isOldStyleSingleOuter)) {
            seenPool.add(wid);
            reusableWayPool.push(wid);
            replacedOrDeletedWayIds.add(wid);
          }
        }
      }
      for (const ring of target.innerRings) {
        for (const wid of ring.sourceWayIds) {
          if (seenPool.has(wid) || keptWayIds.has(wid)) continue;
          if (isExclusiveWay(wid, false)) {
            seenPool.add(wid);
            disposableInnerWays.push(wid);
            replacedOrDeletedWayIds.add(wid);
          }
        }
      }

      // Ways in the pool get empty tags when reused, or are deleted
      if (legacyOuterId && !reusableWayPool.includes(legacyOuterId)) {
        wayActions.push(updateWayAction(legacyOuterId, { tags: {} }));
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

      const updatedMembers: IdRelationMember[] = [];
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]!;
        if (canKeepOriginalOuter(i)) {
          for (const wid of target.outerRings[piece.untouchedOuterIndex!]!.sourceWayIds) {
            updatedMembers.push({ type: 'way', id: wid, role: 'outer' });
          }
        } else if (shareVertices && piece.matchingCutterRing) {
          for (const wid of piece.matchingCutterRing.sourceWayIds) {
            updatedMembers.push({ type: 'way', id: wid, role: 'outer' });
          }
        } else {
          const outerNodes = resolvedOuterNodes[i] ?? resolveRingNodeIds(piece.outer);
          const wayId = takeReusableOrCreateWay(outerNodes, {});
          updatedMembers.push({ type: 'way', id: wayId, role: 'outer' });
        }

        // Keep untouched original inner holes first (in their original member order) for clean OSM diffs
        const holeIndices = piece.holes.map((_, idx) => idx);
        holeIndices.sort((a, b) => {
          const oa = piece.holes[a]!.originalInnerIndex;
          const ob = piece.holes[b]!.originalInnerIndex;
          if (oa !== null && ob !== null) return oa - ob;
          if (oa !== null) return -1;
          if (ob !== null) return 1;
          return a - b;
        });

        for (const h of holeIndices) {
          const hole = piece.holes[h]!;
          if (canKeepOriginalInner(i, h)) {
            for (const wid of target.innerRings[hole.originalInnerIndex!]!.sourceWayIds) {
              updatedMembers.push({ type: 'way', id: wid, role: 'inner' });
            }
          } else if (shareVertices && hole.matchingCutterRing) {
            for (const wid of hole.matchingCutterRing.sourceWayIds) {
              updatedMembers.push({ type: 'way', id: wid, role: 'inner' });
            }
          } else {
            const innerNodes = resolvedHoleNodes[i]![h] ?? resolveRingNodeIds(hole.ring);
            const innerWay = new iD.osmWay({ nodes: innerNodes, tags: {} });
            wayActions.push(iD.actionAddEntity(innerWay));
            updatedMembers.push({ type: 'way', id: innerWay.id, role: 'inner' });
          }
        }
      }

      updatedMembers.push(...nonWayMembers);
      relationActions.push(
        updateRelationAction(origRel.id, { members: updatedMembers, tags: relTags }),
      );

      for (const wid of reusableWayPool) {
        cleanupActions.push(removeEntityAction(wid));
      }
      for (const wid of disposableInnerWays) {
        cleanupActions.push(removeEntityAction(wid));
      }

      resultEntityIds.push(origRel.id);
    }
  }

  // Insert boundary split nodes into cutter ways & adjacent neighboring ways sharing split segments
  let updatedNeighborWayCount = 0;
  if (splitMap.size > 0) {
    const candidateWays = new Map<WayId, IdWay>();
    for (let i = 0; i < subtractResult.boundarySplits.length; i++) {
      const bs = subtractResult.boundarySplits[i]!;
      if (!shareVertices && !bs.onTarget) continue;
      const entA = graph.hasEntity(bs.nodeA);
      if (!entA) continue;
      const parents = graph.parentWays(entA);
      for (let p = 0; p < parents.length; p++) {
        const w = parents[p]!;
        if (replacedOrDeletedWayIds.has(w.id)) continue;
        if (!shareVertices && cutterWayIds.has(w.id)) continue;
        candidateWays.set(w.id, w);
      }
    }

    for (const neighborWay of candidateWays.values()) {
      const updatedNodes = applyBoundarySplitsToNodes(neighborWay.nodes, splitMap);
      if (updatedNodes) {
        wayActions.push(updateWayAction(neighborWay.id, { nodes: updatedNodes }));
        updatedNeighborWayCount++;
      }
    }
  }

  // Clean up any untagged nodes that were orphaned when target ways were trimmed or deleted
  if (replacedOrDeletedWayIds.size > 0) {
    const candidateOrphanNodes = new Set<NodeId>();
    for (const wid of replacedOrDeletedWayIds) {
      const origEnt = graph.hasEntity(wid);
      if (!origEnt || origEnt.type !== 'way') continue;
      for (let i = 0; i < origEnt.nodes.length; i++) {
        candidateOrphanNodes.add(origEnt.nodes[i]!);
      }
    }
    if (candidateOrphanNodes.size > 0) {
      cleanupActions.push(removeOrphanedNodesAction(Array.from(candidateOrphanNodes)));
    }
  }

  return {
    actions: [...nodeActions, ...wayActions, ...relationActions, ...cleanupActions],
    resultEntityIds,
    createdNodeCount,
    updatedNeighborWayCount,
    isMultipolygon,
  };
}
