import type { SlicePiece, SliceResult, SliceRing } from '../../geometry/slice-area';
import type { Vec2 } from '../../geometry/vec';
import type { IdContext } from '../../types/id';
import { describeTarget, type SliceTarget } from './input';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PIECE_COLOR_COUNT = 4;

export interface SnapInfo {
  lonLat: Vec2;
  kind: 'none' | 'vertex' | 'edge' | 'finish' | 'close-loop';
}

export interface SliceOverlayState {
  /** Currently locked (pre-selected) target, or null when auto-detecting */
  lockedTarget: SliceTarget | null;
  /** Target currently highlighted or being sliced */
  activeTarget: SliceTarget | null;
  /** Live slice preview result (null when cut does not yet split an area) */
  previewResult: SliceResult | null;
  /** User-placed cut vertices */
  cutPoints: readonly Vec2[];
  /** Live snapped cursor position (null when cursor is outside map) */
  cursor: SnapInfo | null;
  /** Whether Alt is held (temporarily disables snapping) */
  snapDisabled: boolean;
}

export interface SliceOverlayCallbacks {
  onUnlockTarget(): void;
}

function ringCoordsToSvgPath(coords: readonly Vec2[], context: IdContext): string {
  const n = coords.length;
  if (n < 3) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(coords[i]!);
    d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d + 'Z';
}

function sliceRingToSvgPath(ring: SliceRing, context: IdContext): string {
  const n = ring.vertices.length;
  if (n < 3) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(ring.vertices[i]!.lonLat);
    d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d + 'Z';
}

function pieceToSvgPath(piece: SlicePiece, context: IdContext): string {
  let d = sliceRingToSvgPath(piece.outer, context);
  for (let i = 0; i < piece.holes.length; i++) {
    d += ' ' + sliceRingToSvgPath(piece.holes[i]!.ring, context);
  }
  return d;
}

function targetToSvgPath(target: SliceTarget, context: IdContext): string {
  let d = '';
  for (let i = 0; i < target.outerRings.length; i++) {
    const coords = target.outerRings[i]!.nodes.map((n) => n.loc);
    d += (d ? ' ' : '') + ringCoordsToSvgPath(coords, context);
  }
  for (let i = 0; i < target.innerRings.length; i++) {
    const coords = target.innerRings[i]!.nodes.map((n) => n.loc);
    d += ' ' + ringCoordsToSvgPath(coords, context);
  }
  return d;
}

/**
 * Renders:
 * 1. An SVG preview layer inside iD's `.surface` showing:
 *    - Hovered / locked target outline (when not yet sliced)
 *    - Color-coded resulting split pieces (with holes punched out via `evenodd`)
 *    - Highlighted active cut boundary + intersection dots
 *    - Drawn cut polyline, rubber-band cursor segment, and vertex/edge snap markers
 * 2. A compact floating HUD pill at the top of the map showing Slice status, target badge, and hints.
 */
export class SliceOverlay {
  private readonly context: IdContext;
  private readonly callbacks: SliceOverlayCallbacks;

  private svgGroup: SVGGElement | null = null;
  private targetPath: SVGPathElement | null = null;
  private piecesGroup: SVGGElement | null = null;
  private cutBoundaryGroup: SVGGElement | null = null;
  private guidePath: SVGPathElement | null = null;
  private rubberPath: SVGPathElement | null = null;
  private markersGroup: SVGGElement | null = null;

  private hudEl: HTMLDivElement | null = null;
  private badgeBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private hintEl: HTMLSpanElement | null = null;

  private lastState: SliceOverlayState = {
    lockedTarget: null,
    activeTarget: null,
    previewResult: null,
    cutPoints: [],
    cursor: null,
    snapDisabled: false,
  };

  constructor(context: IdContext, callbacks: SliceOverlayCallbacks) {
    this.context = context;
    this.callbacks = callbacks;
  }

