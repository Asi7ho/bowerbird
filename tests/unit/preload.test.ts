// Unit tests for the preload bridge (electron/preload.ts):
// the only privileged surface the renderer sees. Every
// call must go to the right IPC channel with the right
// arguments — a wrong channel is a silent no-op in the
// main process, so the mapping is the test. The AI key
// never travels here: aiChat reads it in the main process
// and aiSetKey is write-only.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  send: vi.fn(),
  sendSync: vi.fn(() => true),
  on: vi.fn(),
  expose: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: { invoke: mocks.invoke, send: mocks.send, sendSync: mocks.sendSync, on: mocks.on },
}));

type Bridge = Record<string, (...args: any[]) => unknown>;

describe("preload bridge", () => {
  let bridge: Bridge;

  beforeEach(async () => {
    vi.resetModules();
    for (const fn of [mocks.invoke, mocks.send, mocks.sendSync, mocks.on, mocks.expose]) fn.mockClear();
    await import("../../electron/preload");
    expect(mocks.expose).toHaveBeenCalledTimes(1);
    expect(mocks.expose.mock.calls[0][0]).toBe("bowerbird");
    bridge = mocks.expose.mock.calls[0][1] as Bridge;
  });

  it("exposes the platform", () => {
    expect(bridge.platform).toBe(process.platform);
  });

  it("routes board calls to their channels", async () => {
    await bridge.loadBoard();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:load-board");
    await bridge.saveBoard("{}", "main");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:save-board", "{}", "main");
    await bridge.listBoards();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:list-boards");
    await bridge.createBoard("New");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:create-board", "New");
    await bridge.switchBoard("Other");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:switch-board", "Other");
    await bridge.renameBoard("A", "B");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:rename-board", "A", "B");
    await bridge.deleteBoard("Old", { confirmed: true });
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:delete-board", "Old", { confirmed: true });
  });

  it("routes backups, recovery and export calls to their channels", async () => {
    await bridge.listBackups();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:list-backups");
    await bridge.listAllBackups();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:list-all-backups");
    await bridge.restoreBackup("2026-01-01-000000");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:restore-backup", "2026-01-01-000000");
    await bridge.recoveryStatus();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:recovery-status");
    await bridge.recoveryRestore();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:recovery-restore");
    await bridge.exportBoard();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:export-board");
    await bridge.importBoard();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:import-board");
  });

  it("sends the synchronous calls with sendSync, not invoke", () => {
    expect(bridge.saveBoardSync("{}", "main")).toBe(true);
    expect(mocks.sendSync).toHaveBeenCalledWith("bowerbird:save-board-sync", "{}", "main");
    expect(bridge.recoveryWriteSync("{}")).toBe(true);
    expect(mocks.sendSync).toHaveBeenCalledWith("bowerbird:recovery-write-sync", "{}");
    expect(bridge.contextIndexSaveSync({}, "main")).toBe(true);
    expect(mocks.sendSync).toHaveBeenCalledWith("bowerbird:context-index-save-sync", {}, "main");
  });

  it("sends window moves with send, not invoke", () => {
    bridge.moveWindow(3, -4);
    expect(mocks.send).toHaveBeenCalledWith("bowerbird:move-window", 3, -4);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("forwards external-change and source-change events to the callback", () => {
    const onExternal = vi.fn();
    bridge.onExternalBoardChange(onExternal);
    expect(mocks.on).toHaveBeenCalledWith("bowerbird:board-changed-external", expect.any(Function));
    const externalHandler = mocks.on.mock.calls.find((c) => c[0] === "bowerbird:board-changed-external")![1] as () => void;
    externalHandler();
    expect(onExternal).toHaveBeenCalledTimes(1);

    const onSource = vi.fn();
    bridge.onSourceChanged(onSource);
    const sourceHandler = mocks.on.mock.calls.find((c) => c[0] === "bowerbird:source-changed")![1] as (
      _event: unknown,
      ev: unknown,
    ) => void;
    sourceHandler({}, { path: "/a/b.svg", exists: true, size: 10, mtimeMs: 5 });
    expect(onSource).toHaveBeenCalledWith({ path: "/a/b.svg", exists: true, size: 10, mtimeMs: 5 });
  });

  it("routes AI, plugin and file calls to their channels", async () => {
    const opts = { base: "https://api.openai.com/v1", model: "gpt-4o-mini", messages: [] };
    await bridge.aiChat(opts);
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:ai-chat", opts);
    await bridge.aiHasKey();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:ai-has-key");
    await bridge.aiSetKey("sk-xxx");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:ai-set-key", "sk-xxx");
    await bridge.listPlugins();
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:list-plugins");
    await bridge.setPluginEnabled("colours", false, "tok");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:set-plugin-enabled", "colours", false, "tok");
    await bridge.pluginStorageGet("ai", "chats");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:plugin-storage-get", "ai", "chats");
    await bridge.secureStorageSet("ai", "key", "sk-xxx");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:secure-storage-set", "ai", "key", "sk-xxx");
    await bridge.readFileBase64("/a/b.jpg");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:read-file-base64", "/a/b.jpg");
    await bridge.fetchPreview("https://example.com");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:fetch-preview", "https://example.com");
    await bridge.openExternal("https://example.com");
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:open-external", "https://example.com");
  });

  it("routes every remaining call to its channel", async () => {
    // One row per bridge method not covered above: a wrong
    // channel is a silent no-op in the main process.
    const rows: Array<[string, unknown[], string, "invoke" | "sendSync"]> = [
      ["setWatchedSources", [["/a/b.svg"]], "bowerbird:set-watched-sources", "invoke"],
      ["recoveryClear", ["{}"], "bowerbird:recovery-clear", "invoke"],
      ["recoveryDiscard", [], "bowerbird:recovery-discard", "invoke"],
      ["openBackupsFolder", [], "bowerbird:open-backups-folder", "invoke"],
      ["resetBoard", [{ confirmed: true }], "bowerbird:reset-board", "invoke"],
      ["factoryReset", [{ confirmed: true }], "bowerbird:factory-reset", "invoke"],
      ["contextEmbedImage", ["/a/b.jpg"], "bowerbird:context-embed-image", "invoke"],
      ["contextEmbedFrame", ["data:image/png;base64,xx"], "bowerbird:context-embed-frame", "invoke"],
      ["contextEmbedText", ["hello"], "bowerbird:context-embed-text", "invoke"],
      ["contextClassifyAudio", [new Float32Array(4)], "bowerbird:context-classify-audio", "invoke"],
      ["transcribeAudio", [new Float32Array(4)], "bowerbird:transcribe-audio", "invoke"],
      ["contextIndexLoad", [], "bowerbird:context-index-load", "invoke"],
      ["contextIndexSave", [{}, "main"], "bowerbird:context-index-save", "invoke"],
      ["checkFile", ["/a/b.jpg"], "bowerbird:check-file", "invoke"],
      ["embedFile", ["/a/b.jpg"], "bowerbird:embed-file", "invoke"],
      ["embedFileBytes", ["b.jpg", new Uint8Array([1])], "bowerbird:embed-file-bytes", "invoke"],
      ["readTextFile", ["/a/b.txt"], "bowerbird:read-text-file", "invoke"],
      ["fileSize", ["/a/b.jpg"], "bowerbird:file-size", "invoke"],
      ["getAppSettings", [], "bowerbird:get-app-settings", "invoke"],
      ["setPanelWidth", [300], "bowerbird:set-panel-width", "invoke"],
      ["setDockVisible", [true], "bowerbird:set-dock-visible", "invoke"],
      ["setCorner", ["br"], "bowerbird:set-corner", "invoke"],
      ["setPanelOrder", [["a"]], "bowerbird:set-panel-order", "invoke"],
      ["setShortcuts", [{}], "bowerbird:set-shortcuts", "invoke"],
      ["setHardwareAcceleration", [true], "bowerbird:set-hardware-acceleration", "invoke"],
      ["restart", [], "bowerbird:restart", "invoke"],
      ["collapse", [], "bowerbird:collapse", "invoke"],
      ["restore", [], "bowerbird:restore", "invoke"],
      ["minimise", [], "bowerbird:minimise", "invoke"],
      ["closeWindow", [], "bowerbird:close-window", "invoke"],
      ["quit", [], "bowerbird:quit", "invoke"],
      ["fullscreen", [], "bowerbird:fullscreen", "invoke"],
      ["maximise", [], "bowerbird:maximise", "invoke"],
      ["windowState", [], "bowerbird:window-state", "invoke"],
      ["readPluginFile", ["colours", "main.js"], "bowerbird:read-plugin-file", "invoke"],
      ["getPluginEnabled", [], "bowerbird:get-plugin-enabled", "invoke"],
      ["claimPluginGateToken", [], "bowerbird:claim-plugin-gate-token", "invoke"],
      ["installPlugin", [{}], "bowerbird:install-plugin", "invoke"],
      ["pluginStorageSet", ["ai", "k", 1], "bowerbird:plugin-storage-set", "invoke"],
      ["pluginStorageDelete", ["ai", "k"], "bowerbird:plugin-storage-delete", "invoke"],
      ["secureStorageAvailable", [], "bowerbird:secure-storage-available", "invoke"],
      ["secureStorageGet", ["ai", "k"], "bowerbird:secure-storage-get", "invoke"],
      ["secureStorageDelete", ["ai", "k"], "bowerbird:secure-storage-delete", "invoke"],
      ["listLibrary", [], "bowerbird:list-library", "invoke"],
      ["createLibraryCategory", ["Cats"], "bowerbird:create-library-category", "invoke"],
      ["moveLibraryItem", ["a.jpg", "Cats"], "bowerbird:move-library-item", "invoke"],
      ["contextIndexSaveSync", [{}, "main"], "bowerbird:context-index-save-sync", "sendSync"],
    ];
    for (const [method, args, channel, how] of rows) {
      mocks.invoke.mockClear();
      mocks.sendSync.mockClear();
      const result = bridge[method](...args) as unknown;
      if (how === "invoke") {
        await result;
        expect(mocks.invoke).toHaveBeenCalledWith(channel, ...args);
      } else {
        expect(mocks.sendSync).toHaveBeenCalledWith(channel, ...args);
      }
    }
  });

  it("claims the plugin gate token once per page", async () => {
    // The host claims first, before any plugin activates; a
    // later claim — from a plugin, or a second host init —
    // gets null without another IPC call.
    mocks.invoke.mockResolvedValueOnce("tok-123");
    await expect(bridge.claimPluginGateToken()).resolves.toBe("tok-123");
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith("bowerbird:claim-plugin-gate-token");
    await expect(bridge.claimPluginGateToken()).resolves.toBeNull();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("builds app-file URLs with a literal localhost host, case preserved", () => {
    expect(bridge.fileUrl("/Users/X/My File.jpg")).toBe("app-file://localhost/Users/X/My%20File.jpg");
    expect(bridge.fileUrl("relative/path.jpg")).toBe("app-file://localhost/relative/path.jpg");
  });
});
