// Electron preload API (see electron/preload.ts). The renderer never
// touches Node or Electron directly; every privileged call goes through
// this bridge, which the main process exposes with context isolation on.
import type { PluginManifest } from "../plugins/host";

interface BowerbirdAPI {
  platform: string;
  loadBoard(): Promise<{ json: string | null; board_path: string; board_dir: string; pdf_size_bytes: number; video_size_bytes: number; model_size_bytes: number; psd_size_bytes: number; ai_size_bytes: number; panelOrder?: string[]; buildId?: string; recovery?: { hasRecovery: boolean; savedAt: number | null } }>;
  // Every save names the board folder it was taken from,
  // so a save dispatched before a board switch lands in
  // that board's file, not the board open when it lands.
  saveBoard(json: string, boardDir: string): Promise<boolean | "too-large">;
  saveBoardSync(json: string, boardDir: string): boolean;
  // Called when board.json changed on disk to content the app did
  // not write (an agent or a script): the renderer reloads it.
  onExternalBoardChange(cb: () => void): void;
  // "Keep my changes" after an external edit: backs the disk
  // board up (Versions) and re-baselines the live-follow
  // guard, so the next save can overwrite it.
  resolveExternalChange(): Promise<boolean>;
  // Live imports: tell the main process which board-local
  // source files to watch, and hear when one changes on disk.
  setWatchedSources(paths: string[]): Promise<boolean>;
  onSourceChanged(cb: (ev: { path: string; exists: boolean; size: number; mtimeMs: number }) => void): void;
  listBoards(): Promise<Array<{ name: string; current: boolean; items: number }>>;
  createBoard(name: string): Promise<{ name: string }>;
  switchBoard(name: string): Promise<{ json: string; board_path: string; board_dir: string }>;
  renameBoard(oldName: string, newName: string): Promise<{ name: string }>;
  deleteBoard(name: string, opts?: { confirmed?: boolean }): Promise<{ wasCurrent: boolean }>;
  listBackups(): Promise<Array<{ name: string; items: number; size: number }>>;
  listAllBackups(): Promise<Array<{ name: string; items: number; size: number; mtimeMs: number }>>;
  restoreBackup(name: string): Promise<{ json: string; board_path: string; board_dir: string }>;
  // Crash recovery (see electron/recovery.ts): the journal is
  // written synchronously before every save and cleared once
  // the save lands. restore writes the journalled board through
  // the save path (backing the current board up first) and
  // returns it resolved, like restoreBackup.
  recoveryWriteSync(json: string): boolean;
  recoveryClear(json: string): Promise<boolean>;
  recoveryStatus(): Promise<{ hasRecovery: boolean; savedAt: number | null }>;
  recoveryRestore(): Promise<{ json: string; board_path: string; board_dir: string }>;
  recoveryDiscard(): Promise<void>;
  openBackupsFolder(): Promise<string>;
  // Export the current board as a ZIP (null when the user
  // cancels the save dialog), and import a board export —
  // a ZIP file or the folder it unzips to (null on cancel).
  // The import returns the board resolved to this machine,
  // ready to load.
  exportBoard(): Promise<string | null>;
  importBoard(): Promise<{ json: string; board_path: string; board_dir: string } | null>;
  resetBoard(opts?: { confirmed?: boolean }): Promise<{ pdf_size_bytes: number; video_size_bytes: number; model_size_bytes: number; psd_size_bytes: number; ai_size_bytes: number }>;
  factoryReset(opts?: { confirmed?: boolean }): Promise<{ ok: boolean }>;
  checkFile(filePath: string): Promise<{ path: string; exists: boolean; size: number; mtimeMs: number; bundlePath: string; bundleExists: boolean; bundleSize: number }>;
  readFileBase64(filePath: string): Promise<{ mime: string; base64: string }>;
  contextEmbedImage(filePath: string): Promise<number[]>;
  contextEmbedFrame(dataUrl: string): Promise<number[]>;
  contextEmbedText(text: string): Promise<number[]>;
  contextClassifyAudio(pcm: Float32Array): Promise<{ label: string; score: number }[]>;
  transcribeAudio(pcm: Float32Array): Promise<string | null>;
  contextIndexLoad(): Promise<Record<string, unknown>>;
  // dir is the board folder the index was taken from: the
  // main process drops the save when that folder is no
  // longer current (a board switch since dispatch).
  contextIndexSave(index: Record<string, unknown>, dir: string): Promise<boolean>;
  contextIndexSaveSync(index: Record<string, unknown>, dir: string): boolean;
  embedFile(path: string): Promise<string>;
  embedFileBytes(name: string, data: ArrayBuffer | Uint8Array): Promise<string>;
  listLibrary(): Promise<{ path: string; items: Array<{ name: string; path: string; relativePath: string; ext: string; kind: string; category: string | null; size_bytes: number; mtime_ms: number }>; categories: Array<{ name: string; count: number }>; uncategorizedCount: number }>;
  createLibraryCategory(name: string): Promise<string>;
  moveLibraryItem(relativePath: string, category: string | null): Promise<string>;
  readTextFile(path: string): Promise<string>;
  fileSize(path: string): Promise<number>;
  fetchPreview(url: string): Promise<{ title: string | null; description: string | null; image: string | null; icon: string | null }>;
  aiChat(opts: { base: string; model: string; messages: Array<{ role: string; content: string }> }): Promise<string>;
  aiHasKey(): Promise<boolean>;
  aiSetKey(key: string): Promise<boolean>;
  aiKeyNotice(): Promise<string | null>;
  openExternal(target: string): Promise<void>;
  getAppSettings(): Promise<{ corner: string; panelOrder?: string[]; panelWidth?: number; dockVisible?: boolean; shortcuts?: Record<string, string>; hardwareAcceleration?: boolean }>;
  setPanelWidth(width: number): Promise<number>;
  setDockVisible(visible: boolean): Promise<boolean>;
  setCorner(corner: string): Promise<string>;
  setPanelOrder(order: string[]): Promise<string[]>;
  setShortcuts(overrides: Record<string, string>): Promise<Record<string, string>>;
  setHardwareAcceleration(enabled: boolean): Promise<boolean>;
  restart(): Promise<void>;
  collapse(): Promise<void>;
  restore(): Promise<void>;
  moveWindow(dx: number, dy: number): void;
  minimise(): Promise<void>;
  closeWindow(): Promise<void>;
  quit(): Promise<void>;
  fullscreen(): Promise<boolean>;
  maximise(): Promise<boolean>;
  windowState(): Promise<{ maximised: boolean; fullscreen: boolean }>;
  fileUrl(path: string): string;
  listPlugins(): Promise<PluginManifest[]>;
  readPluginFile(pluginId: string, relativePath: string): Promise<string>;
  getPluginEnabled(): Promise<Record<string, boolean>>;
  // The host gate token for setPluginEnabled: claimed once by
  // the host at startup, never by plugins. Main refuses an
  // enabled-map write without it.
  claimPluginGateToken(): Promise<string | null>;
  setPluginEnabled(pluginId: string, enabled: boolean, token?: string | null): Promise<boolean>;
  installPlugin(plugin: { id: string; name: string; description: string; permissions: string[]; mainCode: string; styleCode: string }): Promise<PluginManifest>;
  pluginStorageGet(pluginId: string, key: string): Promise<unknown>;
  pluginStorageSet(pluginId: string, key: string, value: unknown): Promise<void>;
  pluginStorageDelete(pluginId: string, key: string): Promise<void>;
  secureStorageAvailable(): Promise<boolean>;
  secureStorageGet(pluginId: string, key: string): Promise<string | null>;
  secureStorageSet(pluginId: string, key: string, value: string): Promise<boolean>;
  secureStorageDelete(pluginId: string, key: string): Promise<void>;
}
declare global {
  interface Window { bowerbird: BowerbirdAPI }
}

export const api = window.bowerbird;
