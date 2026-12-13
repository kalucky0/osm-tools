import { t } from '../../core/i18n';
import { projectMercator } from '../../geometry/mercator';
import { computeLatScale } from '../../geometry/parallel-way';
import { computeBBox, type BBox } from '../../geometry/polygon';
import type { Vec2 } from '../../geometry/vec';
import type {
  IdEntity,
  IdGraph,
  IdProjection,
  IdWay,
  NodeId,
  Tags,
  WayId,
} from '../../types/id';

export interface ParallelWayNode {
  readonly id: NodeId;
  readonly loc: Vec2;
}

export interface ParallelWayCandidate {
  readonly wayId: WayId;
  /** Exact OSM node list (for closed ways, first.id === last.id). */
  readonly nodes: readonly ParallelWayNode[];
  /** Unique [lon, lat] vertices (closed ways omit the trailing duplicate). */
  readonly coords: readonly Vec2[];
  /** Unique Web Mercator vertices corresponding 1-to-1 with `coords`. */
  readonly mercatorCoords: readonly Vec2[];
  readonly isClosed: boolean;
  readonly isArea: boolean;
  readonly tags: Tags;
  readonly bbox: BBox;
  readonly latScale: number;
  readonly lengthMeters: number;
}

export interface ParallelChain {
  readonly wayIds: readonly WayId[];
  readonly primaryWayId: WayId;
  readonly primaryTags: Tags;
  readonly coords: readonly Vec2[];
  readonly mercatorCoords: readonly Vec2[];
  readonly isClosed: boolean;
  readonly isArea: boolean;
  readonly latScale: number;
  readonly headNodeId: NodeId;
  readonly tailNodeId: NodeId;
  readonly label: string;
}

const WAY_TAG_KEYS = [
  'highway',
  'railway',
  'waterway',
  'barrier',
  'aeroway',
  'power',
  'man_made',
  'natural',
  'leisure',
  'building',
  'landuse',
  'amenity',
  'boundary',
  'route',
];

/** Short human-readable label for a way (shown in HUD pill & status). */
export function describeWay(tags: Tags, isClosed: boolean, isArea: boolean): string {
  if (tags.name) return tags.name;
  if (tags.ref && (tags.highway || tags.railway || tags.waterway)) {
    return tags.ref;
  }
  for (let i = 0; i < WAY_TAG_KEYS.length; i++) {
    const key = WAY_TAG_KEYS[i]!;
    if (tags[key]) return `${key}=${tags[key]}`;
  }
  if (isArea) return t('common.area');
  return isClosed ? t('parallel.closedWay') : t('parallel.way');
}

function computePolylineLengthMeters(
  merc: readonly Vec2[],
  isClosed: boolean,
  latScale: number,
): number {
  const segCount = isClosed ? merc.length : merc.length - 1;
  let total = 0;
  for (let i = 0; i < segCount; i++) {
    const a = merc[i]!;
    const b = merc[(i + 1) % merc.length]!;
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return total * latScale;
}

/**
 * Extracts a single `ParallelWayCandidate` from an iD `IdWay`.
 * Returns `null` if the way is degenerate or has unloaded nodes.
 */
export function extractParallelWay(way: IdWay, graph: IdGraph): ParallelWayCandidate | null {
  if (way.nodes.length < 2 || way.isDegenerate()) return null;

  let childNodes;
  try {
    childNodes = graph.childNodes(way);
  } catch {
    return null;
  }
  if (childNodes.length !== way.nodes.length) return null;

  const nodes: ParallelWayNode[] = [];
  for (let i = 0; i < childNodes.length; i++) {
    const n = childNodes[i];
    if (!n || !n.loc || n.isDegenerate()) return null;
    nodes.push({ id: n.id, loc: n.loc });
  }

  const isClosed = way.isClosed() && nodes.length >= 4 && nodes[0]!.id === nodes[nodes.length - 1]!.id;
  const uniqueNodes = isClosed ? nodes.slice(0, -1) : nodes;
  if (uniqueNodes.length < (isClosed ? 3 : 2)) return null;

  const coords = uniqueNodes.map((n) => n.loc);
  const mercatorCoords = coords.map(projectMercator);
  const latScale = computeLatScale(coords);
  const lengthMeters = computePolylineLengthMeters(mercatorCoords, isClosed, latScale);
  if (lengthMeters <= 1e-4) return null;

  return {
    wayId: way.id,
    nodes,
    coords,
    mercatorCoords,
    isClosed,
    isArea: way.geometry(graph) === 'area',
    tags: { ...way.tags },
    bbox: computeBBox(mercatorCoords),
    latScale,
    lengthMeters,
  };
}

/**
 * Extracts all visible, valid ways from viewport entities for Parallel mode hit-testing.
 */
export function extractVisibleParallelWays(
  entities: readonly IdEntity[],
  graph: IdGraph,
  isHidden?: (entity: IdEntity, graph: IdGraph, geometry: string) => boolean,
): ParallelWayCandidate[] {
  const out: ParallelWayCandidate[] = [];
  const seen = new Set<WayId>();

  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i]!;
    if (ent.type !== 'way' || seen.has(ent.id)) continue;
    seen.add(ent.id);

    const geom = ent.geometry(graph);
    if (isHidden && isHidden(ent, graph, geom)) continue;

    const candidate = extractParallelWay(ent, graph);
    if (candidate) out.push(candidate);
  }

  return out;
}

