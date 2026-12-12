import type { OsmToolDefinition } from '../../core/registry';
import { createMergeMode, MERGE_TOOL_ID } from './mode';
import './merge.css';

/** Merge / boolean union icon: two fused shapes forming one unified area with a faint dissolved seam (20x20, currentColor) */
const MERGE_ICON_SVG = `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M2.8 4.2h9.4v3.6h5v8.2H7.8v-3.8h-5z" fill="currentColor" fill-opacity="0.24"/>
  <path d="M12.2 7.8H7.8v4.4" stroke-dasharray="2 2" stroke-opacity="0.65"/>
</svg>`;

export function createMergeTool(): OsmToolDefinition {
  return {
    id: MERGE_TOOL_ID,
    button: MERGE_TOOL_ID,
    label: 'Merge',
    description: 'Merge two or more adjacent or overlapping areas into a single area or multipolygon',
    shortcut: '7',
    iconSvg: MERGE_ICON_SVG,
    createMode: createMergeMode,
  };
}
