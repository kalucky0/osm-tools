import { t } from '../../core/i18n';
import type { EnclosedRegion, ResolvedRing } from '../../geometry/enclosed-region';
import type { IdContext } from '../../types/id';

const SVG_NS = 'http://www.w3.org/2000/svg';

function ringToSvgPath(ring: ResolvedRing, context: IdContext): string {
  const n = ring.vertices.length;
  if (n < 3) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(ring.vertices[i]!.lonLat);
    d += `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return `${d}Z`;
}

export interface FillOverlayState {
  region: EnclosedRegion | null;
  /** The cursor is inside the road offset, so nothing can be filled there. */
  nearRoad: boolean;
  effectiveShare: boolean;
  defaultShare: boolean;
  roadOffset: boolean;
  roadOffsetMeters: number;
}

export interface FillOverlayCallbacks {
  onToggleShareDefault(): void;
  onToggleRoadOffset(): void;
  onRoadOffsetInput(raw: string): void;
}

/**
 * Renders:
 * 1. An SVG preview layer inside iD's `.surface` highlighting the hovered enclosed region
 *    (using `evenodd` fill-rule so interior holes appear cut out) plus vertex markers.
 * 2. A compact floating HUD pill at the top of the map showing Fill status, the vertex sharing
 *    toggle and the road offset toggle with its meters input.
 */
export class FillOverlay {
  private readonly context: IdContext;
  private readonly callbacks: FillOverlayCallbacks;

  private svgGroup: SVGGElement | null = null;
  private fillPath: SVGPathElement | null = null;
  private verticesGroup: SVGGElement | null = null;

  private hudEl: HTMLDivElement | null = null;
  private shareBtn: HTMLButtonElement | null = null;
  private roadBtn: HTMLButtonElement | null = null;
  private distWrap: HTMLDivElement | null = null;
  private distInput: HTMLInputElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private hintEl: HTMLSpanElement | null = null;

  private state: FillOverlayState | null = null;

  constructor(context: IdContext, callbacks: FillOverlayCallbacks) {
    this.context = context;
    this.callbacks = callbacks;
  }

  mount(state: FillOverlayState): void {
    const surfaceNode = this.context.surface().node();
    if (surfaceNode && !this.svgGroup) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', 'osm-tools-fill-preview');

      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('class', 'osm-tools-fill-path');
      path.setAttribute('fill-rule', 'evenodd');
      g.appendChild(path);

      const verts = document.createElementNS(SVG_NS, 'g');
      verts.setAttribute('class', 'osm-tools-fill-vertices');
      g.appendChild(verts);

      surfaceNode.appendChild(g);
      this.svgGroup = g;
      this.fillPath = path;
      this.verticesGroup = verts;
    }

    const container = this.context.containerNode();
    if (container && !this.hudEl) {
      const hud = document.createElement('div');
      hud.className = 'osm-tools-hud';
      // Prevent iD's map zoom/pan handler on `.main-map` from capturing clicks on the HUD
      hud.addEventListener('pointerdown', (e) => e.stopPropagation());
      hud.addEventListener('pointerup', (e) => e.stopPropagation());
      hud.addEventListener('mousedown', (e) => e.stopPropagation());

      const shareBtn = document.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'osm-tools-hud-chip';
      shareBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleShareDefault();
      });

      const roadBtn = document.createElement('button');
      roadBtn.type = 'button';
      roadBtn.className = 'osm-tools-hud-chip';
      roadBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleRoadOffset();
      });

      const distWrap = document.createElement('div');
      distWrap.className = 'osm-tools-hud-dist-wrap';

      const distInput = document.createElement('input');
      distInput.type = 'text';
      distInput.inputMode = 'decimal';
      distInput.className = 'osm-tools-hud-dist-input';
      distInput.setAttribute('aria-label', t('fill.roadOffsetLabel'));
      distInput.title = t('fill.roadOffsetLabel');
      distInput.addEventListener('input', () => {
        this.callbacks.onRoadOffsetInput(distInput.value);
      });
      // Keep typed digits away from iD's shortcuts and the mode's own key handling
      distInput.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault();
          distInput.blur();
        }
      });
      distInput.addEventListener('keyup', (e) => e.stopPropagation());
      distInput.addEventListener('blur', () => this.renderHud());

      const distUnit = document.createElement('span');
      distUnit.className = 'osm-tools-hud-dist-unit';
      distUnit.textContent = 'm';

      distWrap.appendChild(distInput);
      distWrap.appendChild(distUnit);

      const status = document.createElement('span');
      status.className = 'osm-tools-hud-status';

      const hint = document.createElement('span');
      hint.className = 'osm-tools-hud-hint';

      hud.appendChild(shareBtn);
      hud.appendChild(roadBtn);
      hud.appendChild(distWrap);
      hud.appendChild(status);
      hud.appendChild(hint);

      // Mount inside `.main-map` if available so it centers over the map pane, else container
      const mapHost = container.querySelector('.main-map') ?? container;
      mapHost.appendChild(hud);

      this.hudEl = hud;
      this.shareBtn = shareBtn;
      this.roadBtn = roadBtn;
      this.distWrap = distWrap;
      this.distInput = distInput;
      this.statusEl = status;
      this.hintEl = hint;
    }

    this.render(state);
  }

  render(state: FillOverlayState): void {
    this.state = state;
    this.renderGeometry();
    this.renderHud();
  }

  /** Re-projects the current preview geometry (e.g. after pan/zoom). */
  reproject(): void {
    this.renderGeometry();
  }

  private renderGeometry(): void {
    if (!this.svgGroup || !this.fillPath || !this.verticesGroup || !this.state) return;

    const region = this.state.region;
    const share = this.state.effectiveShare;

    this.svgGroup.classList.toggle('detached', !share);
    this.svgGroup.classList.toggle('has-region', Boolean(region));

    if (!region) {
      this.fillPath.setAttribute('d', '');
      this.verticesGroup.replaceChildren();
      return;
    }

    let d = ringToSvgPath(region.outer, this.context);
    for (let i = 0; i < region.inners.length; i++) {
      d += ` ${ringToSvgPath(region.inners[i]!, this.context)}`;
    }
    this.fillPath.setAttribute('d', d);

    // Draw vertex dots (cap at 250 dots so huge polygons stay buttery smooth)
    const frag = document.createDocumentFragment();
    const allRings = [region.outer, ...region.inners];
    let totalVerts = 0;
    for (const r of allRings) totalVerts += r.vertices.length;

    if (totalVerts <= 250) {
      const seen = new Set<number>();
      for (const ring of allRings) {
        for (let i = 0; i < ring.vertices.length; i++) {
          const pvid = ring.planarVertexIds[i]!;
          if (seen.has(pvid)) continue;
          seen.add(pvid);

          const v = ring.vertices[i]!;
          const [px, py] = this.context.projection(v.lonLat);
          const isShared = share && v.osmNodeId !== null;

          const circle = document.createElementNS(SVG_NS, 'circle');
          circle.setAttribute('cx', px.toFixed(1));
          circle.setAttribute('cy', py.toFixed(1));
          circle.setAttribute('r', isShared ? '3.5' : '3');
          circle.setAttribute('class', isShared ? 'osm-tools-fill-vertex shared' : 'osm-tools-fill-vertex new');
          frag.appendChild(circle);
        }
      }
    }

    this.verticesGroup.replaceChildren(frag);
  }

  private renderHud(): void {
    if (!this.shareBtn || !this.roadBtn || !this.distWrap || !this.distInput || !this.statusEl || !this.hintEl) return;
    if (!this.state) return;

    const { region, nearRoad, effectiveShare: share, defaultShare, roadOffset, roadOffsetMeters } = this.state;

    this.shareBtn.textContent = t(share ? 'fill.shared' : 'fill.detached');
    this.shareBtn.classList.toggle('is-green', share);
    this.shareBtn.classList.toggle('is-amber', !share);
    this.shareBtn.setAttribute('aria-pressed', String(share));
    this.shareBtn.title = t('fill.shareTitle');

    this.roadBtn.textContent = t('fill.roadOffset');
    this.roadBtn.classList.toggle('is-green', roadOffset);
    this.roadBtn.setAttribute('aria-pressed', String(roadOffset));
    this.roadBtn.title = t('fill.roadOffsetTitle');
    this.distWrap.hidden = !roadOffset;
    // Rewriting the value while the user types would move the caret
    if (document.activeElement !== this.distInput) {
      this.distInput.value = String(roadOffsetMeters);
    }

    this.statusEl.classList.toggle('is-warning', nearRoad);
    if (nearRoad) {
      this.statusEl.textContent = t('fill.nearRoad');
    } else if (!region) {
      this.statusEl.textContent = t('fill.status.hover');
    } else if (region.inners.length === 0) {
      this.statusEl.textContent = t('fill.status.area', { count: region.outer.vertices.length });
    } else {
      this.statusEl.textContent = t('fill.status.multipolygon', {
        outer: region.outer.vertices.length,
        holes: t('fill.holes', { count: region.inners.length }),
      });
    }

    this.hintEl.textContent = t(defaultShare ? 'fill.hint.detach' : 'fill.hint.share');
  }

  destroy(): void {
    this.svgGroup?.remove();
    this.svgGroup = null;
    this.fillPath = null;
    this.verticesGroup = null;

    this.hudEl?.remove();
    this.hudEl = null;
    this.shareBtn = null;
    this.roadBtn = null;
    this.distWrap = null;
    this.distInput = null;
    this.statusEl = null;
    this.hintEl = null;

    this.state = null;
  }
}
