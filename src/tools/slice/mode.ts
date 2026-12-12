import { t } from '../../core/i18n';
import type { ToolContext } from '../../core/registry';
import { projectMercator, unprojectMercator } from '../../geometry/mercator';
import { SNAP_EPS } from '../../geometry/planar';
import { computeBBox, type BBox } from '../../geometry/polygon';
import { sliceArea, type SliceResult } from '../../geometry/slice-area';
import type { Vec2 } from '../../geometry/vec';
import type { EntityId, IdGraph, IdMode } from '../../types/id';
import { extentContainsExtent, padExtentTuple } from '../fill/input';
import { createSliceActions } from './action';
import {
  extractSliceTarget,
  extractVisibleSliceTargets,
  findTargetAtPoint,
  type SliceTarget,
} from './input';
import { SliceOverlay, type SnapInfo } from './overlay';

export const SLICE_TOOL_ID = 'osm-tools-slice';

const CLICK_DRAG_TOLERANCE_PX = 6;
const SNAP_RADIUS_PX = 10;
const FINISH_RADIUS_PX = 11;
const DUPLICATE_PT_TOLERANCE_PX = 4;
const EXTENT_PAD_RATIO = 0.5;

function bboxesOverlap(a: BBox, b: BBox, eps = 0): boolean {
  return !(
    a[2] + eps < b[0] ||
    b[2] + eps < a[0] ||
    a[3] + eps < b[1] ||
    b[3] + eps < a[1]
  );
}

