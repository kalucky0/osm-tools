# <img src="assets/icons/icon-128.png" alt="" width="40" align="top"> OSM iD Tools

A browser extension that adds five area and line tools to the [OpenStreetMap iD editor](https://www.openstreetmap.org/edit).

| Tool     | Key | What it does                                                  |
| -------- | --- | ------------------------------------------------------------- |
| Fill     | `4` | Click inside a closed space to turn it into an area.          |
| Slice    | `5` | Draw a line across an area to cut it in two.                  |
| Subtract | `6` | Cut one area out of another, like a cookie cutter.            |
| Merge    | `7` | Join two or more areas into one.                              |
| Parallel | `8` | Make a copy of a road, river or other line at a set distance. |

The tools show up as an **OSM Tools** group in iD's top toolbar, next to Point / Line / Area.

Fill can keep the new area a set distance away from roads and railways. Turn on **Road offset** in the Fill bar and type the distance in meters.

The extension also adds a **Load** button next to Undo / Redo. iD only loads data for the part of the map you see, so a large area can be only partly loaded. Then iD and the tools refuse to edit it. Select the area and click **Load** to load all of it. The button is active only when the selection holds a relation that is not fully loaded.

## Install

The extension works in Chrome and other Chromium browsers (Edge, Brave, Opera, Vivaldi). It is not in the Chrome Web Store yet, so you install it by hand:

1. Download the `.zip` file from the [latest release](https://github.com/kalucky0/osm-tools/releases/latest).
2. Unzip it into a folder you will keep. Chrome loads the extension from this folder. If you delete the folder, the extension stops working.
3. Open `chrome://extensions` (in Edge: `edge://extensions`).
4. Turn on **Developer mode** (top right corner).
5. Click **Load unpacked** and pick the unzipped folder. This is the folder that holds `manifest.json`.
6. Open [openstreetmap.org/edit](https://www.openstreetmap.org/edit). If iD was already open, reload the page.

Click the extension icon in the browser toolbar to see a short guide to all tools.

### Update

The extension checks GitHub for a new release every 6 hours. When there is one, its toolbar icon shows a "↑" badge, and the popup links to the release.

1. Download the new `.zip` from the [latest release](https://github.com/kalucky0/osm-tools/releases/latest).
2. Replace the contents of your extension folder with the new files.
3. On `chrome://extensions`, click the reload button on the **OSM iD Tools** card.
4. Reload the iD page.

### Where it works

- [openstreetmap.org/edit](https://www.openstreetmap.org/edit) and [openstreetmap.org/id](https://www.openstreetmap.org/id)
- The OSM dev server: `master.apis.dev.openstreetmap.org`
- iD preview sites: `ideditor.netlify.app` and `preview.ideditor.com`
- iD running on your own computer (`localhost` or `127.0.0.1`)

It was tested with iD v2.42.3.

## Languages

The toolbar, tooltips, bottom bar, messages and undo labels follow the language set in iD. English and Polish are included. Other languages fall back to English.

## Feedback

Found a bug or have an idea? [Open an issue](https://github.com/kalucky0/osm-tools/issues).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to build from source or add a tool.
