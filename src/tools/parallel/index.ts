import type { OsmToolDefinition } from '../../core/registry';
import { createParallelMode, PARALLEL_TOOL_ID } from './mode';
import './parallel.css';

/** Parallel / offset way icon: source polyline with a parallel offset copy and offset arrow (20x20, currentColor) */
const PARALLEL_ICON_SVG = `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 15.8L7.2 8.2L12.6 3.2"/>
  <path d="M8.6 17L12.4 10.2L17.2 5.8" stroke-dasharray="2.6 2.2"/>
  <path d="M9.6 8.8L12.4 10.4" stroke-width="1.4"/>
</svg>`;

export function createParallelTool(): OsmToolDefinition {
  return {
    id: PARALLEL_TOOL_ID,
    button: PARALLEL_TOOL_ID,
    label: 'Parallel',
    description: 'Drag out a parallel copy of an existing road, river, rail line, or closed way with live meter readout',
    shortcut: '8',
    iconSvg: PARALLEL_ICON_SVG,
    createMode: createParallelMode,
  };
}