/**
 * Chains 1 or more connected ways into a single continuous `ParallelChain`.
 * Preserves `ways[0]`'s direction as the primary orientation.
 * Returns `null` if `ways` is empty or cannot form a single connected chain.
 */
export function chainParallelWays(ways: readonly ParallelWayCandidate[]): ParallelChain | null {
  if (ways.length === 0) return null;

  const first = ways[0]!;
  if (ways.length === 1) {
    return {
      wayIds: [first.wayId],
      primaryWayId: first.wayId,
      primaryTags: { ...first.tags },
      coords: first.coords,
      mercatorCoords: first.mercatorCoords,
      isClosed: first.isClosed,
      isArea: first.isArea,
      latScale: first.latScale,
      headNodeId: first.nodes[0]!.id,
      tailNodeId: first.nodes[first.nodes.length - 1]!.id,
      label: describeWay(first.tags, first.isClosed, first.isArea),
    };
  }

  // Multi-way chains require open ways connected endpoint-to-endpoint
  if (first.isClosed) return null;

  const chainNodes: ParallelWayNode[] = [...first.nodes];
  const orderedWayIds: WayId[] = [first.wayId];
  const remaining = ways.slice(1);
  if (remaining.some((w) => w.isClosed)) return null;

  const used = new Uint8Array(remaining.length);
  let attached = 0;

  while (attached < remaining.length) {
    const headId = chainNodes[0]!.id;
    const tailId = chainNodes[chainNodes.length - 1]!.id;
    // A chain that already closed into a loop cannot take more ways without revisiting a node
    if (headId === tailId) return null;
    let progress = false;

    for (let i = 0; i < remaining.length; i++) {
      if (used[i]) continue;
      const cand = remaining[i]!;
      const cFirst = cand.nodes[0]!.id;
      const cLast = cand.nodes[cand.nodes.length - 1]!.id;

      if (tailId === cFirst) {
        used[i] = 1;
        chainNodes.push(...cand.nodes.slice(1));
        orderedWayIds.push(cand.wayId);
        attached++;
        progress = true;
        break;
      }
      if (tailId === cLast) {
        used[i] = 1;
        chainNodes.push(...cand.nodes.slice(0, -1).reverse());
        orderedWayIds.push(cand.wayId);
        attached++;
        progress = true;
        break;
      }
      if (headId === cLast) {
        used[i] = 1;
        chainNodes.unshift(...cand.nodes.slice(0, -1));
        orderedWayIds.unshift(cand.wayId);
        attached++;
        progress = true;
        break;
      }
      if (headId === cFirst) {
        used[i] = 1;
        chainNodes.unshift(...cand.nodes.slice(1).reverse());
        orderedWayIds.unshift(cand.wayId);
        attached++;
        progress = true;
        break;
      }
    }

    if (!progress) return null;
  }

  const headNodeId = chainNodes[0]!.id;
  const tailNodeId = chainNodes[chainNodes.length - 1]!.id;
  const isClosed = headNodeId === tailNodeId && chainNodes.length >= 4;
  const uniqueNodes = isClosed ? chainNodes.slice(0, -1) : chainNodes;
  if (uniqueNodes.length < (isClosed ? 3 : 2)) return null;

  const coords = uniqueNodes.map((n) => n.loc);
  const mercatorCoords = coords.map(projectMercator);
  const latScale = computeLatScale(coords);
  const baseLabel = describeWay(first.tags, false, false);
  const label = `${baseLabel} (+${ways.length - 1})`;

  return {
    wayIds: orderedWayIds,
    primaryWayId: first.wayId,
    primaryTags: { ...first.tags },
    coords,
    mercatorCoords,
    isClosed,
    isArea: false,
    latScale,
    headNodeId,
    tailNodeId,
    label,
  };
}

