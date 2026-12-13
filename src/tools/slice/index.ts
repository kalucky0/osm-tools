import { t } from '../../core/i18n';
import type { OsmToolDefinition } from '../../core/registry';
import { createSliceMode, SLICE_TOOL_ID } from './mode';
import './slice.css';
import iconSvg from './icon.svg' with { type: 'text' };

export function createSliceTool(): OsmToolDefinition {
  return {
    id: SLICE_TOOL_ID,
    button: SLICE_TOOL_ID,
    label: t('slice.label'),
    description: t('slice.description'),
    shortcut: '5',
    iconSvg,
    createMode: createSliceMode,
  };
}
