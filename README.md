# OSM iD Tools

A Chrome (Manifest V3) browser extension that adds extra editing tools directly into the [OpenStreetMap iD editor](https://github.com/openstreetmap/iD) (built against iD `v2.42.3`).

## Tools Included

### Fill Tool (Shortcut: `4`)

Creates an area in any space enclosed on all sides by visible lines or areas:

- **Live hover preview** highlights the exact enclosed region (with holes cut out) before you click.
- **Automatic multipolygons**: if isolated areas (like buildings or ponds) sit inside the enclosed space, creates a valid `type=multipolygon` relation with `outer` and `inner` rings (reusing existing closed ways as `inner` members in shared mode).
- **Shared or detached vertices**: shares existing boundary vertices by default; **hold `Alt`** while hovering/clicking to temporarily detach (or click the HUD toggle pill to switch your default).
- **Robust planar geometry**: handles crossing lines without shared nodes, T-junctions, collinear overlaps, dead-end spurs/driveways, bridged islands, pinch vertices, and nested islands.
- **Single-step undo**: every fill operation is an atomic iD history action (`Ctrl/Cmd+Z` undoes it cleanly) and immediately selects the new feature in iD's preset picker.

### Slice Area Tool (Shortcut: `5`)

Draw a line across any existing area or multipolygon to split it cleanly into adjacent areas sharing the cut boundary:

- **Live color-coded split preview** shows the exact resulting polygons (with inner holes preserved), active cut boundary, and boundary intersection nodes before you finish.
- **Full multipolygon support**: handles closed and multi-way outer/inner rings, assigns untouched holes to the side containing them, splits cleanly right through holes (wrapping both halves around ponds/clearings while keeping tagged ponds intact), and simplifies hole-free halves into clean closed ways.
- **Topology & history preserving**: reuses the original way/relation ID, shares every cut vertex between adjacent halves, automatically inserts new boundary split nodes into neighboring ways sharing split edges, and protects parent multipolygon relations.
- **Boundary snapping & ergonomics**: snaps to existing vertices and edges (hold `Alt` to temporarily disable), supports pre-selecting a specific area before pressing `5`, `Backspace` to undo the last cut point, double-click / click last point / `Enter` to slice, and single-step `Ctrl/Cmd+Z` undo.

### Subtract / Cookie-Cutter Tool (Shortcut: `6`)

Carve one (or more) overlapping areas out of another area or multipolygon cleanly without gaps or overlaps:

- **Live difference preview**: shows the exact remaining area (`A \ B`), the removed overlap (`A ∩ B`), the new shared border, and every boundary intersection node before you commit.
- **Automatic multipolygons & hole punching**: carving an interior area (e.g., a pond, clearing, or building) out of a larger area automatically creates/updates a `type=multipolygon` relation — reusing existing closed cutter ways directly as `inner` members in shared mode (and even reusing `inner` islands of donut cutters as `outer` rings).
- **Clean edge clipping & splits**: trims partially overlapping borders with zero gaps or overlaps, splits target into multiple clean areas when bisected, inserts intersection & T-junction nodes into cutter and adjacent neighboring ways, protects parent multipolygons, and simplifies multipolygons back to closed ways when all holes are removed.
- **Shared or detached vertices**: shares boundary vertices by default; **hold `Alt`** (or click the HUD pill) to keep cutter ways untouched with fresh detached nodes along the carved border.
- **Fast ergonomics**: 2-click flow (target → cutter), pre-select 1 area to lock target or 2+ areas to jump straight to live preview, **`Shift+click`** to queue multiple cutters in one atomic action, **`Tab`** to cycle overlapping areas under the cursor, **`S`** / **Swap** button to flip target ↔ cutter, and single-step `Ctrl/Cmd+Z` undo.

### Merge Area Tool (Shortcut: `7`)

Combine two or more adjacent or overlapping areas or multipolygons into a single clean area — the opposite of Slice:

- **Live union preview**: shows the exact merged footprint (with surviving or newly enclosed holes), dashed dissolved internal seams, and any new boundary intersection nodes before you commit.
- **Clean seam dissolution & topology preservation**: dissolves shared borders and interior overlaps, automatically removes redundant untagged/unshared collinear seam-endpoint nodes (restoring the exact original polygon when merging sliced halves back together), preserves shared/tagged vertices, inserts new intersection nodes into neighboring ways, and protects external parent multipolygons and non-multipolygon relations.
- **Full multipolygon support**: merges simple areas and multipolygons alike, reuses untouched inner holes directly, absorbs hole-filling areas (simplifying multipolygons back into single closed ways when all holes are filled), and automatically creates a `type=multipolygon` relation when merged areas enclose a new courtyard hole.
- **Smart tag handling & fast ergonomics**: preserves the primary area's ID and tags (merging non-conflicting secondary tags for compatible features without mixing incompatible feature types), supports pre-selecting 1 or 2+ areas before pressing `7`, **`Shift+click`** to chain-merge 3+ areas in one atomic action, **`Tab`** to cycle overlapping areas, **`S`** / **Swap** button to choose which area's tags & ID survive, and single-step `Ctrl/Cmd+Z` undo.

### Parallel / Offset Way Tool (Shortcut: `8`)

Pick any existing road, river, rail line, or closed way and drag out a parallel copy with a live ground-meter readout — inspired by JOSM Parallel Mode:

- **1-gesture drag or click-and-place**: drag directly off any hovered way to create a parallel copy on release (while dragging empty space still pans the map), or click (or pre-select before pressing `8`) to lock the way, preview live, and click/`Enter` to place.
- **True ground-meter accuracy & live readout**: latitude-compensated Web Mercator offset (`cos(lat)`) displays a perpendicular measurement guide and floating meter pill (`3.5 m · L` / `4.0 m · Out`) right beside the way, plus an inline HUD meter input (**`D`** to type an exact distance, **`F`** to flip side, **hold `Shift`** to snap to clean metric increments).
- **Clean miter & round geometry**: preserves exact 1:1 vertices in **Miter** mode with miter-limit bevel protection against extreme spikes, optional **Round** (`R`) circular arcs on outer corners, iterative inner-segment collapse elimination and self-intersection loop pruning (no bowties!), and full support for expanding/shrinking closed ways with collapse detection.
- **Workflow ergonomics**: defaults to empty tags so iD's preset picker pops up immediately for sidewalks, cycleways, and fences — **hold `Alt`** or press **`T`** (or click the HUD pill) to copy source tags for dual carriageways and parallel rail tracks; **`Shift+click`** connected open segments (or pre-select a chain) to offset multiple split road segments as one smooth continuous way; **`Tab`** to cycle overlapping ways; single-step `Ctrl/Cmd+Z` undo.

## Languages

The toolbar, tooltips, HUD, messages and undo labels follow the language set in iD. English and Polish are included; other languages fall back to English.

## Development

Requires [Bun](https://bun.sh/).

```bash
# Install dependencies
bun install

# Run unit tests
bun test

# Type-check
bun run typecheck

# Lint and format check (Biome); lint:fix applies fixes
bun run lint
bun run lint:fix

# Build Chrome extension into dist/
bun run build

# Watch mode for development
bun run watch

# Regenerate the PNG icons in assets/icons/
bun run icons
```

## Loading in Chrome

1. Run `bun run build`.
2. Open `chrome://extensions/` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `dist/` folder.
5. Open [openstreetmap.org/edit](https://www.openstreetmap.org/edit) (or a local iD instance) — the **OSM Tools** group with the **Fill** button appears in the top toolbar next to Point / Line / Area.

## Adding More Tools

Tools are registered through `ToolRegistry` in [`src/content/main.ts`](src/content/main.ts). Implement `OsmToolDefinition` (`src/core/registry.ts`) with a toolbar icon, shortcut, and iD `IdMode` factory, then register it in `main.ts`. Put the tool in its own folder under `src/tools/`, with its toolbar icon in `icon.svg`. Import its CSS from the tool's `index.ts`; the build bundles all imported CSS into `content/main.css`. Tests sit next to the code they cover (`*.test.ts`).

Put user-facing text in [`src/core/locales/en.ts`](src/core/locales/en.ts) and [`pl.ts`](src/core/locales/pl.ts) and read it with `t()` from `src/core/i18n.ts`. For the HUD, reuse the shared classes in [`src/core/hud.css`](src/core/hud.css) (`osm-tools-hud`, `osm-tools-hud-chip`, `osm-tools-hud-status`, `osm-tools-hud-hint`).

The extension version comes from `package.json`. The build writes it into `dist/manifest.json`.
