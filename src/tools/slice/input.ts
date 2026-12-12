import { t } from '../../core/i18n';
import { projectMercator } from '../../geometry/mercator';
import { SNAP_EPS, type InputNode, type InputWay } from '../../geometry/planar';
import { computeBBox, signedArea, type BBox } from '../../geometry/polygon';
import {
  pointInAreaMercator,
  type SliceAreaInput,
  type SliceRingInput,
} from '../../geometry/slice-area';
import type { Vec2 } from '../../geometry/vec';
import type {
  EntityId,
  IdEntity,
  IdGraph,
  IdRelation,
  IdWay,
  Tags,
} from '../../types/id';

export interface SliceTarget extends SliceAreaInput {
  readonly entityId: EntityId;
  readonly entityType: 'way' | 'relation';
  /** Raw tags on the target entity */
  readonly tags: Tags;
  /** Feature tags for resulting simple closed ways (without `type=multipolygon`) */
  readonly areaTags: Tags;
  /** Combined Mercator bounding box of all outer rings */
  readonly bbox: BBox;
  /** Net area (sum outer - sum inner) in Web Mercator m^2 */
  readonly netArea: number;
  /** Precomputed Mercator coordinates for fast hit-testing */
  readonly outerMercator: Vec2[][];
  readonly innerMercator: Vec2[][];
}

const MIN_AREA = 1e-4;

function nodesMatch(a: InputNode, b: InputNode): boolean {
  if (a.id === b.id) return true;
  const pa = projectMercator(a.loc);
  const pb = projectMercator(b.loc);
  return Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) <= SNAP_EPS;
}

function readWayAsInput(way: IdWay, graph: IdGraph): InputWay | null {
  if (way.nodes.length < 2 || way.isDegenerate()) return null;

  let childNodes;
  try {
    childNodes = graph.childNodes(way);
  } catch {
    return null;
  }

  if (childNodes.length !== way.nodes.length) return null;

  const nodes: InputNode[] = [];
  for (let i = 0; i < childNodes.length; i++) {
    const n = childNodes[i];
    if (!n || !n.loc || n.isDegenerate()) return null;
    nodes.push({ id: n.id, loc: n.loc });
  }

  return {
    id: way.id,
    nodes,
    isClosed: way.isClosed(),
  };
}

/**
 * Assembles a list of OSM ways (closed or open) forming a multipolygon's `outer` or `inner`
 * role into complete closed rings. Returns `null` if any open way cannot be closed into
 * a valid ring (e.g. partially downloaded multipolygon).
 */
export function assembleMultipolygonRings(ways: readonly InputWay[]): SliceRingInput[] | null {
  const rings: SliceRingInput[] = [];
  const openWays: InputWay[] = [];

  for (let i = 0; i < ways.length; i++) {
    const w = ways[i]!;
    if (w.isClosed && w.nodes.length >= 4 && nodesMatch(w.nodes[0]!, w.nodes[w.nodes.length - 1]!)) {
      rings.push({
        nodes: w.nodes.slice(0, -1),
        sourceWayIds: [w.id],
        sourceWays: [w],
      });
    } else if (w.nodes.length >= 2) {
      openWays.push(w);
    } else {
      return null;
    }
  }

  const used = new Uint8Array(openWays.length);

  for (let startIdx = 0; startIdx < openWays.length; startIdx++) {
    if (used[startIdx]) continue;
    used[startIdx] = 1;

    const firstWay = openWays[startIdx]!;
    const chainNodes: InputNode[] = [...firstWay.nodes];
    const chainWayIds: string[] = [firstWay.id];
    const chainWays: InputWay[] = [firstWay];

    let closed = false;
    while (!closed) {
      if (chainNodes.length >= 4 && nodesMatch(chainNodes[0]!, chainNodes[chainNodes.length - 1]!)) {
        closed = true;
        break;
      }

      const tail = chainNodes[chainNodes.length - 1]!;
      const head = chainNodes[0]!;
      let extended = false;

      // Try extending at the tail first (prefer exact node ID match before epsilon fallback)
      for (let pass = 0; pass < 2 && !extended; pass++) {
        const matchFn =
          pass === 0 ? (a: InputNode, b: InputNode) => a.id === b.id : nodesMatch;

        for (let j = 0; j < openWays.length; j++) {
          if (used[j]) continue;
          const cand = openWays[j]!;
          const cFirst = cand.nodes[0]!;
          const cLast = cand.nodes[cand.nodes.length - 1]!;

          if (matchFn(tail, cFirst)) {
            used[j] = 1;
            chainNodes.push(...cand.nodes.slice(1));
            chainWayIds.push(cand.id);
            chainWays.push(cand);
            extended = true;
            break;
          }
          if (matchFn(tail, cLast)) {
            used[j] = 1;
            chainNodes.push(...cand.nodes.slice(0, -1).reverse());
            chainWayIds.push(cand.id);
            chainWays.push(cand);
            extended = true;
            break;
          }
          if (matchFn(head, cLast)) {
            used[j] = 1;
            chainNodes.unshift(...cand.nodes.slice(0, -1));
            chainWayIds.unshift(cand.id);
            chainWays.unshift(cand);
            extended = true;
            break;
          }
          if (matchFn(head, cFirst)) {
            used[j] = 1;
            chainNodes.unshift(...cand.nodes.slice(1).reverse());
            chainWayIds.unshift(cand.id);
            chainWays.unshift(cand);
            extended = true;
            break;
          }
        }
      }

      if (!extended) {
        if (
          chainNodes.length >= 4 &&
          nodesMatch(chainNodes[0]!, chainNodes[chainNodes.length - 1]!)
        ) {
          closed = true;
        } else {
          // Open chain cannot be closed — incomplete multipolygon
          return null;
        }
      }
    }

    const uniqueNodes = chainNodes.slice(0, -1);
    if (uniqueNodes.length < 3) return null;

    rings.push({
      nodes: uniqueNodes,
      sourceWayIds: chainWayIds,
      sourceWays: chainWays,
    });
  }

  return rings;
}

