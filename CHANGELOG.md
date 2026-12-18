# Changelog

## [Unreleased]

### Changed

- Fill leaves out new nodes that do not change the shape. A new node is dropped when it lies within 0.3 m of the line between its neighbours. Existing OSM nodes are always kept. With **Road offset** on, rounded corners get fewer nodes, and nodes on a straight road (for example crossings) no longer add nodes to the area.

## [0.2.1] - 2026-12-14

### Fixed

- Firefox for Android now needs version 142 or newer. Older versions do not support the data collection setting in the manifest. Desktop Firefox still needs 140 or newer.
- Tool icons no longer use `innerHTML`, which Mozilla's add-on check flagged.

## [0.2.0] - 2026-12-14

### Added

- **Firefox support.** The build now makes a Firefox version of the extension next to the Chrome one. It needs Firefox 140 or newer.
- **Road offset in Fill.** Turn on **Road offset** in the Fill bar and type a distance in meters. The new area then stays that far away from roads and railways.
  - The default distance is 3 m. The largest distance is 100 m. A decimal comma works, for example `2,5`.
  - Roads and railways that are proposed, abandoned, razed or dismantled do not count.
  - The setting and the distance are saved between sessions.
- **Load button.** A new **Load** button sits next to Undo / Redo. iD only loads data for the part of the map you see, so a large relation can be only partly loaded, and then iD and the tools refuse to edit it. Select it and click **Load** to load all of it.
  - The button is active only when the selection holds a relation that is not fully loaded.
  - It shows an error at once when iD has no connection to OSM.
  - It gives up after 60 seconds, so it cannot stay busy forever.
- **Update check.** The extension checks GitHub for a new release every 6 hours. When there is one, the toolbar icon shows a "↑" badge and the popup links to the release.

### Changed

- The popup now matches the look of the iD editor.
- The popup no longer lists every tool with its tips. See the README for the tool guide.

## [0.1.0] - 2026-12-13

First release, for Chrome and other Chromium browsers. Adds five tools to the iD editor: Fill, Slice, Subtract, Merge and Parallel.

[0.2.1]: https://github.com/kalucky0/osm-tools/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/kalucky0/osm-tools/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/kalucky0/osm-tools/releases/tag/v0.1.0
