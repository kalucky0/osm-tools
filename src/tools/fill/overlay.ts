import type { EnclosedRegion, ResolvedRing } from '../../geometry/enclosed-region';
import type { IdContext } from '../../types/id';

const SVG_NS = 'http://www.w3.org/2000/svg';

function ringToSvgPath(ring: ResolvedRing, context: IdContext): string {
  const n = ring.vertices.length;
  if (n < 3) return '';
  let d = '';
  for (let i = 0; i < n; i++) {
    const [px, py] = context.projection(ring.vertices[i]!.lonLat);
    d += (i === 0 ? 'M' : 'L') + `${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d + 'Z';
}

export interface FillOverlayCallbacks {
  onToggleShareDefault(): void;
}

/**
 * Renders:
 * 1. An SVG preview layer inside iD's `.surface` highlighting the hovered enclosed region
 *    (using `evenodd` fill-rule so interior holes appear cut out) plus vertex markers.
 * 2. A compact floating HUD pill at the top of the map showing Fill status & vertex sharing toggle.
 */
export class FillOverlay {
  private readonly context: IdContext;
  private readonly callbacks: FillOverlayCallbacks;

  private svgGroup: SVGGElement | null = null;
  private fillPath: SVGPathElement | null = null;
  private verticesGroup: SVGGElement | null = null;

  private hudEl: HTMLDivElement | null = null;
  private shareBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private hintEl: HTMLSpanElement | null = null;

  private lastRegion: EnclosedRegion | null = null;
  private lastEffectiveShare = true;
  private lastDefaultShare = true;

  constructor(context: IdContext, callbacks: FillOverlayCallbacks) {
    this.context = context;
    this.callbacks = callbacks;
  }

  mount(defaultShare: boolean): void {
    this.lastDefaultShare = defaultShare;
    this.lastEffectiveShare = defaultShare;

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
      hud.className = 'osm-tools-fill-hud';
      // Prevent iD's map zoom/pan handler on `.main-map` from capturing clicks on the HUD
      hud.addEventListener('pointerdown', (e) => e.stopPropagation());
      hud.addEventListener('pointerup', (e) => e.stopPropagation());
      hud.addEventListener('mousedown', (e) => e.stopPropagation());

      const shareBtn = document.createElement('button');
      shareBtn.type = 'button';
      shareBtn.className = 'osm-tools-fill-toggle';
      shareBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.callbacks.onToggleShareDefault();
      });

      const status = document.createElement('span');
      status.className = 'osm-tools-fill-status';

      const hint = document.createElement('span');
      hint.className = 'osm-tools-fill-hint';

      hud.appendChild(shareBtn);
      hud.appendChild(status);
      hud.appendChild(hint);

      // Mount inside `.main-map` if available so it centers over the map pane, else container
      const mapHost = container.querySelector('.main-map') ?? container;
      mapHost.appendChild(hud);

      this.hudEl = hud;
      this.shareBtn = shareBtn;
      this.statusEl = status;
      this.hintEl = hint;
    }

    this.render(null, defaultShare, defaultShare);
  }

  render(
    region: EnclosedRegion | null,
    effectiveShare: boolean,
    defaultShare: boolean,
  ): void {
    this.lastRegion = region;
    this.lastEffectiveShare = effectiveShare;
    this.lastDefaultShare = defaultShare;

    this.renderGeometry();
    this.renderHud();
  }

  /** Re-projects the current preview geometry (e.g. after pan/zoom). */
  reproject(): void {
    this.renderGeometry();
  }

  private renderGeometry(): void {
    if (!this.svgGroup || !this.fillPath || !this.verticesGroup) return;

    const region = this.lastRegion;
    const share = this.lastEffectiveShare;

    this.svgGroup.classList.toggle('detached', !share);
    this.svgGroup.classList.toggle('has-region', Boolean(region));

    if (!region) {
      this.fillPath.setAttribute('d', '');
      this.verticesGroup.replaceChildren();
      return;
    }

    let d = ringToSvgPath(region.outer, this.context);
    for (let i = 0; i < region.inners.length; i++) {
      d += ' ' + ringToSvgPath(region.inners[i]!, this.context);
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
          circle.setAttribute(
            'class',
            isShared ? 'osm-tools-fill-vertex shared' : 'osm-tools-fill-vertex new',
          );
          frag.appendChild(circle);
        }
      }
    }

    this.verticesGroup.replaceChildren(frag);
  }

  private renderHud(): void {
    if (!this.shareBtn || !this.statusEl || !this.hintEl) return;

    const share = this.lastEffectiveShare;
    const region = this.lastRegion;

    this.shareBtn.textContent = share ? 'Shared vertices' : 'Detached vertices';
    this.shareBtn.classList.toggle('is-shared', share);
    this.shareBtn.classList.toggle('is-detached', !share);
    this.shareBtn.setAttribute('aria-pressed', String(share));
    this.shareBtn.title = 'Click to toggle default vertex sharing (or hold Alt temporarily)';

    if (!region) {
      this.statusEl.textContent = 'Hover an enclosed region to preview';
    } else if (region.inners.length === 0) {
      this.statusEl.textContent = `Fill area (${region.outer.vertices.length} vertices)`;
    } else {
      const holesLabel = region.inners.length === 1 ? '1 hole' : `${region.inners.length} holes`;
      this.statusEl.textContent = `Fill multipolygon (${region.outer.vertices.length} outer, ${holesLabel})`;
    }

    this.hintEl.textContent = this.lastDefaultShare
      ? 'Hold Alt to detach · Esc to exit'
      : 'Hold Alt to share · Esc to exit';
  }

  destroy(): void {
    this.svgGroup?.remove();
    this.svgGroup = null;
    this.fillPath = null;
    this.verticesGroup = null;

    this.hudEl?.remove();
    this.hudEl = null;
    this.shareBtn = null;
    this.statusEl = null;
    this.hintEl = null;

    this.lastRegion = null;
  }
}
