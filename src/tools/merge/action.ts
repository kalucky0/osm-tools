import type {
  MergeBoundarySplit,
  MergeResult,
  MergeRing,
  OriginalRingMatch,
} from '../../geometry/merge-area';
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

export interface MergeActionResult {
  actions: IdAction[];
  /** Entity ID of the resulting merged area/multipolygon (to select in iD) */
  resultEntityIds: EntityId[];
  /** Number of newly created OSM nodes */
  createdNodeCount: number;
  /** Number of adjacent neighboring ways updated with boundary split nodes */
  updatedNeighborWayCount: number;
  /** True when the result is (or became) a multipolygon relation */
  isMultipolygon: boolean;
}

const PRIMARY_FEATURE_KEYS = new Set([
  'landuse',
  'natural',
  'leisure',
  'building',
  'water',
  'waterway',
  'amenity',
  'man_made',
  'tourism',
  'boundary',
  'place',
  'highway',
  'railway',
  'aeroway',
  'shop',
  'office',
  'craft',
  'historic',
  'military',
  'power',
  'sport',
]);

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

/** True when two closed node lists describe the same ring, ignoring start node and direction */
function isSameClosedRing(a: readonly NodeId[], b: readonly NodeId[]): boolean {
  const ra = a.slice(0, -1);
  const rb = b.slice(0, -1);
  const n = ra.length;
  if (n !== rb.length || n === 0) return false;
  const start = rb.indexOf(ra[0]!);
  if (start === -1) return false;
  let forward = true;
  let backward = true;
  for (let k = 0; k < n; k++) {
    if (ra[k] !== rb[(start + k) % n]) forward = false;
    if (ra[k] !== rb[(start - k + n) % n]) backward = false;
  }
  return forward || backward;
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

function hasOnlyTypeTag(tags: Tags): boolean {
  const keys = Object.keys(tags);
  return keys.length === 0 || (keys.length === 1 && keys[0] === 'type');
}

function areTagsEqual(a: Tags, b: Tags): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!;
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function isFeatureCompatible(primaryTags: Tags, otherTags: Tags): boolean {
  const primaryFeatureKeys: string[] = [];
  for (const k of Object.keys(primaryTags)) {
    if (PRIMARY_FEATURE_KEYS.has(k)) primaryFeatureKeys.push(k);
  }
  if (primaryFeatureKeys.length === 0) return true;

  for (const [k, v] of Object.entries(otherTags)) {
    if (!PRIMARY_FEATURE_KEYS.has(k)) continue;
    if (!(k in primaryTags)) {
      // `other` introduces a different primary feature key (e.g. natural=water into landuse=forest)
      return false;
    }
    if (primaryTags[k] !== v && v !== 'yes') {
      // Conflicting primary feature value (e.g. landuse=meadow into landuse=forest)
      return false;
    }
  }

  return true;
}

/**
 * Merges tags from `primary` and `others`:
 * - `primary` always wins on tag conflicts.
 * - Non-conflicting secondary tags from compatible `others` (same primary feature type)
 *   are preserved (e.g., `leaf_type`, `building:levels`, `surface`).
 * - Tags from incompatible feature types (e.g. absorbing a `natural=water` pond into a
 *   `landuse=forest`) are NOT copied onto `primary` so features never get Franken-tagged.
 */
export function mergeAreaTags(primary: SliceTarget, others: readonly SliceTarget[]): Tags {
  const merged: Tags = { ...primary.areaTags };
  const primaryWasSyntheticAreaOnly =
    (Object.keys(primary.tags).length === 0 || hasOnlyTypeTag(primary.tags)) &&
    Object.keys(primary.areaTags).length === 1 &&
    primary.areaTags.area === 'yes';

  for (let i = 0; i < others.length; i++) {
    const otherTags = others[i]!.areaTags;
    if (!isFeatureCompatible(primary.areaTags, otherTags)) continue;

    for (const [k, v] of Object.entries(otherTags)) {
      if (k === 'type') continue;
      if (k === 'area' && v === 'yes' && Object.keys(merged).length > 0) continue;
      if (!(k in merged)) {
        merged[k] = v;
      }
    }
  }

  if (primaryWasSyntheticAreaOnly && Object.keys(merged).length > 1 && merged.area === 'yes') {
    delete merged.area;
  }

  return merged;
}

/**
 * Builds an atomic list of iD graph actions to merge `primary` and `others` into a single
 * area or multipolygon (`primary ∪ union(others)`).
 */
export function createMergeActions(
  iD: Pick<IdNamespace, 'osmNode' | 'osmWay' | 'osmRelation' | 'actionAddEntity'>,
  graph: IdGraph,
  primary: SliceTarget,
  others: readonly SliceTarget[],
  mergeResult: MergeResult,
): MergeActionResult {
  if (mergeResult.status !== 'ok' || mergeResult.pieces.length === 0 || others.length === 0) {
    return {
      actions: [],
      resultEntityIds: [],
      createdNodeCount: 0,
      updatedNeighborWayCount: 0,
      isMultipolygon: false,
    };
  }

  const allAreas: SliceTarget[] = [primary, ...others];
  const mergedEntityIds = new Set<EntityId>(allAreas.map((a) => a.entityId));
  const pieces = mergeResult.pieces;
  const mergedAreaTags = mergeAreaTags(primary, others);

  const nodeActions: IdAction[] = [];
  const wayActions: IdAction[] = [];
  const relationActions: IdAction[] = [];
  const cleanupActions: IdAction[] = [];

  // Track old-style multipolygon outer ways across primary and others
  const legacyOuterByAreaIdx = new Map<number, WayId>();
  for (let a = 0; a < allAreas.length; a++) {
    const area = allAreas[a]!;
    if (area.entityType !== 'relation') continue;
    const rel = graph.hasEntity(area.entityId);
    if (
      rel &&
      rel.type === 'relation' &&
      hasOnlyTypeTag(rel.tags) &&
      area.outerRings.length === 1 &&
      area.outerRings[0]!.sourceWayIds.length === 1
    ) {
      legacyOuterByAreaIdx.set(a, area.outerRings[0]!.sourceWayIds[0]!);
    }
  }

  const isExclusiveToMerged = (wayId: WayId, allowLegacyOuterTags: boolean): boolean => {
    const ent = graph.hasEntity(wayId);
    if (!ent || ent.type !== 'way') return false;
    const hasTags = Object.keys(ent.tags).length > 0;
    if (hasTags && !allowLegacyOuterTags) return false;
    const parentRels = graph.parentRelations(ent);
    for (let i = 0; i < parentRels.length; i++) {
      if (!mergedEntityIds.has(parentRels[i]!.id)) return false;
    }
    return true;
  };

  const getExternalParentRelations = (entity: IdWay | IdRelation): IdRelation[] =>
    graph.parentRelations(entity).filter((rel) => !mergedEntityIds.has(rel.id));

  // Determine whether the merged output will be a simple closed way or a multipolygon
  let resultIsMultipolygon = false;
  let primaryRelNonWayMembers: IdRelationMember[] = [];
  let primaryRelExternalParents: IdRelation[] = [];

  if (primary.entityType === 'way') {
    resultIsMultipolygon = pieces.length > 1 || pieces[0]!.holes.length > 0;
  } else {
    const origRel = graph.entity(primary.entityId) as IdRelation;
    primaryRelNonWayMembers = origRel.members.filter((m) => m.type !== 'way');
    primaryRelExternalParents = getExternalParentRelations(origRel);

    const canSimplifyToSimpleWay =
      pieces.length === 1 &&
      pieces[0]!.holes.length === 0 &&
      primaryRelExternalParents.length === 0 &&
      primaryRelNonWayMembers.length === 0;
    resultIsMultipolygon = !canSimplifyToSimpleWay;
  }

  // Decide which original ways are kept untouched (only applicable when result is a multipolygon,
  // or when primary is a simple way whose outer ring is completely unchanged).
  const canKeepOriginalRing = (
    match: OriginalRingMatch | null,
    isPrimarySimpleWay: boolean,
    mustUsePrimaryWayForThisPiece: boolean,
  ): boolean => {
    if (!match) return false;
    if (isPrimarySimpleWay || mustUsePrimaryWayForThisPiece) {
      return match.areaIndex === 0 && match.exactNodes;
    }
    if (!resultIsMultipolygon) {
      // Simplifying to simple way: can only keep an exclusive single-way outer from primary
      if (match.areaIndex !== 0 || !match.exactNodes || match.sourceWayIds.length !== 1) {
        return false;
      }
      const wid = match.sourceWayIds[0]!;
      return isExclusiveToMerged(wid, legacyOuterByAreaIdx.get(0) === wid);
    }
    // Multipolygon result: any untouched outer/inner ring from primary or others can be reused!
    // (Even if `exactNodes` is false, splitMap will insert split nodes into the kept ways.)
    // Guard: don't keep a ring from an `other` simple way that is going to be deleted/absorbed
    // if it is NOT an inner hole (outer of an absorbed simple way shouldn't stay tagged as an area).
    if (match.ringRole === 'outer' && match.areaIndex > 0) {
      const srcArea = allAreas[match.areaIndex]!;
      if (srcArea.entityType === 'way') return false;
    }
    return true;
  };

  // When primary is a simple way turning into a multipolygon, choose which piece keeps `primary.entityId`
  let primaryWayPieceIdx = 0;
  if (primary.entityType === 'way') {
    const exactPrimaryIdx = pieces.findIndex(
      (p) => p.originalOuterMatch !== null && p.originalOuterMatch.areaIndex === 0 && p.originalOuterMatch.exactNodes,
    );
    // Otherwise keep the primary way on the piece it is part of, not on an unrelated larger piece
    const primaryNodeIds = new Set((graph.entity(primary.entityId) as IdWay).nodes);
    const touchingPrimaryIdx = pieces.findIndex((p) =>
      p.outer.vertices.some((v) => v.osmNodeId !== null && primaryNodeIds.has(v.osmNodeId)),
    );
    primaryWayPieceIdx =
      exactPrimaryIdx !== -1 ? exactPrimaryIdx : touchingPrimaryIdx !== -1 ? touchingPrimaryIdx : 0;
  }

  const keptWayIds = new Set<WayId>();
  const keptOuterMatchByPiece: Array<OriginalRingMatch | null> = pieces.map((p, idx) => {
    const m = p.originalOuterMatch;
    const mustUsePrimaryWay = primary.entityType === 'way' && idx === primaryWayPieceIdx;
    if (canKeepOriginalRing(m, primary.entityType === 'way' && !resultIsMultipolygon, mustUsePrimaryWay)) {
      for (const wid of m!.sourceWayIds) keptWayIds.add(wid);
      return m;
    }
    return null;
  });
  const keptHoleMatchByPiece: Array<Array<OriginalRingMatch | null>> = pieces.map((p) =>
    p.holes.map((h) => {
      const m = h.originalInnerMatch;
      if (resultIsMultipolygon && m) {
        for (const wid of m.sourceWayIds) keptWayIds.add(wid);
        return m;
      }
      return null;
    }),
  );

  // Classify every way across `others` and `primary` so we know `replacedOrDeletedWayIds`
  // BEFORE resolving ring nodes (needed to decide which collinear seam endpoints can be dropped!).
  const replacedOrDeletedWayIds = new Set<WayId>();
  const reusableWayPool: WayId[] = [];
  const disposableWays: WayId[] = [];
  const otherProtectedWayIds = new Set<WayId>();
  const seenClassifiedWays = new Set<WayId>();
  const absorbedOtherSimpleWayIds = new Set<WayId>(
    others.filter((o) => o.entityType === 'way').map((o) => o.entityId),
  );

  // 1. Primary ways
  const nodesRetainedByNewShell = new Set<NodeId>();
  if (primary.entityType === 'way') {
    const primaryOuterUnchanged =
      keptOuterMatchByPiece[primaryWayPieceIdx] !== null &&
      keptOuterMatchByPiece[primaryWayPieceIdx]!.areaIndex === 0 &&
      keptOuterMatchByPiece[primaryWayPieceIdx]!.exactNodes;
    if (!primaryOuterUnchanged) {
      replacedOrDeletedWayIds.add(primary.entityId);
      const origWay = graph.entity(primary.entityId) as IdWay;
      const hasExtParentMP = getExternalParentRelations(origWay).some((r) => r.isMultipolygon());
      if (hasExtParentMP) {
        for (let i = 0; i < origWay.nodes.length; i++) {
          nodesRetainedByNewShell.add(origWay.nodes[i]!);
        }
      }
    }
    seenClassifiedWays.add(primary.entityId);
  } else {
    const legacyId = legacyOuterByAreaIdx.get(0);
    for (const ring of primary.outerRings) {
      for (const wid of ring.sourceWayIds) {
        if (seenClassifiedWays.has(wid) || absorbedOtherSimpleWayIds.has(wid)) continue;
        seenClassifiedWays.add(wid);
        if (keptWayIds.has(wid)) continue;
        if (isExclusiveToMerged(wid, legacyId === wid)) {
          reusableWayPool.push(wid);
          replacedOrDeletedWayIds.add(wid);
        }
      }
    }
    for (const ring of primary.innerRings) {
      for (const wid of ring.sourceWayIds) {
        if (seenClassifiedWays.has(wid) || absorbedOtherSimpleWayIds.has(wid)) continue;
        seenClassifiedWays.add(wid);
        if (keptWayIds.has(wid)) continue;
        if (isExclusiveToMerged(wid, false)) {
          disposableWays.push(wid);
          replacedOrDeletedWayIds.add(wid);
        }
      }
    }
  }

  // 2. Other areas' ways
  for (let a = 1; a < allAreas.length; a++) {
    const other = allAreas[a]!;
    if (other.entityType === 'way') {
      const wid = other.entityId;
      if (seenClassifiedWays.has(wid)) continue;
      seenClassifiedWays.add(wid);
      if (keptWayIds.has(wid)) continue;

      const wayEnt = graph.hasEntity(wid);
      if (!wayEnt || wayEnt.type !== 'way') continue;

      const extParentMPs = getExternalParentRelations(wayEnt).filter((r) => r.isMultipolygon());
      if (extParentMPs.length > 0) {
        // Protect external parent multipolygon: keep this way untagged as its shell
        otherProtectedWayIds.add(wid);
      } else {
        disposableWays.push(wid);
        replacedOrDeletedWayIds.add(wid);
      }
    } else {
      const legacyId = legacyOuterByAreaIdx.get(a);
      for (const ring of other.outerRings) {
        for (const wid of ring.sourceWayIds) {
          if (seenClassifiedWays.has(wid) || absorbedOtherSimpleWayIds.has(wid)) continue;
          seenClassifiedWays.add(wid);
          if (keptWayIds.has(wid)) continue;
          if (isExclusiveToMerged(wid, legacyId === wid)) {
            reusableWayPool.push(wid);
            replacedOrDeletedWayIds.add(wid);
          }
        }
      }
      for (const ring of other.innerRings) {
        for (const wid of ring.sourceWayIds) {
          if (seenClassifiedWays.has(wid) || absorbedOtherSimpleWayIds.has(wid)) continue;
          seenClassifiedWays.add(wid);
          if (keptWayIds.has(wid)) continue;
          if (isExclusiveToMerged(wid, false)) {
            disposableWays.push(wid);
            replacedOrDeletedWayIds.add(wid);
          }
        }
      }
    }
  }

  // Helper to check if a collinear seam-endpoint node is safe to omit from a rewritten ring
  const canOmitCollinearNode = (osmNodeId: string | null): boolean => {
    if (!osmNodeId) return true;
    if (nodesRetainedByNewShell.has(osmNodeId)) return false;
    const ent = graph.hasEntity(osmNodeId);
    if (!ent || ent.type !== 'node') return true;
    if (Object.keys(ent.tags).length > 0) return false;
    if (graph.parentRelations(ent).length > 0) return false;
    const parents = graph.parentWays(ent);
    for (let i = 0; i < parents.length; i++) {
      if (!replacedOrDeletedWayIds.has(parents[i]!.id)) {
        return false;
      }
    }
    return true;
  };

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

  function resolveRingNodeIds(ring: MergeRing): NodeId[] {
    const keptIndices: number[] = [];
    for (let i = 0; i < ring.vertices.length; i++) {
      const rv = ring.vertices[i]!;
      if (rv.isCollinearSeamEndpoint && canOmitCollinearNode(rv.osmNodeId)) {
        continue;
      }
      keptIndices.push(i);
    }

    const indicesToUse =
      keptIndices.length >= 3 ? keptIndices : ring.vertices.map((_, i) => i);

    const nodeIds: NodeId[] = [];
    for (let k = 0; k < indicesToUse.length; k++) {
      const i = indicesToUse[k]!;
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

  // Pre-resolve node IDs ONLY for rings whose ways will actually be created/rewritten
  const resolvedOuterNodes: Array<NodeId[] | null> = pieces.map((p, idx) => {
    if (keptOuterMatchByPiece[idx] !== null) return null;
    return resolveRingNodeIds(p.outer);
  });
  const resolvedHoleNodes: Array<Array<NodeId[] | null>> = pieces.map((p, pIdx) =>
    p.holes.map((h, hIdx) => {
      if (keptHoleMatchByPiece[pIdx]![hIdx] !== null) return null;
      return resolveRingNodeIds(h.ring);
    }),
  );

  // Build boundary split lookup map for adjacent neighboring ways & protected shells
  const splitMap: SplitSegmentMap = new Map();
  for (let i = 0; i < mergeResult.boundarySplits.length; i++) {
    const bs: MergeBoundarySplit = mergeResult.boundarySplits[i]!;
    const splitNodeIds: NodeId[] = [];
    for (let k = 0; k < bs.splits.length; k++) {
      const s = bs.splits[k]!;
      if (s.osmNodeId && graph.hasEntity(s.osmNodeId)) {
        splitNodeIds.push(s.osmNodeId);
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

  let finalEntityId: EntityId;
  let finalEntityType: 'way' | 'relation';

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

  if (primary.entityType === 'way') {
    const origWay = graph.entity(primary.entityId) as IdWay;
    const extParentMPs = getExternalParentRelations(origWay).filter((r) => r.isMultipolygon());

    const outerUnchanged =
      keptOuterMatchByPiece[primaryWayPieceIdx] !== null &&
      keptOuterMatchByPiece[primaryWayPieceIdx]!.areaIndex === 0 &&
      keptOuterMatchByPiece[primaryWayPieceIdx]!.exactNodes;

    // A ring can fail the exact match only because of omitted collinear seam nodes; its
    // rewritten node list is then identical and needs no separate perimeter way.
    const primaryNodesChange =
      !outerUnchanged &&
      !isSameClosedRing(
        resolvedOuterNodes[primaryWayPieceIdx] ?? resolveRingNodeIds(pieces[primaryWayPieceIdx]!.outer),
        origWay.nodes,
      );

    // Protect external parent multipolygons if `origWay`'s geometry is changing
    if (primaryNodesChange && extParentMPs.length > 0) {
      const perimeterNodes =
        applyBoundarySplitsToNodes(origWay.nodes, splitMap) ?? [...origWay.nodes];
      const perimeterWay = new iD.osmWay({ nodes: perimeterNodes, tags: {} });
      wayActions.push(iD.actionAddEntity(perimeterWay));

      for (let i = 0; i < extParentMPs.length; i++) {
        const parentRel = extParentMPs[i]!;
        const updatedMembers = parentRel.members.map((m) =>
          m.type === 'way' && m.id === origWay.id ? { ...m, id: perimeterWay.id } : m,
        );
        relationActions.push(updateRelationAction(parentRel.id, { members: updatedMembers }));
      }
    }

    if (!resultIsMultipolygon) {
      // Single hole-free simple closed way — update `origWay` in place!
      if (outerUnchanged) {
        if (!areTagsEqual(origWay.tags, mergedAreaTags)) {
          wayActions.push(updateWayAction(origWay.id, { tags: mergedAreaTags }));
        }
      } else {
        const nodes0 = resolvedOuterNodes[0] ?? resolveRingNodeIds(pieces[0]!.outer);
        wayActions.push(
          updateWayAction(origWay.id, {
            nodes: nodes0,
            tags: mergedAreaTags,
          }),
        );
      }
      finalEntityId = origWay.id;
      finalEntityType = 'way';
    } else {
      // Convert simple way into a multipolygon relation keeping `origWay` as primary outer
      const members: IdRelationMember[] = [];
      const addedMemberKeys = new Set<string>();
      const pushMember = (id: WayId, role: 'outer' | 'inner') => {
        const key = `${role}:${id}`;
        if (addedMemberKeys.has(key)) return;
        addedMemberKeys.add(key);
        members.push({ type: 'way', id, role });
      };

      const primaryIdx = primaryWayPieceIdx;
      const pieceOrder = [primaryIdx, ...pieces.map((_, i) => i).filter((i) => i !== primaryIdx)];
      for (const i of pieceOrder) {
        const piece = pieces[i]!;
        const keptOuter = keptOuterMatchByPiece[i];

        if (i === primaryIdx) {
          if (keptOuter && keptOuter.areaIndex === 0 && keptOuter.exactNodes) {
            wayActions.push(updateWayAction(origWay.id, { tags: {} }));
          } else {
            const nodes0 = resolvedOuterNodes[i] ?? resolveRingNodeIds(piece.outer);
            wayActions.push(updateWayAction(origWay.id, { nodes: nodes0, tags: {} }));
          }
          pushMember(origWay.id, 'outer');
        } else if (keptOuter) {
          for (const wid of keptOuter.sourceWayIds) {
            pushMember(wid, 'outer');
          }
        } else {
          const nodesI = resolvedOuterNodes[i] ?? resolveRingNodeIds(piece.outer);
          const wayId = takeReusableOrCreateWay(nodesI, {});
          pushMember(wayId, 'outer');
        }

        for (let h = 0; h < piece.holes.length; h++) {
          const keptHole = keptHoleMatchByPiece[i]![h];
          if (keptHole) {
            for (const wid of keptHole.sourceWayIds) {
              pushMember(wid, 'inner');
            }
          } else {
            const innerNodes = resolvedHoleNodes[i]![h] ?? resolveRingNodeIds(piece.holes[h]!.ring);
            const innerWay = new iD.osmWay({ nodes: innerNodes, tags: {} });
            wayActions.push(iD.actionAddEntity(innerWay));
            pushMember(innerWay.id, 'inner');
          }
        }
      }

      const newRel = new iD.osmRelation({
        members,
        tags: { ...mergedAreaTags, type: 'multipolygon' },
      });
      relationActions.push(iD.actionAddEntity(newRel));
      finalEntityId = newRel.id;
      finalEntityType = 'relation';
    }
  } else {
    // Primary is a Multipolygon Relation
    const origRel = graph.entity(primary.entityId) as IdRelation;
    const relTags: Tags = hasOnlyTypeTag(origRel.tags)
      ? { ...mergedAreaTags, type: 'multipolygon' }
      : { ...origRel.tags, ...mergedAreaTags, type: 'multipolygon' };

    if (!resultIsMultipolygon) {
      // Simplify cleanly to a single simple closed way!
      const keptOuter = keptOuterMatchByPiece[0];
      let finalWayId: WayId;

      if (keptOuter && keptOuter.sourceWayIds.length === 1) {
        const untouchedId = keptOuter.sourceWayIds[0]!;
        const idx = reusableWayPool.indexOf(untouchedId);
        if (idx !== -1) reusableWayPool.splice(idx, 1);
        wayActions.push(updateWayAction(untouchedId, { tags: mergedAreaTags }));
        finalWayId = untouchedId;
      } else {
        const nodes0 = resolvedOuterNodes[0] ?? resolveRingNodeIds(pieces[0]!.outer);
        finalWayId = takeReusableOrCreateWay(nodes0, mergedAreaTags);
      }

      cleanupActions.push(removeEntityAction(origRel.id));
      finalEntityId = finalWayId;
      finalEntityType = 'way';
    } else {
      // Keep & update `origRel` in place
      const updatedMembers: IdRelationMember[] = [];
      const addedMemberKeys = new Set<string>();
      const pushMember = (id: WayId, role: 'outer' | 'inner') => {
        const key = `${role}:${id}`;
        if (addedMemberKeys.has(key)) return;
        addedMemberKeys.add(key);
        updatedMembers.push({ type: 'way', id, role });
      };

      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]!;
        const keptOuter = keptOuterMatchByPiece[i];

        if (keptOuter) {
          for (const wid of keptOuter.sourceWayIds) {
            pushMember(wid, 'outer');
          }
        } else {
          const outerNodes = resolvedOuterNodes[i] ?? resolveRingNodeIds(piece.outer);
          const wayId = takeReusableOrCreateWay(outerNodes, {});
          pushMember(wayId, 'outer');
        }

        // Order untouched holes from primary first, then others, then newly created holes
        const holeIndices = piece.holes.map((_, idx) => idx);
        holeIndices.sort((a, b) => {
          const ma = keptHoleMatchByPiece[i]![a];
          const mb = keptHoleMatchByPiece[i]![b];
          if (ma && mb) {
            if (ma.areaIndex !== mb.areaIndex) return ma.areaIndex - mb.areaIndex;
            return ma.ringIndex - mb.ringIndex;
          }
          if (ma) return -1;
          if (mb) return 1;
          return a - b;
        });

        for (const h of holeIndices) {
          const keptHole = keptHoleMatchByPiece[i]![h];
          if (keptHole) {
            for (const wid of keptHole.sourceWayIds) {
              pushMember(wid, 'inner');
            }
          } else {
            const innerNodes = resolvedHoleNodes[i]![h] ?? resolveRingNodeIds(piece.holes[h]!.ring);
            const innerWay = new iD.osmWay({ nodes: innerNodes, tags: {} });
            wayActions.push(iD.actionAddEntity(innerWay));
            pushMember(innerWay.id, 'inner');
          }
        }
      }

      updatedMembers.push(...primaryRelNonWayMembers);
      relationActions.push(
        updateRelationAction(origRel.id, { members: updatedMembers, tags: relTags }),
      );
      finalEntityId = origRel.id;
      finalEntityType = 'relation';
    }
  }

  // Clear area tags on any legacy old-style multipolygon outer ways that were not reused or deleted
  for (const legacyOuterId of legacyOuterByAreaIdx.values()) {
    if (legacyOuterId === finalEntityId) continue;
    if (replacedOrDeletedWayIds.has(legacyOuterId)) continue;
    const ent = graph.hasEntity(legacyOuterId);
    if (ent && ent.type === 'way' && Object.keys(ent.tags).length > 0) {
      wayActions.push(updateWayAction(legacyOuterId, { tags: {} }));
    }
  }

  // Clear area tags on protected `other` simple ways that stay as external multipolygon shells
  for (const wid of otherProtectedWayIds) {
    wayActions.push(updateWayAction(wid, { tags: {} }));
  }

  // Update external non-multipolygon parent relations referencing any merged entity
  // (replaces absorbed/converted entities with `finalEntityId` and deduplicates)
  const externalNonMpRels = new Map<EntityId, IdRelation>();
  for (let a = 0; a < allAreas.length; a++) {
    const ent = graph.hasEntity(allAreas[a]!.entityId);
    if (!ent || (ent.type !== 'way' && ent.type !== 'relation')) continue;
    for (const rel of getExternalParentRelations(ent)) {
      if (!rel.isMultipolygon()) {
        externalNonMpRels.set(rel.id, rel);
      }
    }
  }

  for (const rel of externalNonMpRels.values()) {
    const newMembers: IdRelationMember[] = [];
    const seenFinalRoles = new Set<string>();
    let changed = false;

    for (let i = 0; i < rel.members.length; i++) {
      const m = rel.members[i]!;
      const isMergedMember =
        (m.type === 'way' || m.type === 'relation') && mergedEntityIds.has(m.id);

      if (!isMergedMember) {
        newMembers.push(m);
        continue;
      }

      if (m.type === finalEntityType && m.id === finalEntityId) {
        if (seenFinalRoles.has(m.role)) {
          changed = true;
          continue;
        }
        seenFinalRoles.add(m.role);
        newMembers.push(m);
      } else {
        changed = true;
        if (!seenFinalRoles.has(m.role)) {
          seenFinalRoles.add(m.role);
          newMembers.push({ type: finalEntityType, id: finalEntityId, role: m.role });
        }
      }
    }

    if (changed) {
      relationActions.push(updateRelationAction(rel.id, { members: newMembers }));
    }
  }

  // Remove absorbed `other` multipolygon relations & unused exclusive/disposable ways
  for (let a = 1; a < allAreas.length; a++) {
    const other = allAreas[a]!;
    if (other.entityType === 'relation') {
      cleanupActions.push(removeEntityAction(other.entityId));
    }
  }
  for (const wid of reusableWayPool) {
    cleanupActions.push(removeEntityAction(wid));
  }
  for (const wid of disposableWays) {
    cleanupActions.push(removeEntityAction(wid));
  }

  // Insert boundary split nodes into adjacent neighboring ways & kept shell ways sharing split segments
  let updatedNeighborWayCount = 0;
  if (splitMap.size > 0) {
    const candidateWays = new Map<WayId, IdWay>();
    for (let i = 0; i < mergeResult.boundarySplits.length; i++) {
      const bs = mergeResult.boundarySplits[i]!;
      const entA = graph.hasEntity(bs.nodeA);
      if (!entA) continue;
      const parents = graph.parentWays(entA);
      for (let p = 0; p < parents.length; p++) {
        const w = parents[p]!;
        if (replacedOrDeletedWayIds.has(w.id)) continue;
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

  // Clean up any untagged nodes orphaned by dissolved seams or deleted ways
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
    resultEntityIds: [finalEntityId],
    createdNodeCount,
    updatedNeighborWayCount,
    isMultipolygon: resultIsMultipolygon,
  };
}
