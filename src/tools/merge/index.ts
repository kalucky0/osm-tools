import { t } from '../../core/i18n';
import type { OsmToolDefinition } from '../../core/registry';
import { createMergeMode, MERGE_TOOL_ID } from './mode';
import './merge.css';
import iconSvg from './icon.svg' with { type: 'text' };

export function createMergeTool(): OsmToolDefinition {
  return {
    id: MERGE_TOOL_ID,
    button: MERGE_TOOL_ID,
    label: t('merge.label'),
    description: t('merge.description'),
    shortcut: '7',
    iconSvg,
    createMode: createMergeMode,
  };
}
