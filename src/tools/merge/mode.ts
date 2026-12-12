import type { ToolContext } from '../../core/registry';
import { mergeAreas, type MergeResult } from '../../geometry/merge-area';
import type { Vec2 } from '../../geometry/vec';
import type { EntityId, IdGraph, IdMode } from '../../types/id';
import { extentContainsExtent, padExtentTuple } from '../fill/input';
import {
  extractSliceTarget,
  extractVisibleSliceTargets,
  findTargetsAtPoint,
  type SliceTarget,
} from '../slice/input';
import { createMergeActions } from './action';
import { MergeOverlay } from './overlay';

export const MERGE_TOOL_ID = 'osm-tools-merge';

const CLICK_DRAG_TOLERANCE_PX = 6;
const EXTENT_PAD_RATIO = 0.5;

export function createMergeMode(toolCtx: ToolContext): IdMode {
  const { iD, context } = toolCtx;

  // Track the most recent selection from non-Merge modes so pre-selecting 1, 2, or 3+
  // areas before pressing `7` jumps straight into primary-locked or live preview state.
  let lastNonMergeSelectedIDs: EntityId[] = [];
  context.on(`enter.${MERGE_TOOL_ID}-track`, () => {
    const m = context.mode();
    if (m && m.id !== MERGE_TOOL_ID) {
      try {
        lastNonMergeSelectedIDs = context.selectedIDs() ?? [];
      } catch {
        lastNonMergeSelectedIDs = [];
      }
    }
  });

  let shiftPressed = false;

  let lockedPrimaryId: EntityId | null = null;
  let queuedOtherIds: EntityId[] = [];

  let lastMouseLonLat: Vec2 | null = null;
  let lastHitSignature = '';
  let cycleIndex = 0;

  // Cached visible area targets
  let cachedTargets: SliceTarget[] | null = null;
  let cachedGraph: IdGraph | null = null;
  let cachedExtent: [Vec2, Vec2] | null = null;

  // Memoized mergeAreas result so moving cursor inside the same polygon is O(1)
  let cachedMergeKey = '';
  let cachedMergeGraph: IdGraph | null = null;
  let cachedMergeResult: MergeResult | null = null;

  let downPoint: Vec2 | null = null;
  let activePointerId: number | null = null;
  let rafPending = false;

  function invalidateCache(): void {
    cachedTargets = null;
    cachedGraph = null;
    cachedExtent = null;
    cachedMergeKey = '';
    cachedMergeGraph = null;
    cachedMergeResult = null;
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

  function getLockedPrimary(): SliceTarget | null {
    if (!lockedPrimaryId) return null;
    const t = resolveEntityTarget(lockedPrimaryId);
    if (!t) {
      lockedPrimaryId = null;
      queuedOtherIds = [];
      return null;
    }
    return t;
  }

  function getQueuedOthers(primary: SliceTarget | null): SliceTarget[] {
    if (!primary || queuedOtherIds.length === 0) return [];
    const out: SliceTarget[] = [];
    const validIds: EntityId[] = [];
    const seen = new Set<EntityId>([primary.entityId]);

    for (let i = 0; i < queuedOtherIds.length; i++) {
      const oid = queuedOtherIds[i]!;
      if (seen.has(oid)) continue;
      const t = resolveEntityTarget(oid);
      if (t) {
        seen.add(oid);
        validIds.push(oid);
        out.push(t);
      }
    }
    queuedOtherIds = validIds;
    return out;
  }

  function getHoveredInfo(
    targets: readonly SliceTarget[],
    lockedPrimary: SliceTarget | null,
  ): { hovered: SliceTarget | null; overlapCount: number; overlapIndex: number } {
    if (!lastMouseLonLat) {
      return { hovered: null, overlapCount: 0, overlapIndex: 0 };
    }

    let hits = findTargetsAtPoint(targets, lastMouseLonLat);
    if (lockedPrimary) {
      hits = hits.filter((h) => h.entityId !== lockedPrimary.entityId);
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

  function evaluateMerge(
    primary: SliceTarget,
    others: readonly SliceTarget[],
  ): MergeResult | null {
    if (others.length === 0) return null;
    const graph = context.graph();
    const key = `${primary.entityId}|${others.map((o) => o.entityId).join(',')}`;
    if (cachedMergeGraph === graph && cachedMergeKey === key) {
      return cachedMergeResult;
    }
    const res = mergeAreas(primary, others);
    cachedMergeGraph = graph;
    cachedMergeKey = key;
    cachedMergeResult = res;
    return res;
  }

  const overlay = new MergeOverlay(context, {
    onUnlockPrimary() {
      lockedPrimaryId = null;
      queuedOtherIds = [];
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
    const primary = getLockedPrimary();
    const { hovered, overlapCount, overlapIndex } = getHoveredInfo(targets, primary);
    const queuedOthers = getQueuedOthers(primary);

    let previewOthers: SliceTarget[] = [];
    if (primary) {
      if (queuedOthers.length === 0) {
        if (hovered && hovered.entityId !== primary.entityId) {
          previewOthers = [hovered];
        }
      } else {
        previewOthers = [...queuedOthers];
        if (
          shiftPressed &&
          hovered &&
          hovered.entityId !== primary.entityId &&
          !queuedOthers.some((o) => o.entityId === hovered.entityId)
        ) {
          previewOthers.push(hovered);
        }
      }
    }

    const previewResult = primary ? evaluateMerge(primary, previewOthers) : null;

    return {
      primary,
      hovered,
      overlapCount,
      overlapIndex,
      queuedOthers,
      previewOthers,
      previewResult,
    };
  }

  function updatePreview(): void {
    if (!context.editable()) {
      overlay.render({
        primary: null,
        hovered: null,
        overlapCount: 0,
        overlapIndex: 0,
        queuedOthers: [],
        previewOthers: [],
        previewResult: null,
      });
      return;
    }

    const s = buildActiveState();
    overlay.render({
      primary: s.primary,
      hovered: s.hovered,
      overlapCount: s.overlapCount,
      overlapIndex: s.overlapIndex,
      queuedOthers: s.queuedOthers,
      previewOthers: s.previewOthers,
      previewResult: s.previewResult,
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
    if (!s.primary) return;

    let other: SliceTarget | null = null;
    if (s.queuedOthers.length === 1) {
      other = s.queuedOthers[0]!;
    } else if (s.queuedOthers.length === 0 && s.hovered && s.hovered.entityId !== s.primary.entityId) {
      other = s.hovered;
    }
    if (!other) return;

    const prevPrimaryId = s.primary.entityId;
    lockedPrimaryId = other.entityId;
    queuedOtherIds = [prevPrimaryId];
    lastHitSignature = '';
    cycleIndex = 0;
    updatePreview();
  }

  function commitMerge(primary: SliceTarget, others: readonly SliceTarget[]): void {
    if (!context.editable() || others.length === 0) return;

    const mergeRes = evaluateMerge(primary, others);
    if (!mergeRes || mergeRes.status !== 'ok') {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label('Selected areas must share a border or overlap to merge')();
      return;
    }

    const graph = context.graph();
    const actionResult = createMergeActions(iD, graph, primary, others, mergeRes);

    if (actionResult.actions.length === 0 || actionResult.resultEntityIds.length === 0) {
      return;
    }

    const totalCount = 1 + others.length;
    const annotation = totalCount > 2 ? `Merge ${totalCount} areas` : 'Merge areas';

    context.perform(...actionResult.actions, annotation);
    lockedPrimaryId = null;
    queuedOtherIds = [];

    context.enter(iD.modeSelect(context, actionResult.resultEntityIds));
  }

  function commitQueued(): void {
    const s = buildActiveState();
    if (!s.primary || s.queuedOthers.length === 0) return;
    commitMerge(s.primary, s.queuedOthers);
  }

  function getEventLonLat(event: PointerEvent): Vec2 | null {
    const surfaceNode = context.surface().node();
    if (!surfaceNode) return null;
    const rect = surfaceNode.getBoundingClientRect();
    const px: Vec2 = [event.clientX - rect.left, event.clientY - rect.top];
    return context.projection.invert(px);
  }

  function onPointerMove(event: PointerEvent): void {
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

    shiftPressed = event.shiftKey;
    const lonLat = getEventLonLat(event);
    if (!lonLat) return;
    lastMouseLonLat = lonLat;

    const s = buildActiveState();

    // Step 1: Pick primary area (keeps ID & tags)
    if (!s.primary) {
      if (!s.hovered) {
        context
          .ui()
          .flash.iconName('#iD-icon-no')
          .label('Click an area or multipolygon to merge')();
        return;
      }
      lockedPrimaryId = s.hovered.entityId;
      queuedOtherIds = [];
      lastHitSignature = '';
      cycleIndex = 0;
      updatePreview();
      return;
    }

    // Step 2: Shift+Click toggles areas in the multi-merge queue (supports chaining A-B-C!)
    if (event.shiftKey) {
      if (!s.hovered || s.hovered.entityId === s.primary.entityId) return;
      const existingIdx = queuedOtherIds.indexOf(s.hovered.entityId);
      if (existingIdx !== -1) {
        queuedOtherIds = queuedOtherIds.filter((id) => id !== s.hovered!.entityId);
      } else {
        const candidateOthers = [...s.queuedOthers, s.hovered];
        const check = mergeAreas(s.primary, candidateOthers);
        if (check.status !== 'ok') {
          context
            .ui()
            .flash.iconName('#iD-icon-no')
            .label('That area does not touch or overlap the selection')();
          return;
        }
        queuedOtherIds = [...queuedOtherIds, s.hovered.entityId];
      }
      updatePreview();
      return;
    }

    // Normal click in Step 2:
    if (s.queuedOthers.length > 0) {
      if (!s.hovered || s.queuedOthers.some((o) => o.entityId === s.hovered!.entityId)) {
        commitMerge(s.primary, s.queuedOthers);
      } else {
        commitMerge(s.primary, [...s.queuedOthers, s.hovered]);
      }
      return;
    }

    if (!s.hovered) {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label('Click an adjacent or overlapping area to merge')();
      return;
    }

    commitMerge(s.primary, [s.hovered]);
  }

  function onPointerLeave(): void {
    lastMouseLonLat = null;
    updatePreview();
  }

  function onKeyDown(event: KeyboardEvent): void {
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
      const primary = getLockedPrimary();
      const { overlapCount } = getHoveredInfo(targets, primary);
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
        s.primary !== null &&
        (s.queuedOthers.length === 1 ||
          (s.queuedOthers.length === 0 &&
            s.hovered !== null &&
            s.hovered.entityId !== s.primary.entityId));
      if (canSwap) {
        event.preventDefault();
        event.stopPropagation();
        performSwap();
      }
      return;
    }

    if (event.key === 'Backspace' || event.key === 'Delete') {
      if (queuedOtherIds.length > 0) {
        event.preventDefault();
        queuedOtherIds = queuedOtherIds.slice(0, -1);
        updatePreview();
      } else if (lockedPrimaryId !== null) {
        event.preventDefault();
        lockedPrimaryId = null;
        lastHitSignature = '';
        cycleIndex = 0;
        updatePreview();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (queuedOtherIds.length > 0) {
        commitQueued();
      } else if (lockedPrimaryId === null) {
        context.enter(iD.modeBrowse(context));
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      if (queuedOtherIds.length > 0) {
        queuedOtherIds = [];
        updatePreview();
      } else if (lockedPrimaryId !== null) {
        lockedPrimaryId = null;
        lastHitSignature = '';
        cycleIndex = 0;
        updatePreview();
      } else {
        context.enter(iD.modeBrowse(context));
      }
    }
  }

  function onKeyUp(event: KeyboardEvent): void {
    if (event.key === 'Shift' && shiftPressed) {
      shiftPressed = false;
      updatePreview();
    }
  }

  function onWindowBlur(): void {
    if (shiftPressed) {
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
    id: MERGE_TOOL_ID,
    button: MERGE_TOOL_ID,

    enter() {
      shiftPressed = false;
      downPoint = null;
      activePointerId = null;
      lastMouseLonLat = null;
      lastHitSignature = '';
      cycleIndex = 0;
      lockedPrimaryId = null;
      queuedOtherIds = [];
      invalidateCache();

      // Pre-selection support: 1 area -> lock primary; 2+ areas -> largest is primary, rest queued
      if (lastNonMergeSelectedIDs.length > 0) {
        const graph = context.graph();
        const extracted: SliceTarget[] = [];
        const seen = new Set<EntityId>();
        let hadIncompleteMp = false;

        for (const selId of lastNonMergeSelectedIDs) {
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
          lockedPrimaryId = extracted[0]!.entityId;
        } else if (extracted.length >= 2) {
          extracted.sort((a, b) => b.netArea - a.netArea);
          lockedPrimaryId = extracted[0]!.entityId;
          queuedOtherIds = extracted.slice(1).map((t) => t.entityId);
        } else if (hadIncompleteMp) {
          context
            .ui()
            .flash.iconName('#iD-icon-no')
            .label('Selected multipolygon is not fully loaded')();
        }
      }

      context.containerNode()?.classList.add(`mode-${MERGE_TOOL_ID}`);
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

      context.map().on(`move.${MERGE_TOOL_ID}`, onMapMove);
      context.map().on(`drawn.${MERGE_TOOL_ID}`, onMapDrawn);
      context.history().on(`change.${MERGE_TOOL_ID}`, onGraphOrFeaturesChange);
      context.features().on(`change.${MERGE_TOOL_ID}`, onGraphOrFeaturesChange);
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

      context.map().on(`move.${MERGE_TOOL_ID}`, null);
      context.map().on(`drawn.${MERGE_TOOL_ID}`, null);
      context.history().on(`change.${MERGE_TOOL_ID}`, null);
      context.features().on(`change.${MERGE_TOOL_ID}`, null);

      context.containerNode()?.classList.remove(`mode-${MERGE_TOOL_ID}`);
      context.map().minzoom(0);
      window.setTimeout(() => {
        context.map().dblclickZoomEnable(true);
      }, 300);

      overlay.destroy();
      invalidateCache();
      lockedPrimaryId = null;
      queuedOtherIds = [];
      lastMouseLonLat = null;
    },
  };

  return mode;
}
