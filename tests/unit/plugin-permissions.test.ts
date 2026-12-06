// Unit tests for plugin permission enforcement
// (src/plugins/host.ts): the boundary between a plugin and
// the rest of the app. A plugin without a permission gets a
// plain refusal before anything happens; a plugin only
// rewrites its own card data (a colour patch on a stroke or
// swatch is the one exception); only the app's own UI reads
// the live board or provides UI elements; and a plugin runs
// only its own commands. The first-party path gives a
// trusted context, so the untrusted checks go through a
// disable/re-enable, which re-activates the same module
// through the user-plugin path.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { PluginBridge, PluginContext, PluginHost, PluginManifest } from "bowerbird-plugin-api";
import type { Board } from "../../src/backend/model";

function manifest(id: string, permissions: string[]): PluginManifest {
  return { apiVersion: "2", id, name: id, version: "1.0.0", main: "main.js", permissions };
}

function boardWithCards(): Board {
  return {
    items: [
      {
        id: 1,
        pos: { x: 0, y: 0 },
        size: { w: 100, h: 10 },
        group: null,
        kind: { Stroke: { points: [{ x: 0, y: 0 }], color: "#000000", width: 3, marker: false } },
      },
      {
        id: 2,
        pos: { x: 0, y: 0 },
        size: { w: 100, h: 100 },
        group: null,
        kind: { Plugin: { plugin: "other-plugin", kind: "thing", data: {} } },
      },
      {
        id: 3,
        pos: { x: 0, y: 0 },
        size: { w: 100, h: 100 },
        group: null,
        kind: { Plugin: { plugin: "writer-plugin", kind: "thing", data: {} } },
      },
    ],
    camera: { x: 0, y: 0, zoom: 1 },
    next_id: 4,
    next_group: 0,
    bg: "#ffffff",
    grid: "Dots",
  } as Board;
}

