import { t } from '../../core/i18n';
import type { OsmToolDefinition } from '../../core/registry';
import { createParallelMode, PARALLEL_TOOL_ID } from './mode';
import './parallel.css';
import iconSvg from './icon.svg' with { type: 'text' };

export function createParallelTool(): OsmToolDefinition {
  return {
    id: PARALLEL_TOOL_ID,
    button: PARALLEL_TOOL_ID,
    label: t('parallel.label'),
    description: t('parallel.description'),
    shortcut: '8',
    iconSvg,
    createMode: createParallelMode,
  };
}
