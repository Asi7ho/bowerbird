// Unit tests for the command palette entries
// (src/ui/command-palette.ts): a routing palette, not an
// executor — it lists what can be done right now and hands
// the pick to its owner. Dead actions never appear: Undo,
// Redo, Group, Ungroup and Delete only show when they can
// actually do something. Strokes, connectors and slide
// frames are not things to jump to.
import { describe, expect, it, vi } from "vitest";
import type { Item, PluginContext } from "bowerbird-plugin-api";
import { buildEntries } from "../../src/ui/command-palette";

function item(id: number, kind: Item["kind"], group: number | null = null): Item {
  return { id, pos: { x: 0, y: 0 }, size: { w: 100, h: 100 }, group, kind } as Item;
}

function apiWith(opts: {
  commands?: Array<{ id: string; pluginId: string; pluginName: string; title: string }>;
  items?: Item[];
  views?: Array<{ id: string; title: string }>;
  tools?: Array<{ id: string; title: string; pluginName: string }>;
  selected?: number[];
  canUndo?: boolean;
  canRedo?: boolean;
}): { api: PluginContext; calls: Record<string, ReturnType<typeof vi.fn>> } {
  const calls: Record<string, ReturnType<typeof vi.fn>> = {
    routeCommand: vi.fn(),
    setView: vi.fn(),
    centreOn: vi.fn(),
    setTool: vi.fn(),
    setCamera: vi.fn(),
    openSettings: vi.fn(),
    minimise: vi.fn(async () => {}),
    hide: vi.fn(async () => {}),
    commitEditing: vi.fn(),
    save: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    groupSelected: vi.fn(),
    ungroupSelected: vi.fn(),
    deleteSelected: vi.fn(),
  };
  const api = {
    ui: {
      listCommands: () => opts.commands ?? [],
      routeCommand: calls.routeCommand,
      listTools: () => opts.tools ?? [],
      setTool: calls.setTool,
      openSettings: calls.openSettings,
    },
    board: {
      getItems: () => opts.items ?? [],
      getSelected: () => opts.selected ?? [],
      canUndo: () => opts.canUndo ?? false,
      canRedo: () => opts.canRedo ?? false,
      undo: calls.undo,
      redo: calls.redo,
      groupSelected: calls.groupSelected,
      ungroupSelected: calls.ungroupSelected,
      deleteSelected: calls.deleteSelected,
      commitEditing: calls.commitEditing,
      save: calls.save,
    },
    view: {
      listViews: () => opts.views ?? [],
      setView: calls.setView,
      centreOn: calls.centreOn,
      getCamera: () => ({ x: 10, y: 20, zoom: 1 }),
      setCamera: calls.setCamera,
    },
    window: { minimise: calls.minimise, hide: calls.hide },
  } as unknown as PluginContext;
  return { api, calls };
}

function titles(entries: Array<{ title: string }>): string[] {
  return entries.map((e) => e.title);
}

