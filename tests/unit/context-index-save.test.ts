// Unit tests for the context-index save binding
// (src/backend/search.ts + electron/main.ts): a save is
// dispatched async and the main process resolves the board
// folder when it handles it — so a save dispatched just
// before a board switch can land in the new board's file.
// The save carries the board folder it was taken from, and
// the main process drops it when that folder is no longer
// current. Dropping cannot lose data: the file keeps its
// last good index, and the new board re-indexes media that
// is missing from it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../../src/backend/model";

describe("context index save binding", () => {
  let board: Board;
  let saved: Array<{ index: Record<string, unknown>; dir: string | undefined }>;
  let search: import("../../src/backend/search").BoardSearch;
  let boardDir: string;

  beforeEach(async () => {
    vi.resetModules();
    saved = [];
    boardDir = "/boards/a";
    board = {
      items: [
        {
          id: 1,
          pos: { x: 0, y: 0 },
          size: { w: 320, h: 240 },
          group: null,
          kind: { Image: { path: "/boards/a/assets/bird.jpg" } },
        },
      ],
      camera: { x: 0, y: 0, zoom: 1 },
      next_id: 2,
      next_group: 0,
      bg: "#ffffff",
      grid: "Dots",
    } as Board;
    vi.stubGlobal("window", {
      bowerbird: {
        contextIndexLoad: async () => ({}),
        contextIndexSave: async (index: Record<string, unknown>, dir: string) => {
          saved.push({ index, dir });
          return true;
        },
        contextIndexSaveSync: () => true,
        contextEmbedImage: async () => [0.1, 0.2, 0.3],
      },
      addEventListener: () => {},
    });
    const { createBoardSearch } = await import("../../src/backend/search");
    search = createBoardSearch({
      getBoard: () => board,
      getBoardGeneration: () => 0,
      getBoardSearchVersion: () => 0,
      getBoardDir: () => boardDir,
      media: {} as never,
      getCardsEl: () => null as unknown as HTMLDivElement,
      onJumpTo: () => {},
    });
  });

  it("a save carries the board folder it was taken from", async () => {
    await search.startContextIndexing();
    expect(saved).toHaveLength(1);
    expect(saved[0].dir).toBe("/boards/a");
    expect(saved[0].index["/boards/a/assets/bird.jpg"]).toBeDefined();
  });

  it("a save after a board switch carries the new folder, not the old one", async () => {
    await search.startContextIndexing();
    expect(saved).toHaveLength(1);
    // Board switch: the old board's index is cleared and
    // the engine now belongs to the new board.
    boardDir = "/boards/b";
    board = {
      items: [
        {
          id: 1,
          pos: { x: 0, y: 0 },
          size: { w: 320, h: 240 },
          group: null,
          kind: { Image: { path: "/boards/b/assets/cat.jpg" } },
        },
      ],
      camera: { x: 0, y: 0, zoom: 1 },
      next_id: 2,
      next_group: 0,
      bg: "#ffffff",
      grid: "Dots",
    } as Board;
    search.clearBoardCaches();
    await search.startContextIndexing();
    expect(saved).toHaveLength(2);
    expect(saved[1].dir).toBe("/boards/b");
    expect(saved[1].index["/boards/b/assets/cat.jpg"]).toBeDefined();
    expect(saved[1].index["/boards/a/assets/bird.jpg"]).toBeUndefined();
  });
});
