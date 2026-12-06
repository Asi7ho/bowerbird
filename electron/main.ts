// Bowerbird on Electron.
// One frameless BaseWindow. The board is a WebContentsView filling it.
// There is no handle tab. A floating button in a corner of the
// board hides the whole board into that corner (see the peek
// below): the board window hides and a small corner of the board
// itself stays visible at the screen corner. Clicking that corner
// opens the board again, back in its saved bounds.
// Link cards are previews only — no embedded pages — so there is no
// second view type: a link card shows the site's own image, icon and
// title, and clicking it opens the site in the browser.
// The board file format is unchanged from the GPUI board, so existing
// boards load as-is (an old embed:true flag is simply ignored).

import { app, BaseWindow, BrowserWindow, WebContentsView, dialog, ipcMain, shell, protocol, screen } from "electron";
import type { Rectangle, WebContents } from "electron";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createBackups } from "./backups";
import { clearRecovery, clearRecoveryIfMatches, readRecovery, recoveryDiffers, writeRecovery } from "./recovery";
import { createExport, resolveBoardAssetPaths } from "./export";
import { handleAppFileRequest, MIME } from "./appFile";
import * as context from "./context";
import { fetchPublic, isPrivateHost, linkHref, metaContent, readCappedText, resolveHttpUrl, tagContent } from "./link-preview";
import { isAllowedAiBase, isAllowedAiRedirectTarget } from "./ai-allowlist";
import { openBoardFile } from "./open-with";
import { CORNERS, clampPanelWidth, cleanShortcuts, parseAppSettings, serialiseAppSettings } from "./app-settings";
import { FIRST_PARTY_PLUGIN_IDS } from "./first-party-ids";
import { MAX_PLUGIN_STORAGE_VALUE_BYTES, loadPluginEnabled, loadPluginStorage, loadSecureStorage, migrateSecureStore, ownValue, pluginCandidates, pluginEnabledPath, pluginStoragePath, readSecureValue, savePluginEnabled, savePluginStorage, saveSecureStorage, secureStorageAvailable, secureStoragePath, setOwnValue, writeSecureValue } from "./plugin-storage";
// The plugin TypeScript transpiler, bundled into electron-dist at
// build time (scripts/bundle-sucrase.mjs). The packaged app ships
// no node_modules, so the transpiler is a file inside electron-dist.
// Types come from electron/sucrase.d.cts; the .cjs itself is never
// type-checked.
import { transform as sucraseTransform } from "./sucrase.cjs";

let win: BaseWindow | null = null;
let boardView: WebContentsView | null = null;

// ---------------------------------------------------------------- corner reveal

// Which screen corner reveals the board, chosen in Settings.
// Default bottom-left, per the user's choice. "off" disables it.
// (The CORNERS list lives in app-settings.ts with the rest of
// the settings parsing.)
let cornerReveal = "bottom-left";
// Current board, as a display name: null (or "Main") is the
// default board at the base folder's board.json; any other
// name lives in boards/<sanitised>/board.json under it.
// Stored in app settings, not plugin storage, so the last
// board survives even if the Boards plugin is turned off —
// the plugin is only the UI for switching, not the owner
// of which board is open.
let currentBoard: string | null = null;
// Panel tab order, as the user dragged it: an array of
// "pluginId:panelId" keys, in tab-bar order. Panels not in
// the list (new plugins, or a first run) go at the end, in
// registration order, so an old list never hides a panel.
let panelOrder: string[] = [];
let panelWidth = 290;
let dockVisible = true;
// Hardware acceleration (GPU rasterization) is on unless the
// user turns it off in Settings. Shortcut overrides are the
// actions that differ from their defaults, as action id to
// binding string. Both persist in settings.json.
let hardwareAcceleration = true;
let shortcuts: Record<string, string> = {};

function appSettingsPath(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

function loadAppSettings(): void {
  try {
    const s = parseAppSettings(JSON.parse(fs.readFileSync(appSettingsPath(), "utf8")));
    cornerReveal = s.corner;
    panelOrder = s.panelOrder;
    panelWidth = s.panelWidth;
    dockVisible = s.dockVisible;
    hardwareAcceleration = s.hardwareAcceleration;
    shortcuts = s.shortcuts;
    currentBoard = s.currentBoard;
  } catch {
    // No settings file yet: keep the default.
  }
}

function saveAppSettings(): void {
  try {
    const file = appSettingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, serialiseAppSettings({
      corner: cornerReveal, panelOrder, panelWidth, dockVisible,
      hardwareAcceleration, shortcuts, currentBoard,
    }));
    fs.renameSync(tmp, file);
  } catch {
    // Settings are a convenience, not board data: never fail the app
    // over a settings write.
  }
}

// Render on the host GPU, not the CPU: the board is thousands
// of cards, strokes and text, and painting them on the CPU is
// the slow part of panning and zooming. Chromium composites on
// the GPU by default, but rasterization (painting the pixels)
// stays on the CPU unless asked — this asks, when the setting
// is on. Skipped in CI: the runners have no GPU, and forcing
// GPU rasterization there routes the painting through
// SwiftShader, the software GL stand-in, which is far slower
// than plain CPU painting and times out the end-to-end tests.
// The setting is read from disk first, so the flag decision
// waits for it — and the flag must be set before the app is
// ready, so this whole block lives here at the top level.
loadAppSettings();
if (hardwareAcceleration && !process.env.CI) {
  app.commandLine.appendSwitch("enable-gpu-rasterization");
}

// Corner icon: the board hides into a corner, it does not vanish.
// The floating button in the board (see src/main.ts) asks the main
// process to collapse. The board window hides and only a small
// round icon stays visible at the chosen screen corner. Clicking
// the icon restores the board to its saved bounds. This is a real
// window receiving a real click, so it works whether or not the
// main process could query the cursor while hidden — the previous
// trigger-window approach was dropped for exactly that reason,
// and a cursor poll was dropped earlier because Electron's cursor
// query froze at the last position before the board hid. No
// screenshot is needed: the icon is just an icon.
// The window is 80px so the 56px circle sits with a 12px margin
// from the screen edges and room to grow slightly on hover.
const PEEK_W = 80;
const PEEK_H = 80;
let peekWin: BrowserWindow | null = null;
let savedBounds: Rectangle | null = null;
let isCollapsed = false;

function cornerOrigin(w: number, h: number): { x: number; y: number } | null {
  const display = screen.getPrimaryDisplay();
  const b = display.bounds;
  if (cornerReveal === "bottom-left") return { x: b.x, y: b.y + b.height - h };
  if (cornerReveal === "bottom-right") return { x: b.x + b.width - w, y: b.y + b.height - h };
  if (cornerReveal === "top-left") return { x: b.x, y: b.y };
  if (cornerReveal === "top-right") return { x: b.x + b.width - w, y: b.y };
  return null;
}

function peekBounds(): Rectangle | null {
  const origin = cornerOrigin(PEEK_W, PEEK_H);
  return origin ? { ...origin, width: PEEK_W, height: PEEK_H } : null;
}

async function collapseBoard(): Promise<void> {
  if (!win || isCollapsed || !boardView) return;
  const bounds = peekBounds();
  if (!bounds) return; // Corner is Off: the button is hidden, so this should not happen.
  savedBounds = win.getBounds();
  peekWin = new BrowserWindow({
    width: PEEK_W,
    height: PEEK_H,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: "Bowerbird",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  try { peekWin.setAlwaysOnTop(true, "screen-saver"); } catch { /* level is macOS-only */ }
  peekWin.setBounds(bounds);
  // The corner tells the icon which way its expand arrow points:
  // away from the corner, into the screen.
  peekWin.loadFile(path.join(__dirname, "peek.html"), { query: { corner: cornerReveal } });
  peekWin.on("closed", () => { peekWin = null; });
  win.hide();
  isCollapsed = true;
}

function restoreBoard(): void {
  if (!win) return;
  if (peekWin) { peekWin.destroy(); peekWin = null; }
  isCollapsed = false;
  win.show();
  if (win.isMinimized()) win.restore();
  if (savedBounds) win.setBounds(savedBounds);
  win.focus();
}

// ---------------------------------------------------------------- board file

function defaultBaseDir(): string {
  const base = process.env.XDG_DATA_HOME
    ? process.env.XDG_DATA_HOME
    : path.join(process.env.HOME || ".", ".local", "share");
  const next = path.join(base, "bowerbird");
  const old = path.join(base, "quickboard");
  if (fs.existsSync(path.join(next, "board.json"))) return next;
  if (fs.existsSync(path.join(old, "board.json"))) return old;
  return next;
}
function defaultBoardPath(): string {
  return path.join(defaultBaseDir(), "board.json");
}
function boardPathFor(name: string | null): string {
  if (!name || name === "Main") return defaultBoardPath();
  return path.join(defaultBaseDir(), "boards", sanitise(name), "board.json");
}
function boardPath(): string {
  if (process.env.BOWERBIRD_BOARD_PATH) return process.env.BOWERBIRD_BOARD_PATH;
  if (process.env.QB_BOARD_PATH) return process.env.QB_BOARD_PATH;
  return boardPathFor(currentBoard);
}

function boardDir(): string {
  return path.dirname(boardPath());
}

// ---------------------------------------------------------------- live follow
//
// An agent or a script may rewrite board.json while the app is open
// (see BOWERBIRD_SPEC.md). Watch the current board's folder; when
// board.json changes to content the app did not itself write, tell
// the renderer to reload it. The watch is on the folder, not the
// file: the app writes through tmp+rename, which would drop a
// file watch. The debounced re-read compares against the last
// content the app wrote, so its own saves never trigger a reload.
let boardWatcher: fs.FSWatcher | null = null;
// The content the app last read or wrote, per board folder.
// A save is bound to the board it was taken from, so the
// live-follow guard needs the baseline of THAT board, not
// of whichever board is current when the write lands.
const lastSavedByDir = new Map<string, string>();
function lastSavedFor(dir: string): string | null {
  return lastSavedByDir.get(path.resolve(dir)) ?? null;
}
function setLastSaved(dir: string, json: string | null): void {
  const key = path.resolve(dir);
  if (json === null) lastSavedByDir.delete(key);
  else lastSavedByDir.set(key, json);
}
// A board file the app wrote is ~300 KB for 2,000 cards and
// saves are capped at 50 MB, counted in bytes on both sides
// (saveBoardJson counts bytes, the load cap below counts
// bytes, so a board that saves is always loadable). Refuse
// to read a larger one rather than letting a crafted
// board.json OOM the main process or the renderer on load.
const MAX_BOARD_JSON_BYTES = 50 * 1024 * 1024;
// Boards refused at load for being over the cap: the
// renderer falls back to a welcome board in memory, and a
// later save must not overwrite the oversized file with it.
// Cleared when the board loads cleanly again.
const oversizedBoards = new Set<string>();
// An external-change offer outstanding: the watcher saw the
// board change on disk, or a save was refused by the guard.
// resolve-external-change re-baselines the guard, so it must
// only run while an offer is outstanding — any plugin can
// call the bridge, and a bare call would silently drop the
// outside edit from the live board (it is backed up first,
// so it stays recoverable, but the live board loses it).
// Cleared on resolve, on reload, and on board switch.
let externalChangeOffered = false;
let boardWatchTimer: NodeJS.Timeout | null = null;
// Board folders with a recovery offer outstanding: the journal
// holds edits board.json does not, and the user has not chosen
// Restore or Discard yet. While a folder is in this set, the
// journal write/clear IPCs refuse to run — a background save
// after launch (poster backfill, link previews) would otherwise
// overwrite the journal with the current board and clear it,
// destroying the recovery before the user can choose. The set
// is per board folder, in-memory only: a relaunch recomputes
// it from the journal at load. It clears on a successful
// restore or a discard, when the journal is gone and normal
// journaling can resume.
const recoveryPending = new Set<string>();

function startBoardWatcher(): void {
  stopBoardWatcher();
  try {
    boardWatcher = fs.watch(boardDir(), (_eventType, filename) => {
      if (filename !== "board.json") return;
      if (boardWatchTimer) clearTimeout(boardWatchTimer);
      boardWatchTimer = setTimeout(() => {
        boardWatchTimer = null;
        let json: string;
        try {
          // Capped like the load: a board over the cap is
          // never the app's own save, but reading it whole
          // to compare would let a crafted file OOM the
          // main process. Skip it; the load refuses it too.
          if (fs.statSync(boardPath()).size > MAX_BOARD_JSON_BYTES) return;
          json = fs.readFileSync(boardPath(), "utf8");
        } catch { return; }
        if (json === lastSavedFor(boardDir())) return; // the app's own save
        // No re-baseline here: the guard stays armed until
        // the renderer reloads (loadBoard) or keeps its own
        // copy (resolve-external-change). Re-baselining
        // would disarm it, so a save dispatched before the
        // reload lands could overwrite the outside edit —
        // and a board switch while the dialog is open could
        // do the same (see switchToBoard).
        oversizedBoards.delete(path.resolve(boardDir()));
        externalChangeOffered = true;
        boardView?.webContents.send("bowerbird:board-changed-external");
      }, 300);
    });
  } catch {
    // Watching is a convenience: the board still loads on boot.
    boardWatcher = null;
  }
  // The source watcher follows the board watcher: same board,
  // same lifecycle. The registered set is empty until the
  // renderer registers this board's linked sources.
  startSourceWatcher();
}

function stopBoardWatcher(): void {
  if (boardWatchTimer) { clearTimeout(boardWatchTimer); boardWatchTimer = null; }
  if (boardWatcher) { boardWatcher.close(); boardWatcher = null; }
  stopSourceWatcher();
}

// Live imports: the main process watches the board's assets
// folder for changes to the source files linked from the
// board's groups (see GroupEntry.source). Only paths the
// renderer registered are reported, and only when they are
// board-local — the watcher never follows a path outside the
// board, for the same reason the path-taking handlers do
// not (see the security boundaries comment above).
let sourceWatcher: fs.FSWatcher | null = null;
let sourceWatchTimer: NodeJS.Timeout | null = null;
let watchedSources = new Set<string>();
let pendingSources = new Set<string>();

function startSourceWatcher(): void {
  stopSourceWatcher(false);
  try {
    const assets = path.join(boardDir(), "assets");
    sourceWatcher = fs.watch(assets, (_eventType, filename) => {
      if (typeof filename !== "string") return;
      const full = path.resolve(path.join(assets, filename));
      if (!watchedSources.has(full)) return;
      pendingSources.add(full);
      if (sourceWatchTimer) clearTimeout(sourceWatchTimer);
      sourceWatchTimer = setTimeout(() => {
        sourceWatchTimer = null;
        const paths = [...pendingSources];
        pendingSources = new Set();
        for (const p of paths) {
          let exists = false, size = -1, mtimeMs = 0;
          try {
            const st = fs.statSync(p);
            exists = true; size = st.size; mtimeMs = st.mtimeMs;
          } catch { /* deleted: exists stays false */ }
          boardView?.webContents.send("bowerbird:source-changed", { path: p, exists, size, mtimeMs });
        }
      }, 300);
    });
  } catch {
    // Watching is a convenience: the board still loads.
    sourceWatcher = null;
  }
}

function stopSourceWatcher(clearSet = true): void {
  if (sourceWatchTimer) { clearTimeout(sourceWatchTimer); sourceWatchTimer = null; }
  if (sourceWatcher) { sourceWatcher.close(); sourceWatcher = null; }
  pendingSources = new Set();
  if (clearSet) watchedSources = new Set();
}

// Build identifier, so a user can tell which packaged build
// they are actually running (Settings → General → Data).
// package-mac.sh writes dist/build-id.txt with the git short
// hash at packaging time; source runs without it read "dev".
function buildId(): string {
  for (const candidate of [
    path.join(__dirname, "..", "dist", "build-id.txt"),
    path.join(app.getAppPath(), "dist", "build-id.txt"),
  ]) {
    try {
      const id = fs.readFileSync(candidate, "utf8").trim();
      if (id) return id;
    } catch { /* no build id in this run */ }
  }
  return "dev";
}

function assetsDir(): string {
  const candidates = [
    path.join(__dirname, "..", "assets"),
    path.join(process.cwd(), "assets"),
    path.join(app.getAppPath(), "assets"),
    // Packaged Mac app, via resourcesPath, in case __dirname
    // or getAppPath ever resolve differently (translocation,
    // a renamed bundle): Resources/app/assets is where the
    // packaging script puts the showcase files, full stop.
    path.join(process.resourcesPath || "", "app", "assets"),
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, "sample.pdf"))) return dir;
  }
  return candidates[0];
}

