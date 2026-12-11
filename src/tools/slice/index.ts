import type { OsmToolDefinition } from '../../core/registry';
import { createSliceMode, SLICE_TOOL_ID } from './mode';
import './slice.css';

/** Polygon cleanly sliced in two by a diagonal cut line (20x20, inherits currentColor) */
const SLICE_ICON_SVG = `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polygon points="3.2,4.2 12.2,4.2 5.4,15.8 3.2,15.8" fill="currentColor" fill-opacity="0.22"/>
  <polygon points="14.6,4.2 16.8,4.2 16.8,15.8 7.8,15.8" fill="currentColor" fill-opacity="0.10"/>
  <line x1="14.4" y1="2.2" x2="5.6" y2="17.8" stroke-dasharray="2.4 2"/>
</svg>`;

export function createSliceTool(): OsmToolDefinition {
  return {
    id: SLICE_TOOL_ID,
    button: SLICE_TOOL_ID,
    label: 'Slice',
    description: 'Draw a line across an area or multipolygon to split it cleanly into adjacent areas',
    shortcut: '5',
    iconSvg: SLICE_ICON_SVG,
    createMode: createSliceMode,
  };
}
