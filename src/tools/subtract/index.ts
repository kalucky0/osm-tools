import type { OsmToolDefinition } from '../../core/registry';
import { createSubtractMode, SUBTRACT_TOOL_ID } from './mode';
import './subtract.css';

/** Boolean subtract / cookie-cutter icon: rear polygon carved cleanly by front dashed cutter (20x20, currentColor) */
const SUBTRACT_ICON_SVG = `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M2.8 4.2h9.4v3.6H7.8v4.4H2.8z" fill="currentColor" fill-opacity="0.24"/>
  <rect x="7.8" y="7.8" width="9.4" height="8.4" rx="1.2" stroke-dasharray="2.5 2"/>
</svg>`;

export function createSubtractTool(): OsmToolDefinition {
  return {
    id: SUBTRACT_TOOL_ID,
    button: SUBTRACT_TOOL_ID,
    label: 'Subtract',
    description: 'Carve one area out of another or clip overlapping areas cleanly without gaps or overlaps',
    shortcut: '6',
    iconSvg: SUBTRACT_ICON_SVG,
    createMode: createSubtractMode,
  };
}