function pointToSegmentDistPx(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) {
    return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  }
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  return Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
}

export interface WayHit {
  readonly way: ParallelWayCandidate;
  readonly distPx: number;
}

/**
 * Finds all visible ways within `hitRadiusPx` of `screenPx`.
 * Sorts hits preferring closer ways, and preferring linear (non-area) ways over area
 * outlines when nearly equidistant (within 3 px) so roads beat adjacent landuse borders.
 */
export function findWaysAtScreenPoint(
  candidates: readonly ParallelWayCandidate[],
  screenPx: Vec2,
  projection: IdProjection,
  hitRadiusPx = 10,
): WayHit[] {
  const cursorLonLat = projection.invert(screenPx);
  const cursorMerc = projectMercator(cursorLonLat);
  const offsetLonLat = projection.invert([screenPx[0] + hitRadiusPx, screenPx[1]]);
  const offsetMerc = projectMercator(offsetLonLat);
  const mercRadius = Math.hypot(offsetMerc[0] - cursorMerc[0], offsetMerc[1] - cursorMerc[1]) * 1.5;

  const hits: WayHit[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!;
    if (
      cursorMerc[0] < cand.bbox[0] - mercRadius ||
      cursorMerc[0] > cand.bbox[2] + mercRadius ||
      cursorMerc[1] < cand.bbox[1] - mercRadius ||
      cursorMerc[1] > cand.bbox[3] + mercRadius
    ) {
      continue;
    }

    const coords = cand.coords;
    const segCount = cand.isClosed ? coords.length : coords.length - 1;
    let minDist = Infinity;

    for (let s = 0; s < segCount; s++) {
      const aMerc = cand.mercatorCoords[s]!;
      const bMerc = cand.mercatorCoords[(s + 1) % coords.length]!;
      if (
        cursorMerc[0] < Math.min(aMerc[0], bMerc[0]) - mercRadius ||
        cursorMerc[0] > Math.max(aMerc[0], bMerc[0]) + mercRadius ||
        cursorMerc[1] < Math.min(aMerc[1], bMerc[1]) - mercRadius ||
        cursorMerc[1] > Math.max(aMerc[1], bMerc[1]) + mercRadius
      ) {
        continue;
      }

      const aPx = projection(coords[s]!);
      const bPx = projection(coords[(s + 1) % coords.length]!);
      const d = pointToSegmentDistPx(screenPx, aPx, bPx);
      if (d < minDist) minDist = d;
    }

    if (minDist <= hitRadiusPx) {
      hits.push({ way: cand, distPx: minDist });
    }
  }

  hits.sort((a, b) => {
    const distDiff = a.distPx - b.distPx;
    if (Math.abs(distDiff) <= 3 && a.way.isArea !== b.way.isArea) {
      return a.way.isArea ? 1 : -1;
    }
    if (Math.abs(distDiff) > 0.5) return distDiff;
    return a.way.lengthMeters - b.way.lengthMeters;
  });

  return hits;
}
