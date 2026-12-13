// Unit tests for the refreshSource in-flight guard
// (src/backend/drops.ts): two concurrent refreshes of the
// same linked source must not duplicate the group's cards.
// Two runs overlap in practice when the file changes twice
// in quick succession (the watcher fires again while the
// first re-import is still reading), and on every load of a
// board with a stale source — loadBoardFromJson calls
// refreshStaleSources directly and again through
// syncWatchedSources, and the two loops run concurrently.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../../src/backend/model";

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect x="0" y="0" width="100" height="50" fill="#ff0000"/><rect x="110" y="0" width="80" height="40" fill="#00ff00"/></svg>`;
const PATH = "/b/assets/sample.svg";

function shapeItem(id: number, group: number | null) {
  return {
    id,
    pos: { x: 0, y: 0 },
    size: { w: 100, h: 50 },
    group,
    kind: { Shape: { shape: "rect", fill: "#ff0000", outline: false } },
  };
}

describe("refreshSource concurrency", () => {
  let board: Board;
  let drops: import("../../src/backend/drops").Drops;
  // Hook run on every id allocation, so a test can change
  // the board mid-refresh — the way a user editing while a
  // re-import is in flight does.
  let onAlloc: (() => void) | null = null;
  let clearSelectionCalls = 0;
  let saveCalls = 0;

  beforeEach(async () => {
    vi.resetModules();
    let nextId = 100;
    onAlloc = null;
    clearSelectionCalls = 0;
    saveCalls = 0;
    board = {
      items: [shapeItem(1, 1), shapeItem(2, 1)],
      camera: { x: 0, y: 0, zoom: 1 },
      next_id: 3,
      next_group: 2,
      groups: {
        1: {
          label: "sample.svg",
          source: { path: PATH, kind: "svg", size: 100, mtimeMs: 1000 },
        },
      },
      bg: "#ffffff",
      grid: "Dots",
    } as Board;
    // The read is slow on purpose: both runs must be in
    // flight at once, as they are when two refreshes overlap.
    vi.stubGlobal("window", {
      bowerbird: {
        readFileBase64: async () => {
          await new Promise((r) => setTimeout(r, 50));
          return { mime: "image/svg+xml", base64: Buffer.from(SVG).toString("base64") };
        },
        embedFileBytes: async () => "stored",
        fileUrl: (p: string) => p,
      },
    });
    const { createDrops } = await import("../../src/backend/drops");
    drops = createDrops({
      getBoard: () => board,
      allocId: () => { onAlloc?.(); return nextId++; },
      allocGroup: () => 99,
      save: () => { saveCalls++; },
      saveWithoutUndo: () => {},
      requestRender: () => {},
      toWorld: (s) => s,
      toast: () => {},
      syncWatchedSources: () => {},
      clearSelection: () => { clearSelectionCalls++; },
      probePdfSize: async () => null,
    });
  });

  it("two concurrent refreshes of the same source leave one set of cards", async () => {
    const stat = { exists: true, size: 200, mtimeMs: 2000 };
    await Promise.all([drops.refreshSource(PATH, stat), drops.refreshSource(PATH, stat)]);
    const members = board.items.filter((it) => it.group === 1);
    expect(members).toHaveLength(2);
  });

  it("a second refresh with a newer stat still lands after the first", async () => {
    const first = { exists: true, size: 200, mtimeMs: 2000 };
    const second = { exists: true, size: 300, mtimeMs: 3000 };
    await Promise.all([drops.refreshSource(PATH, first), drops.refreshSource(PATH, second)]);
    const members = board.items.filter((it) => it.group === 1);
    expect(members).toHaveLength(2);
    // The second run's stat is the one recorded: the file's
    // newest state is what the next change is detected against.
    expect(board.groups?.[1]?.source?.mtimeMs).toBe(3000);
  });

  it("a group that changes mid-refresh stops before clearing selection and saving", async () => {
    // The source link is dropped while the rebuilt cards are
    // being added: the board object is the same, so the
    // per-item check passes, but the group the refresh was
    // rebuilding is gone — the post-loop guard must stop
    // before the selection is cleared and the stat stamped.
    onAlloc = () => {
      onAlloc = null;
      delete board.groups?.[1]?.source;
    };
    await drops.refreshSource(PATH, { exists: true, size: 200, mtimeMs: 2000 });
    expect(clearSelectionCalls).toBe(0);
    expect(saveCalls).toBe(0);
    expect(board.groups?.[1]?.source).toBeUndefined();
    // The board is intact, not just unsaved: the old
    // members were never removed, and no rebuilt card
    // landed in their place.
    expect(board.items.map((it) => it.id)).toEqual([1, 2]);
    expect(board.items.filter((it) => it.group === 1)).toHaveLength(2);
  });
});
