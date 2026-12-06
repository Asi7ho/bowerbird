// Unit tests for the undo store (src/backend/undo.ts): snapshots,
// no-op saves and refused saves. The store touches window at
// import time (api = window.bowerbird) and document for the undo
// buttons (guarded), so the bridge is stubbed and the module is
// imported fresh per test.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../../src/backend/model";

function emptyBoard(): Board {
  return {
    items: [],
    camera: { x: 0, y: 0, zoom: 1 },
    next_id: 1,
    next_group: 0,
    bg: "#FFFFFF",
    grid: "Dots",
  };
}

function textItem(id: number, text: string) {
  return {
    id,
    pos: { x: 0, y: 0 },
    size: { w: 320, h: 80 },
    group: null,
    kind: { Text: { text, bold: false, size: 16, color: "#1A1A1A" } },
  };
}

describe("createUndoStore", () => {
  let board: Board;
  let selected: number[];
  let saveBoard: ReturnType<typeof vi.fn>;
  let saveBoardSync: ReturnType<typeof vi.fn>;
  let ctx: {
    getBoard: () => Board;
    boardDir: () => string;
    getSelected: () => number[];
    setSelected: (ids: number[]) => void;
    clearEditing: () => void;
    bumpSearchVersion: () => void;
    requestRender: () => void;
    refreshSettings: () => void;
    toast: (msg: string) => void;
    onSaveRefused: () => void;
  };
  let store: import("../../src/backend/undo").UndoStore;

  beforeEach(async () => {
    vi.resetModules();
    board = emptyBoard();
    selected = [];
    saveBoard = vi.fn(async () => true);
    saveBoardSync = vi.fn(() => true);
    vi.stubGlobal("window", {
      bowerbird: {
        saveBoard,
        saveBoardSync,
        recoveryWriteSync: vi.fn(() => true),
        recoveryClear: vi.fn(async () => true),
      },
    });
    ctx = {
      getBoard: () => board,
      boardDir: () => "/test-board",
      getSelected: () => selected,
      setSelected: (ids: number[]) => {
        selected = ids;
      },
      clearEditing: vi.fn(),
      bumpSearchVersion: vi.fn(),
      requestRender: vi.fn(),
      refreshSettings: vi.fn(),
      toast: vi.fn(),
      onSaveRefused: vi.fn(),
    };
    const mod = await import("../../src/backend/undo");
    store = mod.createUndoStore(ctx);
  });

  it("undoes and redoes a change in one step each", () => {
    store.save();
    expect(store.canUndo()).toBe(false);
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.save();
    expect(store.canUndo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(board.items).toHaveLength(0);
    expect(store.canRedo()).toBe(true);
    expect(store.redo()).toBe(true);
    expect(board.items).toHaveLength(1);
    expect((board.items[0].kind as { Text: { text: string } }).Text.text).toBe("hello");
    expect(store.canUndo()).toBe(true);
    expect(store.canRedo()).toBe(false);
  });

  it("undoes two changes and redoes them back to the same state", () => {
    store.save();
    board.items.push(textItem(1, "one"));
    board.next_id = 2;
    store.save();
    board.items.push(textItem(2, "two"));
    board.next_id = 3;
    store.save();
    expect(board.items).toHaveLength(2);
    expect(store.undo()).toBe(true);
    expect(board.items).toHaveLength(1);
    expect(store.undo()).toBe(true);
    expect(board.items).toHaveLength(0);
    expect(store.canUndo()).toBe(false);
    expect(store.redo()).toBe(true);
    expect(board.items).toHaveLength(1);
    expect((board.items[0].kind as { Text: { text: string } }).Text.text).toBe("one");
    expect(store.redo()).toBe(true);
    expect(board.items).toHaveLength(2);
    expect((board.items[1].kind as { Text: { text: string } }).Text.text).toBe("two");
    expect(store.canRedo()).toBe(false);
  });

  it("a new save after an undo clears the redo stack", () => {
    store.save();
    board.items.push(textItem(1, "one"));
    board.next_id = 2;
    store.save();
    board.items.push(textItem(2, "two"));
    board.next_id = 3;
    store.save();
    expect(store.undo()).toBe(true);
    expect(store.canRedo()).toBe(true);
    // A fresh change instead of a redo: the undone "two"
    // is gone for good, as in every editor.
    board.items.push(textItem(2, "three"));
    store.save();
    expect(store.canRedo()).toBe(false);
    expect(store.redo()).toBe(false);
    expect(board.items.map((it) => (it.kind as { Text: { text: string } }).Text.text)).toEqual(["one", "three"]);
  });

  it("undo and redo return false on empty stacks", () => {
    store.save();
    expect(store.canUndo()).toBe(false);
    expect(store.canRedo()).toBe(false);
    expect(store.undo()).toBe(false);
    expect(store.redo()).toBe(false);
    expect(board.items).toHaveLength(0);
  });

  it("undoes and redoes a layer change", () => {
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.save();
    expect(store.canUndo()).toBe(false);
    board.layers = [
      { id: "default", name: "Default", visible: true, locked: false },
      { id: "layer-1", name: "Ink", visible: true, locked: false },
    ];
    board.items[0].layer = "layer-1";
    store.save();
    expect(store.canUndo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(board.layers).toBeUndefined();
    expect(board.items[0].layer).toBeUndefined();
    expect(store.canRedo()).toBe(true);
    expect(store.redo()).toBe(true);
    expect(board.layers?.map((l) => l.id)).toEqual(["default", "layer-1"]);
    expect(board.items[0].layer).toBe("layer-1");
  });

  it("undoes and redoes an extensions change", () => {
    store.save();
    board.extensions = { anim: { frames: 3, fps: 12 } };
    store.save();
    expect(store.canUndo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(board.extensions).toBeUndefined();
    expect(store.canRedo()).toBe(true);
    expect(store.redo()).toBe(true);
    expect(board.extensions).toEqual({ anim: { frames: 3, fps: 12 } });
  });

  it("a layer visibility change is an undo step", () => {
    board.layers = [{ id: "default", name: "Default", visible: true, locked: false }];
    store.save();
    board.layers = [{ id: "default", name: "Default", visible: false, locked: false }];
    store.save();
    expect(store.canUndo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(board.layers?.[0].visible).toBe(true);
  });

  it("re-setting identical layers creates no undo step", () => {
    board.layers = [{ id: "default", name: "Default", visible: true, locked: false }];
    store.save();
    board.layers = [{ id: "default", name: "Default", visible: true, locked: false }];
    store.save();
    expect(store.canUndo()).toBe(false);
  });

  it("a no-op save writes nothing and creates no undo step", () => {
    store.save();
    expect(saveBoard).toHaveBeenCalledTimes(1);
    expect(store.canUndo()).toBe(false);
    store.save();
    store.save();
    expect(saveBoard).toHaveBeenCalledTimes(1);
    expect(store.canUndo()).toBe(false);
  });

  it("a save names the board folder it was taken from", async () => {
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.save();
    expect(saveBoard).toHaveBeenCalledTimes(1);
    expect(saveBoard).toHaveBeenCalledWith(JSON.stringify(board), "/test-board");
    await new Promise((r) => setTimeout(r, 0));
  });

  it("hasUnsavedChanges is false once the save lands, and stays true after a refusal", async () => {
    store.resetUndo();
    expect(store.hasUnsavedChanges()).toBe(false);
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    expect(store.hasUnsavedChanges()).toBe(true);
    store.save();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.hasUnsavedChanges()).toBe(false);
    // A camera-only move is not unsaved work.
    board.camera = { x: 10, y: 20, zoom: 1.5 };
    expect(store.hasUnsavedChanges()).toBe(false);
    // A refused save leaves the edit unsaved: the landed
    // key is not moved by the refusal.
    board.items.push(textItem(2, "world"));
    board.next_id = 3;
    saveBoard.mockResolvedValueOnce(false);
    store.save();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.hasUnsavedChanges()).toBe(true);
  });

  it("a too-large save says so and does not open the conflict dialog", async () => {
    store.resetUndo();
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    saveBoard.mockResolvedValueOnce("too-large");
    store.save();
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.toast).toHaveBeenCalledWith("Save failed: board too large to save (over 50 MB)");
    // Not an outside edit: the conflict dialog stays shut,
    // so "keep mine" cannot retry the same save in a loop.
    expect(ctx.onSaveRefused).not.toHaveBeenCalled();
    expect(store.hasUnsavedChanges()).toBe(true);
  });

  it("a blocked save dispatches nothing and captures no undo step", () => {
    store.resetUndo();
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.setSaveBlocked(true);
    store.save();
    expect(saveBoard).not.toHaveBeenCalled();
    expect(store.canUndo()).toBe(false);
    store.setSaveBlocked(false);
    store.save();
    expect(saveBoard).toHaveBeenCalledTimes(1);
  });

  it("saveSync journals but does not write while blocked", () => {
    const bridge = (window as unknown as { bowerbird: { recoveryWriteSync: ReturnType<typeof vi.fn> } }).bowerbird;
    store.resetUndo();
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.setSaveBlocked(true);
    expect(store.saveSync()).toBe(false);
    expect(saveBoardSync).not.toHaveBeenCalled();
    // The journal still preserves the edit for the next launch.
    expect(bridge.recoveryWriteSync).toHaveBeenCalledTimes(1);
    store.setSaveBlocked(false);
    expect(store.saveSync()).toBe(true);
    expect(saveBoardSync).toHaveBeenCalledTimes(1);
  });

  it("a refused save retries on the next save instead of skipping", async () => {
    const bridge = (window as unknown as { bowerbird: { recoveryWriteSync: ReturnType<typeof vi.fn>; recoveryClear: ReturnType<typeof vi.fn> } }).bowerbird;
    saveBoard.mockResolvedValueOnce(false);
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.save();
    expect(saveBoard).toHaveBeenCalledTimes(1);
    // The journal is written synchronously before the save.
    expect(bridge.recoveryWriteSync).toHaveBeenCalledTimes(1);
    // The refusal lands asynchronously; wait for it.
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.toast).toHaveBeenCalledWith("Save failed: save was refused");
    // The journal is kept when the save is refused: the
    // edit survives in the journal for the next launch.
    expect(bridge.recoveryClear).not.toHaveBeenCalled();
    // Nothing changed since, but the seen keys were cleared,
    // so this save must attempt the write again.
    store.save();
    expect(saveBoard).toHaveBeenCalledTimes(2);
  });

  it("saveWithoutUndo saves the change but creates no undo step", () => {
    store.save();
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.saveWithoutUndo();
    expect(saveBoard).toHaveBeenCalledTimes(2);
    expect(store.canUndo()).toBe(false);
  });

  it("journals the board synchronously before the save, and clears it once the save lands", async () => {
    const bridge = (window as unknown as { bowerbird: { recoveryWriteSync: ReturnType<typeof vi.fn>; recoveryClear: ReturnType<typeof vi.fn> } }).bowerbird;
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.save();
    // Synchronous: the journal is on disk before save() returns.
    expect(bridge.recoveryWriteSync).toHaveBeenCalledTimes(1);
    expect(bridge.recoveryWriteSync).toHaveBeenCalledWith(JSON.stringify(board));
    expect(saveBoard).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.recoveryClear).toHaveBeenCalledTimes(1);
    expect(bridge.recoveryClear).toHaveBeenCalledWith(JSON.stringify(board));
  });

  it("saveSync writes a board that changed since the last save", () => {
    store.save();
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    expect(store.saveSync()).toBe(true);
    expect(saveBoardSync).toHaveBeenCalledTimes(1);
    expect(saveBoardSync).toHaveBeenCalledWith(JSON.stringify(board), "/test-board");
  });

  it("saveSync does not write a board that did not change", async () => {
    // The restore case: after a backup restore the disk board
    // is the snapshot while memory still holds the board it
    // replaced — memory equals the last saved state, so the
    // unload flush must not write the stale board back.
    // Let the async save from save() land first: while it is
    // in flight the flush writes (see the test above), so the
    // no-write assertion only holds once it has settled.
    store.save();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.saveSync()).toBe(false);
    expect(saveBoardSync).not.toHaveBeenCalled();
  });

  it("saveSync writes while an async save is still in flight", async () => {
    // A close during an in-flight async save: save() marked
    // the change as seen at dispatch, but the write has not
    // landed, so the flush must write it synchronously
    // instead of trusting the seen keys — otherwise the
    // board on disk keeps the old camera and the change
    // survives only in the journal.
    let resolveSave!: (v: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { resolveSave = resolve; });
    saveBoard.mockReturnValueOnce(pending);
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.save();
    expect(store.saveSync()).toBe(true);
    expect(saveBoardSync).toHaveBeenCalledTimes(1);
    expect(saveBoardSync).toHaveBeenCalledWith(JSON.stringify(board), "/test-board");
    // Once the async save lands, the flush has nothing to do.
    resolveSave(true);
    await pending;
    await new Promise((r) => setTimeout(r, 0));
    expect(store.saveSync()).toBe(false);
    expect(saveBoardSync).toHaveBeenCalledTimes(1);
  });

  it("saveSync writes a camera-only change", () => {
    store.save();
    board.camera = { x: 10, y: 20, zoom: 1.5 };
    expect(store.saveSync()).toBe(true);
    expect(saveBoardSync).toHaveBeenCalledTimes(1);
    expect(saveBoardSync).toHaveBeenCalledWith(JSON.stringify(board), "/test-board");
  });

  it("saveSync does not throw when the bridge has no saveBoardSync", () => {
    const bridge = (window as unknown as { bowerbird: Record<string, unknown> }).bowerbird;
    delete bridge.saveBoardSync;
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    expect(store.saveSync()).toBe(false);
  });

  it("a board loaded from disk becomes the save baseline", async () => {
    store.save();
    // An external change arrives by load (watcher reload,
    // restore): the board is replaced without a save.
    board.items.push(textItem(1, "hello"));
    board.next_id = 2;
    store.restoreUndoForBoard("/tmp/board", true);
    // The loaded board is the baseline now: neither the
    // async save nor the unload flush rewrites it, so a
    // restore is never undone by a later save or reload.
    // Let the first async save land first (see above).
    store.save();
    expect(saveBoard).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.saveSync()).toBe(false);
    expect(saveBoardSync).not.toHaveBeenCalled();
  });
});
