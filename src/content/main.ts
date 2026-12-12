import { hookIntoIdEditor } from '../core/hook';
import { ToolRegistry } from '../core/registry';
import { createFillTool } from '../tools/fill';
import { createMergeTool } from '../tools/merge';
import { createParallelTool } from '../tools/parallel';
import { createSliceTool } from '../tools/slice';
import { createSubtractTool } from '../tools/subtract';

hookIntoIdEditor((iD, context) => {
  const registry = new ToolRegistry(iD, context);

  // Register tools here as more tools are added to OSM iD Tools
  registry.register(createFillTool());
  registry.register(createSliceTool());
  registry.register(createSubtractTool());
  registry.register(createMergeTool());
  registry.register(createParallelTool());

  registry.mount();
});
