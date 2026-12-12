import type {
  CarvedFace,
  SubtractPiece,
  SubtractResult,
  SubtractRing,
} from '../../geometry/subtract-area';
import type { Vec2 } from '../../geometry/vec';
import type { IdContext } from '../../types/id';
import { describeTarget, type SliceTarget } from '../slice/input';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface SubtractOverlayState {
  /** Locked target area to carve from (null during Step 1) */
  target: SliceTarget | null;
  /** Currently hovered candidate area */
  hovered: SliceTarget | null;
  /** Number of overlapping areas under cursor */
  overlapCount: number;
  /** Zero-based index into overlapping areas under cursor */
  overlapIndex: number;
  /** Queued cutters (from multi pre-selection or Shift+Click) */
  queuedCutters: readonly SliceTarget[];
  /** Cutters currently evaluated in `previewResult` */
  previewCutters: readonly SliceTarget[];
  /** Live boolean difference preview */
  previewResult: SubtractResult | null;
  /** Effective vertex sharing mode (after Alt modifier) */
  shareVertices: boolean;
  /** Persistent user default sharing mode */
  shareDefault: boolean;
}

export interface SubtractOverlayCallbacks {
  onToggleShareDefault(): void;
  onUnlockTarget(): void;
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

function subtractRingToSvgPath(ring: SubtractRing, context: IdContext): string {
  const n = ring.vertices.length;
  if (n < 3) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(ring.vertices[i]!.lonLat);
    d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d + 'Z';
}

function pieceToSvgPath(piece: SubtractPiece, context: IdContext): string {
  let d = subtractRingToSvgPath(piece.outer, context);
  for (let i = 0; i < piece.holes.length; i++) {
    d += ' ' + subtractRingToSvgPath(piece.holes[i]!.ring, context);
  }
  return d;
}

function carvedFaceToSvgPath(face: CarvedFace, context: IdContext): string {
  let d = coordsToSvgPath(face.outer, context);
  for (let i = 0; i < face.holes.length; i++) {
    d += ' ' + coordsToSvgPath(face.holes[i]!, context);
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

function describeCutters(cutters: readonly SliceTarget[]): string {
  if (cutters.length === 0) return 'cutter';
  if (cutters.length === 1) return describeTarget(cutters[0]!);
  return `${cutters.length} areas`;
}

/**
 * Renders:
 * 1. An SVG preview layer inside iD's `.surface` showing:
 *    - Hovered/locked target outline
 *    - Remaining area(s) (`target \ cutters`) in green (Shared) or amber (Detached)
 *    - Carved overlap (`target ∩ cutters`) in crimson
 *    - Active newly carved border casing + intersection dots
 * 2. A compact floating HUD pill with Shared/Detached toggle, target badge, swap/apply buttons, and hints.
 */
export class SubtractOverlay {
  private readonly context: IdContext;
  private readonly callbacks: SubtractOverlayCallbacks;

  private svgGroup: SVGGElement | null = null;
  private targetPath: SVGPathElement | null = null;
  private cutterOutlinesGroup: SVGGElement | null = null;
  private carvedGroup: SVGGElement | null = null;
  private keptGroup: SVGGElement | null = null;
  private cutBoundaryGroup: SVGGElement | null = null;
  private markersGroup: SVGGElement | null = null;

  private hudEl: HTMLDivElement | null = null;
  private shareBtn: HTMLButtonElement | null = null;
  private targetBtn: HTMLButtonElement | null = null;
  private swapBtn: HTMLButtonElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private hintEl: HTMLSpanElement | null = null;

  private lastState: SubtractOverlayState = {
    target: null,
    hovered: null,
    overlapCount: 0,
    overlapIndex: 0,
    queuedCutters: [],
    previewCutters: [],
    previewResult: null,
    shareVertices: true,
    shareDefault: true,
  };

  constructor(context: IdContext, callbacks: SubtractOverlayCallbacks) {
    this.context = context;
    this.callbacks = callbacks;
  }

  mount(): void {
    const surfaceNode = this.context.surface().node();
    if (surfaceNode && !this.svgGroup) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'osm-tools-subtract-preview');

      const targetPath = document.createElementNS(SVG_NS, 'path');
      targetPath.setAttribute('class', 'osm-tools-subtract-target');
      targetPath.setAttribute('fill-rule', 'evenodd');
      g.appendChild(targetPath);

      const cutterOutlinesGroup = document.createElementNS(SVG_NS, 'g');
      cutterOutlinesGroup.setAttribute('class', 'osm-tools-subtract-cutters');
      g.appendChild(cutterOutlinesGroup);

      const carvedGroup = document.createElementNS(SVG_NS, 'g');
      carvedGroup.setAttribute('class', 'osm-tools-subtract-carved-group');
      g.appendChild(carvedGroup);

      const keptGroup = document.createElementNS(SVG_NS, 'g');
      keptGroup.setAttribute('class', 'osm-tools-subtract-kept-group');
      g.appendChild(keptGroup);

      const cutBoundaryGroup = document.createElementNS(SVG_NS, 'g');
      cutBoundaryGroup.setAttribute('class', 'osm-tools-subtract-cut-boundary');
      g.appendChild(cutBoundaryGroup);

      const markersGroup = document.createElementNS(SVG_NS, 'g');
      markersGroup.setAttribute('class', 'osm-tools-subtract-markers');
      g.appendChild(markersGroup);

      surfaceNode.appendChild(g);
      this.svgGroup = g;
      this.targetPath = targetPath;
      this.cutterOutlinesGroup = cutterOutlinesGroup;
      this.carvedGroup = carvedGroup;
      this.keptGroup = keptGroup;
      this.cutBoundaryGroup = cutBoundaryGroup;
      this.markersGroup = markersGroup;
    }

    const container = this.context.containerNode();
    if (container && !this.hudEl) {
      const hud = document.createElement('div');
      hud.className = 'osm-tools-subtract-hud';
      hud.addEventListener('pointerdown', (e) => e.stopPropagation());
      hud.addEventListener('pointerup', (e) => e.stopPropagation());
      hud.addEventListener('mousedown', (e) => e.stopPropagation());

      const shareBtn = document.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'osm-tools-subtract-pill';
      shareBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleShareDefault();
      });

      const targetBtn = document.createElement('button');
      targetBtn.type = 'button';
      targetBtn.className = 'osm-tools-subtract-target-badge';
      targetBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onUnlockTarget();
      });

      const status = document.createElement('span');
      status.className = 'osm-tools-subtract-status';

      const swapBtn = document.createElement('button');
      swapBtn.type = 'button';
      swapBtn.className = 'osm-tools-subtract-action-btn is-swap';
      swapBtn.textContent = '⇄ Swap';
      swapBtn.title = 'Swap target and cutter (S)';
      swapBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onSwap();
      });

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'osm-tools-subtract-action-btn is-apply';
      applyBtn.textContent = 'Apply';
      applyBtn.title = 'Apply subtraction (Enter)';
      applyBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onApply();
      });

      const hint = document.createElement('span');
      hint.className = 'osm-tools-subtract-hint';

      hud.appendChild(shareBtn);
      hud.appendChild(targetBtn);
      hud.appendChild(status);
      hud.appendChild(swapBtn);
      hud.appendChild(applyBtn);
      hud.appendChild(hint);

      const mapHost = container.querySelector('.main-map') ?? container;
      mapHost.appendChild(hud);

      this.hudEl = hud;
      this.shareBtn = shareBtn;
      this.targetBtn = targetBtn;
      this.swapBtn = swapBtn;
      this.applyBtn = applyBtn;
      this.statusEl = status;
      this.hintEl = hint;
    }

    this.render(this.lastState);
  }

  render(state: SubtractOverlayState): void {
    this.lastState = state;
    this.renderGeometry();
    this.renderHud();
  }

  clearGeometry(): void {
    if (!this.svgGroup) return;
    this.targetPath?.setAttribute('d', '');
    this.cutterOutlinesGroup?.replaceChildren();
    this.carvedGroup?.replaceChildren();
    this.keptGroup?.replaceChildren();
    this.cutBoundaryGroup?.replaceChildren();
    this.markersGroup?.replaceChildren();
  }

  reproject(): void {
    this.renderGeometry();
  }

  private renderGeometry(): void {
    if (
      !this.svgGroup ||
      !this.targetPath ||
      !this.cutterOutlinesGroup ||
      !this.carvedGroup ||
      !this.keptGroup ||
      !this.cutBoundaryGroup ||
      !this.markersGroup
    ) {
      return;
    }

    const { target, hovered, previewCutters, previewResult, shareVertices } = this.lastState;
    const hasActivePreview =
      previewResult !== null &&
      (previewResult.status === 'ok' || previewResult.status === 'engulfed');

    // 1. Target outline (Step 1 hover, or Step 2 locked target when no active subtraction preview)
    if (!target && hovered) {
      this.targetPath.setAttribute('d', targetToSvgPath(hovered, this.context));
      this.targetPath.setAttribute('class', 'osm-tools-subtract-target is-hover');
    } else if (target && !hasActivePreview) {
      this.targetPath.setAttribute('d', targetToSvgPath(target, this.context));
      this.targetPath.setAttribute('class', 'osm-tools-subtract-target is-locked');
    } else {
      this.targetPath.setAttribute('d', '');
    }

    // 2. Cutter outlines (full cutter footprints, or non-overlapping hovered area)
    const cuttersFrag = document.createDocumentFragment();
    if (target) {
      if (previewCutters.length > 0 && hasActivePreview) {
        for (let i = 0; i < previewCutters.length; i++) {
          const path = document.createElementNS(SVG_NS, 'path');
          path.setAttribute('d', targetToSvgPath(previewCutters[i]!, this.context));
          path.setAttribute('fill-rule', 'evenodd');
          path.setAttribute('class', 'osm-tools-subtract-cutter-outline');
          cuttersFrag.appendChild(path);
        }
      } else if (hovered && hovered.entityId !== target.entityId) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', targetToSvgPath(hovered, this.context));
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('class', 'osm-tools-subtract-cutter-outline is-invalid');
        cuttersFrag.appendChild(path);
      }
    }
    this.cutterOutlinesGroup.replaceChildren(cuttersFrag);

    // 3. Carved overlap faces (crimson)
    const carvedFrag = document.createDocumentFragment();
    if (previewResult && previewResult.carvedFaces.length > 0) {
      const cls =
        previewResult.status === 'engulfed'
          ? 'osm-tools-subtract-carved is-engulfed'
          : 'osm-tools-subtract-carved';
      for (let i = 0; i < previewResult.carvedFaces.length; i++) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', carvedFaceToSvgPath(previewResult.carvedFaces[i]!, this.context));
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('class', cls);
        carvedFrag.appendChild(path);
      }
    }
    this.carvedGroup.replaceChildren(carvedFrag);

    // 4. Kept remaining pieces (green for shared, amber for detached)
    const keptFrag = document.createDocumentFragment();
    if (previewResult && previewResult.status === 'ok') {
      const cls = shareVertices
        ? 'osm-tools-subtract-kept is-shared'
        : 'osm-tools-subtract-kept is-detached';
      for (let i = 0; i < previewResult.pieces.length; i++) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', pieceToSvgPath(previewResult.pieces[i]!, this.context));
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute('class', cls);
        keptFrag.appendChild(path);
      }
    }
    this.keptGroup.replaceChildren(keptFrag);

    // 5. Active newly carved border highlight
    const cutFrag = document.createDocumentFragment();
    if (previewResult && previewResult.status === 'ok' && previewResult.cutSegments.length > 0) {
      let cutD = '';
      for (let i = 0; i < previewResult.cutSegments.length; i++) {
        const [a, b] = previewResult.cutSegments[i]!;
        const [ax, ay] = this.context.projection(a);
        const [bx, by] = this.context.projection(b);
        cutD += `M${ax.toFixed(1)},${ay.toFixed(1)}L${bx.toFixed(1)},${by.toFixed(1)}`;
      }
      const casing = document.createElementNS(SVG_NS, 'path');
      casing.setAttribute('d', cutD);
      casing.setAttribute('class', 'osm-tools-subtract-cut-casing');
      cutFrag.appendChild(casing);

      const stroke = document.createElementNS(SVG_NS, 'path');
      stroke.setAttribute('d', cutD);
      stroke.setAttribute('class', 'osm-tools-subtract-cut-stroke');
      cutFrag.appendChild(stroke);
    }
    this.cutBoundaryGroup.replaceChildren(cutFrag);

    // 6. Intersection dots where new boundary split nodes will be created
    const markersFrag = document.createDocumentFragment();
    if (previewResult && previewResult.status === 'ok') {
      const seenVerts = new Set<number>();
      for (let i = 0; i < previewResult.boundarySplits.length; i++) {
        const bs = previewResult.boundarySplits[i]!;
        if (!shareVertices && !bs.onTarget) continue;
        for (let k = 0; k < bs.splits.length; k++) {
          const sp = bs.splits[k]!;
          if (seenVerts.has(sp.planarVertexId)) continue;
          seenVerts.add(sp.planarVertexId);
          const [px, py] = this.context.projection(sp.lonLat);
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('cx', px.toFixed(1));
          dot.setAttribute('cy', py.toFixed(1));
          dot.setAttribute('r', '4');
          dot.setAttribute('class', 'osm-tools-subtract-intersection');
          markersFrag.appendChild(dot);
        }
      }
    }
    this.markersGroup.replaceChildren(markersFrag);
  }

  private renderHud(): void {
    if (
      !this.shareBtn ||
      !this.targetBtn ||
      !this.swapBtn ||
      !this.applyBtn ||
      !this.statusEl ||
      !this.hintEl
    ) {
      return;
    }

    const {
      target,
      hovered,
      overlapCount,
      overlapIndex,
      queuedCutters,
      previewCutters,
      previewResult,
      shareVertices,
      shareDefault,
    } = this.lastState;

    // 1. Shared / Detached pill
    this.shareBtn.textContent = shareVertices ? 'Shared' : 'Detached';
    this.shareBtn.className = shareVertices
      ? 'osm-tools-subtract-pill is-shared'
      : 'osm-tools-subtract-pill is-detached';
    this.shareBtn.title = shareDefault
      ? 'Default: share vertices & reuse cutter ways. Click to switch default to Detached (or hold Alt).'
      : 'Default: detached vertices (cutter ways unmodified). Click to switch default to Shared (or hold Alt).';

    // 2. Locked Target badge
    if (target) {
      this.targetBtn.hidden = false;
      this.targetBtn.textContent = `Target: ${describeTarget(target)} ×`;
      this.targetBtn.title = 'Click to clear target and pick another area';
    } else {
      this.targetBtn.hidden = true;
    }

    // 3. Swap button (available when target + single cutter can be swapped)
    const canSwap =
      target !== null &&
      (queuedCutters.length === 1 ||
        (queuedCutters.length === 0 && hovered !== null && hovered.entityId !== target.entityId));
    this.swapBtn.hidden = !canSwap;
    this.swapBtn.classList.toggle('is-prominent', previewResult?.status === 'engulfed');

    // 4. Apply button (visible when cutters are queued and preview is valid)
    const canApply = queuedCutters.length > 0 && previewResult?.status === 'ok';
    this.applyBtn.hidden = !canApply;

    // 5. Status text
    const cycleSuffix =
      overlapCount > 1 ? ` (${overlapIndex + 1}/${overlapCount} · Tab)` : '';

    this.statusEl.classList.remove('is-ready', 'is-warning');

    if (!target) {
      if (hovered) {
        this.statusEl.textContent = `Click to select ${describeTarget(hovered)} as target${cycleSuffix}`;
      } else {
        this.statusEl.textContent = 'Click an area to carve from';
      }
      this.hintEl.textContent = 'Hold Alt detach · Esc exit';
      return;
    }

    const targetName = describeTarget(target);
    const cutterLabel = describeCutters(previewCutters);

    if (previewResult?.status === 'engulfed') {
      this.statusEl.textContent = `${cutterLabel} covers ${targetName} completely`;
      this.statusEl.classList.add('is-warning');
    } else if (previewResult?.status === 'ok') {
      this.statusEl.classList.add('is-ready');
      if (queuedCutters.length > 0) {
        this.statusEl.textContent = `Ready to carve ${cutterLabel} out of ${targetName}`;
      } else if (previewResult.isPureHolePunch) {
        this.statusEl.textContent = `Click to punch ${cutterLabel} as hole in ${targetName}${cycleSuffix}`;
      } else if (previewResult.pieces.length > target.outerRings.length) {
        this.statusEl.textContent = `Click to split ${targetName} around ${cutterLabel} (${previewResult.pieces.length} areas)${cycleSuffix}`;
      } else {
        this.statusEl.textContent = `Click to clip ${targetName} against ${cutterLabel}${cycleSuffix}`;
      }
    } else if (hovered && hovered.entityId !== target.entityId) {
      this.statusEl.textContent = `${describeTarget(hovered)} does not overlap ${targetName}${cycleSuffix}`;
    } else {
      this.statusEl.textContent = `Click an overlapping area to carve out of ${targetName}`;
    }

    if (queuedCutters.length > 0) {
      this.hintEl.textContent = 'Enter apply · Shift+click add/remove · S swap · Esc back';
    } else {
      this.hintEl.textContent = 'Shift+click multi-cut · S swap · Esc back';
    }
  }

  destroy(): void {
    this.svgGroup?.remove();
    this.svgGroup = null;
    this.targetPath = null;
    this.cutterOutlinesGroup = null;
    this.carvedGroup = null;
    this.keptGroup = null;
    this.cutBoundaryGroup = null;
    this.markersGroup = null;

    this.hudEl?.remove();
    this.hudEl = null;
    this.shareBtn = null;
    this.targetBtn = null;
    this.swapBtn = null;
    this.applyBtn = null;
    this.statusEl = null;
    this.hintEl = null;
  }
}