function installShowcaseAssets(dir: string, force = false): { pdf_size_bytes: number; video_size_bytes: number; model_size_bytes: number; psd_size_bytes: number; ai_size_bytes: number; copied: string[]; missing: string[]; srcDir: string; destDir: string } {
  fs.mkdirSync(dir, { recursive: true });
  const src = assetsDir();
  const sizeOf = (file: string): number => { try { return fs.statSync(file).size; } catch { return 0; } };
  // True when the destination holds the start of the bundle
  // copy: empty, truncated, or an interrupted copy. A file
  // longer than the bundle copy is not a prefix of it, even
  // when it starts with the bundle bytes.
  const isPrefixOf = (dest: string, srcFile: string): boolean => {
    try {
      const destBytes = fs.readFileSync(dest);
      const srcBytes = fs.readFileSync(srcFile);
      return destBytes.length <= srcBytes.length && srcBytes.subarray(0, destBytes.length).equals(destBytes);
    } catch { return false; }
  };
  const copied: string[] = [];
  const missing: string[] = [];
  // Real photographs for the welcome board (Wikimedia Commons).
  // Normally only fills in what is missing, so a reset that
  // deletes the board dir gets a full fresh set, while an
  // existing board keeps the copies it already has. A file
  // whose bytes are a prefix of the bundle copy — empty,
  // truncated, an interrupted copy — is just as broken as
  // a missing file, so copy that too. Different bytes are
  // a replacement, not damage: leave them alone, whatever
  // the size. The size check skips an identical copy
  // without reading bytes. Forced (the Restore button)
  // overwrites all.
  for (const name of ["welcome-bower.jpg", "welcome-birdsong.mp3", "welcome-video.mp4", "sample.pdf", "welcome-cube.glb", "welcome-garden.psd", "welcome-heron.ai", "welcome-garden-preview.png", "welcome-heron-preview.png"]) {
    const srcFile = path.join(src, name);
    const dest = path.join(dir, name);
    if (!fs.existsSync(srcFile)) { missing.push(name); continue; }
    if (force || !fs.existsSync(dest) || (sizeOf(dest) !== sizeOf(srcFile) && isPrefixOf(dest, srcFile))) {
      try { fs.copyFileSync(srcFile, dest); copied.push(name); } catch (e) { missing.push(`${name} (${(e as Error).message})`); }
    }
  }
  const pdf = path.join(dir, "sample.pdf");
  return {
    pdf_size_bytes: sizeOf(pdf),
    video_size_bytes: sizeOf(path.join(dir, "welcome-video.mp4")),
    model_size_bytes: sizeOf(path.join(dir, "welcome-cube.glb")),
    psd_size_bytes: sizeOf(path.join(dir, "welcome-garden.psd")),
    ai_size_bytes: sizeOf(path.join(dir, "welcome-heron.ai")),
    copied,
    missing,
    srcDir: src,
    destDir: dir,
  };
}

function sanitise(name: string): string {
  let out = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (out.length > 64) out = out.slice(0, 64);
  return out || "file";
}

// ---------------------------------------------------------------- boards
//
// Multi-board lives in a plugin, but the core owns the board
// files, because a board is the app's data, not a plugin's.
// Layout, under the base folder (the folder holding Main's
// board.json):
//   board.json            — Main, the default board
//   boards/<sanitised>/   — every other board, one folder each:
//     board.json, display-name.txt, assets/, backups/
// A board folder's display name is kept in display-name.txt,
// because sanitise() turns spaces into underscores, and the
// list must show the name the user typed, not the folder.
// The current board is in app settings (see currentBoard),
// so it survives the Boards plugin being turned off.

function boardsDir(): string {
  return path.join(defaultBaseDir(), "boards");
}
function boardDisplayName(folder: string): string {
  try {
    const name = fs.readFileSync(path.join(folder, "display-name.txt"), "utf8").trim();
    if (name) return name;
  } catch { /* no display-name file: fall back to the folder */ }
  return path.basename(folder);
}
// Item counts by board file, cached on the file's mtime
// and size: listBoards runs on every board event, and
// re-reading + JSON-parsing every board's whole file
// just to count items is the cost the Boards panel pays
// on every save. A board only changes when it is saved,
// which moves its mtime, so a matching mtime + size
// means the count is still right.
const boardItemCountCache = new Map<string, { mtimeMs: number; size: number; count: number }>();
function boardItemCount(file: string): number {
  try {
    const st = fs.statSync(file);
    const cached = boardItemCountCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.count;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const count = Array.isArray(parsed.items) ? parsed.items.length : 0;
    boardItemCountCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, count });
    return count;
  } catch {
    boardItemCountCache.delete(file);
    return 0;
  }
}
function listBoards(): Array<{ name: string; current: boolean; items: number }> {
  const out: Array<{ name: string; current: boolean; items: number }> = [];
  const mainFile = defaultBoardPath();
  out.push({ name: "Main", current: !currentBoard || currentBoard === "Main", items: boardItemCount(mainFile) });
  const dir = boardsDir();
  let entries: string[] = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { entries = []; }
  for (const folder of entries) {
    const folderPath = path.join(dir, folder);
    const name = boardDisplayName(folderPath);
    out.push({ name, current: currentBoard === name, items: boardItemCount(path.join(folderPath, "board.json")) });
  }
  return out;
}
function emptyBoardJson(): string {
  return JSON.stringify({ items: [], camera: { x: 0, y: 0, zoom: 1 }, next_id: 1, next_group: 1, bg: "#FFFFFF", grid: "Dots" });
}
function guardBoards(): void {
  if (process.env.BOWERBIRD_BOARD_PATH || process.env.QB_BOARD_PATH) throw new Error("board switching is disabled when a board path is set");
}
function createBoard(name: unknown): { name: string } {
  guardBoards();
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean || clean.length > 64) throw new Error("board name must be 1 to 64 characters");
  if (clean === "Main") throw new Error("Main already exists");
  const existing = listBoards().map((b) => b.name.toLowerCase());
  if (existing.includes(clean.toLowerCase())) throw new Error("a board with that name already exists");
  const folder = path.join(boardsDir(), sanitise(clean));
  if (fs.existsSync(folder)) throw new Error("a board with that name already exists");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "board.json"), emptyBoardJson());
  fs.writeFileSync(path.join(folder, "display-name.txt"), clean);
  return { name: clean };
}
function switchBoard(name: unknown): { json: string; board_path: string; board_dir: string } {
  guardBoards();
  const target = name === "Main" ? null : (name as string | null);
  if (target !== null) {
    const found = listBoards().some((b) => b.name === target);
    if (!found) throw new Error("no such board");
  }
  currentBoard = target;
  saveAppSettings();
  const file = boardPath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  // Capped like the load: refuse an oversized board rather
  // than reading it whole, and never write a fresh board
  // over it — the throw leaves the current board in place.
  if (fs.existsSync(file) && fs.statSync(file).size > MAX_BOARD_JSON_BYTES) {
    throw new Error("board file too large to open (over 50 MB)");
  }
  let json: string | null = null;
  try { json = fs.readFileSync(file, "utf8"); } catch { /* new board */ }
  oversizedBoards.delete(path.resolve(dir));
  // A switch settles any outstanding offer for the old
  // board: its conflict no longer applies to the new one.
  externalChangeOffered = false;
  if (json === null) {
    json = emptyBoardJson();
    fs.writeFileSync(file, json);
  }
  return { json, board_path: file, board_dir: dir };
}
function renameBoard(oldName: unknown, newName: unknown): { name: string } {
  guardBoards();
  if (oldName === "Main") throw new Error("Main cannot be renamed");
  const clean = typeof newName === "string" ? newName.trim() : "";
  if (!clean || clean.length > 64 || clean === "Main") throw new Error("board name must be 1 to 64 characters and not Main");
  const existing = listBoards().map((b) => b.name.toLowerCase());
  if (existing.includes(clean.toLowerCase())) throw new Error("a board with that name already exists");
  const oldFolder = path.join(boardsDir(), sanitise(oldName as string));
  if (!fs.existsSync(oldFolder)) throw new Error("no such board");
  const newFolder = path.join(boardsDir(), sanitise(clean));
  fs.renameSync(oldFolder, newFolder);
  fs.writeFileSync(path.join(newFolder, "display-name.txt"), clean);
  if (currentBoard === oldName) { currentBoard = clean; saveAppSettings(); }
  return { name: clean };
}
function deleteBoard(name: unknown): { wasCurrent: boolean } {
  guardBoards();
  if (name === "Main") throw new Error("Main cannot be deleted");
  if (currentBoard === name) throw new Error("cannot delete the current board — switch to another board first");
  const folder = path.join(boardsDir(), sanitise(name as string));
  if (!fs.existsSync(folder)) throw new Error("no such board");
  fs.rmSync(folder, { recursive: true, force: true });
  return { wasCurrent: false };
}


