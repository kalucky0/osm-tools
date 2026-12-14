import type { EntityId, IdContext, IdNamespace } from '../types/id';
import { t } from './i18n';
import { createToolbarGroup } from './toolbar';

const LOAD_TIMEOUT_MS = 60_000;

function timeout(ms: number): Promise<false> {
  return new Promise((resolve) => window.setTimeout(() => resolve(false), ms));
}

/**
 * Mounts a Load button left of iD's Undo / Redo. It loads the full data of selected
 * relations whose members are not all in the graph, e.g. a large multipolygon that does
 * not fit in the viewport.
 */
export function mountLoadButton(iD: IdNamespace, context: IdContext): void {
  const container = context.containerNode();
  if (!container) return;

  const { groupEl, joinedEl } = createToolbarGroup(t('load.group'));
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'bar-button osm-tools-btn osm-tools-load';
  btn.innerHTML = '<svg class="icon"><use href="#iD-icon-load"></use></svg>';
  joinedEl.appendChild(btn);

  let loading = false;

  function incompleteIds(): EntityId[] {
    const graph = context.graph();
    return context.selectedIDs().filter((id) => {
      const entity = graph.hasEntity(id);
      return entity?.type === 'relation' && !entity.isComplete(graph);
    });
  }

  function update() {
    const enabled = !loading && incompleteIds().length > 0;
    btn.classList.toggle('disabled', !enabled);
    btn.setAttribute('aria-disabled', String(!enabled));
    btn.setAttribute('aria-busy', String(loading));
  }

  function ensureMounted() {
    const toolbar = container!.querySelector('.top-toolbar');
    const undoRedo = toolbar?.querySelector('.toolbar-item.undo-redo');
    if (!toolbar || !undoRedo || groupEl.nextSibling === undoRedo) return;
    toolbar.insertBefore(groupEl, undoRedo);
  }

  function flashResult(ok: boolean) {
    context
      .ui()
      .flash.iconName(ok ? '#iD-icon-load' : '#iD-icon-no')
      .label(t(ok ? 'load.done' : 'load.failed'))();
  }

  /** Resolves to true when every relation loaded without an error. */
  function loadRelations(ids: EntityId[]): Promise<boolean> {
    return new Promise((resolve) => {
      // loadEntity calls back twice per relation
      let pending = ids.length * 2;
      let ok = true;
      for (const id of ids) {
        context.loadEntity(id, (err) => {
          if (err) ok = false;
          if (--pending === 0) resolve(ok);
        });
      }
    });
  }

  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    const ids = incompleteIds();
    if (loading || !ids.length) return;
    // Without a connection iD's loadEntity never runs the callback, so the button would stay busy.
    if (!context.connection()) {
      flashResult(false);
      return;
    }

    loading = true;
    update();
    // iD drops pending callbacks when its OSM service resets (e.g. a connection switch).
    const ok = await Promise.race([loadRelations(ids), timeout(LOAD_TIMEOUT_MS)]);
    loading = false;
    update();
    flashResult(ok);
  });

  ensureMounted();
  update();
  context
    .container()
    .select('.osm-tools-load')
    .call(
      iD
        .uiTooltip()
        .placement('bottom')
        .title(() => t(btn.classList.contains('disabled') ? 'load.nothing' : 'load.tooltip'))
        .keys(() => null)
        .scrollContainer(context.container().select('.top-toolbar')),
    );

  context.on('enter.osm-tools-load', update);
  context.history().on('merge.osm-tools-load', update);

  const toolbarEl = container.querySelector('.top-toolbar');
  if (toolbarEl) {
    new MutationObserver(ensureMounted).observe(toolbarEl, { childList: true });
  }
}