  mount(): void {
    const surfaceNode = this.context.surface().node();
    if (surfaceNode && !this.svgGroup) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'osm-tools-slice-preview');

      const targetPath = document.createElementNS(SVG_NS, 'path');
      targetPath.setAttribute('class', 'osm-tools-slice-target');
      targetPath.setAttribute('fill-rule', 'evenodd');
      g.appendChild(targetPath);

      const piecesGroup = document.createElementNS(SVG_NS, 'g');
      piecesGroup.setAttribute('class', 'osm-tools-slice-pieces');
      g.appendChild(piecesGroup);

      const cutBoundaryGroup = document.createElementNS(SVG_NS, 'g');
      cutBoundaryGroup.setAttribute('class', 'osm-tools-slice-cut-boundary');
      g.appendChild(cutBoundaryGroup);

      const guidePath = document.createElementNS(SVG_NS, 'path');
      guidePath.setAttribute('class', 'osm-tools-slice-guide');
      g.appendChild(guidePath);

      const rubberPath = document.createElementNS(SVG_NS, 'path');
      rubberPath.setAttribute('class', 'osm-tools-slice-rubber');
      g.appendChild(rubberPath);

      const markersGroup = document.createElementNS(SVG_NS, 'g');
      markersGroup.setAttribute('class', 'osm-tools-slice-markers');
      g.appendChild(markersGroup);