// Backups live in electron/backups.ts. The factory reads the
// current board path through these, so a restore always writes
// the board the app is on now.
const { maybeBackup, listBackups, listAllBackups, restoreBackup, makeBackup } = createBackups({
  boardPath: () => boardPath(),
  boardItemCount: (file: string) => boardItemCount(file),
});

// Export and import live in electron/export.ts. The factory
// reads the install through these, so an export always
// snapshots the whole install as it is now: every board, the
// user-installed plugins, and the app state.
const { buildFullExportZip, importExport } = createExport({
  baseDir: () => defaultBaseDir(),
  userDataDir: () => app.getPath("userData"),
  currentBoardName: () => currentBoard,
  displayName: (dir: string) => boardDisplayName(dir),
  sanitise: (name: string) => sanitise(name),
});

// ---------------------------------------------------------------- window

function iconPath(): string | null {
  const file = path.join(__dirname, "..", "assets", "icon.png");
  return fs.existsSync(file) ? file : null;
}

function createWindow(): void {
  // Default size: 1280x850, centred in the work area (so it never
  // sits under the menu bar or the Dock). 1100x720 is also the
  // minimum size: the window cannot be resized smaller than this.
  // 800x600 was too small on a Mac screen: the board felt cramped
  // and the welcome board needed scrolling to be seen at all,
  // and 1200x800 still felt a little small, hence one more step up.
  const wa0 = screen.getPrimaryDisplay().workArea;
  // Screenshot override (not a user setting): BOWERBIRD_WINDOW_SIZE
  // e.g. 1440x900 makes the window fill the frame for App Store
  // screenshots. The 1100x720 minimum still applies to it.
  const sizeOverride = /^([0-9]+)x([0-9]+)$/.exec(process.env.BOWERBIRD_WINDOW_SIZE || "");
  // The minimum applies to the initial size too, not just to
  // later resizing: an override smaller than 1100x720 still opens
  // at 1100x720.
  const defaultWidth = Math.max(sizeOverride ? Number(sizeOverride[1]) : 1280, 1100);
  const defaultHeight = Math.max(sizeOverride ? Number(sizeOverride[2]) : 850, 720);
  const defaultX = wa0.x + Math.round((wa0.width - defaultWidth) / 2);
  const defaultY = wa0.y + Math.round((wa0.height - defaultHeight) / 2);
  win = new BaseWindow({
    width: defaultWidth,
    height: defaultHeight,
    minWidth: 1100,
    minHeight: 720,
    frame: false,
    title: "Bowerbird",
    backgroundColor: "#ffffff",
    ...(iconPath() ? { icon: iconPath() as string } : {}),
  });
  boardView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.contentView.addChildView(boardView);
  // The microphone, for voice-note recording (and any plugin
  // that records): Electron denies media by default, so grant
  // it for this app's own board view. The grant is for media
  // only, and this view loads no remote origin — the board is
  // served locally, so there is nothing else to grant it to.
  // On macOS the OS still asks the user for microphone access
  // the first time, and a packaged build needs the
  // audio-input entitlement for that prompt to succeed.
  boardView.webContents.session.setPermissionCheckHandler((_wc, permission) => permission === "media");
  boardView.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === "media");
  });
  const bounds = win.getContentBounds();
  boardView.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
  if (process.env.ELECTRON_RENDERER_URL) {
    boardView.webContents.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    boardView.webContents.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }
  win.on("resize", () => {
    if (!win || !boardView) return;
    const b = win.getContentBounds();
    // Enforce the minimum in code, not just via minWidth/minHeight:
    // a programmatic resize (and, on bare X11, a window-manager
    // resize) can bypass the option, but it cannot bypass this.
    // Clamping triggers one more resize event, which then passes
    // this check and updates the board view.
    if (b.width < 1100 || b.height < 720) {
      win.setBounds({ x: b.x, y: b.y, width: Math.max(b.width, 1100), height: Math.max(b.height, 720) });
      return;
    }
    boardView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
  });
  win.on("closed", () => {
    win = null;
    boardView = null;
  });
  win.setBounds({
    x: defaultX,
    y: defaultY,
    width: defaultWidth,
    height: defaultHeight,
  });
}

// ---------------------------------------------------------------- plugins

// Plugin discovery (see PLUGIN_API.md). Order matters: the first
// plugin with a given id wins, and duplicates are skipped.
//   1. BOWERBIRD_PLUGINS_DIR, if set (development / testing)
//   2. The user plugins folder next to the board data
//   3. Bundled plugins inside the app (app/plugins, or plugins/
//      next to the repo root when running from source)
// A plugin is a subfolder with a manifest.json. Invalid manifests
// are skipped, never fatal: one bad plugin must not break the list.
const pluginDirs = new Map<string, string>(); // id -> folder, refreshed by listPlugins

// The host gate token for bowerbird:set-plugin-enabled (see
// the handler below): a random value main hands to the board
// view's host once per page, which the host passes back on
// every enabled-map write. A plugin calling the bridge
// directly has no token, so main refuses it.
let pluginGateToken: string | null = null;
let pluginGateClaimedBy: WebContents | null = null;

function listPlugins(): Array<Record<string, unknown>> {
  const enabled = loadPluginEnabled();
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  pluginDirs.clear();
  for (const { dir, source } of pluginCandidates()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // Folder does not exist yet: fine, not an error.
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const folder = path.join(dir, entry.name);
      let manifest: Record<string, unknown>;
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf8"));
      } catch {
        continue; // No manifest, or broken JSON: skip, do not fail the list.
      }
      if (!manifest || typeof manifest.id !== "string" || !/^[a-z0-9-]+$/.test(manifest.id)) continue;
      if (typeof manifest.name !== "string" || typeof manifest.version !== "string") continue;
      if (typeof manifest.apiVersion !== "string" || typeof manifest.main !== "string") continue;
      if (seen.has(manifest.id)) continue; // First place wins.
      seen.add(manifest.id);
      pluginDirs.set(manifest.id, folder);
      out.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        apiVersion: manifest.apiVersion,
        description: typeof manifest.description === "string" ? manifest.description : "",
        permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [],
        main: manifest.main,
        styles: Array.isArray(manifest.styles) ? manifest.styles : [],
        contributions: manifest.contributions && typeof manifest.contributions === "object" ? manifest.contributions : {},
        source,
        enabled: enabled[manifest.id] === true,
      });
    }
  }
  return out;
}

// A plaintext key from an older version is moved into the
// secure store on startup, or removed when there is no
// secure store to move it to. The outcome is kept for the
// AI settings UI, so a removed key is explained there
// instead of silently vanishing.
let secureMigration: { migrated: string[]; removed: string[] } | null = null;
async function migrateSecureStoreAtStartup(): Promise<void> {
  try {
    const outcome = await migrateSecureStore();
    if (outcome.migrated.length > 0 || outcome.removed.length > 0) {
      secureMigration = outcome;
    }
  } catch {
    // A store that cannot even be read stays as it is;
    // the next read treats it as empty.
  }
}

// The context index is capped by total size: the renderer
// hands the whole index over IPC, and an unbounded one must
// not be written to disk. 10 MB is far above a real index.
const MAX_CONTEXT_INDEX_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------- IPC

// Security boundaries for the renderer. The renderer (and any
// plugin running in it) can call the bridge, so the main process
// is the only place a path or URL check can be enforced:
//  - app-file: only board files and app assets are served.
//    Without this, any renderer code could fetch
//    app-file:///etc/passwd or a private key and read it
//    through the scheme, bypassing the plugin files:read
//    permission entirely (the scheme has no permission check).
//    Legitimate media is always board-owned: dropped files
//    are copied into boardDir()/assets, the welcome board
//    lives in boardDir().
//  - openExternal: https URLs open in the browser; anything
//    else must be a board-local file (a PDF, image or video
//    card). A shared board must not be able to make a click
//    on what looks like a web link open a local app or script.
//  - fetchPreview: only public http(s) URLs. A link card is
//    user-initiated, but a shared board or a pasted URL must
//    not turn the main process into a probe for localhost
//    or private-network services. This blocks IP literals
//    and localhost names; a DNS name that resolves to a
//    private address after this check (DNS rebinding) is
//    still out of scope, and is noted in PLUGIN_API.md.
//  - Path-taking handlers (read-text-file, file-size,
//    check-file, embed-file) only ever touch board-local
//    files. A plugin runs in the same renderer as the app,
//    so it can call the bridge directly and bypass the
//    PluginContext permission checks; the main process
//    must therefore never trust a renderer-supplied path
//    to reach outside the board. Files the user drops from
//    elsewhere arrive as bytes (embed-file-bytes) or are
//    read with the File API in the renderer — never as a
//    path the main process is asked to open.
//  - Plugin storage is keyed by a caller-supplied plugin
//    id, and the main process cannot tell which plugin is
//    calling: the ids are a contract, not a boundary (see
//    PLUGIN_API.md). The one exception is the AI plugin's
//    API key, which the renderer never sees: it is stored
//    and read in the main process, and ai-chat looks it up
//    there. Installing a plugin is therefore running its
//    code with the app's privileges — the install UI says
//    so, and only trusted plugins should be installed.
function isBoardLocal(filePath: string): boolean {
  try {
    // Resolve symlinks first: a symlink inside the board
    // folder pointing outside (e.g. assets/x -> ~/.ssh) would
    // otherwise pass the lexical check and let a board-local
    // reader follow it out. realpathSync throws for a path
    // that does not exist yet, so fall back to the lexical
    // check then — a missing file cannot be read anyway.
    // The roots are resolved the same way, so a board dir
    // reached through a symlink still matches.
    const real = (p: string): string => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const resolved = real(filePath);
    for (const root of [boardDir(), assetsDir()]) {
      const r = real(root);
      if (resolved === r || resolved.startsWith(r + path.sep)) return true;
    }
  } catch { /* not a path: not board-local */ }
  return false;
}

