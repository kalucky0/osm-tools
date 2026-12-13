import {
  formatMeters,
  type JoinStyle,
  type OffsetSide,
  type OffsetWayResult,
  type RulerGuide,
} from '../../geometry/parallel-way';
import type { Vec2 } from '../../geometry/vec';
import type { IdContext } from '../../types/id';
import { describeWay, type ParallelChain, type ParallelWayCandidate } from './input';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_VERTEX_DOTS = 250;

export interface ParallelOverlayState {
  /** Currently hovered way in idle state (or connectable way when Shift-hovering in locked mode) */
  hoveredWay: ParallelWayCandidate | null;
  /** Number of overlapping ways under cursor */
  overlapCount: number;
  /** Zero-based Tab cycle index */
  overlapIndex: number;
  /** Locked way/chain (either locked via click/pre-select OR active during a direct drag) */
  activeChain: ParallelChain | null;
  /** True while user is actively dragging out a parallel copy */
  isDragging: boolean;
  /** True when way is locked in Click & Place / Numeric Entry mode */
  isLocked: boolean;
  /** Live offset result (null when no distance yet) */
  offsetResult: OffsetWayResult | null;
  /** Perpendicular measurement ruler guide connecting source way to offset preview */
  rulerGuide: RulerGuide | null;
  /** True when Shift metric snapping is active */
  snapped: boolean;
  /** True when an exact numeric distance is locked via HUD input */
  hasTypedDistance: boolean;
  /** Effective copy-tags setting (including Alt override) */
  effectiveCopyTags: boolean;
  /** Persisted default copy-tags setting */
  defaultCopyTags: boolean;
  /** Current corner join style */
  joinStyle: JoinStyle;
}

export interface ParallelOverlayCallbacks {
  onUnlock(): void;
  onDistanceInput(raw: string): void;
  onClearTypedDistance(): void;
  onFlipSide(): void;
  onToggleCopyTagsDefault(): void;
  onToggleJoinStyle(): void;
  onApply(): void;
}

function coordsToOpenOrClosedSvgPath(
  coords: readonly Vec2[],
  isClosed: boolean,
  context: IdContext,
): string {
  const n = coords.length;
  if (n < (isClosed ? 3 : 2)) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(coords[i]!);
    d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return isClosed ? d + 'Z' : d;
}

function shortSideLabel(side: OffsetSide): string {
  switch (side) {
    case 'left':
      return 'L';
    case 'right':
      return 'R';
    case 'outward':
      return 'Out';
    case 'inward':
      return 'In';
  }
}