function finalizeTarget(
  entityId: EntityId,
  entityType: 'way' | 'relation',
  tags: Tags,
  areaTags: Tags,
  outerRings: SliceRingInput[],
  innerRings: SliceRingInput[],
): SliceTarget | null {
  if (outerRings.length === 0) return null;

  const outerMercator: Vec2[][] = [];
  const innerMercator: Vec2[][] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let outerArea = 0;
  let innerArea = 0;

  for (let i = 0; i < outerRings.length; i++) {
    const pts = outerRings[i]!.nodes.map((n) => projectMercator(n.loc));
    const a = Math.abs(signedArea(pts));
    if (pts.length < 3 || a <= MIN_AREA) return null;
    outerMercator.push(pts);
    outerArea += a;
    const b = computeBBox(pts);
    if (b[0] < minX) minX = b[0];
    if (b[1] < minY) minY = b[1];
    if (b[2] > maxX) maxX = b[2];
    if (b[3] > maxY) maxY = b[3];
  }

  for (let i = 0; i < innerRings.length; i++) {
    const pts = innerRings[i]!.nodes.map((n) => projectMercator(n.loc));
    const a = Math.abs(signedArea(pts));
    if (pts.length < 3 || a <= MIN_AREA) return null;
    innerMercator.push(pts);
    innerArea += a;
  }

  const netArea = Math.max(0, outerArea - innerArea);
  if (netArea <= MIN_AREA) return null;

  return {
    entityId,
    entityType,
    tags,
    areaTags,
    outerRings,
    innerRings,
    bbox: [minX, minY, maxX, maxY],
    netArea,
    outerMercator,
    innerMercator,
  };
}

function extractAreaTagsFromRelation(rel: IdRelation, outerWays: readonly IdWay[]): Tags {
  const tags: Tags = {};
  for (const [k, v] of Object.entries(rel.tags)) {
    if (k === 'type') continue;
    tags[k] = v;
  }

  // Legacy old-style multipolygon: tags placed on a single outer way instead of the relation
  if (Object.keys(tags).length === 0 && outerWays.length === 1) {
    const outerTags = outerWays[0]!.tags;
    if (Object.keys(outerTags).length > 0) {
      return { ...outerTags };
    }
  }

  if (Object.keys(tags).length === 0) {
    tags.area = 'yes';
  }
  return tags;
}

/**
 * Extracts a sliceable `SliceTarget` from a single closed area way or multipolygon relation.
 * Returns `null` if the entity is not a valid/complete area or multipolygon.
 */
export function extractSliceTarget(entity: IdEntity, graph: IdGraph): SliceTarget | null {
  if (entity.type === 'way') {
    if (!entity.isClosed() || entity.geometry(graph) !== 'area') return null;
    // Old-style multipolygon: the tags on this outer way belong to the relation, which
    // must be sliced instead, or the relation would lose its tags.
    const isLegacyOuter = graph
      .parentRelations(entity)
      .some(
        (rel) =>
          rel.isMultipolygon() &&
          Object.keys(rel.tags).every((k) => k === 'type') &&
          rel.members.some((m) => m.type === 'way' && m.id === entity.id && m.role !== 'inner'),
      );
    if (isLegacyOuter) return null;
    const inputWay = readWayAsInput(entity, graph);
    if (!inputWay || inputWay.nodes.length < 4) return null;

    const outerRing: SliceRingInput = {
      nodes: inputWay.nodes.slice(0, -1),
      sourceWayIds: [entity.id],
      sourceWays: [inputWay],
    };

    return finalizeTarget(
      entity.id,
      'way',
      { ...entity.tags },
      { ...entity.tags },
      [outerRing],
      [],
    );
  }

  if (entity.type === 'relation') {
    if (!entity.isMultipolygon() || entity.isDegenerate()) return null;

    const outerIdWays: IdWay[] = [];
    const outerInputWays: InputWay[] = [];
    const innerInputWays: InputWay[] = [];

    for (let i = 0; i < entity.members.length; i++) {
      const m = entity.members[i]!;
      if (m.type !== 'way') continue;
      if (m.role !== 'outer' && m.role !== '' && m.role !== 'inner') continue;

      const memberEnt = graph.hasEntity(m.id);
      if (!memberEnt || memberEnt.type !== 'way') {
        // Incomplete multipolygon (unloaded member way) — refuse to slice safely
        return null;
      }

      const inputWay = readWayAsInput(memberEnt, graph);
      if (!inputWay) return null;

      if (m.role === 'inner') {
        innerInputWays.push(inputWay);
      } else {
        outerIdWays.push(memberEnt);
        outerInputWays.push(inputWay);
      }
    }

    if (outerInputWays.length === 0) return null;

    const outerRings = assembleMultipolygonRings(outerInputWays);
    if (!outerRings || outerRings.length === 0) return null;

    const innerRings =
      innerInputWays.length > 0 ? assembleMultipolygonRings(innerInputWays) : [];
    if (innerRings === null) return null;

    const areaTags = extractAreaTagsFromRelation(entity, outerIdWays);
    return finalizeTarget(
      entity.id,
      'relation',
      { ...entity.tags },
      areaTags,
      outerRings,
      innerRings,
    );
  }

  return null;
}