      surfaceNode.appendChild(g);
      this.svgGroup = g;
      this.targetPath = targetPath;
      this.piecesGroup = piecesGroup;
      this.cutBoundaryGroup = cutBoundaryGroup;
      this.guidePath = guidePath;
      this.rubberPath = rubberPath;
      this.markersGroup = markersGroup;
    }

    const container = this.context.containerNode();
    if (container && !this.hudEl) {
      const hud = document.createElement('div');
      hud.className = 'osm-tools-hud';
      hud.addEventListener('pointerdown', (e) => e.stopPropagation());
      hud.addEventListener('pointerup', (e) => e.stopPropagation());
      hud.addEventListener('mousedown', (e) => e.stopPropagation());

      const badgeBtn = document.createElement('button');
      badgeBtn.type = 'button';
      badgeBtn.className = 'osm-tools-hud-chip is-blue is-static';
      badgeBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.lastState.lockedTarget) {
          this.callbacks.onUnlockTarget();
        }
      });

      const status = document.createElement('span');
      status.className = 'osm-tools-hud-status';

      const hint = document.createElement('span');
      hint.className = 'osm-tools-hud-hint';

      hud.appendChild(badgeBtn);
      hud.appendChild(status);
      hud.appendChild(hint);

      const mapHost = container.querySelector('.main-map') ?? container;
      mapHost.appendChild(hud);

      this.hudEl = hud;
      this.badgeBtn = badgeBtn;
      this.statusEl = status;
      this.hintEl = hint;
    }

    this.render(this.lastState);
  }

  render(state: SliceOverlayState): void {
    this.lastState = state;
    this.renderGeometry();
    this.renderHud();
  }

  clearGeometry(): void {
    if (!this.svgGroup) return;
    this.targetPath?.setAttribute('d', '');
    this.piecesGroup?.replaceChildren();
    this.cutBoundaryGroup?.replaceChildren();
    this.guidePath?.setAttribute('d', '');
    this.rubberPath?.setAttribute('d', '');
    this.markersGroup?.replaceChildren();
  }

  reproject(): void {
    this.renderGeometry();
  }

  private renderGeometry(): void {
    if (
      !this.svgGroup ||
      !this.targetPath ||
      !this.piecesGroup ||
      !this.cutBoundaryGroup ||
      !this.guidePath ||
      !this.rubberPath ||
      !this.markersGroup
    ) {
      return;
    }

    const { activeTarget, previewResult, cutPoints, cursor } = this.lastState;

    // 1. Target highlight (shown when no live split preview is active yet)
    if (activeTarget && !previewResult) {
      this.targetPath.setAttribute('d', targetToSvgPath(activeTarget, this.context));
    } else {
      this.targetPath.setAttribute('d', '');
    }

    // 2. Color-coded split preview pieces
    const piecesFrag = document.createDocumentFragment();
    if (previewResult) {
      for (let i = 0; i < previewResult.pieces.length; i++) {
        const piece = previewResult.pieces[i]!;
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', pieceToSvgPath(piece, this.context));
        path.setAttribute('fill-rule', 'evenodd');
        path.setAttribute(
          'class',
          `osm-tools-slice-piece piece-${i % PIECE_COLOR_COUNT}`,
        );
        piecesFrag.appendChild(path);
      }
    }
    this.piecesGroup.replaceChildren(piecesFrag);

    // 3. Highlighted active shared cut segments inside the area
    const cutFrag = document.createDocumentFragment();
    if (previewResult && previewResult.cutSegments.length > 0) {
      let cutD = '';
      for (let i = 0; i < previewResult.cutSegments.length; i++) {
        const [a, b] = previewResult.cutSegments[i]!;
        const [ax, ay] = this.context.projection(a);
        const [bx, by] = this.context.projection(b);
        cutD += `M${ax.toFixed(1)},${ay.toFixed(1)}L${bx.toFixed(1)},${by.toFixed(1)}`;
      }
      const casing = document.createElementNS(SVG_NS, 'path');
      casing.setAttribute('d', cutD);
      casing.setAttribute('class', 'osm-tools-slice-cut-casing');
      cutFrag.appendChild(casing);

      const stroke = document.createElementNS(SVG_NS, 'path');
      stroke.setAttribute('d', cutD);
      stroke.setAttribute('class', 'osm-tools-slice-cut-stroke');
      cutFrag.appendChild(stroke);
    }
    this.cutBoundaryGroup.replaceChildren(cutFrag);

    // 4. Placed cut polyline
    if (cutPoints.length >= 2) {
      let d = '';
      for (let i = 0; i < cutPoints.length; i++) {
        const [px, py] = this.context.projection(cutPoints[i]!);
        d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
      }
      this.guidePath.setAttribute('d', d);
    } else {
      this.guidePath.setAttribute('d', '');
    }

    // 5. Rubber-band segment from last placed vertex to live cursor
    if (cutPoints.length >= 1 && cursor) {
      const [ax, ay] = this.context.projection(cutPoints[cutPoints.length - 1]!);
      const [bx, by] = this.context.projection(cursor.lonLat);
      this.rubberPath.setAttribute(
        'd',
        `M${ax.toFixed(1)},${ay.toFixed(1)}L${bx.toFixed(1)},${by.toFixed(1)}`,
      );
    } else {
      this.rubberPath.setAttribute('d', '');
    }

    // 6. Cut vertex markers, intersection nodes, and cursor snap ring
    const markersFrag = document.createDocumentFragment();

    // Intersection dots where the cut crosses existing boundaries
    if (previewResult) {
      for (let i = 0; i < previewResult.boundarySplits.length; i++) {
        const bs = previewResult.boundarySplits[i]!;
        for (let k = 0; k < bs.splits.length; k++) {
          const [px, py] = this.context.projection(bs.splits[k]!.lonLat);
          const dot = document.createElementNS(SVG_NS, 'circle');
          dot.setAttribute('cx', px.toFixed(1));
          dot.setAttribute('cy', py.toFixed(1));
          dot.setAttribute('r', '4');
          dot.setAttribute('class', 'osm-tools-slice-intersection');
          markersFrag.appendChild(dot);
        }
      }
    }

    // Placed cut points
    for (let i = 0; i < cutPoints.length; i++) {
      const [px, py] = this.context.projection(cutPoints[i]!);
      const isLast = i === cutPoints.length - 1;
      const isFirst = i === 0;
      const isFinishHover = isLast && cursor?.kind === 'finish';
      const isCloseHover = isFirst && cursor?.kind === 'close-loop';

      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', px.toFixed(1));
      dot.setAttribute('cy', py.toFixed(1));
      dot.setAttribute('r', isFinishHover || isCloseHover ? '6' : '4');
      dot.setAttribute(
        'class',
        isFinishHover || isCloseHover
          ? 'osm-tools-slice-node finish-target'
          : 'osm-tools-slice-node',
      );
      markersFrag.appendChild(dot);
    }

    // Cursor snap ring
    if (cursor && (cursor.kind === 'vertex' || cursor.kind === 'edge')) {
      const [px, py] = this.context.projection(cursor.lonLat);
      const ring = document.createElementNS(SVG_NS, 'circle');
      ring.setAttribute('cx', px.toFixed(1));
      ring.setAttribute('cy', py.toFixed(1));
      ring.setAttribute('r', cursor.kind === 'vertex' ? '6.5' : '5');
      ring.setAttribute('class', `osm-tools-slice-snap ${cursor.kind}`);
      markersFrag.appendChild(ring);
    }

    this.markersGroup.replaceChildren(markersFrag);
  }

  private renderHud(): void {
    if (!this.badgeBtn || !this.statusEl || !this.hintEl) return;

    const { lockedTarget, activeTarget, previewResult, cutPoints, cursor, snapDisabled } =
      this.lastState;

    if (lockedTarget) {
      this.badgeBtn.textContent = `Target: ${describeTarget(lockedTarget)} ×`;
      this.badgeBtn.className = 'osm-tools-hud-chip is-green';
      this.badgeBtn.title = 'Click to unlock target and slice any visible area';
    } else if (snapDisabled) {
      this.badgeBtn.textContent = 'Snap off';
      this.badgeBtn.className = 'osm-tools-hud-chip is-amber is-static';
      this.badgeBtn.title = 'Release Alt to re-enable boundary snapping';
    } else {
      this.badgeBtn.textContent = 'Slice Area';
      this.badgeBtn.className = 'osm-tools-hud-chip is-blue is-static';
      this.badgeBtn.title = 'Draw a cut line across any area or multipolygon';
    }

    if (previewResult && activeTarget) {
      const n = previewResult.pieces.length;
      const name = describeTarget(activeTarget);
      if (cursor?.kind === 'finish') {
        this.statusEl.textContent = `Click to slice ${name} into ${n} areas`;
      } else if (cursor?.kind === 'close-loop') {
        this.statusEl.textContent = `Click to cut out interior patch from ${name}`;
      } else {
        this.statusEl.textContent = `Will slice ${name} into ${n} areas`;
      }
      this.statusEl.classList.add('is-ready');
    } else {
      this.statusEl.classList.remove('is-ready');
      if (cutPoints.length === 0) {
        if (activeTarget) {
          this.statusEl.textContent = `Click to start slicing ${describeTarget(activeTarget)}`;
        } else {
          this.statusEl.textContent = 'Click to draw a cut line across an area';
        }
      } else if (activeTarget) {
        this.statusEl.textContent = `Draw completely across ${describeTarget(activeTarget)}`;
      } else {
        this.statusEl.textContent = 'Draw across any area or multipolygon to split it';
      }
    }

    if (cutPoints.length === 0) {
      this.hintEl.textContent = 'Hold Alt to disable snap · Esc to exit';
    } else if (cutPoints.length === 1) {
      this.hintEl.textContent = 'Click next point · Esc to cancel';
    } else {
      this.hintEl.textContent = 'Double-click or Enter to slice · Backspace undo · Esc cancel';
    }
  }

  destroy(): void {
    this.svgGroup?.remove();
    this.svgGroup = null;
    this.targetPath = null;
    this.piecesGroup = null;
    this.cutBoundaryGroup = null;
    this.guidePath = null;
    this.rubberPath = null;
    this.markersGroup = null;

    this.hudEl?.remove();
    this.hudEl = null;
    this.badgeBtn = null;
    this.statusEl = null;
    this.hintEl = null;
  }
}