function formatInputMeters(meters: number): string {
  const abs = Math.abs(meters);
  if (abs >= 100) return String(Math.round(abs));
  if (abs >= 10) return abs.toFixed(1).replace(/\.0$/, '');
  return abs.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Renders:
 * 1. An SVG preview layer inside iD's `.surface`:
 *    - Source way highlight (hover / locked / dragging)
 *    - Live parallel copy preview (green stroke + casing + vertex dots)
 *    - Perpendicular dimension ruler line with live floating meter readout pill
 * 2. A floating HUD pill at the top-center of the map with way badge, editable
 *    meter input, side flip, tag-copy toggle, corner-join toggle, apply button & hints.
 */
export class ParallelOverlay {
  private readonly context: IdContext;
  private readonly callbacks: ParallelOverlayCallbacks;

  private svgGroup: SVGGElement | null = null;
  private sourceCasingPath: SVGPathElement | null = null;
  private sourcePath: SVGPathElement | null = null;
  private hoverExtendPath: SVGPathElement | null = null;
  private offsetCasingPath: SVGPathElement | null = null;
  private offsetPath: SVGPathElement | null = null;
  private verticesGroup: SVGGElement | null = null;
  private rulerGroup: SVGGElement | null = null;
  private badgeGroup: SVGGElement | null = null;
  private badgeRect: SVGRectElement | null = null;
  private badgeText: SVGTextElement | null = null;

  private hudEl: HTMLDivElement | null = null;
  private wayBadgeBtn: HTMLButtonElement | null = null;
  private distWrap: HTMLDivElement | null = null;
  private distInput: HTMLInputElement | null = null;
  private flipBtn: HTMLButtonElement | null = null;
  private tagsBtn: HTMLButtonElement | null = null;
  private joinBtn: HTMLButtonElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private hintEl: HTMLSpanElement | null = null;

  private lastState: ParallelOverlayState = {
    hoveredWay: null,
    overlapCount: 0,
    overlapIndex: 0,
    activeChain: null,
    isDragging: false,
    isLocked: false,
    offsetResult: null,
    rulerGuide: null,
    snapped: false,
    hasTypedDistance: false,
    effectiveCopyTags: false,
    defaultCopyTags: false,
    joinStyle: 'miter',
  };

  constructor(context: IdContext, callbacks: ParallelOverlayCallbacks) {
    this.context = context;
    this.callbacks = callbacks;
  }

  mount(): void {
    const surfaceNode = this.context.surface().node();
    if (surfaceNode && !this.svgGroup) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'osm-tools-parallel-preview');

      const sourceCasingPath = document.createElementNS(SVG_NS, 'path');
      sourceCasingPath.setAttribute('class', 'osm-tools-parallel-source-casing');
      g.appendChild(sourceCasingPath);

      const sourcePath = document.createElementNS(SVG_NS, 'path');
      sourcePath.setAttribute('class', 'osm-tools-parallel-source');
      g.appendChild(sourcePath);

      const hoverExtendPath = document.createElementNS(SVG_NS, 'path');
      hoverExtendPath.setAttribute('class', 'osm-tools-parallel-extend-hover');
      g.appendChild(hoverExtendPath);

      const offsetCasingPath = document.createElementNS(SVG_NS, 'path');
      offsetCasingPath.setAttribute('class', 'osm-tools-parallel-offset-casing');
      g.appendChild(offsetCasingPath);

      const offsetPath = document.createElementNS(SVG_NS, 'path');
      offsetPath.setAttribute('class', 'osm-tools-parallel-offset');
      g.appendChild(offsetPath);

      const verticesGroup = document.createElementNS(SVG_NS, 'g');
      verticesGroup.setAttribute('class', 'osm-tools-parallel-vertices');
      g.appendChild(verticesGroup);

      const rulerGroup = document.createElementNS(SVG_NS, 'g');
      rulerGroup.setAttribute('class', 'osm-tools-parallel-ruler');
      g.appendChild(rulerGroup);

      const badgeGroup = document.createElementNS(SVG_NS, 'g');
      badgeGroup.setAttribute('class', 'osm-tools-parallel-badge');
      badgeGroup.style.display = 'none';

      const badgeRect = document.createElementNS(SVG_NS, 'rect');
      badgeRect.setAttribute('class', 'osm-tools-parallel-badge-bg');
      badgeRect.setAttribute('rx', '10');
      badgeRect.setAttribute('ry', '10');
      badgeRect.setAttribute('height', '22');
      badgeGroup.appendChild(badgeRect);

      const badgeText = document.createElementNS(SVG_NS, 'text');
      badgeText.setAttribute('class', 'osm-tools-parallel-badge-text');
      badgeText.setAttribute('text-anchor', 'middle');
      badgeText.setAttribute('dominant-baseline', 'central');
      badgeGroup.appendChild(badgeText);

      g.appendChild(badgeGroup);
      surfaceNode.appendChild(g);

      this.svgGroup = g;
      this.sourceCasingPath = sourceCasingPath;
      this.sourcePath = sourcePath;
      this.hoverExtendPath = hoverExtendPath;
      this.offsetCasingPath = offsetCasingPath;
      this.offsetPath = offsetPath;
      this.verticesGroup = verticesGroup;
      this.rulerGroup = rulerGroup;
      this.badgeGroup = badgeGroup;
      this.badgeRect = badgeRect;
      this.badgeText = badgeText;
    }

    const container = this.context.containerNode();
    if (container && !this.hudEl) {
      const hud = document.createElement('div');
      hud.className = 'osm-tools-hud';
      hud.addEventListener('pointerdown', (e) => e.stopPropagation());
      hud.addEventListener('pointerup', (e) => e.stopPropagation());
      hud.addEventListener('mousedown', (e) => e.stopPropagation());

      const wayBadgeBtn = document.createElement('button');
      wayBadgeBtn.type = 'button';
      wayBadgeBtn.className = 'osm-tools-hud-chip is-blue';
      wayBadgeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onUnlock();
      });

      const distWrap = document.createElement('div');
      distWrap.className = 'osm-tools-parallel-dist-wrap';

      const distInput = document.createElement('input');
      distInput.type = 'text';
      distInput.inputMode = 'decimal';
      distInput.className = 'osm-tools-parallel-dist-input';
      distInput.placeholder = '0.0';
      distInput.setAttribute('aria-label', 'Offset distance in meters');
      distInput.title = 'Type exact offset distance in meters (D)';

      distInput.addEventListener('input', () => {
        this.callbacks.onDistanceInput(distInput.value);
      });
      distInput.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          this.callbacks.onApply();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          distInput.blur();
          this.callbacks.onClearTypedDistance();
        }
      });
      distInput.addEventListener('keyup', (e) => e.stopPropagation());

      const distUnit = document.createElement('span');
      distUnit.className = 'osm-tools-parallel-dist-unit';
      distUnit.textContent = 'm';

      distWrap.appendChild(distInput);
      distWrap.appendChild(distUnit);

      const flipBtn = document.createElement('button');
      flipBtn.type = 'button';
      flipBtn.className = 'osm-tools-hud-chip';
      flipBtn.textContent = '⇄ Flip';
      flipBtn.title = 'Flip offset side (F)';
      flipBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onFlipSide();
      });

      const tagsBtn = document.createElement('button');
      tagsBtn.type = 'button';
      tagsBtn.className = 'osm-tools-hud-chip';
      tagsBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleCopyTagsDefault();
      });

      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'osm-tools-hud-chip';
      joinBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleJoinStyle();
      });

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'osm-tools-hud-chip is-apply';
      applyBtn.textContent = 'Apply';
      applyBtn.title = 'Create parallel way (Enter)';
      applyBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onApply();
      });

      const statusEl = document.createElement('span');
      statusEl.className = 'osm-tools-hud-status';

      const hintEl = document.createElement('span');
      hintEl.className = 'osm-tools-hud-hint';

      hud.appendChild(wayBadgeBtn);
      hud.appendChild(distWrap);
      hud.appendChild(flipBtn);
      hud.appendChild(tagsBtn);
      hud.appendChild(joinBtn);
      hud.appendChild(applyBtn);
      hud.appendChild(statusEl);
      hud.appendChild(hintEl);

      const mapHost = container.querySelector('.main-map') ?? container;
      mapHost.appendChild(hud);

      this.hudEl = hud;
      this.wayBadgeBtn = wayBadgeBtn;
      this.distWrap = distWrap;
      this.distInput = distInput;
      this.flipBtn = flipBtn;
      this.tagsBtn = tagsBtn;
      this.joinBtn = joinBtn;
      this.applyBtn = applyBtn;
      this.statusEl = statusEl;
      this.hintEl = hintEl;
    }

    this.render(this.lastState);
  }

  focusDistanceInput(): void {
    if (!this.distInput || this.distWrap?.hidden) return;
    this.distInput.focus();
    this.distInput.select();
  }

  isDistanceInputFocused(): boolean {
    return this.distInput !== null && document.activeElement === this.distInput;
  }

  isHudNode(node: EventTarget | null): boolean {
    return node instanceof Node && this.hudEl !== null && this.hudEl.contains(node);
  }

  render(state: ParallelOverlayState): void {
    this.lastState = state;
    this.renderGeometry();
    this.renderHud();
  }

  clearGeometry(): void {
    if (!this.svgGroup) return;
    this.sourceCasingPath?.setAttribute('d', '');
    this.sourcePath?.setAttribute('d', '');
    this.hoverExtendPath?.setAttribute('d', '');
    this.offsetCasingPath?.setAttribute('d', '');
    this.offsetPath?.setAttribute('d', '');
    this.verticesGroup?.replaceChildren();
    this.rulerGroup?.replaceChildren();
    if (this.badgeGroup) this.badgeGroup.style.display = 'none';
  }

  reproject(): void {
    this.renderGeometry();
  }

  private renderGeometry(): void {
    if (
      !this.svgGroup ||
      !this.sourceCasingPath ||
      !this.sourcePath ||
      !this.hoverExtendPath ||
      !this.offsetCasingPath ||
      !this.offsetPath ||
      !this.verticesGroup ||
      !this.rulerGroup ||
      !this.badgeGroup ||
      !this.badgeRect ||
      !this.badgeText
    ) {
      return;
    }

    const { hoveredWay, activeChain, offsetResult, rulerGuide, snapped } = this.lastState;
    const isCollapsed = offsetResult?.status === 'collapsed';
    const isOk = offsetResult?.status === 'ok';

    // 1. Source way highlight (locked/dragging chain, or hovered candidate in idle)
    if (activeChain) {
      const srcD = coordsToOpenOrClosedSvgPath(
        activeChain.coords,
        activeChain.isClosed,
        this.context,
      );
      this.sourceCasingPath.setAttribute('d', srcD);
      this.sourcePath.setAttribute('d', srcD);
      this.sourcePath.setAttribute(
        'class',
        isCollapsed
          ? 'osm-tools-parallel-source is-collapsed'
          : 'osm-tools-parallel-source is-active',
      );
    } else if (hoveredWay) {
      const hovD = coordsToOpenOrClosedSvgPath(
        hoveredWay.coords,
        hoveredWay.isClosed,
        this.context,
      );
      this.sourceCasingPath.setAttribute('d', hovD);
      this.sourcePath.setAttribute('d', hovD);
      this.sourcePath.setAttribute('class', 'osm-tools-parallel-source is-hover');
    } else {
      this.sourceCasingPath.setAttribute('d', '');
      this.sourcePath.setAttribute('d', '');
    }

    // 2. Shift-hover connectable extension way preview
    if (activeChain && hoveredWay && !activeChain.wayIds.includes(hoveredWay.wayId)) {
      const extD = coordsToOpenOrClosedSvgPath(
        hoveredWay.coords,
        hoveredWay.isClosed,
        this.context,
      );
      this.hoverExtendPath.setAttribute('d', extD);
    } else {
      this.hoverExtendPath.setAttribute('d', '');
    }

    // 3. Parallel copy preview stroke + vertex dots
    const vertsFrag = document.createDocumentFragment();
    if (isOk && offsetResult) {
      const offD = coordsToOpenOrClosedSvgPath(
        offsetResult.coords,
        offsetResult.isClosed,
        this.context,
      );
      this.offsetCasingPath.setAttribute('d', offD);
      this.offsetPath.setAttribute('d', offD);

      if (offsetResult.coords.length <= MAX_VERTEX_DOTS) {
        for (let i = 0; i < offsetResult.coords.length; i++) {
          const [px, py] = this.context.projection(offsetResult.coords[i]!);
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('cx', px.toFixed(1));
          dot.setAttribute('cy', py.toFixed(1));
          dot.setAttribute('r', '3.2');
          dot.setAttribute('class', 'osm-tools-parallel-vertex');
          vertsFrag.appendChild(dot);
        }
      }
    } else {
      this.offsetCasingPath.setAttribute('d', '');
      this.offsetPath.setAttribute('d', '');
    }
    this.verticesGroup.replaceChildren(vertsFrag);

    // 4. Perpendicular measurement ruler & live floating meter readout pill
    const rulerFrag = document.createDocumentFragment();
    if (isOk && offsetResult && rulerGuide) {
      const [fx, fy] = this.context.projection(rulerGuide.fromLonLat);
      const [tx, ty] = this.context.projection(rulerGuide.toLonLat);
      const lineD = `M${fx.toFixed(1)},${fy.toFixed(1)}L${tx.toFixed(1)},${ty.toFixed(1)}`;

      const casing = document.createElementNS(SVG_NS, 'path');
      casing.setAttribute('d', lineD);
      casing.setAttribute('class', 'osm-tools-parallel-ruler-casing');
      rulerFrag.appendChild(casing);

      const stroke = document.createElementNS(SVG_NS, 'path');
      stroke.setAttribute('d', lineD);
      stroke.setAttribute(
        'class',
        snapped
          ? 'osm-tools-parallel-ruler-stroke is-snapped'
          : 'osm-tools-parallel-ruler-stroke',
      );
      rulerFrag.appendChild(stroke);

      const fromDot = document.createElementNS(SVG_NS, 'circle');
      fromDot.setAttribute('cx', fx.toFixed(1));
      fromDot.setAttribute('cy', fy.toFixed(1));
      fromDot.setAttribute('r', '3.5');
      fromDot.setAttribute('class', 'osm-tools-parallel-ruler-dot is-from');
      rulerFrag.appendChild(fromDot);

      const toDot = document.createElementNS(SVG_NS, 'circle');
      toDot.setAttribute('cx', tx.toFixed(1));
      toDot.setAttribute('cy', ty.toFixed(1));
      toDot.setAttribute('r', '3.5');
      toDot.setAttribute('class', 'osm-tools-parallel-ruler-dot is-to');
      rulerFrag.appendChild(toDot);

      // Position floating meter readout pill near the midpoint, offset perpendicular to the ruler
      const midX = (fx + tx) * 0.5;
      const midY = (fy + ty) * 0.5;
      const rdx = tx - fx;
      const rdy = ty - fy;
      const rLen = Math.hypot(rdx, rdy);

      let bx = midX;
      let by = midY - 22;
      if (rLen > 12) {
        // Offset slightly along the line tangent (perpendicular to ruler) so the pill never hides the line
        let perpX = -rdy / rLen;
        let perpY = rdx / rLen;
        // Prefer placing above the ruler line when roughly horizontal
        if (perpY > 0.25) {
          perpX = -perpX;
          perpY = -perpY;
        }
        bx = midX + perpX * 22;
        by = midY + perpY * 22;
      }

      const label = `${formatMeters(offsetResult.distanceMeters)} · ${shortSideLabel(offsetResult.side)}`;
      this.badgeText.textContent = label;
      const estWidth = Math.max(58, label.length * 7.2 + 16);

      this.badgeRect.setAttribute('x', (bx - estWidth * 0.5).toFixed(1));
      this.badgeRect.setAttribute('y', (by - 11).toFixed(1));
      this.badgeRect.setAttribute('width', estWidth.toFixed(1));
      this.badgeRect.setAttribute(
        'class',
        snapped
          ? 'osm-tools-parallel-badge-bg is-snapped'
          : 'osm-tools-parallel-badge-bg',
      );
      this.badgeText.setAttribute('x', bx.toFixed(1));
      this.badgeText.setAttribute('y', by.toFixed(1));
      this.badgeGroup.style.display = '';
    } else {
      this.badgeGroup.style.display = 'none';
    }
    this.rulerGroup.replaceChildren(rulerFrag);
  }

  private renderHud(): void {
    if (
      !this.wayBadgeBtn ||
      !this.distWrap ||
      !this.distInput ||
      !this.flipBtn ||
      !this.tagsBtn ||
      !this.joinBtn ||
      !this.applyBtn ||
      !this.statusEl ||
      !this.hintEl
    ) {
      return;
    }

    const {
      hoveredWay,
      overlapCount,
      overlapIndex,
      activeChain,
      isDragging,
      isLocked,
      offsetResult,
      snapped,
      hasTypedDistance,
      effectiveCopyTags,
      defaultCopyTags,
      joinStyle,
    } = this.lastState;

    const isOk = offsetResult?.status === 'ok';
    const isCollapsed = offsetResult?.status === 'collapsed';

    // 1. Locked way badge
    if (isLocked && activeChain) {
      this.wayBadgeBtn.hidden = false;
      this.wayBadgeBtn.textContent = `Way: ${activeChain.label} ×`;
      this.wayBadgeBtn.title = 'Click to unlock and choose a different way';
    } else {
      this.wayBadgeBtn.hidden = true;
    }

    // 2. Editable meter input (shown when locked)
    this.distWrap.hidden = !isLocked;
    this.distWrap.classList.toggle('is-locked-value', hasTypedDistance);
    this.distWrap.classList.toggle('is-snapped', snapped);
    if (isLocked && !this.isDistanceInputFocused()) {
      if (offsetResult && Math.abs(offsetResult.distanceMeters) > 1e-4) {
        this.distInput.value = formatInputMeters(offsetResult.distanceMeters);
      } else if (!hasTypedDistance) {
        this.distInput.value = '';
      }
    }

    // 3. Flip side button
    this.flipBtn.hidden = !isLocked || !offsetResult || offsetResult.status === 'zero';

    // 4. Tags toggle pill
    const altOverride = effectiveCopyTags !== defaultCopyTags;
    this.tagsBtn.textContent = effectiveCopyTags
      ? altOverride
        ? 'Copy tags (Alt)'
        : 'Copy tags'
      : altOverride
        ? 'New tags (Alt)'
        : 'New tags';
    this.tagsBtn.classList.toggle('is-blue', effectiveCopyTags);
    this.tagsBtn.title = effectiveCopyTags
      ? 'Copying source way tags. Click (or press T) for empty tags; hold Alt to flip temporarily.'
      : 'Leaving tags empty (opens preset picker). Click (or press T) to copy source tags; hold Alt to flip temporarily.';

    // 5. Corner join toggle pill
    this.joinBtn.textContent = joinStyle === 'round' ? 'Round' : 'Miter';
    this.joinBtn.classList.toggle('is-blue', joinStyle === 'round');
    this.joinBtn.title =
      joinStyle === 'round'
        ? 'Rounded outer corners. Click (or press R) for sharp miter corners.'
        : 'Miter corners (1:1 vertices). Click (or press R) for rounded outer corners.';

    // 6. Apply button
    this.applyBtn.hidden = !isLocked || !isOk;

    // 7. Status & hint text
    const cycleSuffix =
      overlapCount > 1 ? ` (${overlapIndex + 1}/${overlapCount} · Tab)` : '';

    this.statusEl.classList.remove('is-ready', 'is-warning');

    if (isDragging && activeChain) {
      if (isOk && offsetResult) {
        this.statusEl.classList.add('is-ready');
        const snapTag = snapped ? ' [snapped]' : '';
        this.statusEl.textContent = `${formatMeters(offsetResult.distanceMeters)} ${offsetResult.side}${snapTag} — release to create`;
      } else if (isCollapsed) {
        this.statusEl.classList.add('is-warning');
        this.statusEl.textContent = 'Offset too large — closed way collapses';
      } else {
        this.statusEl.textContent = `Drag off ${activeChain.label} to set offset distance`;
      }
      this.hintEl.textContent = 'Shift snap · Alt tags · Esc cancel';
      return;
    }

    if (isLocked && activeChain) {
      if (isOk && offsetResult) {
        this.statusEl.classList.add('is-ready');
        const snapTag = snapped ? ' [snapped]' : '';
        this.statusEl.textContent = `${formatMeters(offsetResult.distanceMeters)} ${offsetResult.side}${snapTag} — click or Enter`;
      } else if (isCollapsed) {
        this.statusEl.classList.add('is-warning');
        this.statusEl.textContent = 'Offset too large — closed way collapses';
      } else {
        this.statusEl.textContent = `Move cursor or type meters to offset ${activeChain.label}`;
      }
      this.hintEl.textContent = 'D meters · F flip · Shift snap · Esc back';
      return;
    }

    // Idle state
    if (hoveredWay) {
      const label = describeWay(hoveredWay.tags, hoveredWay.isClosed, hoveredWay.isArea);
      this.statusEl.textContent = `Drag ${label} to copy · or click to lock${cycleSuffix}`;
    } else {
      this.statusEl.textContent = 'Drag any road, river, or rail line to create a parallel copy';
    }
    this.hintEl.textContent = 'Shift snap · Alt tags · Tab cycle · Esc exit';
  }

  destroy(): void {
    this.svgGroup?.remove();
    this.svgGroup = null;
    this.sourceCasingPath = null;
    this.sourcePath = null;
    this.hoverExtendPath = null;
    this.offsetCasingPath = null;
    this.offsetPath = null;
    this.verticesGroup = null;
    this.rulerGroup = null;
    this.badgeGroup = null;
    this.badgeRect = null;
    this.badgeText = null;

    this.hudEl?.remove();
    this.hudEl = null;
    this.wayBadgeBtn = null;
    this.distWrap = null;
    this.distInput = null;
    this.flipBtn = null;
    this.tagsBtn = null;
    this.joinBtn = null;
    this.applyBtn = null;
    this.statusEl = null;
    this.hintEl = null;
  }
}
