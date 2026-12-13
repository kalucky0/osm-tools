import { t } from '../../core/i18n';
import type { OsmToolDefinition } from '../../core/registry';
import { createSubtractMode, SUBTRACT_TOOL_ID } from './mode';
import './subtract.css';
import iconSvg from './icon.svg' with { type: 'text' };

export function createSubtractTool(): OsmToolDefinition {
  return {
    id: SUBTRACT_TOOL_ID,
    button: SUBTRACT_TOOL_ID,
    label: t('subtract.label'),
    description: t('subtract.description'),
    shortcut: '6',
    iconSvg,
    createMode: createSubtractMode,
  };
}
