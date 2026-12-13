import { t } from '../../core/i18n';
import type { OsmToolDefinition } from '../../core/registry';
import { createFillMode, FILL_TOOL_ID } from './mode';
import './fill.css';

/** Clean paint-bucket / enclosed-area fill icon (20x20, inherits currentColor) */
const FILL_ICON_SVG = `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M11.2 3.4L3.8 10.8a1.5 1.5 0 0 0 0 2.1l3.3 3.3a1.5 1.5 0 0 0 2.1 0l6.4-6.4-4.4-6.4z" fill="currentColor" fill-opacity="0.22"/>
  <path d="M9.2 1.8l3.2 3.2"/>
  <path d="M3.5 11.1h10.8"/>
  <path d="M16.5 12.2c0 0 2 2.4 2 3.8a2 2 0 1 1-4 0c0-1.4 2-3.8 2-3.8z" fill="currentColor" stroke="none"/>
</svg>`;

export function createFillTool(): OsmToolDefinition {
  return {
    id: FILL_TOOL_ID,
    button: FILL_TOOL_ID,
    label: t('fill.label'),
    description: t('fill.description'),
    shortcut: '4',
    iconSvg: FILL_ICON_SVG,
    createMode: createFillMode,
  };
}
