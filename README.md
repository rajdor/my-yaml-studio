# YAML Studio

A YAML editor in one self-contained HTML file: `my-yaml-studio.html`. Open it in a browser; it needs no server and no network.

## What it does

- Editor: Ubuntu Mono, line numbers, code folding (and fold to level), tabs for several files, multiple cursors, word wrap (off by default), show whitespace, zoom, light and dark themes.
- Ruler and guides: a column ruler above the text and up to six vertical guides. There are none to start with; drag one out of the handle at column 0 of the ruler, drag it to move, and drag it back to column 0 (or off the ruler, or double-click it) to remove it.
- Files: New, Open, Save, Save as, Save all, Revert, drag and drop. In Chrome and Edge it saves straight back to the file; other browsers save through downloads. A save is refused politely if the file changed on disk since it was opened.
- Find: find, replace, replace all, match case, whole word, regular expressions, and Find all (a list; click a row to go to the line).
- YAML: live validation (syntax, duplicate keys, tab indentation, missing anchors), optional JSON Schema validation, style hints, format, sort keys, convert to JSON and back, outline, path at the cursor, go to anchor, YAML 1.2 or 1.1.
- Status bar: save status, problems, path, cursor position and selection, line, word and character counts, documents, wrap, indent, line endings, encoding, YAML version, schema.
- Open tabs, including unsaved text, come back after a reload.

## Build and test

1. Install once:

```bash
npm install
```

2. Build `my-yaml-studio.html` from `src/`:

```bash
npm run build
```

3. Run the checks (the browser part uses the Chrome installed on this machine):

```bash
npm test
```

## Layout

- `src/main.mjs`: the interface.
- `src/yaml-tools.mjs`: parsing, validation, outline, format and convert; no page needed, so it is tested in Node.
- `src/app.css`, `src/index.template.html`: styles and the page shell.
- `assets/`: the Ubuntu Mono font and the Phosphor icons that are built into the file.
- `build.js`: bundles everything into the one HTML file.
