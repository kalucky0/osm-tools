import { t } from '../../core/i18n';
import type { ToolContext } from '../../core/registry';
import { FillIndex, type EnclosedRegion } from '../../geometry/enclosed-region';
import type { Vec2 } from '../../geometry/vec';
import type { IdGraph, IdMode } from '../../types/id';
import { createFillActions } from './action';
import { extentContainsExtent, padExtentTuple, toInputWays } from './input';
import { FillOverlay } from './overlay';

export const FILL_TOOL_ID = 'osm-tools-fill';

const PREF_SHARE_KEY = 'osm-tools:fill:shareVertices';
const CLICK_DRAG_TOLERANCE_PX = 6;
const EXTENT_PAD_RATIO = 0.5;

function loadSharePreference(): boolean {
  try {
    const val = window.localStorage.getItem(PREF_SHARE_KEY);
    if (val === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function saveSharePreference(val: boolean): void {
  try {
    window.localStorage.setItem(PREF_SHARE_KEY, String(val));
  } catch {
    // Ignore storage errors (e.g. private browsing)
  }
}

export function createFillMode(toolCtx: ToolContext): IdMode {
  const { iD, context } = toolCtx;

  let shareDefault = loadSharePreference();
  let altPressed = false;
  let lastMouseLonLat: Vec2 | null = null;
  let currentRegion: EnclosedRegion | null = null;

  // Cached planar subdivision index — rebuilt lazily when graph, filters, or viewport change
  let cachedIndex: FillIndex | null = null;
  let cachedGraph: IdGraph | null = null;
  let cachedExtent: [Vec2, Vec2] | null = null;

  let downPoint: Vec2 | null = null;
  let activePointerId: number | null = null;

  let rafPending = false;

  const overlay = new FillOverlay(context, {
    onToggleShareDefault() {
      shareDefault = !shareDefault;
      saveSharePreference(shareDefault);
      overlay.render(currentRegion, effectiveShare(), shareDefault);
    },
  });

  function effectiveShare(): boolean {
    return altPressed ? !shareDefault : shareDefault;
  }

  function invalidateCache(): void {
    cachedIndex = null;
    cachedGraph = null;
    cachedExtent = null;
  }

  function getFillIndex(): FillIndex {
    const graph = context.graph();
    const mapExtent = context.map().extent();

    if (
      cachedIndex &&
      cachedGraph === graph &&
      cachedExtent &&
      extentContainsExtent(cachedExtent, mapExtent)
    ) {
      return cachedIndex;
    }

    const paddedTuple = padExtentTuple(mapExtent, EXTENT_PAD_RATIO);
    const queryExtent = iD.geoExtent(paddedTuple[0], paddedTuple[1]);

    const rawEntities = context.history().intersects(queryExtent);
    const visibleEntities = context.features().filter(rawEntities, graph);

    cachedIndex = new FillIndex(toInputWays(visibleEntities, graph));
    cachedGraph = graph;
    cachedExtent = paddedTuple;
    return cachedIndex;
  }

  function updateHoverPreview(): void {
    if (!lastMouseLonLat || !context.editable()) {
      currentRegion = null;
      overlay.render(null, effectiveShare(), shareDefault);
      return;
    }

    const index = getFillIndex();
    currentRegion = index.findEnclosedRegion(lastMouseLonLat);
    overlay.render(currentRegion, effectiveShare(), shareDefault);
  }

  function scheduleHoverPreview(): void {
    if (rafPending) return;
    rafPending = true;
    window.requestAnimationFrame(() => {
      rafPending = false;
      updateHoverPreview();
    });
  }

  function getEventLonLat(event: PointerEvent): Vec2 | null {
    const surfaceNode = context.surface().node();
    if (!surfaceNode) return null;
    const rect = surfaceNode.getBoundingClientRect();
    const px: Vec2 = [event.clientX - rect.left, event.clientY - rect.top];
    return context.projection.invert(px);
  }

  function onPointerMove(event: PointerEvent): void {
    altPressed = event.altKey;

    if (downPoint !== null && event.pointerId === activePointerId) {
      const dx = event.clientX - downPoint[0];
      const dy = event.clientY - downPoint[1];
      if (Math.hypot(dx, dy) > CLICK_DRAG_TOLERANCE_PX) {
        // User is panning the map — cancel pending click
        downPoint = null;
        activePointerId = null;
      }
    }

    if (event.buttons !== 0 || context.map().isTransformed()) {
      return;
    }

    lastMouseLonLat = getEventLonLat(event);
    scheduleHoverPreview();
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    altPressed = event.altKey;
    downPoint = [event.clientX, event.clientY];
    activePointerId = event.pointerId;
  }

  function onPointerUp(event: PointerEvent): void {
    if (event.button !== 0 || downPoint === null || event.pointerId !== activePointerId) {
      return;
    }

    const dx = event.clientX - downPoint[0];
    const dy = event.clientY - downPoint[1];
    downPoint = null;
    activePointerId = null;

    if (Math.hypot(dx, dy) > CLICK_DRAG_TOLERANCE_PX) return;
    if (!context.editable()) return;

    altPressed = event.altKey;
    const lonLat = getEventLonLat(event);
    if (!lonLat) return;

    const index = getFillIndex();
    const region = index.findEnclosedRegion(lonLat);

    if (!region) {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label(t('fill.notEnclosed'))();
      return;
    }

    const graph = context.graph();
    const result = createFillActions(iD, graph, region, {
      shareVertices: effectiveShare(),
    });

    const annotation = t(result.isMultipolygon ? 'fill.annotation.multipolygon' : 'fill.annotation.area');
    context.perform(...result.actions, annotation);

    // Select the newly created feature and open iD's preset picker
    context.enter(iD.modeSelect(context, [result.createdEntityId]).newFeature(true));
  }

  function onPointerLeave(): void {
    lastMouseLonLat = null;
    currentRegion = null;
    overlay.render(null, effectiveShare(), shareDefault);
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Alt') {
      if (!altPressed) {
        altPressed = true;
        overlay.render(currentRegion, effectiveShare(), shareDefault);
      }
      return;
    }
    if (event.key === 'Escape' || event.key === 'Enter') {
      event.preventDefault();
      context.enter(iD.modeBrowse(context));
    }
  }

  function onKeyUp(event: KeyboardEvent): void {
    if (event.key === 'Alt') {
      if (altPressed) {
        altPressed = false;
        overlay.render(currentRegion, effectiveShare(), shareDefault);
      }
    }
  }

  function onWindowBlur(): void {
    if (altPressed) {
      altPressed = false;
      overlay.render(currentRegion, effectiveShare(), shareDefault);
    }
  }

  function onMapMove(): void {
    if (context.map().isTransformed()) {
      // Clear preview during active pan/zoom CSS transform so it doesn't drift
      overlay.render(null, effectiveShare(), shareDefault);
    } else {
      overlay.reproject();
    }
  }

  function onMapDrawn(): void {
    overlay.reproject();
  }

  function onGraphOrFeaturesChange(): void {
    invalidateCache();
    scheduleHoverPreview();
  }

  const mode: IdMode = {
    id: FILL_TOOL_ID,
    button: FILL_TOOL_ID,

    enter() {
      altPressed = false;
      downPoint = null;
      activePointerId = null;
      lastMouseLonLat = null;
      currentRegion = null;
      invalidateCache();

      context.containerNode()?.classList.add(`mode-${FILL_TOOL_ID}`);
      context.map().minzoom(context.minEditableZoom());
      context.map().dblclickZoomEnable(false);

      overlay.mount(shareDefault);

      const surfaceNode = context.surface().node();
      if (surfaceNode) {
        surfaceNode.addEventListener('pointermove', onPointerMove);
        surfaceNode.addEventListener('pointerdown', onPointerDown);
        surfaceNode.addEventListener('pointerup', onPointerUp);
        surfaceNode.addEventListener('pointerleave', onPointerLeave);
      }

      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onWindowBlur);

      context.map().on(`move.${FILL_TOOL_ID}`, onMapMove);
      context.map().on(`drawn.${FILL_TOOL_ID}`, onMapDrawn);
      context.history().on(`change.${FILL_TOOL_ID}`, onGraphOrFeaturesChange);
      context.features().on(`change.${FILL_TOOL_ID}`, onGraphOrFeaturesChange);
    },

    exit() {
      const surfaceNode = context.surface().node();
      if (surfaceNode) {
        surfaceNode.removeEventListener('pointermove', onPointerMove);
        surfaceNode.removeEventListener('pointerdown', onPointerDown);
        surfaceNode.removeEventListener('pointerup', onPointerUp);
        surfaceNode.removeEventListener('pointerleave', onPointerLeave);
      }

      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);

      context.map().on(`move.${FILL_TOOL_ID}`, null);
      context.map().on(`drawn.${FILL_TOOL_ID}`, null);
      context.history().on(`change.${FILL_TOOL_ID}`, null);
      context.features().on(`change.${FILL_TOOL_ID}`, null);

      context.containerNode()?.classList.remove(`mode-${FILL_TOOL_ID}`);
      context.map().minzoom(0);
      window.setTimeout(() => {
        context.map().dblclickZoomEnable(true);
      }, 300);

      overlay.destroy();
      invalidateCache();
      currentRegion = null;
      lastMouseLonLat = null;
    },
  };

  return mode;
}