export function createSliceMode(toolCtx: ToolContext): IdMode {
  const { iD, context } = toolCtx;

  // Track the most recent selection from non-Slice modes so pre-selecting an area
  // before pressing `5` (or clicking Slice) locks directly onto that feature.
  let lastNonSliceSelectedIDs: EntityId[] = [];
  context.on(`enter.${SLICE_TOOL_ID}-track`, () => {
    const m = context.mode();
    if (m && m.id !== SLICE_TOOL_ID) {
      try {
        lastNonSliceSelectedIDs = context.selectedIDs() ?? [];
      } catch {
        lastNonSliceSelectedIDs = [];
      }
    }
  });

  let lockedTargetId: EntityId | null = null;
  let cutPoints: Vec2[] = [];
  let rawMousePx: Vec2 | null = null;
  let altPressed = false;

  // Cached visible slice targets
  let cachedTargets: SliceTarget[] | null = null;
  let cachedGraph: IdGraph | null = null;
  let cachedExtent: [Vec2, Vec2] | null = null;

  let downPoint: Vec2 | null = null;
  let activePointerId: number | null = null;
  let rafPending = false;

  const overlay = new SliceOverlay(context, {
    onUnlockTarget() {
      lockedTargetId = null;
      updatePreview();
    },
  });

  function invalidateCache(): void {
    cachedTargets = null;
    cachedGraph = null;
    cachedExtent = null;
  }

  function getVisibleTargets(): SliceTarget[] {
    const graph = context.graph();
    const mapExtent = context.map().extent();

    if (
      cachedTargets &&
      cachedGraph === graph &&
      cachedExtent &&
      extentContainsExtent(cachedExtent, mapExtent)
    ) {
      return cachedTargets;
    }

    const paddedTuple = padExtentTuple(mapExtent, EXTENT_PAD_RATIO);
    const queryExtent = iD.geoExtent(paddedTuple[0], paddedTuple[1]);
    const rawEntities = context.history().intersects(queryExtent);
    const visibleEntities = context.features().filter(rawEntities, graph);
    const features = context.features();

    cachedTargets = extractVisibleSliceTargets(visibleEntities, graph, (ent, g, geom) =>
      features.isHidden(ent, g, geom),
    );
    cachedGraph = graph;
    cachedExtent = paddedTuple;
    return cachedTargets;
  }

  function getLockedTarget(): SliceTarget | null {
    if (!lockedTargetId) return null;
    const graph = context.graph();
    const ent = graph.hasEntity(lockedTargetId);
    if (!ent) {
      lockedTargetId = null;
      return null;
    }
    const target = extractSliceTarget(ent, graph);
    if (!target) {
      lockedTargetId = null;
      return null;
    }
    return target;
  }

  function getEventScreenPx(event: PointerEvent): Vec2 | null {
    const surfaceNode = context.surface().node();
    if (!surfaceNode) return null;
    const rect = surfaceNode.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  /**
   * Computes the snapped cursor position in screen/geographic space:
   * 1. Finish on last placed point (when >= 2 points placed)
   * 2. Close loop on first placed point (when >= 3 points placed)
   * 3. Snap to existing vertex of candidate area targets (unless Alt held)
   * 4. Snap to boundary edge of candidate area targets (unless Alt held)
   * 5. Free cursor coordinate
   */
  function computeSnap(
    screenPx: Vec2,
    lockedTarget: SliceTarget | null,
    targets: readonly SliceTarget[],
  ): SnapInfo {
    const rawLonLat = context.projection.invert(screenPx);

    // Priority 1: Click last placed point to finish cut
    if (cutPoints.length >= 2) {
      const lastPt = cutPoints[cutPoints.length - 1]!;
      const lastPx = context.projection(lastPt);
      if (Math.hypot(screenPx[0] - lastPx[0], screenPx[1] - lastPx[1]) <= FINISH_RADIUS_PX) {
        return { lonLat: lastPt, kind: 'finish' };
      }
    }

    // Priority 2: Click first placed point to close a loop cut
    if (cutPoints.length >= 3) {
      const firstPt = cutPoints[0]!;
      const firstPx = context.projection(firstPt);
      if (Math.hypot(screenPx[0] - firstPx[0], screenPx[1] - firstPx[1]) <= FINISH_RADIUS_PX) {
        return { lonLat: firstPt, kind: 'close-loop' };
      }
    }

    if (altPressed) {
      return { lonLat: rawLonLat, kind: 'none' };
    }

    const candidates = lockedTarget ? [lockedTarget] : targets;
    const rawXY = projectMercator(rawLonLat);

    // Estimate Mercator tolerance for fast AABB filtering of targets
    const offsetLonLat = context.projection.invert([screenPx[0] + SNAP_RADIUS_PX, screenPx[1]]);
    const offsetXY = projectMercator(offsetLonLat);
    const snapMercatorRadius = Math.hypot(offsetXY[0] - rawXY[0], offsetXY[1] - rawXY[1]) * 1.5;

    // Priority 3: Snap to nearest existing boundary vertex within SNAP_RADIUS_PX
    let bestVertexLonLat: Vec2 | null = null;
    let bestVertexDistPx = SNAP_RADIUS_PX;

    for (let t = 0; t < candidates.length; t++) {
      const target = candidates[t]!;
      if (
        rawXY[0] < target.bbox[0] - snapMercatorRadius ||
        rawXY[0] > target.bbox[2] + snapMercatorRadius ||
        rawXY[1] < target.bbox[1] - snapMercatorRadius ||
        rawXY[1] > target.bbox[3] + snapMercatorRadius
      ) {
        continue;
      }

      const allRings = [...target.outerRings, ...target.innerRings];
      for (let r = 0; r < allRings.length; r++) {
        const nodes = allRings[r]!.nodes;
        for (let i = 0; i < nodes.length; i++) {
          const loc = nodes[i]!.loc;
          const px = context.projection(loc);
          const dist = Math.hypot(screenPx[0] - px[0], screenPx[1] - px[1]);
          if (dist < bestVertexDistPx) {
            bestVertexDistPx = dist;
            bestVertexLonLat = loc;
          }
        }
      }
    }

    if (bestVertexLonLat) {
      return { lonLat: bestVertexLonLat, kind: 'vertex' };
    }

    // Priority 4: Snap to nearest point on a boundary edge within SNAP_RADIUS_PX
    let bestEdgeLonLat: Vec2 | null = null;
    let bestEdgeDistPx = SNAP_RADIUS_PX;

    for (let t = 0; t < candidates.length; t++) {
      const target = candidates[t]!;
      if (
        rawXY[0] < target.bbox[0] - snapMercatorRadius ||
        rawXY[0] > target.bbox[2] + snapMercatorRadius ||
        rawXY[1] < target.bbox[1] - snapMercatorRadius ||
        rawXY[1] > target.bbox[3] + snapMercatorRadius
      ) {
        continue;
      }

      const allMercatorRings = [...target.outerMercator, ...target.innerMercator];
      for (let r = 0; r < allMercatorRings.length; r++) {
        const pts = allMercatorRings[r]!;
        const n = pts.length;
        for (let i = 0; i < n; i++) {
          const a = pts[i]!;
          const b = pts[(i + 1) % n]!;

          // Fast Mercator segment bbox reject
          if (
            rawXY[0] < Math.min(a[0], b[0]) - snapMercatorRadius ||
            rawXY[0] > Math.max(a[0], b[0]) + snapMercatorRadius ||
            rawXY[1] < Math.min(a[1], b[1]) - snapMercatorRadius ||
            rawXY[1] > Math.max(a[1], b[1]) + snapMercatorRadius
          ) {
            continue;
          }

          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const lenSq = dx * dx + dy * dy;
          if (lenSq <= SNAP_EPS * SNAP_EPS) continue;

          const param = Math.max(
            0,
            Math.min(1, ((rawXY[0] - a[0]) * dx + (rawXY[1] - a[1]) * dy) / lenSq),
          );
          const cx = a[0] + param * dx;
          const cy = a[1] + param * dy;
          const candLonLat = unprojectMercator([cx, cy]);
          const candPx = context.projection(candLonLat);
          const distPx = Math.hypot(screenPx[0] - candPx[0], screenPx[1] - candPx[1]);
          if (distPx < bestEdgeDistPx) {
            bestEdgeDistPx = distPx;
            bestEdgeLonLat = candLonLat;
          }
        }
      }
    }

    if (bestEdgeLonLat) {
      return { lonLat: bestEdgeLonLat, kind: 'edge' };
    }

    return { lonLat: rawLonLat, kind: 'none' };
  }

  /**
   * Resolves which target is sliced by `polyline` and returns `{ target, sliceResult }`.
   */
  function evaluateCut(
    polyline: readonly Vec2[],
    lockedTarget: SliceTarget | null,
    targets: readonly SliceTarget[],
  ): { target: SliceTarget | null; sliceResult: SliceResult | null } {
    if (lockedTarget) {
      const sliceResult = polyline.length >= 2 ? sliceArea(lockedTarget, polyline) : null;
      return { target: lockedTarget, sliceResult };
    }

    if (polyline.length >= 2) {
      const cutBBox = computeBBox(polyline.map(projectMercator));
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i]!;
        if (!bboxesOverlap(t.bbox, cutBBox, SNAP_EPS * 2)) continue;
        const res = sliceArea(t, polyline);
        if (res) {
          return { target: t, sliceResult: res };
        }
      }
    }

    // No split yet — highlight whichever area contains the latest placed point or cursor
    for (let i = polyline.length - 1; i >= 0; i--) {
      const hit = findTargetAtPoint(targets, polyline[i]!);
      if (hit) return { target: hit, sliceResult: null };
    }

    return { target: null, sliceResult: null };
  }

  function updatePreview(): void {
    if (!context.editable()) {
      overlay.render({
        lockedTarget: null,
        activeTarget: null,
        previewResult: null,
        cutPoints,
        cursor: null,
        snapDisabled: altPressed,
      });
      return;
    }

    const targets = getVisibleTargets();
    const lockedTarget = getLockedTarget();
    const cursor = rawMousePx ? computeSnap(rawMousePx, lockedTarget, targets) : null;

    let previewLine: Vec2[];
    if (cursor?.kind === 'finish') {
      previewLine = cutPoints;
    } else if (cursor?.kind === 'close-loop' && cutPoints.length >= 3) {
      previewLine = [...cutPoints, cutPoints[0]!];
    } else if (cutPoints.length >= 1 && cursor) {
      previewLine = [...cutPoints, cursor.lonLat];
    } else if (cutPoints.length >= 2) {
      previewLine = cutPoints;
    } else if (cursor) {
      previewLine = [cursor.lonLat];
    } else {
      previewLine = [];
    }

    const { target, sliceResult } = evaluateCut(previewLine, lockedTarget, targets);

    overlay.render({
      lockedTarget,
      activeTarget: target,
      previewResult: sliceResult,
      cutPoints,
      cursor,
      snapDisabled: altPressed,
    });
  }

  function schedulePreview(): void {
    if (rafPending) return;
    rafPending = true;
    window.requestAnimationFrame(() => {
      rafPending = false;
      updatePreview();
    });
  }

  function commitSlice(polyline: readonly Vec2[]): void {
    if (!context.editable() || polyline.length < 2) return;

    const targets = getVisibleTargets();
    const lockedTarget = getLockedTarget();
    const { target, sliceResult } = evaluateCut(polyline, lockedTarget, targets);

    if (!target || !sliceResult) {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label(t('slice.notAcross'))();
      return;
    }

    const graph = context.graph();
    const actionResult = createSliceActions(iD, graph, target, sliceResult);
    const count = actionResult.resultEntityIds.length;
    const annotation = t('slice.annotation', { areas: t('common.areas', { count }) });

    context.perform(...actionResult.actions, annotation);
    cutPoints = [];
    lockedTargetId = null;

    context.enter(iD.modeSelect(context, actionResult.resultEntityIds));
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

    rawMousePx = getEventScreenPx(event);
    schedulePreview();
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
    const screenPx = getEventScreenPx(event);
    if (!screenPx) return;
    rawMousePx = screenPx;

    const targets = getVisibleTargets();
    const lockedTarget = getLockedTarget();
    const snap = computeSnap(screenPx, lockedTarget, targets);

    if (snap.kind === 'finish') {
      commitSlice(cutPoints);
      return;
    }

    if (snap.kind === 'close-loop' && cutPoints.length >= 3) {
      commitSlice([...cutPoints, cutPoints[0]!]);
      return;
    }

    // Avoid adding a duplicate point right on top of the first/last point
    if (cutPoints.length >= 1) {
      const lastPx = context.projection(cutPoints[cutPoints.length - 1]!);
      if (
        Math.hypot(screenPx[0] - lastPx[0], screenPx[1] - lastPx[1]) <= DUPLICATE_PT_TOLERANCE_PX
      ) {
        return;
      }
    }

    cutPoints = [...cutPoints, snap.lonLat];
    updatePreview();
  }

  function onPointerLeave(): void {
    rawMousePx = null;
    updatePreview();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Alt') {
      if (!altPressed) {
        altPressed = true;
        updatePreview();
      }
      return;
    }

    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || target.matches('input, textarea, select'))
    ) {
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      if (cutPoints.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        cutPoints = cutPoints.slice(0, -1);
        updatePreview();
      }
      return;
    }

    if (event.key === 'Backspace' || event.key === 'Delete') {
      if (cutPoints.length > 0) {
        event.preventDefault();
        cutPoints = cutPoints.slice(0, -1);
        updatePreview();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (cutPoints.length >= 2) {
        commitSlice(cutPoints);
      } else if (cutPoints.length === 0) {
        context.enter(iD.modeBrowse(context));
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      if (cutPoints.length > 0) {
        cutPoints = [];
        updatePreview();
      } else {
        context.enter(iD.modeBrowse(context));
      }
    }
  }

  function onKeyUp(event: KeyboardEvent): void {
    if (event.key === 'Alt' && altPressed) {
      altPressed = false;
      updatePreview();
    }
  }

  function onWindowBlur(): void {
    if (altPressed) {
      altPressed = false;
      updatePreview();
    }
  }

  function onMapMove(): void {
    if (context.map().isTransformed()) {
      overlay.clearGeometry();
    } else {
      overlay.reproject();
    }
  }

  function onMapDrawn(): void {
    overlay.reproject();
  }

  function onGraphOrFeaturesChange(): void {
    invalidateCache();
    schedulePreview();
  }

  const mode: IdMode = {
    id: SLICE_TOOL_ID,
    button: SLICE_TOOL_ID,

    enter() {
      altPressed = false;
      downPoint = null;
      activePointerId = null;
      rawMousePx = null;
      cutPoints = [];
      lockedTargetId = null;
      invalidateCache();

      // If the user pre-selected a single area or multipolygon, lock onto it
      if (lastNonSliceSelectedIDs.length === 1) {
        const selId = lastNonSliceSelectedIDs[0]!;
        const graph = context.graph();
        const ent = graph.hasEntity(selId);
        if (ent) {
          const extracted = extractSliceTarget(ent, graph);
          if (extracted) {
            lockedTargetId = selId;
          } else if (ent.type === 'relation' && ent.isMultipolygon()) {
            context
              .ui()
              .flash.iconName('#iD-icon-no')
              .label(t('common.notLoaded'))();
          }
        }
      }

      context.containerNode()?.classList.add(`mode-${SLICE_TOOL_ID}`);
      context.map().minzoom(context.minEditableZoom());
      context.map().dblclickZoomEnable(false);

      overlay.mount();
      updatePreview();

      const surfaceNode = context.surface().node();
      if (surfaceNode) {
        surfaceNode.addEventListener('pointermove', onPointerMove);
        surfaceNode.addEventListener('pointerdown', onPointerDown);
        surfaceNode.addEventListener('pointerup', onPointerUp);
        surfaceNode.addEventListener('pointerleave', onPointerLeave);
      }

      // Use capture phase for keydown so Ctrl/Cmd+Z undo-vertex intercepts before iD's history undo
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onWindowBlur);

      context.map().on(`move.${SLICE_TOOL_ID}`, onMapMove);
      context.map().on(`drawn.${SLICE_TOOL_ID}`, onMapDrawn);
      context.history().on(`change.${SLICE_TOOL_ID}`, onGraphOrFeaturesChange);
      context.features().on(`change.${SLICE_TOOL_ID}`, onGraphOrFeaturesChange);
    },

    exit() {
      const surfaceNode = context.surface().node();
      if (surfaceNode) {
        surfaceNode.removeEventListener('pointermove', onPointerMove);
        surfaceNode.removeEventListener('pointerdown', onPointerDown);
        surfaceNode.removeEventListener('pointerup', onPointerUp);
        surfaceNode.removeEventListener('pointerleave', onPointerLeave);
      }

      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);

      context.map().on(`move.${SLICE_TOOL_ID}`, null);
      context.map().on(`drawn.${SLICE_TOOL_ID}`, null);
      context.history().on(`change.${SLICE_TOOL_ID}`, null);
      context.features().on(`change.${SLICE_TOOL_ID}`, null);

      context.containerNode()?.classList.remove(`mode-${SLICE_TOOL_ID}`);
      context.map().minzoom(0);
      window.setTimeout(() => {
        context.map().dblclickZoomEnable(true);
      }, 300);

      overlay.destroy();
      invalidateCache();
      cutPoints = [];
      lockedTargetId = null;
      rawMousePx = null;
    },
  };

  return mode;
}