describe("plugin permission enforcement", () => {
  let bareApi: PluginContext;
  let writerApi: PluginContext;
  let storageApi: PluginContext;
  let aiApi: PluginContext;
  let bareSlot: { api: PluginContext | null };
  let host: PluginHost;
  let bridge: PluginBridge;
  let initPlugins: (
    h: PluginHost,
    b: PluginBridge,
    firstParty?: Array<{ manifest: PluginManifest; module: { activate?: (api: PluginContext) => void | Promise<void>; deactivate?: () => void | Promise<void> } }>,
  ) => Promise<void>;
  let setPluginEnabled: (id: string, enabled: boolean) => Promise<void>;
  let tryPlugin: (plugin: { id: string; name: string; description: string; permissions: string[]; mainCode: string; styleCode: string }) => Promise<PluginManifest>;
  let addItem: Mock;
  let updateItem: Mock;
  let updateItems: Mock;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("document", {
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({ style: {}, dataset: {}, classList: { add: () => {}, toggle: () => {} }, setAttribute: () => {}, addEventListener: () => {}, appendChild: () => {}, remove: () => {} }),
      head: { appendChild: () => {} },
    });
    const board = boardWithCards();
    addItem = vi.fn(() => 99);
    updateItem = vi.fn(() => true);
    updateItems = vi.fn(() => true);
    host = {
      getBoard: () => board,
      getSelected: () => [],
      addItem,
      updateItem,
      updateItems,
      render: vi.fn(),
      toast: vi.fn(),
    } as unknown as PluginHost;
    bridge = {
      getAppSettings: async () => ({}),
      getPluginEnabled: async () => ({}),
      listPlugins: async () => [],
      claimPluginGateToken: async () => "test-token",
      setPluginEnabled: async () => true,
      aiChat: async () => "reply",
      pluginStorageGet: async () => "stored",
      pluginStorageSet: async () => {},
      minimise: async () => true,
      readTextFile: async () => "text",
      installPlugin: async (p: unknown) => p,
    } as unknown as PluginBridge;
    ({ initPlugins, setPluginEnabled, tryPlugin } = await import("../../src/plugins/host"));
    const capture = (slot: { api: PluginContext | null }) => ({
      activate: (api: PluginContext) => {
        slot.api = api;
      },
      deactivate: () => {},
    });
    const bare = { api: null as PluginContext | null };
    bareSlot = bare;
    const writer = { api: null as PluginContext | null };
    const storage = { api: null as PluginContext | null };
    const ai = { api: null as PluginContext | null };
    await initPlugins(host, bridge, [
      { manifest: manifest("test-plugin", []), module: capture(bare) },
      { manifest: manifest("writer-plugin", ["board:write"]), module: capture(writer) },
      { manifest: manifest("storage-plugin", ["storage"]), module: capture(storage) },
      { manifest: manifest("ai-plugin", ["ai"]), module: capture(ai) },
    ]);
    bareApi = bare.api!;
    writerApi = writer.api!;
    storageApi = storage.api!;
    aiApi = ai.api!;
  });

  it("refuses every board write without board:write", () => {
    const kind = { Text: { text: "x", bold: false, size: 16, color: "#000000" } } as const;
    expect(() => bareApi.board.addItem(kind, { x: 0, y: 0 }, { w: 10, h: 10 })).toThrow(
      "Plugin test-plugin lacks permission board:write",
    );
    expect(() => bareApi.board.moveItems([1], 5, 5)).toThrow("lacks permission board:write");
    expect(() => bareApi.board.removeItems([1])).toThrow("lacks permission board:write");
    expect(() => bareApi.board.updateItem(1, { pos: { x: 1, y: 1 } })).toThrow("lacks permission board:write");
    expect(() => bareApi.board.createLayer("L")).toThrow("lacks permission board:write");
    expect(addItem).not.toHaveBeenCalled();
    expect(updateItem).not.toHaveBeenCalled();
  });

  it("refuses the other surfaces without their permission", async () => {
    await expect(bareApi.window.minimise()).rejects.toThrow("Plugin test-plugin lacks permission window");
    await expect(bareApi.files.readTextFile("x.txt")).rejects.toThrow("lacks permission files:read");
    await expect(bareApi.files.embedFile("x.txt")).rejects.toThrow("lacks permission files:embed");
    await expect(bareApi.ai.chat({ base: "https://api.openai.com/v1", model: "gpt-4o-mini", messages: [] })).rejects.toThrow(
      "lacks permission ai",
    );
    await expect(bareApi.ai.hasKey()).rejects.toThrow("lacks permission ai");
    await expect(bareApi.storage.get("k")).rejects.toThrow("lacks permission storage");
    await expect(
      bareApi.plugins.install({ id: "x", name: "X", description: "", permissions: [], mainCode: "1", styleCode: "" }),
    ).rejects.toThrow("lacks permission plugins:install");
    expect(() => bareApi.ui.registerView({ id: "v", title: "V" } as never)).toThrow("lacks permission view:replace");
  });

  it("lets a permitted plugin through to the host and the bridge", async () => {
    const kind = { Text: { text: "x", bold: false, size: 16, color: "#000000" } } as const;
    expect(writerApi.board.addItem(kind, { x: 1, y: 2 }, { w: 10, h: 10 })).toBe(99);
    expect(addItem).toHaveBeenCalledWith(kind, { x: 1, y: 2 }, { w: 10, h: 10 });
    expect(writerApi.board.updateItem(1, { pos: { x: 5, y: 5 } })).toBe(true);
    expect(updateItem).toHaveBeenCalledWith(1, { pos: { x: 5, y: 5 } });
    await expect(storageApi.storage.get("k")).resolves.toBe("stored");
    await expect(aiApi.ai.chat({ base: "https://api.openai.com/v1", model: "gpt-4o-mini", messages: [] })).resolves.toBe("reply");
  });

  it("lets a plugin rewrite only its own card data, plus colour patches", () => {
    expect(() => writerApi.board.updateItem(2, { data: { x: 1 } })).toThrow(
      "Plugin writer-plugin cannot edit another plugin's card data",
    );
    expect(writerApi.board.updateItem(3, { data: { x: 1 } })).toBe(true);
    expect(updateItem).toHaveBeenCalledWith(3, { data: { x: 1 } });
    // A colour patch is the one data edit allowed on a core card.
    expect(writerApi.board.updateItem(1, { data: { color: "#FF0000" } })).toBe(true);
    expect(() => writerApi.board.updateItem(1, { data: { foo: 1 } })).toThrow("cannot edit another plugin's card data");
    // A batch with one bad patch refuses the whole batch first.
    updateItems.mockClear();
    expect(() =>
      writerApi.board.updateItems([
        { id: 3, data: { x: 1 } },
        { id: 2, data: { x: 1 } },
      ]),
    ).toThrow("cannot edit another plugin's card data");
    expect(updateItems).not.toHaveBeenCalled();
  });

  // Disable and re-enable the bare plugin: the same module
  // re-activates through the user-plugin path, with an
  // untrusted context, and the capture slot holds it.
  async function untrustedApi(): Promise<PluginContext> {
    await setPluginEnabled("test-plugin", false);
    await setPluginEnabled("test-plugin", true);
    return bareSlot.api!;
  }

  it("only the app's own UI reads the live board or provides UI elements", async () => {
    const untrusted = await untrustedApi();
    expect(untrusted).not.toBe(bareApi);
    expect(() => untrusted.board.getLive()).toThrow("Only the app's own UI can read the live board");
    expect(() => untrusted.ui.setToolbarToolsEl({} as HTMLElement)).toThrow(
      "Only the app's own UI can provide the toolbar tools element",
    );
    // A plain board read is a copy, not the live board.
    const copy = untrusted.board.get();
    expect(copy).toEqual(boardWithCards());
    expect(copy).not.toBe(untrusted.board.get());
  });

  it("a plugin runs only its own commands", async () => {
    const untrusted = await untrustedApi();
    await expect(untrusted.ui.runCommand("other-plugin", "x")).rejects.toThrow(
      "Plugin test-plugin cannot run a command: owned by other-plugin",
    );
    // Its own command, unregistered, is a no-op — the gate passed.
    await expect(untrusted.ui.runCommand("test-plugin", "missing")).resolves.toBeUndefined();
    expect(untrusted.ui.dispatchShortcut("unbound-key")).toBe(false);
  });

  it("rejects a trial plugin that fails validation, before loading it", async () => {
    const base = { name: "T", description: "", mainCode: "export const activate = () => {};", styleCode: "" };
    await expect(tryPlugin({ ...base, id: "Bad_ID", permissions: [] })).rejects.toThrow("plugin id must be lowercase");
    await expect(tryPlugin({ ...base, id: "t1", name: " ", permissions: [] })).rejects.toThrow("plugin name and code are required");
    await expect(tryPlugin({ ...base, id: "t1", mainCode: " ", permissions: [] })).rejects.toThrow(
      "plugin name and code are required",
    );
    await expect(tryPlugin({ ...base, id: "t1", mainCode: "x".repeat(200001), permissions: [] })).rejects.toThrow(
      "plugin code is too large",
    );
    await expect(tryPlugin({ ...base, id: "t1", permissions: [123 as never] })).rejects.toThrow(
      "plugin permissions must be strings",
    );
    await expect(tryPlugin({ ...base, id: "test-plugin", permissions: [] })).rejects.toThrow("already exists");
  });
});
