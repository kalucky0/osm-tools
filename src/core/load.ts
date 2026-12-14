import type { EntityId, IdContext, IdNamespace } from '../types/id';
import { t } from './i18n';
import { createToolbarGroup } from './toolbar';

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

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    const ids = incompleteIds();
    if (loading || !ids.length) return;
    // Without a connection iD's loadEntity never runs the callback, so the button would stay busy.
    if (!context.connection()) {
      context.ui().flash.iconName('#iD-icon-no').label(t('load.failed'))();
      return;
    }

    loading = true;
    update();
    let pending = ids.length * 2;
    let failed = false;
    for (const id of ids) {
      context.loadEntity(id, (err) => {
        if (err) failed = true;
        if (--pending > 0) return;
        loading = false;
        update();
        context
          .ui()
          .flash.iconName(failed ? '#iD-icon-no' : '#iD-icon-load')
          .label(t(failed ? 'load.failed' : 'load.done'))();
      });
    }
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
