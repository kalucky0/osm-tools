import type { IdContext, IdMode, IdNamespace } from '../types/id';
import { mountToolbar } from './toolbar';

export interface ToolContext {
  readonly iD: IdNamespace;
  readonly context: IdContext;
}

export interface OsmToolDefinition {
  /** Unique mode ID, e.g. 'osm-tools-fill' */
  readonly id: string;
  /** Button identifier matched against `context.mode().button` */
  readonly button: string;
  /** Short toolbar button label */
  readonly label: string;
  /** Tooltip title/description */
  readonly description: string;
  /** Optional single-key shortcut registered on iD's global keybinding */
  readonly shortcut?: string;
  /** Inline SVG icon markup (20x20 viewBox, currentColor) */
  readonly iconSvg: string;
  /** Factory that creates the iD Mode instance */
  createMode(toolCtx: ToolContext): IdMode;
  /** Whether the tool is currently usable (defaults to `context.editable()`) */
  isEnabled?(toolCtx: ToolContext): boolean;
}

export interface RegisteredTool {
  definition: OsmToolDefinition;
  mode: IdMode;
  isEnabled(): boolean;
  toggle(): void;
}

export class ToolRegistry {
  private readonly toolCtx: ToolContext;
  private readonly tools: RegisteredTool[] = [];
  private toolbarHandle: { update(): void; destroy(): void } | null = null;

  constructor(iD: IdNamespace, context: IdContext) {
    this.toolCtx = { iD, context };
  }

  register(definition: OsmToolDefinition): this {
    const { iD, context } = this.toolCtx;
    const mode = definition.createMode(this.toolCtx);

    const isEnabled = (): boolean => {
      if (definition.isEnabled) return definition.isEnabled(this.toolCtx);
      return context.editable();
    };

    const toggle = () => {
      if (!isEnabled()) return;
      const currMode = context.mode();
      // Match iD's native mode buttons: ignore clicks/shortcuts while actively drawing a way
      if (currMode && /^draw/.test(currMode.id)) return;

      if (currMode && currMode.id === mode.id) {
        context.enter(iD.modeBrowse(context));
      } else {
        context.enter(mode);
      }
    };

    const registered: RegisteredTool = {
      definition,
      mode,
      isEnabled,
      toggle,
    };
    this.tools.push(registered);

    if (definition.shortcut) {
      context.keybinding().on(definition.shortcut, (event: KeyboardEvent) => {
        if (!isEnabled()) return;
        event.preventDefault();
        toggle();
      });
    }

    this.toolbarHandle?.update();
    return this;
  }

  getTools(): readonly RegisteredTool[] {
    return this.tools;
  }

  mount(): void {
    if (this.toolbarHandle) return;
    this.toolbarHandle = mountToolbar(this.toolCtx.context, () => this.tools);
  }
}
