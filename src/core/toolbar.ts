import type { IdContext, IdNamespace } from '../types/id';
import { t } from './i18n';
import type { RegisteredTool } from './registry';
import './toolbar.css';

const GROUP_CLASS = 'osm-tools-toolbar-item';

/** Builds a top bar group with the same markup as iD's `.toolbar-item`, under our own class. */
export function createToolbarGroup(label: string): { groupEl: HTMLDivElement; joinedEl: HTMLDivElement } {
  const groupEl = document.createElement('div');
  groupEl.className = GROUP_CLASS;

  const contentEl = document.createElement('div');
  contentEl.className = 'item-content';

  const joinedEl = document.createElement('div');
  joinedEl.className = 'joined';
  contentEl.appendChild(joinedEl);

  const labelEl = document.createElement('div');
  labelEl.className = 'item-label';
  labelEl.textContent = label;

  groupEl.appendChild(contentEl);
  groupEl.appendChild(labelEl);
  return { groupEl, joinedEl };
}

/**
 * Mounts an "OSM Tools" button group directly into iD's `.top-toolbar` right after
 * the native Add Feature (`old-modes`) group, using a distinct class name so iD's
 * D3 data join on `.toolbar-item` never removes it.
 */
export function mountToolbar(
  iD: IdNamespace,
  context: IdContext,
  getTools: () => readonly RegisteredTool[],
): { update(): void; destroy(): void } {
  const container = context.containerNode();
  if (!container) {
    return { update: () => {}, destroy: () => {} };
  }

  const { groupEl, joinedEl } = createToolbarGroup(t('toolbar.group'));

  const buttons = new Map<string, HTMLButtonElement>();

  function ensureMounted() {
    const toolbar = container!.querySelector('.top-toolbar');
    if (!toolbar) return false;
    if (groupEl.parentElement === toolbar) return true;

    const modesGroup = toolbar.querySelector('.toolbar-item.old-modes');
    if (modesGroup?.nextSibling) {
      toolbar.insertBefore(groupEl, modesGroup.nextSibling);
    } else if (modesGroup) {
      toolbar.appendChild(groupEl);
    } else {
      toolbar.appendChild(groupEl);
    }
    return true;
  }

  function update() {
    if (!ensureMounted()) return;

    const tools = getTools();
    let changed = false;

    for (const tool of tools) {
      const { definition } = tool;
      let btn = buttons.get(definition.id);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `${definition.id} add-button bar-button osm-tools-btn`;
        btn.setAttribute('data-osm-tool', definition.id);

        const iconWrap = document.createElement('span');
        iconWrap.className = 'osm-tools-icon';
        const icon = new DOMParser().parseFromString(definition.iconSvg, 'image/svg+xml').documentElement;
        iconWrap.appendChild(icon);
        btn.appendChild(iconWrap);

        const textSpan = document.createElement('span');
        textSpan.className = 'label';
        textSpan.textContent = definition.label;
        btn.appendChild(textSpan);

        btn.addEventListener('click', (e) => {
          e.preventDefault();
          tool.toggle();
        });

        joinedEl.appendChild(btn);
        context
          .container()
          .select(`[data-osm-tool="${definition.id}"]`)
          .call(
            iD
              .uiTooltip()
              .placement('bottom')
              .title(() => definition.description)
              .keys(() => (definition.shortcut ? [definition.shortcut] : null))
              .scrollContainer(context.container().select('.top-toolbar')),
          );
        buttons.set(definition.id, btn);
        changed = true;
      }

      const enabled = tool.isEnabled();
      const currMode = context.mode();
      const isActive = Boolean(currMode && (currMode.id === definition.id || currMode.button === definition.button));

      btn.classList.toggle('disabled', !enabled);
      btn.setAttribute('aria-disabled', String(!enabled));
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    }

    if (changed) {
      try {
        context.ui().checkOverflow('.top-toolbar', true);
      } catch {
        // Ignore if UI overflow helper isn't ready
      }
    }
  }

  let debounceTimer: number | null = null;
  const debouncedUpdate = () => {
    if (debounceTimer !== null) return;
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      update();
    }, 150);
  };

  context.on('enter.osm-tools-toolbar', update);
  context.map().on('move.osm-tools-toolbar', debouncedUpdate);
  context.map().on('drawn.osm-tools-toolbar', debouncedUpdate);

  const toolbarEl = container.querySelector('.top-toolbar');
  const observer = new MutationObserver(() => {
    if (!groupEl.isConnected) {
      update();
    }
  });
  if (toolbarEl) {
    observer.observe(toolbarEl, { childList: true });
  }

  update();

  return {
    update,
    destroy() {
      observer.disconnect();
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      context.on('enter.osm-tools-toolbar', null);
      context.map().on('move.osm-tools-toolbar', null);
      context.map().on('drawn.osm-tools-toolbar', null);
      groupEl.remove();
    },
  };
}
