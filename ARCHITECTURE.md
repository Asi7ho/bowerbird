# Architecture — core as API, all GUI as plugins

The core is headless: it owns the board model, persistence, the plugin host and the API, and it renders nothing. Every visible thing — title bar, toolbar, search, settings, board view, card kinds — is a plugin built on that API. Replacing any piece of the UI is replacing a plugin, and writing a new plugin is the same act as building a piece of the UI.

This is the VS Code / Obsidian shape, not a skin system: the built-in UI is built on the same public `PluginContext` every third-party plugin uses — but it runs trusted: the host marks the app's own UI first-party, which lets it dispatch on behalf of the user and the core and emit core events, where a third-party plugin can only affect its own registrations.

## Principles

- **One API.** There is a single public surface (`PluginContext`, in the `bowerbird-plugin-api` module). If the built-in UI needs something, that something is added to the API first, then the UI uses it. The core never reaches into a plugin's DOM and a plugin never reaches into the core's DOM or internals.
- **Core renders nothing.** `index.html` is a bare mount point. The core creates no title bar, toolbar, search box, settings window or board DOM. A plugin builds each of those.
- **First-party plugins are plugins.** The bundled UI is a set of first-party plugins in `src/ui/`. They use the same `PluginContext` as user plugins. The only difference is loading: first-party plugins are ES modules imported by the core; user plugins are ES modules loaded over the `plugin:` scheme, so they can be multiple files with relative imports.
- **Board JSON is stable.** Moving a card kind or a UI piece into a plugin never changes the board format. Built-in kinds (`Text`, `Image`, `Swatch`, `UrlCard`, `PdfCard`, `FileCard`, `Audio`, `Video`, `Model3D`, `Shape`, `Stroke`, `Connector`) keep their shape in board JSON; only who renders them changes.

## Layout

```
index.html            bare mount: <div id="main-column"> + <div id="plugin-panels"> + boot script
plugin-api/           the public plugin API as its own module
                      (`bowerbird-plugin-api`, types in index.d.ts).
                      Plugins import it by name and never reach
                      into the core. The core imports it too.
src/main.ts           core boot only: load board, create the
                      PluginHost + PluginContext factory, load
                      plugins. Renders no DOM.
src/backend/          headless core: board model, persistence,
                      undo, search, media, drops,
                      poster capture, welcome board, card chrome.
src/plugins/          plugin host, split five ways: host.ts
                      (loading, PluginContext factory, permissions)
                      plus host-cards.ts, host-panels.ts,
                      host-state.ts and host-views.ts.
src/ui/               first-party UI plugins, one surface per
                      file except the board, each using only
                      PluginContext: board, cards, command
                      palette, drawing tools, toolbar,
                      titlebar, search, settings. The
                      board is split six ways — board.ts
                      (activation and wiring only) plus
                      board-input.ts, board-render.ts,
                      board-state.ts, board-geometry.ts and
                      board-drag-preview.ts — with shortcuts.ts,
                      overlay-placement.ts, text-measure.ts,
                      external-change-dialog.ts and
                      recovery-dialog.ts alongside. Plus styles.css.
plugins/              the nine bundled plugins (AI Chat, Multiple
                      Boards, Hide Button, Color
                      Management, Brush Library, Presentation,
                      Tidy Up, Visual Library, Voice Notes).
                      Same API, opt-in, written in TypeScript.
electron/             main process and the window.bowerbird bridge
                      (board load/save, files, window controls,
                      plugin IPC). TypeScript, compiled to
                      electron-dist/ by tsc -p tsconfig.main.json.
```

## Plugin loading

- **User plugins** (in `plugins/` or installed): loaded as ES modules over the `plugin:` scheme. `apiVersion` is checked, permissions are enforced. A plugin is written in TypeScript and compiled in the app when it loads — there is no build step (see PLUGIN_API.md).
- **First-party plugins** (in `src/ui/`): ES modules imported by the core at boot, then `activate(api)` with the same `PluginContext` a user plugin gets, under a manifest that declares the same permissions. They run trusted: the host marks them first-party, which lets them dispatch on behalf of the user and the core and emit core events — a third-party plugin can only affect its own registrations (see `createContext` in `src/plugins/host.ts`). If a first-party plugin needs something new, that something still goes in the API.
- **Required plugins.** The board, Settings, drawing tools and command palette are `required: true` and cannot be disabled: disabling the board removed the toolbar and the Settings window with it, so the app soft-locked with no way back. A required plugin is always enabled, whatever the enabled map says, so a stale `false` in plugins.json self-heals on the next boot. The other core plugins stay disableable — that is how a replacement UI plugin takes over.
- **Startup activation.** Activation at startup runs in order, one plugin at a time, and a toggle waits for that plugin's startup activation to settle.

## Known boundary

The render loop and the input loop (pan, zoom, drag, resize/rotate, text edit) live in the board plugin (`src/ui/board-render.ts` and `src/ui/board-input.ts`), not in the core; `src/ui/board.ts` itself is activation and wiring only. Groups live in the board model (`Board.groups`, one label per group id, defaulting to `Group <id>`), and the board plugin draws each group's labelled frame. The core (`src/main.ts`) is boot only: it loads the board, creates the PluginHost and the PluginContext factory, and loads the plugins. It owns the board model, persistence, the undo store, the search engine and the media module, and it renders no DOM.

The board plugin uses the public API, plus the pure board-model functions in `src/backend/model.ts` (geometry over the board data it reads through the API), the 3D view sync in `src/backend/model3d.ts`, and the host's card-node lifecycle in `src/plugins/host-cards.ts` (`board-render.ts` mounts DOM-node cards through it directly, not through the API). It reaches the core's board state through `api.board`, `api.view`, `api.ui`, `api.pen`, `api.search`, `api.media`, `api.shapes` and `api.files`. The live-drag methods on `api.board` (`moveItems`, `resizeItem`, `setItemRotation`, `removeItems`, `bringToFront`, `setTextContent`, `createGroup`, `addItemSilent`) change the live board without saving or rendering, so a drag saves once at drag end; the selection queries (`hitTest`, `marqueeSelect`, `lassoSelect`, `strokesNear`) are pure reads. The board plugin registers its controller with the plugin system (`registerBoardController` in `src/plugins/host.ts`), and the core delegates its render, selection, editing and tool calls there — the same shape as the settings UI registration. The core keeps the board element, the cards element (for the media and search modules) and the toast element from the shell; it does not keep the SVG world or grid elements.
