import { t } from '../../core/i18n';
import type { OsmToolDefinition } from '../../core/registry';
import { createFillMode, FILL_TOOL_ID } from './mode';
import './fill.css';
import iconSvg from './icon.svg' with { type: 'text' };

export function createFillTool(): OsmToolDefinition {
  return {
    id: FILL_TOOL_ID,
    button: FILL_TOOL_ID,
    label: t('fill.label'),
    description: t('fill.description'),
    shortcut: '4',
    iconSvg,
    createMode: createFillMode,
  };
}