function registerIpc(): void {
  ipcMain.handle("bowerbird:load-board", () => {
    const file = boardPath();
    const dir = path.dirname(file);
    // Always fill in missing welcome files, not only on first
    // run: a board created before the welcome files existed,
    // or a board whose files were deleted, otherwise stays
    // broken forever — the image shows nothing, audio and
    // video play nothing, and nothing ever repairs it.
    // installShowcaseAssets only repairs missing or
    // truncated files, so this never overwrites a user's
    // own files.
    const showcase = installShowcaseAssets(dir);
    // Capped like the save: refuse a board over 50 MB
    // rather than reading it whole into the renderer. The
    // throw reaches the renderer as a load error (it falls
    // back to a welcome board in memory), and the board is
    // marked oversized so the guard below refuses a save of
    // that fallback over the real file.
    let overCap = false;
    try { overCap = fs.statSync(file).size > MAX_BOARD_JSON_BYTES; } catch { overCap = false; }
    if (overCap) {
      oversizedBoards.add(path.resolve(dir));
      throw new Error("board file too large to open (over 50 MB)");
    }
    let json: string | null = null;
    try {
      json = fs.readFileSync(file, "utf8");
    } catch {
      json = null;
    }
    oversizedBoards.delete(path.resolve(dir));
    // One-time migration: the welcome video was Theora (.ogv),
    // which Chromium cannot play inline, and is now H.264 (.mp4).
    // An existing board pointing at the old file gets the new
    // file installed and its reference rewritten, so it plays in
    // the board without the user having to reset their board.
    if (json && json.includes("welcome-video.ogv")) {
      const src = path.join(assetsDir(), "welcome-video.mp4");
      const dest = path.join(dir, "welcome-video.mp4");
      try {
        if (fs.existsSync(src) && !fs.existsSync(dest)) fs.copyFileSync(src, dest);
        if (fs.existsSync(dest)) {
          json = json.split("welcome-video.ogv").join("welcome-video.mp4");
          fs.writeFileSync(file, json);
          // The app wrote this, not an external writer: record
          // it so the watcher does not treat it as one.
          setLastSaved(dir, json);
        }
      } catch { /* old reference stays, video still opens outside */ }
    }
    // Baseline for the live-follow guard in save-board: the
    // content the app last read or wrote. A save that finds
    // different content on disk knows an external writer
    // changed it since.
    if (json) setLastSaved(dir, json);
    // A reload settles any outstanding offer: the disk board
    // is the live board now, so there is nothing to resolve.
    externalChangeOffered = false;
    // Crash recovery: the journal holds edits board.json
    // does not — a kill, a crash, or a refused save since
    // the last save landed. No board file at all plus a
    // journal means the very first save never landed.
    // The renderer offers to restore it at launch.
    const rec = readRecovery(dir);
    const recovery = {
      hasRecovery: rec !== null && (json === null || recoveryDiffers(dir, json)),
      savedAt: rec !== null && (json === null || recoveryDiffers(dir, json)) ? rec.savedAt : null,
    };
    // Freeze the journal while the offer is outstanding (see
    // recoveryPending above): a background save after this
    // load must not overwrite or clear it before the user
    // chooses. A load with no recovery unfreezes the folder.
    if (recovery.hasRecovery) recoveryPending.add(dir);
    else recoveryPending.delete(dir);
    // The renderer gets the board with relative asset paths
    // resolved against its folder, so a board carried over
    // from another machine loads with absolute paths it can
    // serve. The baseline stays the raw on-disk content,
    // or the guard would mistake the resolution for an
    // external edit and refuse the next save.
    const resolvedJson = json ? resolveBoardAssetPaths(json, dir) : json;
    return { json: resolvedJson, board_path: file, board_dir: dir, panelOrder: [...panelOrder], buildId: buildId(), recovery, ...showcase };
  });

  // A save may only name a board folder: the default
  // board's folder, a folder under boards/, or the board
  // the app is on now (which covers a board path set by
  // the environment in tests). Anything else — a path the
  // renderer invented — is refused, so a save can never
  // write outside the boards.
  function isBoardDir(dir: unknown): dir is string {
    if (typeof dir !== "string" || dir === "") return false;
    const resolved = path.resolve(dir);
    if (resolved === path.resolve(boardDir())) return true;
    if (resolved === path.resolve(defaultBaseDir())) return true;
    return path.dirname(resolved) === path.resolve(boardsDir());
  }
  function resolveSaveDir(dir: unknown): string {
    if (dir === undefined || dir === null) return boardDir();
    if (isBoardDir(dir)) return path.resolve(dir);
    throw new Error("save-board: not a board folder");
  }

  // Write the board JSON to disk (tmp + rename), with the
  // live-follow guard. Returns false when an external
  // writer changed the file since the app last read or
  // wrote it — the caller's board is stale and must reload
  // instead of overwriting. Returns "too-large" when the
  // board itself is over the 50 MB cap: that is not an
  // outside edit, and the renderer must say so instead of
  // opening the conflict dialog for it. The write goes to
  // the board the save was taken from (dir), not to
  // whichever board is current when the write lands: a save
  // dispatched before a board switch must not land in the
  // new board's file. Shared by the async save and the
  // synchronous unload flush.
  function saveBoardJson(json: string, dir?: unknown): boolean | "too-large" {
    // Every other write path is capped (embed-file-bytes is
    // 50 MB); a 2,000-card board is ~300 KB, so the same cap
    // here leaves absurd saves no room to block the main
    // process or fill the disk in one call. Counted in bytes,
    // like the load cap: json.length counts UTF-16 code units,
    // so a board of astral-plane characters could pass a
    // length check and still be over the cap on disk.
    if (Buffer.byteLength(json, "utf8") > MAX_BOARD_JSON_BYTES) return "too-large";
    const targetDir = resolveSaveDir(dir);
    // A board refused at load for being over the cap: the
    // renderer holds a welcome board in memory, and saving
    // it must not overwrite the oversized file. The refusal
    // is itself an offer, like the live-follow guard below:
    // the renderer shows the dialog, and "keep mine"
    // resolves it — without the flag the resolve throws and
    // the dialog strands with saves blocked.
    if (oversizedBoards.has(path.resolve(targetDir))) {
      externalChangeOffered = true;
      return false;
    }
    const file = path.join(targetDir, "board.json");
    // Live-follow guard: if the file on disk changed since the
    // app last read or wrote it, an external writer (the CLI
    // agent, a script) changed it. Overwriting would silently
    // lose that edit — the race the 300 ms watcher debounce
    // used to leave open. Do not write; record the disk
    // content and return false, so the renderer knows the
    // save was refused and reloads the disk board itself,
    // with its unsaved edits preserved in the recovery
    // journal (see electron/recovery.ts). The old code sent
    // board-changed-external here, but that event could
    // land before the renderer's save promise resolved, so
    // the reload discarded the edits before the refusal
    // was even known — the toast then said "Board updated
    // on disk" for work the user had just lost.
    try {
      // Stat first: a board.json over the cap cannot be
      // compared without reading it whole. Refuse the save
      // instead, and offer the dialog like any other
      // refusal — the resolve re-checks the cap before it
      // reads, so keep-mine fails gracefully too.
      if (fs.statSync(file).size > MAX_BOARD_JSON_BYTES) {
        externalChangeOffered = true;
        return false;
      }
      const onDisk = fs.readFileSync(file, "utf8");
      if (lastSavedFor(targetDir) !== null && onDisk !== lastSavedFor(targetDir)) {
        // The guard stays armed: do not re-baseline here.
        // The renderer's reload (or its "keep mine") is
        // what re-baselines — a save dispatched between
        // the refusal and the reload landing must still
        // refuse, or it would overwrite the outside edit.
        // The refusal is itself an offer: the renderer
        // shows the dialog, and "keep mine" resolves it.
        externalChangeOffered = true;
        if (boardWatchTimer) { clearTimeout(boardWatchTimer); boardWatchTimer = null; }
        return false;
      }
    } catch { /* no file yet: first save proceeds */ }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, file);
    setLastSaved(targetDir, json);
    // A fresh board has no folder until this first save, so a
    // watcher started at launch could not attach then — start
    // it now that the folder exists.
    if (!boardWatcher && targetDir === path.resolve(boardDir())) startBoardWatcher();
    maybeBackup(targetDir, json);
    return true;
  }

  ipcMain.handle("bowerbird:save-board", (_event, json: string, dir?: unknown) => {
    return saveBoardJson(json, dir);
  });

  // "Keep my changes" after an external edit: the disk
  // board is the one being kept over, so back it up first
  // (Versions), then re-baseline the guard to the disk
  // content so the next save can land. The board file
  // itself is untouched — the next save overwrites it.
  ipcMain.handle("bowerbird:resolve-external-change", () => {
    // Only while an offer is outstanding: a bare call would
    // re-baseline the guard over an outside edit the user
    // never saw, silently dropping it from the live board.
    if (!externalChangeOffered) throw new Error("no external change to resolve");
    const dir = boardDir();
    const file = boardPath();
    try {
      // Stat first, like the save guard: an oversized board
      // must not be read whole just to re-baseline over it.
      if (fs.statSync(file).size > MAX_BOARD_JSON_BYTES) return false;
      const onDisk = fs.readFileSync(file, "utf8");
      try { makeBackup(dir, onDisk); } catch { /* the resolution still proceeds */ }
      setLastSaved(dir, onDisk);
      externalChangeOffered = false;
      if (boardWatchTimer) { clearTimeout(boardWatchTimer); boardWatchTimer = null; }
      return true;
    } catch {
      return false;
    }
  });

  // Unload flush: an async invoke may not complete before
  // the window closes, so a camera move made just before
  // quitting would be lost. Only the unload flush uses
  // this; ordinary saves stay async.
  ipcMain.on("bowerbird:save-board-sync", (event, json: string, dir?: unknown) => {
    // The sync flush only needs landed / not landed: a
    // "too-large" board did not land, same as a refusal.
    event.returnValue = saveBoardJson(json, dir) === true;
  });

  // Delete/reset: remove everything saved in the whiteboard — the
  // board file and every board-owned file in its assets folder
  // (dropped images, PDFs, audio, video) — then reinstall the
  // showcase assets so a fresh welcome board can be built.
  // App settings (e.g. the corner) are NOT touched: they are not
  // board data. Returns the PDF size for the fresh welcome board.
  // Destructive: the caller must pass { confirmed: true } after
  // its own two-click confirmation. A bare bridge call without
  // it is refused, so no plugin can wipe the board silently.
  ipcMain.handle("bowerbird:reset-board", (_event, opts?: { confirmed?: boolean }) => {
    if (opts?.confirmed !== true) throw new Error("reset-board needs confirmation");
    const file = boardPath();
    const dir = path.dirname(file);
    try { makeBackup(dir, fs.readFileSync(file, "utf8")); } catch { /* reset still proceeds */ }
    try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
    try { fs.rmSync(path.join(dir, "assets"), { recursive: true, force: true }); } catch { /* already gone */ }
    return installShowcaseAssets(dir);
  });

  // Factory reset: wipe everything the app has saved, so it boots
  // as if freshly installed — every board and its assets and
  // backups, every user-installed plugin, the app settings, the
  // plugin on/off state, all plugin storage and all secure storage
  // (API keys). The bundled plugins ship in the app bundle, so
  // they are untouched. The showcase assets are reinstalled so a
  // fresh welcome board can be built. The renderer reloads after
  // this returns, so the fresh defaults load.
  // Destructive: the caller must pass { confirmed: true } after
  // its own two-click confirmation (see reset-board above).
  ipcMain.handle("bowerbird:factory-reset", (_event, opts?: { confirmed?: boolean }) => {
    if (opts?.confirmed !== true) throw new Error("factory reset needs confirmation");
    const base = defaultBaseDir();
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* already gone */ }
    const userPlugins = process.env.BOWERBIRD_PLUGINS_DIR
      ?? path.join(process.env.XDG_DATA_HOME ?? path.join(process.env.HOME || ".", ".local", "share"), "bowerbird", "plugins");
    try { fs.rmSync(userPlugins, { recursive: true, force: true }); } catch { /* already gone */ }
    for (const file of [appSettingsPath(), pluginEnabledPath(), pluginStoragePath(), secureStoragePath()]) {
      try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
    }
    installShowcaseAssets(base);
    return { ok: true };
  });

  // Media diagnostic: for a given board path, report
  // whether the board copy exists and its size, whether
  // the bundle copy exists and its size, and both paths —
  // so a user can report exactly which link in the chain
  // fails on their machine, instead of "File missing".
  ipcMain.handle("bowerbird:check-file", (_event, filePath: string) => {
    if (!isBoardLocal(filePath)) throw new Error("not a board-local file");
    const statOf = (file: string): { size: number; mtimeMs: number } => { try { const s = fs.statSync(file); return { size: s.size, mtimeMs: s.mtimeMs }; } catch { return { size: -1, mtimeMs: 0 }; } };
    const bundle = path.join(assetsDir(), path.basename(String(filePath)));
    return {
      path: String(filePath),
      exists: fs.existsSync(filePath),
      size: statOf(filePath).size,
      mtimeMs: statOf(filePath).mtimeMs,
      bundlePath: bundle,
      bundleExists: fs.existsSync(bundle),
      bundleSize: statOf(bundle).size,
    };
  });

  ipcMain.handle("bowerbird:set-watched-sources", (_event, paths: unknown) => {
    if (!Array.isArray(paths)) return false;
    const next = new Set<string>();
    for (const p of paths) {
      if (typeof p !== "string") continue;
      // Board-local only: the renderer must never be able to
      // make the main process watch — and stat — a file
      // outside the board.
      if (isBoardLocal(p)) next.add(path.resolve(p));
    }
    watchedSources = next;
    // Restart the watcher on every registration, not just when
    // it is missing: a backup restore deletes the assets
    // folder and recreates it, and fs.watch follows the old
    // inode, so a watcher started before the restore never
    // fires again. Restarting re-resolves the live folder.
    // Any event pending in the 300 ms debounce is dropped
    // here, but syncWatchedSources runs refreshStaleSources
    // right after this resolves, so a missed edit is still
    // caught by the stat comparison.
    startSourceWatcher();
    return true;
  });

  // Visual Library folder: a user's personal collection of images
  // and PDFs, next to the board (board/library/). Listing and
  // copying are scoped to this one folder only: a plugin never gets
  // an arbitrary path to list or an arbitrary destination to copy to.
  function libraryDir(): string {
    return path.join(boardDir(), "library");
  }
  const LIBRARY_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".pdf"]);
  ipcMain.handle("bowerbird:list-library", () => {
    const dir = libraryDir();
    const items: Array<{ name: string; path: string; relativePath: string; ext: string; kind: string; category: string | null; size_bytes: number; mtime_ms: number }> = [];
    const folderCounts = new Map<string, number>();
    const folders: string[] = [];
    // Recursive walk, sorted, capped at 1000 items. A category is
    // an immediate subfolder of the library: a file's category is
    // the first segment of its path under the library, or null
    // for files in the library root (shown as Uncategorized).
    // Empty folders still appear as categories, so a category a
    // user just created is visible before anything is put in it.
    const walk = (current: string, relBase: string): void => {
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (ent.name.startsWith(".")) continue;
        const full = path.join(current, ent.name);
        const rel = relBase ? path.join(relBase, ent.name) : ent.name;
        if (ent.isDirectory()) {
          if (!relBase) folders.push(ent.name);
          walk(full, rel);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!LIBRARY_EXTS.has(ext)) continue;
          if (items.length >= 1000) return;
          let st: fs.Stats;
          try { st = fs.statSync(full); } catch { continue; }
          const category = relBase ? relBase.split(path.sep)[0] : null;
          if (category) folderCounts.set(category, (folderCounts.get(category) || 0) + 1);
          items.push({
            name: ent.name,
            path: full,
            relativePath: rel.split(path.sep).join("/"),
            ext,
            kind: ext === ".pdf" ? "pdf" : "image",
            category,
            size_bytes: st.size,
            mtime_ms: st.mtimeMs,
          });
        }
      }
    };
    walk(dir, "");
    folders.sort();
    const categories = folders.map((name) => ({ name, count: folderCounts.get(name) || 0 }));
    const uncategorizedCount = items.filter((it) => it.category === null).length;
    return { path: dir, items, categories, uncategorizedCount };
  });
  ipcMain.handle("bowerbird:create-library-category", (_event, name: unknown) => {
    if (typeof name !== "string") throw new Error("category name must be a string");
    const clean = name.trim();
    if (!clean || clean.length > 100) throw new Error("category name is empty or too long");
    if (clean.includes("/") || clean.includes("\\") || clean.includes("..") || clean.startsWith(".")) {
      throw new Error("category name must be a single folder name");
    }
    if (clean.toLowerCase() === "all" || clean.toLowerCase() === "uncategorized") {
      throw new Error("All and Uncategorized are reserved");
    }
    const dir = path.join(libraryDir(), clean);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });

  ipcMain.handle("bowerbird:move-library-item", (_event, relativePath: unknown, category: unknown) => {
    // Move a library file to another category (a subfolder), or to
    // the library root when category is null (Uncategorized).
    // Scoped: the source must already be inside the library, the
    // destination stays inside it, and only library extensions move.
    if (typeof relativePath !== "string" || !relativePath || relativePath.startsWith("/") || relativePath.includes("..")) {
      throw new Error("invalid library path");
    }
    const lib = libraryDir();
    const src = path.join(lib, relativePath);
    if (!src.startsWith(lib + path.sep)) throw new Error("source is outside the library");
    const ext = path.extname(src).toLowerCase();
    if (!LIBRARY_EXTS.has(ext)) throw new Error("not a library file");
    let st: fs.Stats;
    try { st = fs.statSync(src); } catch { throw new Error("library file not found"); }
    if (!st.isFile()) throw new Error("not a file");
    let destDir = lib;
    if (category !== null && category !== undefined) {
      if (typeof category !== "string") throw new Error("category must be a string or null");
      const clean = category.trim();
      if (!clean || clean.length > 100 || clean.includes("/") || clean.includes("\\") || clean.includes("..") || clean.startsWith(".")) {
        throw new Error("category name must be a single folder name");
      }
      if (clean.toLowerCase() === "all" || clean.toLowerCase() === "uncategorized") {
        throw new Error("All and Uncategorized are reserved");
      }
      destDir = path.join(lib, clean);
      fs.mkdirSync(destDir, { recursive: true });
    }
    const base = path.basename(src);
    let dest = path.join(destDir, base);
    if (dest === src) return relativePath.split(path.sep).join("/");
    // Deduplicate like embedFile: stem-1, stem-2, …
    if (fs.existsSync(dest)) {
      const stem = path.basename(base, ext);
      let n = 1;
      do { dest = path.join(destDir, `${stem}-${n}${ext}`); n += 1; } while (fs.existsSync(dest));
    }
    fs.renameSync(src, dest);
    return path.relative(lib, dest).split(path.sep).join("/");
  });

  // Embed a file the user dropped from outside the board.
  // It arrives as bytes, never as a path: a path the main
  // process is asked to open could point anywhere on disk,
  // while bytes can only be content the renderer already
  // holds (a dropped File). The name is sanitised and
  // deduplicated like embed-file.
  ipcMain.handle("bowerbird:embed-file-bytes", (_event, name: string, data: ArrayBuffer | Uint8Array) => {
    if (typeof name !== "string" || !name) throw new Error("embed needs a file name");
    const buf = Buffer.from(data as ArrayBuffer);
    // Same 50 MB cap as read-file-base64: an unbounded buffer
    // lets a hostile plugin fill the disk or OOM the main process.
    if (buf.length > 50 * 1024 * 1024) throw new Error("file too large to embed");
    const assets = path.join(boardDir(), "assets");
    fs.mkdirSync(assets, { recursive: true });
    const clean = sanitise(path.basename(name));
    let dest = path.join(assets, clean);
    let n = 1;
    while (fs.existsSync(dest)) {
      const ext = path.extname(clean);
      const stem = path.basename(clean, ext);
      dest = path.join(assets, ext ? `${stem}-${n}${ext}` : `${stem}-${n}`);
      n += 1;
    }
    fs.writeFileSync(dest, buf);
    return dest;
  });

  ipcMain.handle("bowerbird:embed-file", (_event, filePath: string) => {
    // Board-local only: the source must already be a board
    // file. A renderer-supplied path to anywhere else would
    // let any plugin copy an arbitrary local file into the
    // board, where the board-local readers could then read
    // it. Files dropped from outside the board arrive as
    // bytes instead (bowerbird:embed-file-bytes).
    if (!isBoardLocal(filePath)) throw new Error("not a board-local file");
    const assets = path.join(boardDir(), "assets");
    fs.mkdirSync(assets, { recursive: true });
    const resolved = path.resolve(filePath);
    const resolvedAssets = path.resolve(assets);
    if (resolved.startsWith(resolvedAssets + path.sep)) return filePath;
    const clean = sanitise(path.basename(filePath));
    let dest = path.join(assets, clean);
    let n = 1;
    while (fs.existsSync(dest)) {
      const ext = path.extname(clean);
      const stem = path.basename(clean, ext);
      dest = path.join(assets, ext ? `${stem}-${n}${ext}` : `${stem}-${n}`);
      n += 1;
    }
    // Capped like embed-file-bytes: the copy lands in the
    // board's assets, where board-local readers can then
    // serve it, so an unbounded copy is an unbounded board.
    if (fs.statSync(filePath).size > 50 * 1024 * 1024) throw new Error("file too large to embed");
    fs.copyFileSync(filePath, dest);
    return dest;
  });

  ipcMain.handle("bowerbird:read-text-file", (_event, filePath: string) => {
    if (!isBoardLocal(filePath)) throw new Error("not a board-local file");
    // Capped like read-file-base64 below it: a text read
    // hands the whole file to the renderer as a string.
    if (fs.statSync(filePath).size > 50 * 1024 * 1024) throw new Error("file too large to read as text");
    return fs.readFileSync(filePath, "utf8");
  });
  // Data-URL fallback for media: if the app-file scheme
  // fails to serve a file in a given run (the Mac dev-run
  // failure, where files exist and open in Preview but
  // never render in the board), the renderer can still
  // load the file by reading it here and using a data:
  // URL instead. Same board-local check as app-file, and
  // a 50 MB cap so a huge video does not blow up the
  // renderer with a base64 string.
  ipcMain.handle("bowerbird:read-file-base64", (_event, filePath: string) => {
    if (!isBoardLocal(filePath)) throw new Error("not a board-local file");
    const size = fs.statSync(filePath).size;
    if (size > 50 * 1024 * 1024) throw new Error("file too large for inline loading");
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || "application/octet-stream";
    return { mime, base64: fs.readFileSync(filePath).toString("base64") };
  });
  ipcMain.handle("bowerbird:file-size", (_event, filePath: string) => {
    if (!isBoardLocal(filePath)) throw new Error("not a board-local file");
    return fs.statSync(filePath).size;
  });
  // Context search (local ML, see electron/context.ts).
  // Image and video-frame embeddings and audio labels are
  // computed here, in the main process, where the models
  // run. The renderer only sends board-local paths, frame
  // data URLs, or decoded audio samples, and gets back
  // embeddings and labels — never the other way round.
  ipcMain.handle("bowerbird:context-embed-image", async (_event, filePath: string) => {
    if (!isBoardLocal(filePath)) throw new Error("not a board-local file");
    return context.embedImageFile(app, filePath);
  });
  ipcMain.handle("bowerbird:context-embed-frame", async (_event, dataUrl: string) => {
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) throw new Error("not an image data URL");
    // Real frames are 224x224 JPEGs, tens of KB: a multi-MB
    // data URL would be decoded and written to disk uncapped.
    if (dataUrl.length > 2000000) throw new Error("frame data URL too large");
    return context.embedImageDataUrl(app, dataUrl);
  });
  ipcMain.handle("bowerbird:context-embed-text", async (_event, text: string) => {
    if (typeof text !== "string" || text.length > 500) throw new Error("text too long");
    return context.embedText(app, text);
  });
  ipcMain.handle("bowerbird:context-classify-audio", async (_event, pcm: Float32Array | number[]) => {
    if (!pcm || pcm.length > 16000 * 60) throw new Error("audio too long for classification");
    return context.classifyAudio(app, pcm);
  });
  // Speech transcription (local Whisper, see electron/context.ts):
  // the renderer decodes the recording to 16kHz mono samples
  // (Node has no AudioContext to decode with) and the main
  // process runs the model on them. Ten minutes bounds a
  // runaway recording; longer ones keep the audio, just
  // without a transcript.
  ipcMain.handle("bowerbird:transcribe-audio", async (_event, pcm: Float32Array | number[]) => {
    if (!pcm || pcm.length > 16000 * 600) throw new Error("audio too long for transcription");
    return context.transcribeAudio(app, pcm);
  });
  // Context index persistence: one JSON file next to the
  // board, keyed by media path, so a board that is already
  // indexed does not re-run the models on every launch.
  ipcMain.handle("bowerbird:context-index-load", () => {
    try {
      const file = path.join(boardDir(), "context-index.json");
      if (!fs.existsSync(file)) return {};
      // Capped like the write (MAX_CONTEXT_INDEX_BYTES):
      // an unbounded index must not be parsed into memory.
      if (fs.statSync(file).size > MAX_CONTEXT_INDEX_BYTES) return {};
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch { return {}; }
  });
  function writeContextIndex(index: unknown, dir?: unknown): boolean {
    // A save dispatched before a board switch must not land
    // in the new board's file: the renderer passes the folder
    // the index was taken from, and a save whose folder is no
    // longer current is dropped. A save with no folder (an old
    // caller) still writes, as before.
    if (typeof dir === "string" && dir !== "" && path.resolve(dir) !== path.resolve(boardDir())) return false;
    try {
      const file = path.join(boardDir(), "context-index.json");
      const text = JSON.stringify(index);
      // The renderer hands the whole index over IPC: refuse
      // an unbounded one rather than writing it to disk. A
      // refused save only costs a re-index next launch — the
      // in-memory index keeps working for this session.
      if (Buffer.byteLength(text, "utf8") > MAX_CONTEXT_INDEX_BYTES) return false;
      // Write to a temp file, then rename: a crash or
      // full disk during a direct write leaves a
      // truncated index, which forces a full reindex
      // next launch. A rename is atomic on one volume.
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
      return true;
    } catch { return false; }
  }
  ipcMain.handle("bowerbird:context-index-save", (_event, index: unknown, dir: unknown) => writeContextIndex(index, dir));
  // Synchronous twin of the save above, for the
  // beforeunload flush: an async invoke may not
  // complete before the window closes, so a batch
  // indexed just before quitting could be lost.
  // Only the unload flush uses this; ordinary saves
  // stay async.
  ipcMain.on("bowerbird:context-index-save-sync", (event, index: unknown, dir: unknown) => {
    event.returnValue = writeContextIndex(index, dir);
  });

  ipcMain.handle("bowerbird:fetch-preview", async (_event, url: string) => {
    // Redirects are followed hop by hop in fetchPublic, which
    // validates each target BEFORE the request goes out: the
    // old code let fetch follow them and only checked where it
    // landed, by which time a 307/308 had already reached a
    // private host.
    const res = await fetchPublic(url, fetch, {
      headers: { "User-Agent": "Bowerbird/0.1" },
      timeoutMs: 6000,
    });
    // Read at most 300 KB: the meta tags sit at the top of the
    // document, and a hostile page must not OOM the main
    // process with a multi-GB body that only gets sliced after.
    const { text } = await readCappedText(res, 300000);
    const image = resolveHttpUrl(
      metaContent(text, "og:image") || metaContent(text, "twitter:image") || metaContent(text, "og:image:secure_url"),
      url
    );
    let icon = resolveHttpUrl(linkHref(text, ["icon", "apple-touch-icon"]), url);
    if (!icon) {
      try {
        icon = `https://${new URL(url).hostname}/favicon.ico`;
      } catch {
        icon = null;
      }
    }
    return {
      title: metaContent(text, "og:title") || metaContent(text, "twitter:title") || tagContent(text, "title"),
      description: metaContent(text, "og:description") || metaContent(text, "twitter:description") || metaContent(text, "description"),
      image,
      icon,
    };
  });

  ipcMain.handle("bowerbird:open-external", (_event, target: string) => {
    if (typeof target !== "string" || !target) throw new Error("nothing to open");
    if (/^https?:\/\//.test(target)) return shell.openExternal(target);
    // Feedback: the Settings feedback box opens the tester's
    // mail app with a prefilled message to the maker. Only
    // this one address is allowed — the address must match
    // FEEDBACK_EMAIL in src/ui/settings.ts — so nothing else can
    // use the channel to open a compose window. Opening a
    // composer sends nothing by itself; the tester still
    // presses Send in their mail app. The query is parsed,
    // not prefix-checked: a bare prefix would let any plugin
    // add cc/bcc recipients to a compose window sent from the
    // user's mail account, and the feedback box only ever
    // sends subject + body.
    if (/^mailto:/i.test(target)) {
      let mailto: URL;
      try {
        mailto = new URL(target);
      } catch {
        throw new Error("not a valid mailto address");
      }
      const params = [...mailto.searchParams.keys()];
      if (mailto.pathname !== "wren7762@gmail.com" || params.some((k) => k !== "subject" && k !== "body")) {
        throw new Error("not the feedback address");
      }
      return shell.openExternal(target);
    }
    // Local files: only board-local files (see isBoardLocal).
    // A file:// URL is unwrapped first, so file:///etc/passwd
    // does not slip past the check as a non-https string.
    // A .psd or .ai opens in an editor on a Mac when one is
    // installed (see open-with.ts) — the bare default, Preview,
    // flattens both formats into a plain image.
    let local = target;
    if (target.startsWith("file://")) {
      try { local = decodeURIComponent(new URL(target).pathname); } catch { throw new Error("not a board-local file"); }
    }
    if (isBoardLocal(local)) return openBoardFile(local, { openDefault: (p) => shell.openPath(p) });
    throw new Error("not a public web address or a board-local file");
  });
  ipcMain.handle("bowerbird:get-app-settings", () => ({ corner: cornerReveal, panelOrder: [...panelOrder], panelWidth, dockVisible, hardwareAcceleration, shortcuts: { ...shortcuts } }));
  ipcMain.handle("bowerbird:list-boards", () => {
    return listBoards();
  });
  ipcMain.handle("bowerbird:create-board", (_event, name: unknown) => createBoard(name));
  ipcMain.handle("bowerbird:switch-board", (_event, name: unknown) => { const out = switchBoard(name); setLastSaved(out.board_dir, out.json); startBoardWatcher(); return { ...out, json: resolveBoardAssetPaths(out.json, out.board_dir) }; });
  ipcMain.handle("bowerbird:rename-board", (_event, oldName: unknown, newName: unknown) => { const out = renameBoard(oldName, newName); startBoardWatcher(); return out; });
  ipcMain.handle("bowerbird:delete-board", (_event, name: unknown, opts?: { confirmed?: boolean }) => {
    // Destructive: the caller must pass { confirmed: true } after
    // its own two-click confirmation (see reset-board above).
    if (opts?.confirmed !== true) throw new Error("delete-board needs confirmation");
    return deleteBoard(name);
  });
  ipcMain.handle("bowerbird:list-backups", () => {
    return listBackups(boardDir());
  });
  ipcMain.handle("bowerbird:list-all-backups", () => {
    return listAllBackups(boardDir());
  });
  // Crash recovery (see electron/recovery.ts). The renderer
  // journals every save synchronously before the save itself,
  // so a kill between the two still leaves the edit on disk.
  // The write is sync: an async journal write could still be
  // in flight when the app is killed, which is exactly the
  // window the journal exists to close. It never throws —
  // a journal that cannot be written must not break a save.
  ipcMain.on("bowerbird:recovery-write-sync", (event, json: string) => {
    // While a recovery offer is outstanding for this board,
    // refuse to overwrite the journal: the board being saved
    // is the disk board (or a background save of it) and does
    // not hold the journalled edits — overwriting would lose
    // the recovery the dialog is offering. The save itself
    // still proceeds; only the journal write is skipped.
    if (recoveryPending.has(boardDir())) { event.returnValue = false; return; }
    event.returnValue = typeof json === "string" ? writeRecovery(boardDir(), json) : false;
  });
  // Clear the journal once its board has landed on disk.
  // Compare-and-clear: a later save's journal write can land
  // between this save and its clear, and a blind clear would
  // delete the newer journal.
  ipcMain.handle("bowerbird:recovery-clear", (_event, json: string) => {
    // While a recovery offer is outstanding, refuse to clear:
    // the journal is the recovery, and the save that wants it
    // cleared is a background save of the disk board, not of
    // the journalled edits.
    if (recoveryPending.has(boardDir())) return false;
    return typeof json === "string" ? clearRecoveryIfMatches(boardDir(), json) : false;
  });
  ipcMain.handle("bowerbird:recovery-status", () => {
    let boardJson: string | null = null;
    try { boardJson = fs.readFileSync(boardPath(), "utf8"); } catch { boardJson = null; }
    const rec = readRecovery(boardDir());
    const hasRecovery = rec !== null && (boardJson === null || recoveryDiffers(boardDir(), boardJson));
    return { hasRecovery, savedAt: hasRecovery ? rec.savedAt : null };
  });
  // Restore the journalled board: back up the current board
  // first (so the restore is reversible, like a backup
  // restore), write the journal through the save path (so
  // the live-follow guard and the watcher baseline move
  // with it), then clear the journal.
  ipcMain.handle("bowerbird:recovery-restore", () => {
    const rec = readRecovery(boardDir());
    if (!rec) throw new Error("no unsaved changes to restore");
    try { makeBackup(boardDir(), fs.readFileSync(boardPath(), "utf8")); } catch { /* restoring still proceeds */ }
    if (!saveBoardJson(rec.json)) throw new Error("could not restore the unsaved changes");
    clearRecovery(boardDir());
    // The user chose: the journal is gone, so normal
    // journaling can resume for later saves.
    recoveryPending.delete(boardDir());
    return { json: resolveBoardAssetPaths(rec.json, boardDir()), board_path: boardPath(), board_dir: boardDir() };
  });
  ipcMain.handle("bowerbird:recovery-discard", () => {
    clearRecovery(boardDir());
    recoveryPending.delete(boardDir());
  });
  ipcMain.handle("bowerbird:restore-backup", (_event, name: string) => {
    const out = restoreBackup(boardDir(), name);
    // The app wrote this, not an external writer: record it
    // so the watcher does not fire a second reload (and a
    // misleading "Board updated on disk" toast) right after
    // "Backup restored".
    setLastSaved(boardDir(), out.json);
    // The restore supersedes any journalled edits to the old
    // board: the journal holds a board board.json no longer
    // is, so the next load would offer to "restore" it and
    // undo the restore just chosen. The old board is already
    // preserved as a backup by restoreBackup, so clearing
    // the journal loses nothing the restore did not keep.
    clearRecovery(boardDir());
    return { ...out, json: resolveBoardAssetPaths(out.json, out.board_dir) };
  });
  ipcMain.handle("bowerbird:open-backups-folder", () => {
    // The Settings UI lists only the newest backup, so the
    // folder is how a user reaches an older one. It is
    // created on demand: a board with no backups yet has
    // no backups folder to open.
    const dir = path.join(boardDir(), "backups");
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });
  ipcMain.handle("bowerbird:export-board", async () => {
    // Export the whole install as a ZIP: every board, the
    // user-installed plugins with their full folders, and the
    // app state. The user picks where it goes; cancelling
    // returns null, not an error.
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const picked = await dialog.showSaveDialog({
      defaultPath: `bowerbird-data-${stamp}.zip`,
      filters: [{ name: "Bowerbird data export", extensions: ["zip"] }],
    });
    if (picked.canceled || !picked.filePath) return null;
    const zip = await buildFullExportZip();
    fs.writeFileSync(picked.filePath, zip);
    return picked.filePath;
  });
  ipcMain.handle("bowerbird:import-board", async () => {
    // Import a data export: a ZIP file, or the folder it
    // unzips to. Cancelling returns null. The current board
    // is backed up first, so an import that replaces it is
    // reversible, like a backup restore. The import installs
    // every board, plugin and state file, and returns the
    // board that was current at export time, resolved to
    // this machine, ready to load; the board.json files on
    // disk keep their relative paths, so the folders stay
    // portable. The baseline is the raw on-disk content, or
    // the guard would mistake the resolution for an external
    // edit.
    const picked = await dialog.showOpenDialog({
      properties: ["openFile", "openDirectory"],
      filters: [{ name: "Bowerbird data export", extensions: ["zip"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return null;
    try {
      const cur = fs.readFileSync(boardPath(), "utf8");
      makeBackup(boardDir(), cur);
    } catch { /* a board that cannot be backed up still imports */ }
    const out = await importExport(picked.filePaths[0]);
    try {
      setLastSaved(path.dirname(out.board_path), fs.readFileSync(out.board_path, "utf8"));
    } catch {
      setLastSaved(path.dirname(out.board_path), null);
    }
    startBoardWatcher();
    return out;
  });
  ipcMain.handle("bowerbird:set-panel-order", (_event, order: unknown) => {
    if (!Array.isArray(order)) return panelOrder;
    panelOrder = order.filter((x: unknown) => typeof x === "string").slice(0, 100);
    saveAppSettings();
    return panelOrder;
  });
  ipcMain.handle("bowerbird:set-panel-width", (_event, width: unknown) => {
    panelWidth = clampPanelWidth(width);
    saveAppSettings();
    return panelWidth;
  });
  ipcMain.handle("bowerbird:set-dock-visible", (_event, visible: unknown) => {
    if (typeof visible !== "boolean") return dockVisible;
    dockVisible = visible;
    saveAppSettings();
    return dockVisible;
  });
  ipcMain.handle("bowerbird:set-shortcuts", (_event, value: unknown) => {
    shortcuts = cleanShortcuts(value);
    saveAppSettings();
    return { ...shortcuts };
  });
  ipcMain.handle("bowerbird:set-hardware-acceleration", (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") return hardwareAcceleration;
    hardwareAcceleration = enabled;
    saveAppSettings();
    return hardwareAcceleration;
  });
  ipcMain.handle("bowerbird:restart", () => {
    app.relaunch();
    app.quit();
  });
  ipcMain.handle("bowerbird:list-plugins", () => listPlugins());
  ipcMain.handle("bowerbird:read-plugin-file", (_event, pluginId: string, relativePath: string) => {
    if (typeof pluginId !== "string" || typeof relativePath !== "string") {
      throw new Error("bad plugin file request");
    }
    let dir = pluginDirs.get(pluginId);
    if (!dir) {
      listPlugins();
      dir = pluginDirs.get(pluginId);
    }
    if (!dir) throw new Error(`unknown plugin ${pluginId}`);
    const ext = path.extname(relativePath).toLowerCase();
    if (![".js", ".css", ".json"].includes(ext)) {
      throw new Error(`plugin file type not allowed: ${ext}`);
    }
    const resolved = path.resolve(dir, relativePath);
    // Resolve symlinks before the containment check: a symlink
    // inside the plugin folder could otherwise point the read
    // at another board's files, outside the folder.
    let realResolved: string;
    try {
      realResolved = fs.realpathSync(resolved);
    } catch {
      throw new Error("plugin file not found");
    }
    const realDir = fs.realpathSync(dir);
    if (realResolved !== realDir && !realResolved.startsWith(realDir + path.sep)) {
      throw new Error("plugin file path escapes its folder");
    }
    return fs.readFileSync(realResolved, "utf8");
  });
  ipcMain.handle("bowerbird:get-plugin-enabled", () => loadPluginEnabled());
  // Hand the host its gate token. Only the board view — the
  // renderer the host runs in — may claim it: the peek window
  // shares the preload but never runs the host. The same sender
  // may claim again after a reload (same WebContents); any
  // other sender gets null. The preload lets only the first
  // claim in a page through, and the host claims before any
  // plugin activates, so a plugin claiming later gets nothing
  // either way.
  ipcMain.handle("bowerbird:claim-plugin-gate-token", (event) => {
    if (event.sender !== boardView?.webContents) return null;
    if (pluginGateClaimedBy && pluginGateClaimedBy !== event.sender) return null;
    if (!pluginGateToken) {
      pluginGateToken = crypto.randomBytes(32).toString("hex");
      pluginGateClaimedBy = event.sender;
    }
    return pluginGateToken;
  });
  ipcMain.handle("bowerbird:set-plugin-enabled", (_event, pluginId: string, enabled: boolean, token: unknown) => {
    // The token lives in the host, never on window: only the
    // host — after its own plugins:install check — can change
    // the enabled map. Settings toggles go through the host,
    // so they stay frictionless; a plugin calling the bridge
    // directly has no token and is refused here.
    if (typeof token !== "string" || token !== pluginGateToken) throw new Error("plugin enable/disable requires the host gate token");
    const map = loadPluginEnabled();
    map[pluginId] = enabled === true;
    savePluginEnabled(map);
    return map[pluginId];
  });
  // Install a plugin, from any plugin with the
  // plugins:install permission. Writes only to the user
  // plugins folder, never to the bundled folder, and never
  // overwrites an existing plugin: a clash is an error the
  // caller shows, not a silent replacement. Installing runs
  // code, so the user confirms in a native dialog here, in
  // the main process, after every check passes and before
  // anything is written: a plugin calling the bridge
  // directly cannot install silently — the person at the
  // keyboard sees the name, id and permissions and can
  // refuse, and refusing installs nothing.
  ipcMain.handle("bowerbird:install-plugin", async (_event, plugin: Record<string, unknown>) => {
    if (!plugin || typeof plugin !== "object") throw new Error("bad plugin");
    const { id, name, description, permissions, mainCode, styleCode } = plugin;
    if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id)) throw new Error("plugin id must be lowercase letters, digits and hyphens");
    if (typeof name !== "string" || !name.trim() || typeof mainCode !== "string" || !mainCode.trim()) throw new Error("plugin name and code are required");
    if (mainCode.length > 200000 || (typeof styleCode === "string" && styleCode.length > 200000)) throw new Error("plugin code is too large");
    if (!Array.isArray(permissions) || permissions.some((p: unknown) => typeof p !== "string")) throw new Error("plugin permissions must be strings");
    // The name and permissions come from the installing
    // plugin, so they are attacker-controlled text in a
    // trust dialog: a name with newlines could fake the
    // dialog's own lines, and an unknown permission would
    // print as if it were real. Reject anything outside
    // the set the API enforces, and flatten both to one
    // capped line before they reach the dialog.
    const KNOWN_PLUGIN_PERMISSIONS = new Set([
      "board:read", "board:write", "files:embed", "files:read",
      "storage", "view:replace", "window", "plugins:install", "ai",
    ]);
    const oneLine = (s: string, max: number): string => {
      const flat = s.replace(/\s+/g, " ").trim();
      return flat.length > max ? `${flat.slice(0, max)}…` : flat;
    };
    const unknownPermission = (permissions as string[]).find((p) => !KNOWN_PLUGIN_PERMISSIONS.has(p));
    if (unknownPermission !== undefined) throw new Error(`unknown plugin permission: ${oneLine(unknownPermission, 64)}`);
    // A first-party id is not in listPlugins, so it needs its
    // own check: installing over the palette (or Settings, or
    // the board) would shadow the built-in plugin, and the
    // routing gate trusts the palette id.
    if (FIRST_PARTY_PLUGIN_IDS.has(id)) throw new Error(`a plugin called ${id} is built in and cannot be installed over`);
    const base = process.env.XDG_DATA_HOME
      ? process.env.XDG_DATA_HOME
      : path.join(process.env.HOME || ".", ".local", "share");
    const folder = path.join(base, "bowerbird", "plugins", id);
    if (fs.existsSync(folder)) throw new Error(`a plugin called ${id} already exists`);
    // The folder check only covers the user plugins folder:
    // an id held by a bundled plugin (or a user plugin in
    // the override dir) would install fine and shadow it on
    // the next launch — listPlugins is first-wins, user
    // before bundled — so reject any id already listed. The
    // routing gate relies on the palette id belonging only
    // to the bundled palette.
    if (listPlugins().some((p) => p.id === id)) throw new Error(`a plugin called ${id} is already installed`);
    // Confirm first: the checks above run before the dialog,
    // so a bad or colliding install is still a plain error
    // with no popup, and a refused install writes nothing.
    const { response } = await dialog.showMessageBox({
      type: "question",
      buttons: ["Install", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      title: "Install plugin?",
      message: `Install plugin "${oneLine(name.trim(), 100)}" (${id})?`,
      detail:
        `A plugin runs code in Bowerbird. Only install plugins you trust.` +
        (permissions.length > 0
          ? `\n\nRequests permissions: ${(permissions as string[]).map((p) => oneLine(p, 64)).join(", ")}.`
          : `\n\nRequests no permissions.`),
    });
    if (response !== 0) throw new Error("plugin install cancelled");
    const styles = typeof styleCode === "string" && styleCode.trim() ? ["style.css"] : [];
    const manifest = {
      apiVersion: "2",
      id,
      name: name.trim(),
      description: typeof description === "string" ? description : "",
      version: "1.0.0",
      main: "main.ts",
      styles,
      permissions,
    };
    fs.mkdirSync(folder, { recursive: true });
    try {
      fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(folder, "main.ts"), mainCode);
      if (styles.length) fs.writeFileSync(path.join(folder, "style.css"), styleCode as string);
    } catch (e) {
      fs.rmSync(folder, { recursive: true, force: true });
      throw e;
    }
    return manifest;
  });
  // Chat completions for a plugin with the ai permission, run
  // in the main process, not the renderer: a browser fetch
  // from the renderer is subject to the provider's CORS
  // policy, and a local model server is http, not https.
  // Only the chat-completions path of the configured base
  // is ever called, with the caller's own key, which is
  // never stored here. Public bases must be https; a
  // localhost base may be http, for a local model server.
  // Other private addresses are refused, as with fetchPreview.
  // The AI key lives in the main process and never crosses
  // into the renderer: a plugin can call the bridge
  // directly, so a key the renderer held could be read by
  // any plugin. The chat looks the key up here, under the
  // AI plugin's id, and the settings UI writes it through
  // ai-set-key (write-only) and checks it with ai-has-key.
  ipcMain.handle("bowerbird:ai-has-key", async () => {
    const key = await readSecureValue("ai", "apiKey");
    return typeof key === "string" && key.trim().length > 0;
  });
  ipcMain.handle("bowerbird:ai-set-key", async (_event, key: string) => {
    if (typeof key !== "string" || !key.trim()) throw new Error("ai key must not be empty");
    return writeSecureValue("ai", "apiKey", key.trim());
  });
  // A key the startup migration removed (no secure store to
  // move it to) is explained in the AI settings, instead of
  // silently showing "No key saved yet."
  ipcMain.handle("bowerbird:ai-key-notice", () => {
    if (secureMigration && secureMigration.removed.includes("ai/apiKey")) {
      return "Your saved API key was removed: this computer has no secure store to keep it in.";
    }
    return null;
  });
  ipcMain.handle("bowerbird:ai-chat", async (_event, opts: Record<string, unknown>) => {
    const base = typeof opts?.base === "string" ? opts.base : "";
    const model = typeof opts?.model === "string" ? opts.model : "";
    const messages = Array.isArray(opts?.messages) ? opts.messages : [];
    if (!base || !model || messages.length === 0) {
      throw new Error("ai chat needs a base URL, a model and at least one message");
    }
    const key = await readSecureValue("ai", "apiKey");
    if (!key || !key.trim()) {
      throw new Error("No API key saved yet. Add one in Settings → Plugin settings → AI.");
    }
    if (!messages.every((m: unknown) => typeof m === "object" && m !== null && typeof (m as { role?: unknown }).role === "string" && typeof (m as { content?: unknown }).content === "string")) {
      throw new Error("ai messages must be { role, content } objects");
    }
    // A plugin passes the messages: cap the total so one call
    // cannot push an unbounded body at the AI base.
    if (JSON.stringify(messages).length > 1000000) throw new Error("ai messages too large");
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      throw new Error("ai base URL is not a valid URL");
    }
    // Credentials in the URL would be sent as Basic auth
    // alongside the Bearer key — the key is the only auth.
    if (parsed.username || parsed.password) throw new Error("ai base URL must not contain credentials");
    // WHATWG URL returns IPv6 hostnames bracketed ("[::1]"),
    // so compare the unbracketed form or the localhost check
    // never matches and an IPv6-localhost base is unusable.
    const host = parsed.hostname.startsWith("[") ? parsed.hostname.slice(1, -1) : parsed.hostname;
    const isLocalhost = host === "localhost" || host === "127.0.0.1" || host === "::1";
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("ai base URL must be http or https");
    if (parsed.protocol === "http:" && !isLocalhost) throw new Error("ai base URL must be https");
    if (!isLocalhost && isPrivateHost(parsed.hostname)) throw new Error("ai base URL is not a public web address");
    // The bridge is caller-blind: any renderer code — any
    // plugin — can invoke this handler with any base, and
    // the renderer-side "ai" permission cannot stop it. So
    // the key only ever goes to the AI plugin's provider
    // bases, or a local model. Anything else would hand the
    // key itself, not just spend quota, to a server the user
    // never configured.
    if (!isAllowedAiBase(base)) throw new Error("ai base URL is not an allowed provider");
    const url = new URL("chat/completions", base.endsWith("/") ? base : base + "/").href;
    // fetch follows redirects on its own, and a 307/308
    // replays the POST body to the redirect target — so the
    // key never rides an automatic redirect. Follow each hop
    // by hand, and only to a host the key may go to.
    const MAX_AI_REDIRECTS = 5;
    let currentUrl = url;
    let res: Response | undefined;
    for (let hop = 0; hop <= MAX_AI_REDIRECTS; hop++) {
      const attempt = await fetch(currentUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages }),
        signal: AbortSignal.timeout(120000),
        redirect: "manual",
      });
      const status = attempt.status;
      if (status !== 301 && status !== 302 && status !== 307 && status !== 308) {
        res = attempt;
        break;
      }
      const location = attempt.headers.get("location");
      if (!location) {
        res = attempt;
        break;
      }
      if (hop === MAX_AI_REDIRECTS) throw new Error("ai request redirected too many times");
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        throw new Error("ai request redirected to an invalid URL");
      }
      if (!isAllowedAiRedirectTarget(next)) {
        throw new Error("ai request redirected to a host that is not an allowed provider");
      }
      // Drop the redirect body unread so the connection can
      // close without letting a server push an unbounded body.
      if (attempt.body) await attempt.body.cancel().catch(() => undefined);
      currentUrl = next.href;
    }
    if (!res) throw new Error("ai request redirected too many times");
    if (!res.ok) {
      let detail = "";
      try {
        const { text: body } = await readCappedText(res, 2000);
        try {
          const parsedBody = JSON.parse(body) as { error?: { message?: string } };
          detail = parsedBody?.error?.message || body.slice(0, 200);
        } catch {
          detail = body.slice(0, 200);
        }
      } catch { /* no body: status alone */ }
      throw new Error(`ai request failed (${res.status})${detail ? ": " + detail : ""}`);
    }
    // A completion over 1 MB is pathological; refuse it
    // truncated rather than parsing an unbounded body.
    const { text: body, truncated } = await readCappedText(res, 1000000);
    if (truncated) throw new Error("ai response too large");
    const data = JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> };
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("ai response had no message");
    return content;
  });
  ipcMain.handle("bowerbird:plugin-storage-get", (_event, pluginId: string, key: string) => {
    const data = loadPluginStorage();
    const per = ownValue(data, pluginId);
    return per && typeof per === "object" ? (ownValue(per, key) ?? null) : null;
  });
  ipcMain.handle("bowerbird:plugin-storage-set", (_event, pluginId: string, key: string, value: unknown) => {
    if (Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") > MAX_PLUGIN_STORAGE_VALUE_BYTES) {
      throw new Error("plugin storage value exceeds 1 MB");
    }
    const data = loadPluginStorage();
    let per = ownValue(data, pluginId);
    if (!per || typeof per !== "object") { per = {}; setOwnValue(data, pluginId, per); }
    setOwnValue(per, key, value);
    savePluginStorage(data);
  });
  ipcMain.handle("bowerbird:plugin-storage-delete", (_event, pluginId: string, key: string) => {
    const data = loadPluginStorage();
    const per = ownValue(data, pluginId);
    if (per && typeof per === "object") {
      delete per[key];
      savePluginStorage(data);
    }
  });
  ipcMain.handle("bowerbird:secure-storage-available", () => secureStorageAvailable());
  // The AI key is not served here at all: it has dedicated
  // main-only accessors (ai-has-key, ai-set-key, ai-chat),
  // because any renderer code — any plugin — can call this
  // handler with any plugin id. A plugin reading the AI
  // key through the generic store would defeat the point
  // of keeping it in the main process.
  ipcMain.handle("bowerbird:secure-storage-get", async (_event, pluginId: string, key: string) => {
    if (pluginId === "ai" && key === "apiKey") return null;
    return readSecureValue(pluginId, key);
  });
  ipcMain.handle("bowerbird:secure-storage-set", async (_event, pluginId: string, key: string, value: string) => {
    if (pluginId === "ai" && key === "apiKey") throw new Error("the AI key is set through ai-set-key");
    return writeSecureValue(pluginId, key, value);
  });
  ipcMain.handle("bowerbird:secure-storage-delete", (_event, pluginId: string, key: string) => {
    if (pluginId === "ai" && key === "apiKey") throw new Error("the AI key is managed through ai-set-key");
    const data = loadSecureStorage();
    const per = ownValue(data, pluginId);
    if (per && typeof per === "object") {
      delete per[key];
      saveSecureStorage(data);
    }
  });
  ipcMain.handle("bowerbird:set-corner", (_event, corner: string) => {
    if (!CORNERS.includes(corner)) return cornerReveal;
    cornerReveal = corner;
    saveAppSettings();
    // Moving the icon while collapsed: it follows the new corner
    // and its arrow is re-pointed by reloading with the new corner.
    if (isCollapsed && peekWin) {
      const bounds = peekBounds();
      if (bounds) {
        peekWin.setBounds(bounds);
        peekWin.loadFile(path.join(__dirname, "peek.html"), { query: { corner: cornerReveal } });
      }
    }
    return cornerReveal;
  });
  ipcMain.handle("bowerbird:collapse", () => collapseBoard());
  ipcMain.on("bowerbird:move-window", (_event, dx: number, dy: number) => {
    if (!win || isCollapsed) return;
    const b = win.getBounds();
    win.setBounds({ x: Math.round(b.x + dx), y: Math.round(b.y + dy), width: b.width, height: b.height });
  });
  ipcMain.handle("bowerbird:restore", () => { restoreBoard(); });

  ipcMain.handle("bowerbird:minimise", () => { if (win) win.minimize(); });
  // Flush pending saves before closing: BaseWindow.close()
  // does not fire the BrowserView's beforeunload, so the
  // renderer's unload flush never runs and a save made
  // just before quitting (a wheel pan still inside its
  // 400 ms debounce, an edit whose async save is in
  // flight) never lands in board.json. Dispatch the
  // beforeunload event explicitly and wait for it — the
  // handler runs the same synchronous flush, so by the
  // time this resolves the board is on disk. A renderer
  // that is already gone just closes.
  async function flushBeforeClose(): Promise<void> {
    if (!win || !boardView || boardView.webContents.isDestroyed()) return;
    try {
      await boardView.webContents.executeJavaScript(
        `window.dispatchEvent(new Event("beforeunload")); "flushed";`,
      );
    } catch { /* renderer gone; nothing to flush */ }
  }
  ipcMain.handle("bowerbird:close-window", async () => { await flushBeforeClose(); if (win) win.close(); });
  // Quit must quit the app, not just close the window: on macOS
  // closing the only window does not by itself end the app, and
  // BaseWindow.close() alone did not end the process in testing.
  // Quit through close(), not destroy(): close runs the
  // renderer's beforeunload flush, so a pending save lands;
  // destroy skips it. window-all-closed then quits the app
  // (verified live: the process exits after close). The 2s
  // backstop force-quits if the window ever fails to close,
  // rather than leaving the app running with no window.
  ipcMain.handle("bowerbird:quit", async () => {
    if (peekWin) peekWin.destroy();
    if (!win) { app.quit(); return; }
    await flushBeforeClose();
    win.close();
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.destroy();
      app.quit();
    }, 2000);
  });
  ipcMain.handle("bowerbird:fullscreen", () => { if (win) win.setFullScreen(!win.isFullScreen()); return win ? win.isFullScreen() : false; });
  ipcMain.handle("bowerbird:maximise", () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize(); else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle("bowerbird:window-state", () => ({ maximised: win ? win.isMaximized() : false, fullscreen: win ? win.isFullScreen() : false }));
}

