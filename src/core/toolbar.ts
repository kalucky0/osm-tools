import type { IdContext } from '../types/id';
import type { RegisteredTool } from './registry';
import './toolbar.css';

const GROUP_CLASS = 'osm-tools-toolbar-item';

function createTooltipElement(description: string, shortcut?: string): HTMLDivElement {
  const tip = document.createElement('div');
  tip.className = 'osm-tools-tooltip';
  tip.setAttribute('role', 'tooltip');

  const descSpan = document.createElement('span');
  descSpan.className = 'osm-tools-tooltip-text';
  descSpan.textContent = description;
  tip.appendChild(descSpan);

  if (shortcut) {
    const kbd = document.createElement('kbd');
    kbd.className = 'osm-tools-tooltip-key';
    kbd.textContent = shortcut.toUpperCase();
    tip.appendChild(kbd);
  }

  return tip;
}

/**
 * Mounts an "OSM Tools" button group directly into iD's `.top-toolbar` right after
 * the native Add Feature (`old-modes`) group, using a distinct class name so iD's
 * D3 data join on `.toolbar-item` never removes it.
 */
export function mountToolbar(
  context: IdContext,
  getTools: () => readonly RegisteredTool[],
): { update(): void; destroy(): void } {
  const container = context.containerNode();
  if (!container) {
    return { update: () => {}, destroy: () => {} };
  }

  const groupEl = document.createElement('div');
  groupEl.className = GROUP_CLASS;

  const contentEl = document.createElement('div');
  contentEl.className = 'item-content';

  const joinedEl = document.createElement('div');
  joinedEl.className = 'joined';
  joinedEl.style.display = 'flex';
  contentEl.appendChild(joinedEl);

  const labelEl = document.createElement('div');
  labelEl.className = 'item-label';
  labelEl.textContent = 'OSM Tools';

  groupEl.appendChild(contentEl);
  groupEl.appendChild(labelEl);

  const buttons = new Map<string, HTMLButtonElement>();
  let activeTooltip: HTMLDivElement | null = null;

  function hideTooltip() {
    if (activeTooltip) {
      activeTooltip.remove();
      activeTooltip = null;
    }
  }

  function showTooltip(btn: HTMLButtonElement, description: string, shortcut?: string) {
    hideTooltip();
    const tip = createTooltipElement(description, shortcut);
    container!.appendChild(tip);

    const btnRect = btn.getBoundingClientRect();
    const containerRect = container!.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();

    const left = Math.max(
      8,
      Math.min(
        containerRect.width - tipRect.width - 8,
        btnRect.left - containerRect.left + btnRect.width / 2 - tipRect.width / 2,
      ),
    );
    const top = btnRect.bottom - containerRect.top + 6;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    activeTooltip = tip;
  }

  function ensureMounted() {
    const toolbar = container!.querySelector('.top-toolbar');
    if (!toolbar) return false;
    if (groupEl.parentElement === toolbar) return true;

    const modesGroup = toolbar.querySelector('.toolbar-item.old-modes');
    if (modesGroup && modesGroup.nextSibling) {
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
        iconWrap.innerHTML = definition.iconSvg;
        btn.appendChild(iconWrap);

        const textSpan = document.createElement('span');
        textSpan.className = 'label';
        textSpan.textContent = definition.label;
        btn.appendChild(textSpan);

        btn.addEventListener('click', (e) => {
          e.preventDefault();
          hideTooltip();
          tool.toggle();
        });
        btn.addEventListener('mouseenter', () => {
          showTooltip(btn!, definition.description, definition.shortcut);
        });
        btn.addEventListener('mouseleave', hideTooltip);
        btn.addEventListener('blur', hideTooltip);

        joinedEl.appendChild(btn);
        buttons.set(definition.id, btn);
        changed = true;
      }

      const enabled = tool.isEnabled();
      const currMode = context.mode();
      const isActive = Boolean(
        currMode && (currMode.id === definition.id || currMode.button === definition.button),
      );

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
      hideTooltip();
      observer.disconnect();
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      context.on('enter.osm-tools-toolbar', null);
      context.map().on('move.osm-tools-toolbar', null);
      context.map().on('drawn.osm-tools-toolbar', null);
      groupEl.remove();
    },
  };
}
