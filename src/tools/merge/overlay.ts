import { t } from '../../core/i18n';
import type {
  MergePiece,
  MergeResult,
  MergeRing,
} from '../../geometry/merge-area';
import type { Vec2 } from '../../geometry/vec';
import type { IdContext } from '../../types/id';
import { describeTarget, type SliceTarget } from '../slice/input';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface MergeOverlayState {
  /** Locked primary area whose ID & tags survive (null during Step 1) */
  primary: SliceTarget | null;
  /** Currently hovered candidate area */
  hovered: SliceTarget | null;
  /** Number of overlapping areas under cursor */
  overlapCount: number;
  /** Zero-based index into overlapping areas under cursor */
  overlapIndex: number;
  /** Queued secondary areas (from multi pre-selection or Shift+Click) */
  queuedOthers: readonly SliceTarget[];
  /** Secondary areas currently evaluated in `previewResult` */
  previewOthers: readonly SliceTarget[];
  /** Live boolean union preview */
  previewResult: MergeResult | null;
}

export interface MergeOverlayCallbacks {
  onUnlockPrimary(): void;
  onSwap(): void;
  onApply(): void;
}

function coordsToSvgPath(coords: readonly Vec2[], context: IdContext): string {
  const n = coords.length;
  if (n < 3) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(coords[i]!);
    d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d + 'Z';
}

function mergeRingToSvgPath(ring: MergeRing, context: IdContext): string {
  const n = ring.vertices.length;
  if (n < 3) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(ring.vertices[i]!.lonLat);
    d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d + 'Z';
}

function pieceToSvgPath(piece: MergePiece, context: IdContext): string {
  let d = mergeRingToSvgPath(piece.outer, context);
  for (let i = 0; i < piece.holes.length; i++) {
    d += ' ' + mergeRingToSvgPath(piece.holes[i]!.ring, context);
  }
  return d;
}

function targetToSvgPath(target: SliceTarget, context: IdContext): string {
  let d = '';
  for (let i = 0; i < target.outerRings.length; i++) {
    const coords = target.outerRings[i]!.nodes.map((n) => n.loc);
    d += (d ? ' ' : '') + coordsToSvgPath(coords, context);
  }
  for (let i = 0; i < target.innerRings.length; i++) {
    const coords = target.innerRings[i]!.nodes.map((n) => n.loc);
    d += ' ' + coordsToSvgPath(coords, context);
  }
  return d;
}

function describeOthers(others: readonly SliceTarget[]): string {
  if (others.length === 0) return t('common.area');
  if (others.length === 1) return describeTarget(others[0]!);
  return t('common.areas', { count: others.length });
}

/**
 * Renders:
 * 1. An SVG preview layer inside iD's `.surface` showing:
 *    - Hovered/locked primary area outline
 *    - Unified merged footprint (`primary ∪ others`, with holes cut out) in green
 *    - Dissolved internal seams in warm dashed lines
 *    - New boundary intersection dots
 * 2. A compact floating HUD pill with primary badge, swap/apply buttons, status, and hints.
 */
export class MergeOverlay {
  private readonly context: IdContext;
  private readonly callbacks: MergeOverlayCallbacks;

  private svgGroup: SVGGElement | null = null;
  private primaryPath: SVGPathElement | null = null;
  private otherOutlinesGroup: SVGGElement | null = null;
  private resultGroup: SVGGElement | null = null;
  private seamGroup: SVGGElement | null = null;
  private markersGroup: SVGGElement | null = null;

  private hudEl: HTMLDivElement | null = null;
  private primaryBtn: HTMLButtonElement | null = null;
  private swapBtn: HTMLButtonElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private hintEl: HTMLSpanElement | null = null;

  private lastState: MergeOverlayState = {
    primary: null,
    hovered: null,
    overlapCount: 0,
    overlapIndex: 0,
    queuedOthers: [],
    previewOthers: [],
    previewResult: null,
  };

  constructor(context: IdContext, callbacks: MergeOverlayCallbacks) {
    this.context = context;
    this.callbacks = callbacks;
  }

  mount(): void {
    const surfaceNode = this.context.surface().node();
    if (surfaceNode && !this.svgGroup) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'osm-tools-merge-preview');

