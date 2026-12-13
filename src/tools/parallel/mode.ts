import type { ToolContext } from '../../core/registry';
import {
  computeRulerGuide,
  formatMeters,
  offsetWay,
  projectPointOntoPolyline,
  snapDistanceMeters,
  type JoinStyle,
  type OffsetWayResult,
  type RulerGuide,
} from '../../geometry/parallel-way';
import type { Vec2 } from '../../geometry/vec';
import type { EntityId, IdGraph, IdMode, WayId } from '../../types/id';
import { extentContainsExtent, padExtentTuple } from '../fill/input';
import { createParallelActions } from './action';
import {
  chainParallelWays,
  extractParallelWay,
  extractVisibleParallelWays,
  findWaysAtScreenPoint,
  type ParallelChain,
  type ParallelWayCandidate,
} from './input';
import { ParallelOverlay } from './overlay';

export const PARALLEL_TOOL_ID = 'osm-tools-parallel';

const PREF_COPY_TAGS_KEY = 'osm-tools:parallel:copyTags';
const PREF_JOIN_STYLE_KEY = 'osm-tools:parallel:joinStyle';
const CLICK_DRAG_TOLERANCE_PX = 6;
const HIT_RADIUS_PX = 10;
const MIN_COMMIT_METERS = 0.05;
const EXTENT_PAD_RATIO = 0.5;

function loadCopyTagsPreference(): boolean {
  try {
    return window.localStorage.getItem(PREF_COPY_TAGS_KEY) === 'true';
  } catch {
    return false;
  }
}

function saveCopyTagsPreference(val: boolean): void {
  try {
    window.localStorage.setItem(PREF_COPY_TAGS_KEY, String(val));
  } catch {
    // Ignore storage errors (e.g. private browsing)
  }
}

function loadJoinStylePreference(): JoinStyle {
  try {
    return window.localStorage.getItem(PREF_JOIN_STYLE_KEY) === 'round' ? 'round' : 'miter';
  } catch {
    return 'miter';
  }
}

function saveJoinStylePreference(val: JoinStyle): void {
  try {
    window.localStorage.setItem(PREF_JOIN_STYLE_KEY, val);
  } catch {
    // Ignore storage errors
  }
}