describe("buildEntries", () => {
  it("lists plugin commands first, sorted by title, and routes the pick", () => {
    const { api, calls } = apiWith({
      commands: [
        { id: "b", pluginId: "p1", pluginName: "Plugin One", title: "Zebra" },
        { id: "a", pluginId: "p2", pluginName: "Plugin Two", title: "Apple" },
      ],
    });
    const entries = buildEntries(api);
    expect(entries[0].title).toBe("Apple");
    expect(entries[0].hint).toBe("Plugin Two");
    expect(entries[1].title).toBe("Zebra");
    entries[0].run();
    expect(calls.routeCommand).toHaveBeenCalledWith("p2", "a");
  });

  it("lists board cards to jump to, titled from their content", () => {
    const { api, calls } = apiWith({
      items: [
        item(1, { Text: { text: "Shopping\nlist", bold: false, size: 16, color: "#000000" } }),
        item(2, { Text: { text: "", bold: false, size: 16, color: "#000000" } }),
        item(3, { UrlCard: { title: "Example", url: "https://example.com", description: null } }),
        item(4, { UrlCard: { title: "", url: "https://example.com/page", description: null } }),
        item(5, { Image: { path: "assets/bird.jpg" } }),
        item(6, { Swatch: { hex: "#FF0000" } }),
        item(7, { Plugin: { plugin: "checklist", kind: "checklist", data: {} } }),
        item(8, { Stroke: { points: [], color: "#000", width: 3, marker: false } }),
        item(9, { Plugin: { plugin: "presentation", kind: "slide", data: {} } }),
      ],
    });
    const entries = buildEntries(api);
    const gotos = titles(entries).filter((t) => t.startsWith("Go to "));
    expect(gotos).toEqual([
      "Go to Shopping",
      "Go to Text note",
      "Go to Example",
      "Go to https://example.com/page",
      "Go to bird.jpg",
      "Go to #FF0000",
      "Go to checklist checklist",
    ]);
    const shopping = entries.find((e) => e.title === "Go to Shopping")!;
    shopping.run();
    expect(calls.setView).toHaveBeenCalledWith("board");
    expect(calls.centreOn).toHaveBeenCalledWith(1);
  });

  it("truncates a long card title", () => {
    const { api } = apiWith({
      items: [item(1, { Text: { text: "a".repeat(60), bold: false, size: 16, color: "#000000" } })],
    });
    const entry = buildEntries(api).find((e) => e.title.startsWith("Go to "))!;
    expect(entry.title).toBe(`Go to ${"a".repeat(47)}…`);
  });

  it("lists views and tools", () => {
    const { api, calls } = apiWith({
      views: [
        { id: "board", title: "Board" },
        { id: "present", title: "Present" },
      ],
      tools: [{ id: "pen", title: "Pen", pluginName: "Draw" }],
    });
    const entries = buildEntries(api);
    expect(titles(entries)).toContain("Switch to Board");
    expect(titles(entries)).toContain("Switch to Present");
    expect(titles(entries)).toContain("Use Select tool");
    expect(titles(entries)).toContain("Use Pen tool");
    entries.find((e) => e.title === "Switch to Present")!.run();
    expect(calls.setView).toHaveBeenCalledWith("present");
    entries.find((e) => e.title === "Use Pen tool")!.run();
    expect(calls.setTool).toHaveBeenCalledWith("pen");
  });

  it("only lists Undo, Redo, Group, Ungroup and Delete when they can do something", () => {
    const empty = titles(buildEntries(apiWith({}).api));
    for (const dead of ["Undo", "Redo", "Group selection", "Ungroup selection", "Delete selection"]) {
      expect(empty).not.toContain(dead);
    }
    const full = titles(
      buildEntries(
        apiWith({
          items: [item(1, { Text: { text: "a", bold: false, size: 16, color: "#000" } }, 3)],
          selected: [1],
          canUndo: true,
          canRedo: true,
        }).api,
      ),
    );
    expect(full).toContain("Undo");
    expect(full).toContain("Redo");
    expect(full).toContain("Ungroup selection");
    expect(full).toContain("Delete selection");
    expect(full).not.toContain("Group selection");
    const grouped = titles(
      buildEntries(apiWith({ selected: [1, 2], canUndo: true }).api),
    );
    expect(grouped).toContain("Group selection");
  });

  it("zooms, resets and hides through the API", () => {
    const { api, calls } = apiWith({});
    const entries = buildEntries(api);
    entries.find((e) => e.title === "Zoom in")!.run();
    expect(calls.setCamera).toHaveBeenCalledWith({ x: 10, y: 20, zoom: 1.2 });
    entries.find((e) => e.title === "Zoom out")!.run();
    expect(calls.setCamera).toHaveBeenCalledWith({ x: 10, y: 20, zoom: 1 / 1.2 });
    entries.find((e) => e.title === "Reset view")!.run();
    expect(calls.setCamera).toHaveBeenCalledWith({ x: 0, y: 0, zoom: 1 });
    entries.find((e) => e.title === "Open Settings")!.run();
    expect(calls.openSettings).toHaveBeenCalled();
    entries.find((e) => e.title === "Hide board")!.run();
    expect(calls.commitEditing).toHaveBeenCalled();
    expect(calls.save).toHaveBeenCalled();
    expect(calls.hide).toHaveBeenCalled();
  });
});