      const primaryPath = document.createElementNS(SVG_NS, 'path');
      primaryPath.setAttribute('class', 'osm-tools-merge-primary');
      primaryPath.setAttribute('fill-rule', 'evenodd');
      g.appendChild(primaryPath);

      const otherOutlinesGroup = document.createElementNS(SVG_NS, 'g');
      otherOutlinesGroup.setAttribute('class', 'osm-tools-merge-others');
      g.appendChild(otherOutlinesGroup);

      const resultGroup = document.createElementNS(SVG_NS, 'g');
      resultGroup.setAttribute('class', 'osm-tools-merge-result-group');
      g.appendChild(resultGroup);

      const seamGroup = document.createElementNS(SVG_NS, 'g');
      seamGroup.setAttribute('class', 'osm-tools-merge-seam-group');
      g.appendChild(seamGroup);

      const markersGroup = document.createElementNS(SVG_NS, 'g');
      markersGroup.setAttribute('class', 'osm-tools-merge-markers');
      g.appendChild(markersGroup);

      surfaceNode.appendChild(g);
      this.svgGroup = g;
      this.primaryPath = primaryPath;
      this.otherOutlinesGroup = otherOutlinesGroup;
      this.resultGroup = resultGroup;
      this.seamGroup = seamGroup;
      this.markersGroup = markersGroup;
    }

    const container = this.context.containerNode();
    if (container && !this.hudEl) {
      const hud = document.createElement('div');
      hud.className = 'osm-tools-hud';
      hud.addEventListener('pointerdown', (e) => e.stopPropagation());
      hud.addEventListener('pointerup', (e) => e.stopPropagation());
      hud.addEventListener('mousedown', (e) => e.stopPropagation());

      const primaryBtn = document.createElement('button');
      primaryBtn.type = 'button';
      primaryBtn.className = 'osm-tools-hud-chip is-blue';
      primaryBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onUnlockPrimary();
      });

      const status = document.createElement('span');
      status.className = 'osm-tools-hud-status';

      const swapBtn = document.createElement('button');
      swapBtn.type = 'button';
      swapBtn.className = 'osm-tools-hud-chip';
      swapBtn.textContent = t('common.swap');
      swapBtn.title = t('merge.swapTitle');
      swapBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onSwap();
      });

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'osm-tools-hud-chip is-apply';
      applyBtn.textContent = t('common.apply');
      applyBtn.title = t('merge.applyTitle');
      applyBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onApply();
      });

      const hint = document.createElement('span');
      hint.className = 'osm-tools-hud-hint';

      hud.appendChild(primaryBtn);
      hud.appendChild(status);
      hud.appendChild(swapBtn);
      hud.appendChild(applyBtn);
      hud.appendChild(hint);

      const mapHost = container.querySelector('.main-map') ?? container;
      mapHost.appendChild(hud);

      this.hudEl = hud;
      this.primaryBtn = primaryBtn;
      this.swapBtn = swapBtn;
      this.applyBtn = applyBtn;
      this.statusEl = status;
      this.hintEl = hint;
    }

    this.render(this.lastState);
  }

  render(state: MergeOverlayState): void {
    this.lastState = state;
    this.renderGeometry();
    this.renderHud();
  }

  clearGeometry(): void {
    if (!this.svgGroup) return;
    this.primaryPath?.setAttribute('d', '');
    this.otherOutlinesGroup?.replaceChildren();
    this.resultGroup?.replaceChildren();
    this.seamGroup?.replaceChildren();
    this.markersGroup?.replaceChildren();
  }

  reproject(): void {
    this.renderGeometry();
  }

  private renderGeometry(): void {
    if (
      !this.svgGroup ||
      !this.primaryPath ||
      !this.otherOutlinesGroup ||
      !this.resultGroup ||
      !this.seamGroup ||
      !this.markersGroup
    ) {
      return;
    }

    const { primary, hovered, previewOthers, previewResult } = this.lastState;
    const isValidPreview = previewResult !== null && previewResult.status === 'ok';

    // 1. Primary outline (Step 1 hover, or Step 2 locked primary when no active valid merge preview)
    if (!primary && hovered) {
      this.primaryPath.setAttribute('d', targetToSvgPath(hovered, this.context));
      this.primaryPath.setAttribute('class', 'osm-tools-merge-primary is-hover');
    } else if (primary && !isValidPreview) {
      this.primaryPath.setAttribute('d', targetToSvgPath(primary, this.context));
      this.primaryPath.setAttribute('class', 'osm-tools-merge-primary is-locked');
    } else {
      this.primaryPath.setAttribute('d', '');
    }

    // 2. Non-valid / disjoint candidate outlines
    const othersFrag = document.createDocumentFragment();
    if (primary && !isValidPreview) {
      const disconnectedSet = new Set(previewResult?.disconnectedIndices ?? []);
      if (previewOthers.length > 0) {
        for (let i = 0; i < previewOthers.length; i++) {
          const path = document.createElementNS(SVG_NS, 'path');
          path.setAttribute('d', targetToSvgPath(previewOthers[i]!, this.context));
          path.setAttribute('fill-rule', 'evenodd');
          path.setAttribute(
            'class',
            disconnectedSet.has(i)
              ? 'osm-tools-merge-other-outline is-invalid'
              : 'osm-tools-merge-other-outline',
          );
          othersFrag.appendChild(path);
        }
      } else if (hovered && hovered.entityId !== primary.entityId) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', targetToSvgPath(hovered, this.context));
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('class', 'osm-tools-merge-other-outline is-invalid');
        othersFrag.appendChild(path);
      }
    }
    this.otherOutlinesGroup.replaceChildren(othersFrag);

    // 3. Unified merged area footprint (emerald green, with holes cut out via evenodd)
    const resultFrag = document.createDocumentFragment();
    if (isValidPreview) {
      for (let i = 0; i < previewResult.pieces.length; i++) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', pieceToSvgPath(previewResult.pieces[i]!, this.context));
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('class', 'osm-tools-merge-result');
        resultFrag.appendChild(path);
      }
    }
    this.resultGroup.replaceChildren(resultFrag);

    // 4. Dissolved internal seam highlight
    const seamFrag = document.createDocumentFragment();
    if (isValidPreview && previewResult.dissolvedSegments.length > 0) {
      let seamD = '';
      for (let i = 0; i < previewResult.dissolvedSegments.length; i++) {
        const [a, b] = previewResult.dissolvedSegments[i]!;
        const [ax, ay] = this.context.projection(a);
        const [bx, by] = this.context.projection(b);
        seamD += `M${ax.toFixed(1)},${ay.toFixed(1)}L${bx.toFixed(1)},${by.toFixed(1)}`;
      }
      const casing = document.createElementNS(SVG_NS, 'path');
      casing.setAttribute('d', seamD);
      casing.setAttribute('class', 'osm-tools-merge-seam-casing');
      seamFrag.appendChild(casing);

      const stroke = document.createElementNS(SVG_NS, 'path');
      stroke.setAttribute('d', seamD);
      stroke.setAttribute('class', 'osm-tools-merge-seam-stroke');
      seamFrag.appendChild(stroke);
    }
    this.seamGroup.replaceChildren(seamFrag);

    // 5. Intersection dots where new crossing split nodes will be created
    const markersFrag = document.createDocumentFragment();
    if (isValidPreview) {
      const seenVerts = new Set<number>();
      for (let i = 0; i < previewResult.boundarySplits.length; i++) {
        const bs = previewResult.boundarySplits[i]!;
        for (let k = 0; k < bs.splits.length; k++) {
          const sp = bs.splits[k]!;
          if (sp.osmNodeId !== null) continue;
          if (seenVerts.has(sp.planarVertexId)) continue;
          seenVerts.add(sp.planarVertexId);
          const [px, py] = this.context.projection(sp.lonLat);
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('cx', px.toFixed(1));
          dot.setAttribute('cy', py.toFixed(1));
          dot.setAttribute('r', '4');
          dot.setAttribute('class', 'osm-tools-merge-intersection');
          markersFrag.appendChild(dot);
        }
      }
    }
    this.markersGroup.replaceChildren(markersFrag);
  }

  private renderHud(): void {
    if (
      !this.primaryBtn ||
      !this.swapBtn ||
      !this.applyBtn ||
      !this.statusEl ||
      !this.hintEl
    ) {
      return;
    }

    const {
      primary,
      hovered,
      overlapCount,
      overlapIndex,
      queuedOthers,
      previewOthers,
      previewResult,
    } = this.lastState;

    // 1. Locked Primary badge (keeps tags & ID)
    if (primary) {
      this.primaryBtn.hidden = false;
      this.primaryBtn.textContent = t('merge.keep', { name: describeTarget(primary) });
      this.primaryBtn.title = t('merge.keepTitle');
    } else {
      this.primaryBtn.hidden = true;
    }

    // 2. Swap button (when primary + single secondary can swap tags/ID)
    const singleOther =
      primary !== null
        ? queuedOthers.length === 1
          ? queuedOthers[0]!
          : queuedOthers.length === 0 && hovered && hovered.entityId !== primary.entityId
            ? hovered
            : null
        : null;
    this.swapBtn.hidden = singleOther === null;
    if (singleOther) {
      this.swapBtn.title = t('merge.swapFromTitle', { name: describeTarget(singleOther) });
    }

    // 3. Apply button (when areas are queued and valid)
    const canApply = queuedOthers.length > 0 && previewResult?.status === 'ok';
    this.applyBtn.hidden = !canApply;

    // 4. Status text
    const cycleSuffix =
      overlapCount > 1
        ? ' ' + t('common.cycle', { index: overlapIndex + 1, count: overlapCount })
        : '';

    this.statusEl.classList.remove('is-ready', 'is-warning');

    if (!primary) {
      if (hovered) {
        this.statusEl.textContent =
          t('merge.status.pickHovered', { name: describeTarget(hovered) }) + cycleSuffix;
      } else {
        this.statusEl.textContent = t('merge.status.pick');
      }
      this.hintEl.textContent = t('merge.hint.idle');
      return;
    }

    const primaryName = describeTarget(primary);
    const otherLabel = describeOthers(previewOthers);
    const names = { primary: primaryName, others: otherLabel };

    if (previewResult?.status === 'ok') {
      this.statusEl.classList.add('is-ready');
      const createsMp =
        primary.entityType === 'way' &&
        (previewResult.pieces.length > 1 || previewResult.pieces[0]!.holes.length > 0);
      const simplifiesMp =
        primary.entityType === 'relation' &&
        previewResult.pieces.length === 1 &&
        previewResult.pieces[0]!.holes.length === 0;

      if (queuedOthers.length > 0) {
        this.statusEl.textContent = t('merge.status.ready', names);
      } else if (previewResult.fillsHole && simplifiesMp) {
        this.statusEl.textContent = t('merge.status.fillsHole', names) + cycleSuffix;
      } else if (createsMp) {
        this.statusEl.textContent = t('merge.status.multipolygon', names) + cycleSuffix;
      } else {
        this.statusEl.textContent = t('merge.status.merge', names) + cycleSuffix;
      }
    } else if (previewResult?.status === 'disjoint' && queuedOthers.length > 0) {
      this.statusEl.textContent = t('merge.status.disjoint');
      this.statusEl.classList.add('is-warning');
    } else if (hovered && hovered.entityId !== primary.entityId) {
      this.statusEl.textContent =
        t('merge.status.notTouching', { name: describeTarget(hovered), primary: primaryName }) +
        cycleSuffix;
    } else {
      this.statusEl.textContent = t('merge.status.pickOther', { primary: primaryName });
    }

    if (queuedOthers.length > 0) {
      this.hintEl.textContent = t('common.hint.queued');
    } else {
      this.hintEl.textContent = t('merge.hint.single');
    }
  }

  destroy(): void {
    this.svgGroup?.remove();
    this.svgGroup = null;
    this.primaryPath = null;
    this.otherOutlinesGroup = null;
    this.resultGroup = null;
    this.seamGroup = null;
    this.markersGroup = null;

    this.hudEl?.remove();
    this.hudEl = null;
    this.primaryBtn = null;
    this.swapBtn = null;
    this.applyBtn = null;
    this.statusEl = null;
    this.hintEl = null;
  }
}
