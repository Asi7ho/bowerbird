// Unit tests for the restoreBoardBackup in-flight guard
// (src/boards.ts): a double-click on an armed restore
// button fires two restore calls, and both UIs that offer
// a restore (Settings → Backups, the boards Versions panel)
// call through here. The second call must not run the
// restore again — two concurrent restores load the board
// twice and interleave the main-process file restore.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../../src/backend/model";
import type { BootContext } from "../../src/boards";

const RESTORED: Board = {
  items: [
    {
      id: 1,
      pos: { x: 0, y: 0 },
      size: { w: 320, h: 80 },
      group: null,
      kind: { Text: { text: "restored", bold: false, size: 16, color: "#000000" } },
    },
  ],
  camera: { x: 0, y: 0, zoom: 1 },
  next_id: 2,
  next_group: 0,
  bg: "#ffffff",
  grid: "Dots",
};

describe("restoreBoardBackup concurrency", () => {
  let ctx: BootContext;
  let restoreBoardBackup: (ctx: BootContext, name: string) => Promise<boolean>;
  let restoreCalls: number;
  let releaseRestore: () => void;

  beforeEach(async () => {
    vi.resetModules();
    restoreCalls = 0;
    const gate = new Promise<void>((resolve) => { releaseRestore = resolve; });
    vi.stubGlobal("window", {
      bowerbird: {
        restoreBackup: async () => {
          restoreCalls++;
          await gate;
          return { json: JSON.stringify(RESTORED), board_path: "/boards/main/board.json", board_dir: "/boards/main" };
        },
        setWatchedSources: async () => true,
        checkFile: async () => ({ path: "", exists: true, size: 0, mtimeMs: 0, bundlePath: "", bundleExists: false, bundleSize: 0 }),
      },
    });
    vi.stubGlobal("document", { getElementById: () => null });
    ({ restoreBoardBackup } = await import("../../src/boards"));
    const board: Board = {
      items: [],
      camera: { x: 0, y: 0, zoom: 1 },
      next_id: 1,
      next_group: 0,
      bg: "#ffffff",
      grid: "Dots",
    };
    ctx = {
      board,
      boardDir: "/boards/main",
      boardGeneration: 0,
      boardSearchVersion: 0,
      selected: [],
      toast: () => {},
      measureNoteCardHeight: () => 80,
      undoStore: { stashUndoForBoard: () => {}, restoreUndoForBoard: () => {} },
      search: {
        reset: () => {},
        flushContextIndex: () => {},
        cancelContextIndexSave: () => {},
        clearBoardCaches: () => {},
        loadContextIndex: async () => {},
        startContextIndexing: async () => {},
      },
      media: { clearBoardCaches: () => {} },
    } as unknown as BootContext;
  });

  it("a second restore while one is running is refused, not run", async () => {
    const first = restoreBoardBackup(ctx, "2026-11-29-120000");
    const second = restoreBoardBackup(ctx, "2026-11-29-120000");
    // Let both calls start: the second must refuse at once,
    // without touching the main-process restore.
    await new Promise((r) => setTimeout(r, 50));
    expect(restoreCalls).toBe(1);
    await expect(second).resolves.toBe(false);
    releaseRestore();
    await expect(first).resolves.toBe(true);
    expect(restoreCalls).toBe(1);
    expect(ctx.board.items).toHaveLength(1);
  });

  it("a restore after the first settles runs again", async () => {
    const first = restoreBoardBackup(ctx, "2026-11-29-120000");
    releaseRestore();
    await expect(first).resolves.toBe(true);
    expect(restoreCalls).toBe(1);
    const second = restoreBoardBackup(ctx, "2026-11-29-120000");
    releaseRestore();
    await expect(second).resolves.toBe(true);
    expect(restoreCalls).toBe(2);
  });
});
