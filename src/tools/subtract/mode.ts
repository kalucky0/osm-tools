import { t } from '../../core/i18n';
import type { ToolContext } from '../../core/registry';
import { SNAP_EPS } from '../../geometry/planar';
import { subtractArea, type SubtractResult } from '../../geometry/subtract-area';
import type { Vec2 } from '../../geometry/vec';
import type { EntityId, IdGraph, IdMode } from '../../types/id';
import { extentContainsExtent, padExtentTuple } from '../fill/input';
import {
  extractSliceTarget,
  extractVisibleSliceTargets,
  findTargetsAtPoint,
  type SliceTarget,
} from '../slice/input';
import { createSubtractActions } from './action';
import { SubtractOverlay } from './overlay';

export const SUBTRACT_TOOL_ID = 'osm-tools-subtract';

const CLICK_DRAG_TOLERANCE_PX = 6;
const EXTENT_PAD_RATIO = 0.5;

function bboxesOverlap(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  eps = 0,
): boolean {
  return !(
    a[2] + eps < b[0] ||
    b[2] + eps < a[0] ||
    a[3] + eps < b[1] ||
    b[3] + eps < a[1]
  );
}

export function createSubtractMode(toolCtx: ToolContext): IdMode {
  const { iD, context } = toolCtx;

  // Track the most recent selection from non-Subtract modes so pre-selecting 1, 2, or 3+
  // areas before pressing `6` jumps straight into target-locked or live preview state.
  let lastNonSubtractSelectedIDs: EntityId[] = [];
  context.on(`enter.${SUBTRACT_TOOL_ID}-track`, () => {
    const m = context.mode();
    if (m && m.id !== SUBTRACT_TOOL_ID) {
      try {
        lastNonSubtractSelectedIDs = context.selectedIDs() ?? [];
      } catch {
        lastNonSubtractSelectedIDs = [];
      }
    }
  });

  // Persistent default vertex-sharing mode across tool activations
  let shareDefault = true;
  let altPressed = false;
  let shiftPressed = false;

  let lockedTargetId: EntityId | null = null;
  let queuedCutterIds: EntityId[] = [];

  let lastMouseLonLat: Vec2 | null = null;
  let lastHitSignature = '';
  let cycleIndex = 0;

  // Cached visible area targets
  let cachedTargets: SliceTarget[] | null = null;
  let cachedGraph: IdGraph | null = null;
  let cachedExtent: [Vec2, Vec2] | null = null;

  // Memoized subtractArea result so moving cursor inside the same polygon is O(1)
  let cachedSubKey = '';
  let cachedSubGraph: IdGraph | null = null;
  let cachedSubResult: SubtractResult | null = null;

  let downPoint: Vec2 | null = null;
  let activePointerId: number | null = null;
  let rafPending = false;

  function effectiveShare(): boolean {
    return altPressed ? !shareDefault : shareDefault;
  }

  function invalidateCache(): void {
    cachedTargets = null;
    cachedGraph = null;
    cachedExtent = null;
    cachedSubKey = '';
    cachedSubGraph = null;
    cachedSubResult = null;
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

  function resolveEntityTarget(entityId: EntityId): SliceTarget | null {
    const graph = context.graph();
    const ent = graph.hasEntity(entityId);
    if (!ent) return null;
    return extractSliceTarget(ent, graph);
  }

  function getLockedTarget(): SliceTarget | null {
    if (!lockedTargetId) return null;
    const t = resolveEntityTarget(lockedTargetId);
    if (!t) {
      lockedTargetId = null;
      queuedCutterIds = [];
      return null;
    }
    return t;
  }

  function getQueuedCutters(target: SliceTarget | null): SliceTarget[] {
    if (!target || queuedCutterIds.length === 0) return [];
    const out: SliceTarget[] = [];
    const validIds: EntityId[] = [];
    const seen = new Set<EntityId>([target.entityId]);

    for (let i = 0; i < queuedCutterIds.length; i++) {
      const cid = queuedCutterIds[i]!;
      if (seen.has(cid)) continue;
      const t = resolveEntityTarget(cid);
      if (t) {
        seen.add(cid);
        validIds.push(cid);
        out.push(t);
      }
    }
    queuedCutterIds = validIds;
    return out;
  }

  function getHoveredInfo(
    targets: readonly SliceTarget[],
    lockedTarget: SliceTarget | null,
  ): { hovered: SliceTarget | null; overlapCount: number; overlapIndex: number } {
    if (!lastMouseLonLat) {
      return { hovered: null, overlapCount: 0, overlapIndex: 0 };
    }

    let hits = findTargetsAtPoint(targets, lastMouseLonLat);
    if (lockedTarget) {
      hits = hits.filter((h) => h.entityId !== lockedTarget.entityId);
    }

    const sig = hits.map((h) => h.entityId).join(',');
    if (sig !== lastHitSignature) {
      lastHitSignature = sig;
      cycleIndex = 0;
    }

    if (hits.length === 0) {
      return { hovered: null, overlapCount: 0, overlapIndex: 0 };
    }

    const idx = cycleIndex % hits.length;
    return {
      hovered: hits[idx]!,
      overlapCount: hits.length,
      overlapIndex: idx,
    };
  }

  function evaluateSubtract(
    target: SliceTarget,
    cutters: readonly SliceTarget[],
  ): SubtractResult | null {
    if (cutters.length === 0) return null;
    const graph = context.graph();
    const key = `${target.entityId}|${cutters.map((c) => c.entityId).join(',')}`;
    if (cachedSubGraph === graph && cachedSubKey === key) {
      return cachedSubResult;
    }
    const res = subtractArea(target, cutters);
    cachedSubGraph = graph;
    cachedSubKey = key;
    cachedSubResult = res;
    return res;
  }

  const overlay = new SubtractOverlay(context, {
    onToggleShareDefault() {
      shareDefault = !shareDefault;
      updatePreview();
    },
    onUnlockTarget() {
      lockedTargetId = null;
      queuedCutterIds = [];
      lastHitSignature = '';
      cycleIndex = 0;
      updatePreview();
    },
    onSwap() {
      performSwap();
    },
    onApply() {
      commitQueued();
    },
  });

  function buildActiveState() {
    const targets = getVisibleTargets();
    const target = getLockedTarget();
    const { hovered, overlapCount, overlapIndex } = getHoveredInfo(targets, target);
    const queuedCutters = getQueuedCutters(target);

    let previewCutters: SliceTarget[] = [];
    if (target) {
      if (queuedCutters.length === 0) {
        if (hovered && hovered.entityId !== target.entityId) {
          previewCutters = [hovered];
        }
      } else {
        previewCutters = [...queuedCutters];
        if (
          shiftPressed &&
          hovered &&
          hovered.entityId !== target.entityId &&
          !queuedCutters.some((c) => c.entityId === hovered.entityId)
        ) {
          previewCutters.push(hovered);
        }
      }
    }

    const previewResult = target ? evaluateSubtract(target, previewCutters) : null;

    return {
      target,
      hovered,
      overlapCount,
      overlapIndex,
      queuedCutters,
      previewCutters,
      previewResult,
    };
  }

  function updatePreview(): void {
    if (!context.editable()) {
      overlay.render({
        target: null,
        hovered: null,
        overlapCount: 0,
        overlapIndex: 0,
        queuedCutters: [],
        previewCutters: [],
        previewResult: null,
        shareVertices: effectiveShare(),
        shareDefault,
      });
      return;
    }

    const s = buildActiveState();
    overlay.render({
      target: s.target,
      hovered: s.hovered,
      overlapCount: s.overlapCount,
      overlapIndex: s.overlapIndex,
      queuedCutters: s.queuedCutters,
      previewCutters: s.previewCutters,
      previewResult: s.previewResult,
      shareVertices: effectiveShare(),
      shareDefault,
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

  function performSwap(): void {
    if (!context.editable()) return;
    const s = buildActiveState();
    if (!s.target) return;

    let other: SliceTarget | null = null;
    if (s.queuedCutters.length === 1) {
      other = s.queuedCutters[0]!;
    } else if (s.queuedCutters.length === 0 && s.hovered && s.hovered.entityId !== s.target.entityId) {
      other = s.hovered;
    }
    if (!other) return;

    const prevTargetId = s.target.entityId;
    lockedTargetId = other.entityId;
    queuedCutterIds = [prevTargetId];
    lastHitSignature = '';
    cycleIndex = 0;
    updatePreview();
  }

  function commitSubtract(target: SliceTarget, cutters: readonly SliceTarget[]): void {
    if (!context.editable() || cutters.length === 0) return;

    const subRes = evaluateSubtract(target, cutters);
    if (!subRes || subRes.status === 'no-overlap') {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label(t('subtract.selectedNoOverlap'))();
      return;
    }

    if (subRes.status === 'engulfed') {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label(t('subtract.engulfedFlash'))();
      return;
    }

    const graph = context.graph();
    const actionResult = createSubtractActions(iD, graph, target, cutters, subRes, {
      shareVertices: effectiveShare(),
    });

    if (actionResult.actions.length === 0 || actionResult.resultEntityIds.length === 0) {
      return;
    }

    let annotation = t('subtract.annotation');
    if (cutters.length > 1) {
      annotation = t('subtract.annotation.many', {
        areas: t('common.areas', { count: cutters.length }),
      });
    } else if (subRes.isPureHolePunch) {
      annotation = t('subtract.annotation.hole');
    }

    context.perform(...actionResult.actions, annotation);
    lockedTargetId = null;
    queuedCutterIds = [];

    context.enter(iD.modeSelect(context, actionResult.resultEntityIds));
  }

  function commitQueued(): void {
    const s = buildActiveState();
    if (!s.target || s.queuedCutters.length === 0) return;
    commitSubtract(s.target, s.queuedCutters);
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
    shiftPressed = event.shiftKey;

    if (downPoint !== null && event.pointerId === activePointerId) {
      const dx = event.clientX - downPoint[0];
      const dy = event.clientY - downPoint[1];
      if (Math.hypot(dx, dy) > CLICK_DRAG_TOLERANCE_PX) {
        downPoint = null;
        activePointerId = null;
      }
    }

    if (event.buttons !== 0 || context.map().isTransformed()) {
      return;
    }

    lastMouseLonLat = getEventLonLat(event);
    schedulePreview();
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    altPressed = event.altKey;
    shiftPressed = event.shiftKey;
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
    shiftPressed = event.shiftKey;
    const lonLat = getEventLonLat(event);
    if (!lonLat) return;
    lastMouseLonLat = lonLat;

    const s = buildActiveState();

    // Step 1: Pick target area
    if (!s.target) {
      if (!s.hovered) {
        context
          .ui()
          .flash.iconName('#iD-icon-no')
          .label(t('subtract.pickTarget'))();
        return;
      }
      lockedTargetId = s.hovered.entityId;
      queuedCutterIds = [];
      lastHitSignature = '';
      cycleIndex = 0;
      updatePreview();
      return;
    }

    // Step 2: Pick cutter (or toggle multi-cutter with Shift+Click)
    if (event.shiftKey) {
      if (!s.hovered || s.hovered.entityId === s.target.entityId) return;
      const existingIdx = queuedCutterIds.indexOf(s.hovered.entityId);
      if (existingIdx !== -1) {
        queuedCutterIds = queuedCutterIds.filter((id) => id !== s.hovered!.entityId);
      } else {
        // Verify it actually overlaps target before queuing
        const check = subtractArea(s.target, [s.hovered]);
        if (check.status === 'no-overlap') {
          context
            .ui()
            .flash.iconName('#iD-icon-no')
            .label(t('subtract.noOverlap'))();
          return;
        }
        queuedCutterIds = [...queuedCutterIds, s.hovered.entityId];
      }
      updatePreview();
      return;
    }

    // Normal click in Step 2:
    if (s.queuedCutters.length > 0) {
      if (!s.hovered || s.queuedCutters.some((c) => c.entityId === s.hovered!.entityId)) {
        // Clicking the previewed cutter (or empty space when cutters queued) commits the queued subtraction
        commitSubtract(s.target, s.queuedCutters);
      } else {
        // Clicking another overlapping area includes it and commits
        const combined = [...s.queuedCutters, s.hovered];
        commitSubtract(s.target, combined);
      }
      return;
    }

    if (!s.hovered) {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label(t('subtract.pickCutter'))();
      return;
    }

    commitSubtract(s.target, [s.hovered]);
  }

  function onPointerLeave(): void {
    lastMouseLonLat = null;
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

    if (event.key === 'Shift') {
      if (!shiftPressed) {
        shiftPressed = true;
        updatePreview();
      }
      return;
    }

    const eventTarget = event.target;
    if (
      eventTarget instanceof HTMLElement &&
      (eventTarget.isContentEditable || eventTarget.matches('input, textarea, select'))
    ) {
      return;
    }

    if (event.key === 'Tab') {
      const targets = getVisibleTargets();
      const target = getLockedTarget();
      const { overlapCount } = getHoveredInfo(targets, target);
      if (overlapCount > 1) {
        event.preventDefault();
        event.stopPropagation();
        cycleIndex = (cycleIndex + 1) % overlapCount;
        updatePreview();
      }
      return;
    }

    if (!event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 's') {
      const s = buildActiveState();
      const canSwap =
        s.target !== null &&
        (s.queuedCutters.length === 1 ||
          (s.queuedCutters.length === 0 && s.hovered !== null && s.hovered.entityId !== s.target.entityId));
      if (canSwap) {
        event.preventDefault();
        event.stopPropagation();
        performSwap();
      }
      return;
    }

    if (event.key === 'Backspace' || event.key === 'Delete') {
      if (queuedCutterIds.length > 0) {
        event.preventDefault();
        queuedCutterIds = queuedCutterIds.slice(0, -1);
        updatePreview();
      } else if (lockedTargetId !== null) {
        event.preventDefault();
        lockedTargetId = null;
        lastHitSignature = '';
        cycleIndex = 0;
        updatePreview();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (queuedCutterIds.length > 0) {
        commitQueued();
      } else if (lockedTargetId === null) {
        context.enter(iD.modeBrowse(context));
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      if (queuedCutterIds.length > 0) {
        queuedCutterIds = [];
        updatePreview();
      } else if (lockedTargetId !== null) {
        lockedTargetId = null;
        lastHitSignature = '';
        cycleIndex = 0;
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
    } else if (event.key === 'Shift' && shiftPressed) {
      shiftPressed = false;
      updatePreview();
    }
  }

  function onWindowBlur(): void {
    if (altPressed || shiftPressed) {
      altPressed = false;
      shiftPressed = false;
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
    id: SUBTRACT_TOOL_ID,
    button: SUBTRACT_TOOL_ID,

    enter() {
      altPressed = false;
      shiftPressed = false;
      downPoint = null;
      activePointerId = null;
      lastMouseLonLat = null;
      lastHitSignature = '';
      cycleIndex = 0;
      lockedTargetId = null;
      queuedCutterIds = [];
      invalidateCache();

      // Pre-selection support: 1 area -> lock target; 2+ areas -> largest is target, rest are cutters
      if (lastNonSubtractSelectedIDs.length > 0) {
        const graph = context.graph();
        const extracted: SliceTarget[] = [];
        const seen = new Set<EntityId>();
        let hadIncompleteMp = false;

        for (const selId of lastNonSubtractSelectedIDs) {
          if (seen.has(selId)) continue;
          const ent = graph.hasEntity(selId);
          if (!ent) continue;
          const t = extractSliceTarget(ent, graph);
          if (t) {
            seen.add(selId);
            extracted.push(t);
          } else if (ent.type === 'relation' && ent.isMultipolygon()) {
            hadIncompleteMp = true;
          }
        }

        if (extracted.length === 1) {
          lockedTargetId = extracted[0]!.entityId;
        } else if (extracted.length >= 2) {
          // Largest area defaults to Target; remaining overlapping areas become queued Cutters
          extracted.sort((a, b) => b.netArea - a.netArea);
          const primary = extracted[0]!;
          lockedTargetId = primary.entityId;
          if (extracted.length === 2) {
            queuedCutterIds = [extracted[1]!.entityId];
          } else {
            queuedCutterIds = extracted
              .slice(1)
              .filter((c) => bboxesOverlap(primary.bbox, c.bbox, SNAP_EPS * 2))
              .map((c) => c.entityId);
          }
        } else if (hadIncompleteMp) {
          context
            .ui()
            .flash.iconName('#iD-icon-no')
            .label(t('common.notLoaded'))();
        }
      }

      context.containerNode()?.classList.add(`mode-${SUBTRACT_TOOL_ID}`);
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

      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onWindowBlur);

      context.map().on(`move.${SUBTRACT_TOOL_ID}`, onMapMove);
      context.map().on(`drawn.${SUBTRACT_TOOL_ID}`, onMapDrawn);
      context.history().on(`change.${SUBTRACT_TOOL_ID}`, onGraphOrFeaturesChange);
      context.features().on(`change.${SUBTRACT_TOOL_ID}`, onGraphOrFeaturesChange);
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

      context.map().on(`move.${SUBTRACT_TOOL_ID}`, null);
      context.map().on(`drawn.${SUBTRACT_TOOL_ID}`, null);
      context.history().on(`change.${SUBTRACT_TOOL_ID}`, null);
      context.features().on(`change.${SUBTRACT_TOOL_ID}`, null);

      context.containerNode()?.classList.remove(`mode-${SUBTRACT_TOOL_ID}`);
      context.map().minzoom(0);
      window.setTimeout(() => {
        context.map().dblclickZoomEnable(true);
      }, 300);

      overlay.destroy();
      invalidateCache();
      lockedTargetId = null;
      queuedCutterIds = [];
      lastMouseLonLat = null;
    },
  };

  return mode;
}