// ---------------------------------------------------------------- app

protocol.registerSchemesAsPrivileged([{
  scheme: "app-file",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}, {
  // plugin: serves a user plugin's own files (main.js and
  // the modules it imports) to the renderer, so a plugin
  // can be multiple files with relative ES-module imports,
  // like a first-party plugin. Without a real URL base, a
  // blob URL cannot resolve a relative import at all. The
  // scheme is standard + fetch/CORS so dynamic import()
  // works and relative imports resolve against the
  // plugin's own folder. Only the plugin's own folder is
  // served (traversal is rejected), and only .js/.css/.json
  // — the same allow-list as bowerbird:read-plugin-file.
  scheme: "plugin",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

app.whenReady().then(async () => {
  // A plaintext key from an older version moves into the
  // secure store (or is removed, where there is none) before
  // anything reads the store, so no read ever sees it.
  await migrateSecureStoreAtStartup();
  if (process.platform === "darwin") {
    const icon = iconPath();
    if (icon) {
      try { app.dock?.setIcon(icon); } catch { /* Dock icon is cosmetic */ }
    }
  }
  // Local board files (images, audio, PDFs) reach the renderer through
  // this scheme, in dev and in a packaged build alike. The renderer
  // never gets a raw filesystem path it can use outside this scheme.
  // The handler itself lives in electron/appFile.ts.
  protocol.handle("app-file", (request) => handleAppFileRequest(request, {
    isBoardLocal: (p: string) => isBoardLocal(p),
    boardDir: () => boardDir(),
    assetsDir: () => assetsDir(),
  }));
  // Plugin TypeScript is compiled in the app, not at build time.
  // The plugin: scheme serves a .ts file by transpiling it to
  // JavaScript (Sucrase, bundled into electron-dist/sucrase.cjs),
  // and a .js request falls back to the .ts of the same name when
  // no .js exists on disk — so a plugin's main.ts can import
  // ./helper.js and get the transpiled helper.ts. The result is
  // cached by file path + mtime, so editing a .ts file while the
  // app runs is picked up on the next request, with no restart
  // and no rebuild. A plugin is just files in a folder; adding
  // one is dropping it in, not building the app.
  const tsCache = new Map<string, { mtimeMs: number; js: string }>();
  function transpilePluginTs(filePath: string): string {
    const stat = fs.statSync(filePath);
    const hit = tsCache.get(filePath);
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit.js;
    const src = fs.readFileSync(filePath, "utf8");
    const js = sucraseTransform(src, { transforms: ["typescript"] }).code;
    tsCache.set(filePath, { mtimeMs: stat.mtimeMs, js });
    return js;
  }
  // Plugin files reach the renderer through this scheme, so a
  // plugin's main.js has a real URL base and its relative
  // ES-module imports resolve against its own folder. The URL
  // is plugin://<plugin-id>/<relative-path>. Only the plugin's
  // own folder is served, and only .js/.ts/.css/.json — a path that
  // escapes the folder, or an unknown plugin id, is a 404.
  protocol.handle("plugin", (request) => {
    try {
      const u = new URL(request.url);
      const pluginId = u.hostname;
      const relativePath = u.pathname.split("/").filter(Boolean).map((seg) => {
        try { return decodeURIComponent(seg); } catch { return seg; }
      }).join("/");
      if (!pluginId || !relativePath) return new Response("not found", { status: 404 });
      let dir = pluginDirs.get(pluginId);
      if (!dir) {
        listPlugins();
        dir = pluginDirs.get(pluginId);
      }
      if (!dir) return new Response("not found", { status: 404 });
      const ext = path.extname(relativePath).toLowerCase();
      if (![".js", ".ts", ".css", ".json"].includes(ext)) return new Response("not found", { status: 404 });
      let resolved = path.resolve(dir, relativePath);
      // A .js request may be satisfied by a .ts sibling: the
      // plugin ships TypeScript and the loader asks for JS.
      if (ext === ".js" && !fs.existsSync(resolved)) {
        resolved = resolved.slice(0, -3) + ".ts";
      }
      // Resolve symlinks before the containment check: a symlink
      // inside the plugin folder could otherwise point the read
      // at another board's files, outside the folder.
      let realResolved: string;
      try {
        realResolved = fs.realpathSync(resolved);
      } catch {
        return new Response("not found", { status: 404 });
      }
      const realDir = fs.realpathSync(dir);
      if (realResolved !== realDir && !realResolved.startsWith(realDir + path.sep)) {
        return new Response("not found", { status: 404 });
      }
      const realExt = path.extname(realResolved).toLowerCase();
      if (realExt === ".ts") {
        return new Response(transpilePluginTs(realResolved), { headers: { "Content-Type": "application/javascript" } });
      }
      const data = fs.readFileSync(realResolved);
      const type = realExt === ".js" ? "application/javascript" : realExt === ".css" ? "text/css" : "application/json";
      return new Response(data, { headers: { "Content-Type": type } });
    } catch {
      return new Response("not found", { status: 404 });
    }
  });
  // A board deleted outside the app must not leave the
  // app pointing at a missing folder: fall back to Main.
  // (App settings are already loaded at the top level,
  // before the GPU flag decision, so they are not loaded
  // again here.)
  if (currentBoard && !fs.existsSync(boardPathFor(currentBoard)) && !fs.existsSync(path.dirname(boardPathFor(currentBoard)))) {
    currentBoard = null;
    saveAppSettings();
  }
  registerIpc();
  createWindow();
  startBoardWatcher();
});

app.on("window-all-closed", () => {
  app.quit();
});