/**
 * Extracts all visible, complete sliceable areas & multipolygons from the viewport entities,
 * sorted by ascending `netArea` (most specific / smallest area first).
 */
export function extractVisibleSliceTargets(
  entities: readonly IdEntity[],
  graph: IdGraph,
  isHidden?: (entity: IdEntity, graph: IdGraph, geometry: string) => boolean,
): SliceTarget[] {
  const relationMap = new Map<EntityId, IdRelation>();
  const ways: IdWay[] = [];

  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i]!;
    if (ent.type === 'relation' && ent.isMultipolygon()) {
      relationMap.set(ent.id, ent);
    } else if (ent.type === 'way') {
      ways.push(ent);
      const parents = graph.parentRelations(ent);
      for (let p = 0; p < parents.length; p++) {
        const rel = parents[p]!;
        if (!rel.isMultipolygon() || relationMap.has(rel.id)) continue;
        if (isHidden && isHidden(rel, graph, 'area')) continue;
        relationMap.set(rel.id, rel);
      }
    }
  }

  // Track ways that serve as multipolygon shell members so untagged shells aren't duplicated as standalone targets
  const mpMemberWays = new Set<EntityId>();
  for (const rel of relationMap.values()) {
    for (const m of rel.members) {
      if (m.type === 'way' && (m.role === 'outer' || m.role === '' || m.role === 'inner')) {
        mpMemberWays.add(m.id);
      }
    }
  }

  const targets: SliceTarget[] = [];

  for (const rel of relationMap.values()) {
    const t = extractSliceTarget(rel, graph);
    if (t) targets.push(t);
  }

  for (let i = 0; i < ways.length; i++) {
    const way = ways[i]!;
    if (!way.isClosed() || way.geometry(graph) !== 'area') continue;
    if (Object.keys(way.tags).length === 0 && mpMemberWays.has(way.id)) continue;
    const t = extractSliceTarget(way, graph);
    if (t) targets.push(t);
  }

  targets.sort((a, b) => a.netArea - b.netArea);
  return targets;
}

/** Finds all visible targets strictly containing `lonLat`, ordered smallest-first. */
export function findTargetsAtPoint(
  targets: readonly SliceTarget[],
  lonLat: Vec2,
): SliceTarget[] {
  const ptXY = projectMercator(lonLat);
  const hits: SliceTarget[] = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!;
    if (
      ptXY[0] < t.bbox[0] - SNAP_EPS ||
      ptXY[0] > t.bbox[2] + SNAP_EPS ||
      ptXY[1] < t.bbox[1] - SNAP_EPS ||
      ptXY[1] > t.bbox[3] + SNAP_EPS
    ) {
      continue;
    }
    if (pointInAreaMercator(ptXY, t.outerMercator, t.innerMercator, SNAP_EPS)) {
      hits.push(t);
    }
  }
  return hits;
}

/** Finds the smallest visible target strictly containing `lonLat`. */
export function findTargetAtPoint(
  targets: readonly SliceTarget[],
  lonLat: Vec2,
): SliceTarget | null {
  return findTargetsAtPoint(targets, lonLat)[0] ?? null;
}

const PRIMARY_TAG_KEYS = [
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
  'area',
];

/** Short human-readable label for a SliceTarget (shown in the HUD pill). */
export function describeTarget(target: SliceTarget): string {
  const tags = target.areaTags;
  if (tags.name) return tags.name;
  for (const key of PRIMARY_TAG_KEYS) {
    if (tags[key]) return `${key}=${tags[key]}`;
  }
  return t(target.entityType === 'relation' ? 'common.multipolygon' : 'common.area');
}