function chainMidpointMercator(chain: ParallelChain): Vec2 {
  const pts = chain.mercatorCoords;
  if (pts.length === 0) return [0, 0];
  if (pts.length === 1) return pts[0]!;
  const segCount = chain.isClosed ? pts.length : pts.length - 1;
  let totalLen = 0;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    totalLen += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const half = totalLen * 0.5;
  let acc = 0;
  for (let i = 0; i < segCount; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (acc + len >= half && len > 1e-6) {
      const t = (half - acc) / len;
      return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
    acc += len;
  }
  return pts[Math.floor(pts.length / 2)]!;
}

interface PendingDrag {
  wayIds: WayId[];
  startClient: Vec2;
  pointerId: number;
  active: boolean;
  startedFromLocked: boolean;
}

export function createParallelMode(toolCtx: ToolContext): IdMode {
  const { iD, context } = toolCtx;

  // Track the most recent selection from non-Parallel modes so pre-selecting a way
  // (or connected chain of ways) before pressing `8` locks onto it immediately.
  let lastNonParallelSelectedIDs: EntityId[] = [];
  context.on(`enter.${PARALLEL_TOOL_ID}-track`, () => {
    const m = context.mode();
    if (m && m.id !== PARALLEL_TOOL_ID) {
      try {
        lastNonParallelSelectedIDs = context.selectedIDs() ?? [];
      } catch {
        lastNonParallelSelectedIDs = [];
      }
    }
  });

  let copyTagsDefault = loadCopyTagsPreference();
  let joinStyle: JoinStyle = loadJoinStylePreference();
  let altPressed = false;
  let shiftPressed = false;

  let lockedWayIds: WayId[] = [];
  let typedDistanceMeters: number | null = null;
  let preferredSideSign: 1 | -1 = 1;
  let lastCursorSideSign: 1 | -1 | null = null;

  let rawMousePx: Vec2 | null = null;
  let lastHitSignature = '';
  let cycleIndex = 0;

  // Cached visible ways
  let cachedWays: ParallelWayCandidate[] | null = null;
  let cachedGraph: IdGraph | null = null;
  let cachedExtent: [Vec2, Vec2] | null = null;

  // Direct drag state (when pressing down directly on a way)
  let pendingDrag: PendingDrag | null = null;

  // Click-to-place / Shift+click tracking (when pressing down on empty space while locked)
  let clickDownPoint: Vec2 | null = null;
  let clickPointerId: number | null = null;

  let rafPending = false;

  function effectiveCopyTags(): boolean {
    return altPressed ? !copyTagsDefault : copyTagsDefault;
  }

  function invalidateCache(): void {
    cachedWays = null;
    cachedGraph = null;
    cachedExtent = null;
  }

  function getVisibleWays(): ParallelWayCandidate[] {
    const graph = context.graph();
    const mapExtent = context.map().extent();

    if (
      cachedWays &&
      cachedGraph === graph &&
      cachedExtent &&
      extentContainsExtent(cachedExtent, mapExtent)
    ) {
      return cachedWays;
    }

    const paddedTuple = padExtentTuple(mapExtent, EXTENT_PAD_RATIO);
    const queryExtent = iD.geoExtent(paddedTuple[0], paddedTuple[1]);
    const rawEntities = context.history().intersects(queryExtent);
    const visibleEntities = context.features().filter(rawEntities, graph);
    const features = context.features();

    cachedWays = extractVisibleParallelWays(visibleEntities, graph, (ent, g, geom) =>
      features.isHidden(ent, g, geom),
    );
    cachedGraph = graph;
    cachedExtent = paddedTuple;
    return cachedWays;
  }

  function resolveChainFromIds(wayIds: readonly WayId[]): ParallelChain | null {
    if (wayIds.length === 0) return null;
    const graph = context.graph();
    const candidates: ParallelWayCandidate[] = [];
    for (let i = 0; i < wayIds.length; i++) {
      const ent = graph.hasEntity(wayIds[i]!);
      if (!ent || ent.type !== 'way') return null;
      const cand = extractParallelWay(ent, graph);
      if (!cand) return null;
      candidates.push(cand);
    }
    return chainParallelWays(candidates);
  }

  function getLockedChain(): ParallelChain | null {
    if (lockedWayIds.length === 0) return null;
    const chain = resolveChainFromIds(lockedWayIds);
    if (!chain) {
      lockedWayIds = [];
      typedDistanceMeters = null;
      return null;
    }
    return chain;
  }

  function getHoveredWayAt(
    screenPx: Vec2 | null,
    candidates: readonly ParallelWayCandidate[],
    excludeIds?: ReadonlySet<WayId>,
  ): { hovered: ParallelWayCandidate | null; overlapCount: number; overlapIndex: number } {
    if (!screenPx) {
      return { hovered: null, overlapCount: 0, overlapIndex: 0 };
    }

    let hits = findWaysAtScreenPoint(candidates, screenPx, context.projection, HIT_RADIUS_PX);
    if (excludeIds && excludeIds.size > 0) {
      hits = hits.filter((h) => !excludeIds.has(h.way.wayId));
    }

    const sig = hits.map((h) => h.way.wayId).join(',');
    if (sig !== lastHitSignature) {
      lastHitSignature = sig;
      cycleIndex = 0;
    }

    if (hits.length === 0) {
      return { hovered: null, overlapCount: 0, overlapIndex: 0 };
    }

    const idx = cycleIndex % hits.length;
    return {
      hovered: hits[idx]!.way,
      overlapCount: hits.length,
      overlapIndex: idx,
    };
  }

  function isScreenPointOnChain(screenPx: Vec2, chain: ParallelChain): boolean {
    const graph = context.graph();
    const cands: ParallelWayCandidate[] = [];
    for (const wid of chain.wayIds) {
      const ent = graph.hasEntity(wid);
      if (ent && ent.type === 'way') {
        const c = extractParallelWay(ent, graph);
        if (c) cands.push(c);
      }
    }
    return findWaysAtScreenPoint(cands, screenPx, context.projection, HIT_RADIUS_PX).length > 0;
  }

  function computeOffsetForChain(
    chain: ParallelChain,
    screenPx: Vec2 | null,
    useTypedDistance: boolean,
  ): { offsetResult: OffsetWayResult | null; rulerGuide: RulerGuide | null; snapped: boolean } {
    const cursorLonLat = screenPx ? context.projection.invert(screenPx) : null;
    const proj = cursorLonLat
      ? projectPointOntoPolyline(cursorLonLat, chain.mercatorCoords, chain.isClosed, chain.latScale)
      : null;

    let signedMeters = 0;
    let snapped = false;

    if (useTypedDistance && typedDistanceMeters !== null) {
      // Moving the cursor across the way picks the side; only a crossing does, so F (flip) sticks
      if (proj && proj.distanceMeters > 0.25 && !overlay.isDistanceInputFocused()) {
        const cursorSide = proj.signedDistanceMeters >= 0 ? 1 : -1;
        if (cursorSide !== lastCursorSideSign) {
          lastCursorSideSign = cursorSide;
          preferredSideSign = cursorSide;
        }
      }
      signedMeters = preferredSideSign * typedDistanceMeters;
    } else if (proj) {
      if (proj.distanceMeters >= MIN_COMMIT_METERS) {
        if (shiftPressed) {
          signedMeters = snapDistanceMeters(proj.signedDistanceMeters);
          snapped = true;
        } else {
          signedMeters = proj.signedDistanceMeters;
        }
        preferredSideSign = signedMeters >= 0 ? 1 : -1;
        lastCursorSideSign = preferredSideSign;
      } else {
        signedMeters = 0;
      }
    } else {
      return { offsetResult: null, rulerGuide: null, snapped: false };
    }

    const offsetResult = offsetWay(chain.coords, {
      distanceMeters: signedMeters,
      isClosed: chain.isClosed,
      joinStyle,
    });

    const anchorMerc = proj ? proj.anchorMercator : chainMidpointMercator(chain);
    const rulerGuide = computeRulerGuide(anchorMerc, offsetResult);

    return { offsetResult, rulerGuide, snapped };
  }

  function buildActiveState() {
    const candidates = getVisibleWays();
    const isDragging = pendingDrag !== null && pendingDrag.active;
    const activeChain = isDragging
      ? resolveChainFromIds(pendingDrag!.wayIds)
      : getLockedChain();
    const isLocked = !isDragging && activeChain !== null;

    let hoveredWay: ParallelWayCandidate | null = null;
    let overlapCount = 0;
    let overlapIndex = 0;

    if (!isDragging && !isLocked) {
      const h = getHoveredWayAt(rawMousePx, candidates);
      hoveredWay = h.hovered;
      overlapCount = h.overlapCount;
      overlapIndex = h.overlapIndex;
    } else if (isLocked && shiftPressed && activeChain && !activeChain.isClosed) {
      const exclude = new Set(activeChain.wayIds);
      const h = getHoveredWayAt(rawMousePx, candidates, exclude);
      if (h.hovered && !h.hovered.isClosed) {
        const cFirst = h.hovered.nodes[0]!.id;
        const cLast = h.hovered.nodes[h.hovered.nodes.length - 1]!.id;
        if (
          cFirst === activeChain.headNodeId ||
          cLast === activeChain.headNodeId ||
          cFirst === activeChain.tailNodeId ||
          cLast === activeChain.tailNodeId
        ) {
          hoveredWay = h.hovered;
        }
      }
    }

    let offsetResult: OffsetWayResult | null = null;
    let rulerGuide: RulerGuide | null = null;
    let snapped = false;

    if (activeChain) {
      const evaluated = computeOffsetForChain(activeChain, rawMousePx, !isDragging);
      offsetResult = evaluated.offsetResult;
      rulerGuide = evaluated.rulerGuide;
      snapped = evaluated.snapped;
    }

    return {
      hoveredWay,
      overlapCount,
      overlapIndex,
      activeChain,
      isDragging,
      isLocked,
      offsetResult,
      rulerGuide,
      snapped,
    };
  }

  const overlay = new ParallelOverlay(context, {
    onUnlock() {
      lockedWayIds = [];
      typedDistanceMeters = null;
      lastHitSignature = '';
      cycleIndex = 0;
      updatePreview();
    },
    onDistanceInput(raw: string) {
      const trimmed = raw.trim().replace(',', '.');
      if (trimmed === '') {
        typedDistanceMeters = null;
        updatePreview();
        return;
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) return;
      if (parsed < 0) {
        preferredSideSign = -1;
      }
      typedDistanceMeters = Math.abs(parsed);
      updatePreview();
    },
    onClearTypedDistance() {
      typedDistanceMeters = null;
      updatePreview();
    },
    onFlipSide() {
      performFlipSide();
    },
    onToggleCopyTagsDefault() {
      copyTagsDefault = !copyTagsDefault;
      saveCopyTagsPreference(copyTagsDefault);
      updatePreview();
    },
    onToggleJoinStyle() {
      joinStyle = joinStyle === 'miter' ? 'round' : 'miter';
      saveJoinStylePreference(joinStyle);
      updatePreview();
    },
    onApply() {
      commitLocked();
    },
  });

  function updatePreview(): void {
    if (!context.editable()) {
      overlay.render({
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
        effectiveCopyTags: effectiveCopyTags(),
        defaultCopyTags: copyTagsDefault,
        joinStyle,
      });
      return;
    }

    const s = buildActiveState();
    overlay.render({
      hoveredWay: s.hoveredWay,
      overlapCount: s.overlapCount,
      overlapIndex: s.overlapIndex,
      activeChain: s.activeChain,
      isDragging: s.isDragging,
      isLocked: s.isLocked,
      offsetResult: s.offsetResult,
      rulerGuide: s.rulerGuide,
      snapped: s.snapped,
      hasTypedDistance: typedDistanceMeters !== null,
      effectiveCopyTags: effectiveCopyTags(),
      defaultCopyTags: copyTagsDefault,
      joinStyle,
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

  function performFlipSide(): void {
    const chain = getLockedChain();
    if (!chain) return;

    if (typedDistanceMeters === null) {
      const evaluated = computeOffsetForChain(chain, rawMousePx, false);
      if (
        evaluated.offsetResult &&
        Math.abs(evaluated.offsetResult.distanceMeters) >= MIN_COMMIT_METERS
      ) {
        typedDistanceMeters = Math.abs(evaluated.offsetResult.distanceMeters);
        preferredSideSign = evaluated.offsetResult.distanceMeters >= 0 ? -1 : 1;
      } else {
        preferredSideSign = preferredSideSign === 1 ? -1 : 1;
      }
    } else {
      preferredSideSign = preferredSideSign === 1 ? -1 : 1;
    }
    updatePreview();
  }

  function commitParallel(chain: ParallelChain, offsetResult: OffsetWayResult): boolean {
    if (!context.editable()) return false;

    if (offsetResult.status === 'collapsed') {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label('Offset too large — closed way collapses')();
      return false;
    }

    if (offsetResult.status !== 'ok' || Math.abs(offsetResult.distanceMeters) < MIN_COMMIT_METERS) {
      return false;
    }

    const actionResult = createParallelActions(iD, chain, offsetResult, {
      copyTags: effectiveCopyTags(),
    });
    if (actionResult.actions.length === 0 || !actionResult.createdWayId) {
      return false;
    }

    const annotation = `Create parallel way (${formatMeters(offsetResult.distanceMeters)})`;
    context.perform(...actionResult.actions, annotation);

    lockedWayIds = [];
    typedDistanceMeters = null;
    pendingDrag = null;
    context.containerNode()?.classList.remove('is-parallel-dragging');

    const selectMode = iD.modeSelect(context, [actionResult.createdWayId]);
    if (!actionResult.hasTags) {
      selectMode.newFeature(true);
    }
    context.enter(selectMode);
    return true;
  }

  function commitLocked(): void {
    const s = buildActiveState();
    if (!s.activeChain || !s.offsetResult) {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label('Move cursor or enter an offset distance in meters')();
      return;
    }
    commitParallel(s.activeChain, s.offsetResult);
  }

  function getEventScreenPx(event: MouseEvent | PointerEvent): Vec2 | null {
    const surfaceNode = context.surface().node();
    if (!surfaceNode) return null;
    const rect = surfaceNode.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }

  /**
   * Determines whether a primary mouse/pointer press at `screenPx` starts on a hittable
   * way (idle) or on the locked chain (when Shift is not held), so we should intercept
   * the drag instead of letting iD pan the map.
   */
  function resolveDragTargetAt(
    screenPx: Vec2,
    isShift: boolean,
  ): { wayIds: WayId[]; startedFromLocked: boolean } | null {
    if (!context.editable()) return null;

    const lockedChain = getLockedChain();
    if (lockedChain) {
      if (isShift) return null;
      if (isScreenPointOnChain(screenPx, lockedChain)) {
        return { wayIds: [...lockedChain.wayIds], startedFromLocked: true };
      }
      return null;
    }

    const candidates = getVisibleWays();
    const { hovered } = getHoveredWayAt(screenPx, candidates);
    if (hovered) {
      return { wayIds: [hovered.wayId], startedFromLocked: false };
    }
    return null;
  }

  function onSurfaceMouseDownCapture(event: MouseEvent): void {
    if (event.button !== 0 || !context.editable()) return;
    const screenPx = getEventScreenPx(event);
    if (!screenPx) return;

    // Prevent d3-zoom from panning the map when starting a direct drag off a way
    if (resolveDragTargetAt(screenPx, event.shiftKey)) {
      event.stopPropagation();
      event.preventDefault();
    }
  }

  function onSurfacePointerDownCapture(event: PointerEvent): void {
    if (event.button !== 0 || !context.editable()) return;
    altPressed = event.altKey;
    shiftPressed = event.shiftKey;

    const screenPx = getEventScreenPx(event);
    if (!screenPx) return;
    rawMousePx = screenPx;

    const dragTarget = resolveDragTargetAt(screenPx, event.shiftKey);
    if (dragTarget) {
      event.stopPropagation();
      pendingDrag = {
        wayIds: dragTarget.wayIds,
        startClient: [event.clientX, event.clientY],
        pointerId: event.pointerId,
        active: false,
        startedFromLocked: dragTarget.startedFromLocked,
      };
      clickDownPoint = null;
      clickPointerId = null;
      return;
    }

    // Pressing on empty space (or Shift+clicking while locked): let iD pan if dragged > 6px
    clickDownPoint = [event.clientX, event.clientY];
    clickPointerId = event.pointerId;
  }

  function onWindowPointerMove(event: PointerEvent): void {
    altPressed = event.altKey;
    shiftPressed = event.shiftKey;

    if (pendingDrag && event.pointerId === pendingDrag.pointerId) {
      const dx = event.clientX - pendingDrag.startClient[0];
      const dy = event.clientY - pendingDrag.startClient[1];
      if (!pendingDrag.active && Math.hypot(dx, dy) > CLICK_DRAG_TOLERANCE_PX) {
        pendingDrag.active = true;
        typedDistanceMeters = null;
        context.containerNode()?.classList.add('is-parallel-dragging');
      }
      rawMousePx = getEventScreenPx(event);
      if (pendingDrag.active) {
        schedulePreview();
      }
      return;
    }

    if (clickDownPoint !== null && event.pointerId === clickPointerId) {
      const dx = event.clientX - clickDownPoint[0];
      const dy = event.clientY - clickDownPoint[1];
      if (Math.hypot(dx, dy) > CLICK_DRAG_TOLERANCE_PX) {
        // User is panning the map — cancel pending click
        clickDownPoint = null;
        clickPointerId = null;
      }
    }

    if (event.buttons !== 0 || context.map().isTransformed()) {
      return;
    }

    const screenPx = getEventScreenPx(event);
    const surfaceNode = context.surface().node();
    if (!screenPx || !surfaceNode) return;
    // The HUD floats over the map: moving to its buttons must not change the previewed offset
    if (!(event.target instanceof Node) || !surfaceNode.contains(event.target)) return;
    const rect = surfaceNode.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    ) {
      return;
    }

    rawMousePx = screenPx;
    schedulePreview();
  }

  function cancelActiveDrag(): void {
    pendingDrag = null;
    context.containerNode()?.classList.remove('is-parallel-dragging');
    updatePreview();
  }

  function onWindowPointerUp(event: PointerEvent): void {
    if (event.button !== 0) return;

    // 1. Finish direct drag (or quick-click on a way)
    if (pendingDrag && event.pointerId === pendingDrag.pointerId) {
      const drag = pendingDrag;
      pendingDrag = null;
      context.containerNode()?.classList.remove('is-parallel-dragging');

      altPressed = event.altKey;
      shiftPressed = event.shiftKey;
      const screenPx = getEventScreenPx(event);
      if (screenPx) rawMousePx = screenPx;

      if (drag.active) {
        const chain = resolveChainFromIds(drag.wayIds);
        if (chain) {
          const { offsetResult } = computeOffsetForChain(chain, rawMousePx, false);
          if (offsetResult && offsetResult.status === 'ok') {
            if (commitParallel(chain, offsetResult)) return;
          } else if (offsetResult && offsetResult.status === 'collapsed') {
            context
              .ui()
              .flash.iconName('#iD-icon-no')
              .label('Offset too large — closed way collapses')();
            lockedWayIds = [...drag.wayIds];
          }
        }
        updatePreview();
        return;
      }

      // Quick click on a way (< 6px): lock it into Click & Place / Numeric Entry mode!
      if (!drag.startedFromLocked) {
        lockedWayIds = [...drag.wayIds];
        typedDistanceMeters = null;
        lastHitSignature = '';
        cycleIndex = 0;
      }
      updatePreview();
      return;
    }

    // 2. Finish click on empty space (or Shift+click to extend/shrink chain) while locked
    if (clickDownPoint === null || event.pointerId !== clickPointerId) return;

    const dx = event.clientX - clickDownPoint[0];
    const dy = event.clientY - clickDownPoint[1];
    clickDownPoint = null;
    clickPointerId = null;

    if (Math.hypot(dx, dy) > CLICK_DRAG_TOLERANCE_PX) return;
    if (!context.editable()) return;

    altPressed = event.altKey;
    shiftPressed = event.shiftKey;
    const screenPx = getEventScreenPx(event);
    if (!screenPx) return;
    rawMousePx = screenPx;

    const lockedChain = getLockedChain();
    if (!lockedChain) return;

    // Shift+Click: add/remove a connected open way to extend the parallel chain
    if (event.shiftKey) {
      const candidates = getVisibleWays();
      // Match the Shift-hover preview, which skips locked ways: near a shared end node the
      // locked way is often the closer hit and would otherwise swallow the extension click.
      const extension = getHoveredWayAt(screenPx, candidates, new Set(lockedWayIds)).hovered;
      if (extension) {
        const nextIds = [...lockedWayIds, extension.wayId];
        if (resolveChainFromIds(nextIds)) {
          lockedWayIds = nextIds;
          updatePreview();
          return;
        }
      }

      const { hovered } = getHoveredWayAt(screenPx, candidates);
      if (!hovered) return;

      if (lockedWayIds.includes(hovered.wayId)) {
        if (lockedWayIds.length > 1) {
          const nextIds = lockedWayIds.filter((id) => id !== hovered.wayId);
          if (resolveChainFromIds(nextIds)) {
            lockedWayIds = nextIds;
            updatePreview();
          }
        }
        return;
      }

      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label('Shift+click a way connected at either end to extend the chain')();
      return;
    }

    // Normal click in locked mode: commit at the live preview offset!
    const { offsetResult } = computeOffsetForChain(lockedChain, rawMousePx, true);
    if (!offsetResult || offsetResult.status === 'zero') {
      context
        .ui()
        .flash.iconName('#iD-icon-no')
        .label('Move away from the way to choose an offset distance')();
      return;
    }
    commitParallel(lockedChain, offsetResult);
  }

  function onWindowPointerCancel(event: PointerEvent): void {
    if (pendingDrag && event.pointerId === pendingDrag.pointerId) {
      cancelActiveDrag();
    }
    if (clickPointerId === event.pointerId) {
      clickDownPoint = null;
      clickPointerId = null;
    }
  }

  function onSurfacePointerLeave(event: PointerEvent): void {
    // Keep the last map position so the preview (and Apply) survives moving onto the HUD
    if (pendingDrag?.active || overlay.isHudNode(event.relatedTarget)) return;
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
    if (event.key === 'Shift') {
      if (!shiftPressed) {
        shiftPressed = true;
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

    if (event.key === 'Tab') {
      if (!pendingDrag?.active && lockedWayIds.length === 0) {
        const candidates = getVisibleWays();
        const { overlapCount } = getHoveredWayAt(rawMousePx, candidates);
        if (overlapCount > 1) {
          event.preventDefault();
          event.stopPropagation();
          cycleIndex = (cycleIndex + 1) % overlapCount;
          updatePreview();
        }
      }
      return;
    }

    const lower = event.key.toLowerCase();
    const noMod = !event.metaKey && !event.ctrlKey && !event.altKey;

    if (noMod && lower === 't') {
      event.preventDefault();
      event.stopPropagation();
      copyTagsDefault = !copyTagsDefault;
      saveCopyTagsPreference(copyTagsDefault);
      updatePreview();
      return;
    }

    if (noMod && lower === 'r') {
      event.preventDefault();
      event.stopPropagation();
      joinStyle = joinStyle === 'miter' ? 'round' : 'miter';
      saveJoinStylePreference(joinStyle);
      updatePreview();
      return;
    }

    if (noMod && lower === 'f' && lockedWayIds.length > 0 && !pendingDrag?.active) {
      event.preventDefault();
      event.stopPropagation();
      performFlipSide();
      return;
    }

    if (noMod && lower === 'd' && lockedWayIds.length > 0 && !pendingDrag?.active) {
      event.preventDefault();
      event.stopPropagation();
      overlay.focusDistanceInput();
      return;
    }

    if (event.key === 'Backspace' || event.key === 'Delete') {
      if (lockedWayIds.length > 1) {
        event.preventDefault();
        lockedWayIds = lockedWayIds.slice(0, -1);
        updatePreview();
      } else if (lockedWayIds.length === 1) {
        event.preventDefault();
        lockedWayIds = [];
        typedDistanceMeters = null;
        lastHitSignature = '';
        cycleIndex = 0;
        updatePreview();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (lockedWayIds.length > 0 && !pendingDrag?.active) {
        commitLocked();
      } else if (lockedWayIds.length === 0 && !pendingDrag?.active) {
        context.enter(iD.modeBrowse(context));
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      if (pendingDrag) {
        cancelActiveDrag();
      } else if (typedDistanceMeters !== null) {
        typedDistanceMeters = null;
        updatePreview();
      } else if (lockedWayIds.length > 0) {
        lockedWayIds = [];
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
    let changed = false;
    if (altPressed) {
      altPressed = false;
      changed = true;
    }
    if (shiftPressed) {
      shiftPressed = false;
      changed = true;
    }
    if (pendingDrag) {
      cancelActiveDrag();
      return;
    }
    if (changed) updatePreview();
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
    id: PARALLEL_TOOL_ID,
    button: PARALLEL_TOOL_ID,

    enter() {
      altPressed = false;
      shiftPressed = false;
      pendingDrag = null;
      clickDownPoint = null;
      clickPointerId = null;
      rawMousePx = null;
      lastHitSignature = '';
      cycleIndex = 0;
      lockedWayIds = [];
      typedDistanceMeters = null;
      preferredSideSign = 1;
      lastCursorSideSign = null;
      invalidateCache();

      // Pre-selection support: lock onto a pre-selected way (or connected chain of ways)
      if (lastNonParallelSelectedIDs.length > 0) {
        const graph = context.graph();
        const selectedWayCandidates: ParallelWayCandidate[] = [];
        const seen = new Set<WayId>();

        for (const selId of lastNonParallelSelectedIDs) {
          if (seen.has(selId)) continue;
          const ent = graph.hasEntity(selId);
          if (!ent || ent.type !== 'way') continue;
          const cand = extractParallelWay(ent, graph);
          if (cand) {
            seen.add(selId);
            selectedWayCandidates.push(cand);
          }
        }

        if (selectedWayCandidates.length === 1) {
          lockedWayIds = [selectedWayCandidates[0]!.wayId];
        } else if (selectedWayCandidates.length >= 2) {
          const chained = chainParallelWays(selectedWayCandidates);
          if (chained) {
            lockedWayIds = [...chained.wayIds];
          } else {
            lockedWayIds = [selectedWayCandidates[0]!.wayId];
          }
        }
      }

      context.containerNode()?.classList.add(`mode-${PARALLEL_TOOL_ID}`);
      context.map().minzoom(context.minEditableZoom());
      context.map().dblclickZoomEnable(false);

      overlay.mount();
      updatePreview();

      const surfaceNode = context.surface().node();
      if (surfaceNode) {
        surfaceNode.addEventListener('mousedown', onSurfaceMouseDownCapture, true);
        surfaceNode.addEventListener('pointerdown', onSurfacePointerDownCapture, true);
        surfaceNode.addEventListener('pointerleave', onSurfacePointerLeave);
      }

      window.addEventListener('pointermove', onWindowPointerMove);
      window.addEventListener('pointerup', onWindowPointerUp);
      window.addEventListener('pointercancel', onWindowPointerCancel);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', onWindowBlur);

      context.map().on(`move.${PARALLEL_TOOL_ID}`, onMapMove);
      context.map().on(`drawn.${PARALLEL_TOOL_ID}`, onMapDrawn);
      context.history().on(`change.${PARALLEL_TOOL_ID}`, onGraphOrFeaturesChange);
      context.features().on(`change.${PARALLEL_TOOL_ID}`, onGraphOrFeaturesChange);
    },

    exit() {
      const surfaceNode = context.surface().node();
      if (surfaceNode) {
        surfaceNode.removeEventListener('mousedown', onSurfaceMouseDownCapture, true);
        surfaceNode.removeEventListener('pointerdown', onSurfacePointerDownCapture, true);
        surfaceNode.removeEventListener('pointerleave', onSurfacePointerLeave);
      }

      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);

      context.map().on(`move.${PARALLEL_TOOL_ID}`, null);
      context.map().on(`drawn.${PARALLEL_TOOL_ID}`, null);
      context.history().on(`change.${PARALLEL_TOOL_ID}`, null);
      context.features().on(`change.${PARALLEL_TOOL_ID}`, null);

      const container = context.containerNode();
      container?.classList.remove(`mode-${PARALLEL_TOOL_ID}`);
      container?.classList.remove('is-parallel-dragging');

      context.map().minzoom(0);
      window.setTimeout(() => {
        context.map().dblclickZoomEnable(true);
      }, 300);

      overlay.destroy();
      invalidateCache();
      pendingDrag = null;
      clickDownPoint = null;
      clickPointerId = null;
      lockedWayIds = [];
      typedDistanceMeters = null;
      rawMousePx = null;
    },
  };

  return mode;
}
