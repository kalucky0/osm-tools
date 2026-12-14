# Contributing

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

# Build the extension into dist/chrome/ and dist/firefox/
bun run build

# Watch mode for development
bun run watch

# Regenerate the PNG icons in assets/icons/
bun run icons
```

## Loading your build in Chrome

1. Run `bun run build`.
2. Open `chrome://extensions/` in Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `dist/chrome/` folder.
5. Open [openstreetmap.org/edit](https://www.openstreetmap.org/edit) (or a local iD instance). The **OSM Tools** group appears in the top toolbar next to Point / Line / Area.

After each rebuild, click the reload button on the extension card and reload the iD tab.

## Loading your build in Firefox

1. Run `bun run build`.
2. Open `about:debugging#/runtime/this-firefox` in Firefox 140 or newer.
3. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.
4. Open [openstreetmap.org/edit](https://www.openstreetmap.org/edit) (or a local iD instance).

After each rebuild, click **Reload** on the extension in `about:debugging` and reload the iD tab. Firefox removes the add-on when it closes.

Both builds hold the same code. Only the manifest differs: the Firefox one adds the keys from [`manifest.firefox.json`](manifest.firefox.json). Check the Firefox build with Mozilla's linter, the same one addons.mozilla.org runs on upload:

```bash
bunx web-ext lint --source-dir dist/firefox
```

## Adding more tools

Tools are registered through `ToolRegistry` in [`src/content/main.ts`](src/content/main.ts). Implement `OsmToolDefinition` (`src/core/registry.ts`) with a toolbar icon, shortcut, and iD `IdMode` factory, then register it in `main.ts`. Put the tool in its own folder under `src/tools/`, with its toolbar icon in `icon.svg`. Import its CSS from the tool's `index.ts`; the build bundles all imported CSS into `content/main.css`. Tests sit next to the code they cover (`*.test.ts`).

Put user-facing text in [`src/core/locales/en.ts`](src/core/locales/en.ts) and [`pl.ts`](src/core/locales/pl.ts) and read it with `t()` from `src/core/i18n.ts`. For the HUD, reuse the shared classes in [`src/core/hud.css`](src/core/hud.css) (`osm-tools-hud`, `osm-tools-hud-chip`, `osm-tools-hud-status`, `osm-tools-hud-hint`).

Also describe the tool in the extension popup (`src/popup/popup.html`) and in `README.md`.

## Version

The extension version comes from `package.json`. The build writes it into both `dist/*/manifest.json` files.

## Release

Zip the contents of each build folder, so `manifest.json` sits at the top of the zip:

```bash
bun run build
cd dist/chrome && zip -r ../osm-tools-<version>-chrome.zip . && cd ../..
cd dist/firefox && zip -r ../osm-tools-<version>-firefox.zip . && cd ../..
```
