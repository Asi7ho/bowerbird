// Drops: addUrlAt, dropPaths, refreshLinkPreviews and the
// cheap refreshSource branches (no group, unchanged stat,
// deleted source). The SVG/PSD/AI re-import paths need the
// real parsers and a DOM, so they stay untested here.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Board } from "../../src/backend/model";
import type { Drops } from "../../src/backend/drops";

class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 640;
  naturalHeight = 480;
  private _src = "";
  set src(v: string) {
    this._src = v;
    queueMicrotask(() => this.onload?.());
  }
  get src() {
    return this._src;
  }
}

function fakeVideo() {
  const el: any = {
    videoWidth: 1280,
    videoHeight: 720,
    duration: Number.NaN,
    onloadedmetadata: null,
    onerror: null,
    onseeked: null,
    preload: "",
    crossOrigin: "",
    muted: false,
    currentTime: 0,
    _src: "",
  };
  Object.defineProperty(el, "src", {
    set(v: string) {
      el._src = v;
      queueMicrotask(() => el.onloadedmetadata?.());
    },
    get() {
      return el._src;
    },
  });
  return el;
}

describe("drops", () => {
  let board: Board;
  let drops: Drops;
  let toast: Mock<(msg: string) => void>;
  let save: Mock<() => void>;
  let saveWithoutUndo: Mock<() => void>;
  let requestRender: Mock<() => void>;
  let syncWatchedSources: Mock<() => void>;
  let fetchPreview: Mock<() => Promise<{ title: string; description: string; image: string; icon: string }>>;
  let embedFileBytes: Mock<(name: string) => Promise<string>>;
  let nextId = 1;

  beforeEach(async () => {
    vi.resetModules();
    nextId = 1;
    board = {
      items: [],
      camera: { x: 0, y: 0, zoom: 1 },
      next_id: 1,
      next_group: 0,
      bg: "#ffffff",
      grid: "Dots",
    } as unknown as Board;
    toast = vi.fn((_msg: string) => {});
    save = vi.fn(() => {});
    saveWithoutUndo = vi.fn(() => {});
    requestRender = vi.fn(() => {});
    syncWatchedSources = vi.fn(() => {});
    fetchPreview = vi.fn(async () => ({
      title: "Example",
      description: "Desc",
      image: "https://img.example/x.png",
      icon: "https://img.example/f.ico",
    }));
    embedFileBytes = vi.fn(async (name: string) => `assets/${name}`);
    vi.stubGlobal("window", {
      bowerbird: {
        embedFileBytes,
        fileUrl: (p: string) => `app-file://localhost/${p}`,
        fetchPreview,
        checkFile: async () => ({ size: 1234, mtimeMs: 1000 }),
        fileSize: async () => 1234,
        readFileBase64: async () => ({ base64: "" }),
      },
      addEventListener: () => {},
    });
    vi.stubGlobal("Image", FakeImage);
    vi.stubGlobal("document", {
      createElement: (tag: string) => (tag === "video" ? fakeVideo() : {}),
    });
    const mod = await import("../../src/backend/drops");
    drops = mod.createDrops({
      getBoard: () => board,
      allocId: () => nextId++,
      allocGroup: () => 1,
      save,
      saveWithoutUndo,
      requestRender,
      toWorld: (s) => s,
      toast,
      syncWatchedSources,
      clearSelection: vi.fn(),
      probePdfSize: async () => ({ w: 612, h: 792 }),
    });
  });

  const file = (name: string, body: string | Uint8Array, type = "") =>
    new File([body as BlobPart], name, { type });

  describe("addUrlAt", () => {
    it("lands a video URL as a remote Video card without fetching a preview", async () => {
      await drops.addUrlAt({ x: 10, y: 20 }, "https://www.youtube.com/watch?v=abc");
      expect(board.items).toHaveLength(1);
      const kind = board.items[0].kind as any;
      expect(kind.Video.source).toBe("https://www.youtube.com/watch?v=abc");
      expect(kind.Video.remote).toBe(true);
      expect(fetchPreview).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledTimes(1);
    });

    it("lands an mp4 URL as a remote Video card", async () => {
      await drops.addUrlAt({ x: 0, y: 0 }, "https://cdn.example/clip.mp4");
      expect((board.items[0].kind as any).Video.remote).toBe(true);
    });

    it("lands a plain URL as a link card and fills the preview", async () => {
      await drops.addUrlAt({ x: 0, y: 0 }, "https://example.com/page");
      expect(board.items).toHaveLength(1);
      const item = board.items[0];
      const card = (item.kind as any).UrlCard;
      expect(card.url).toBe("https://example.com/page");
      expect(card.title).toBe("Example");
      expect(card.description).toBe("Desc");
      expect(card.image).toBe("https://img.example/x.png");
      expect(card.icon).toBe("https://img.example/f.ico");
      // The preview image (640x480) sizes the card to its ratio.
      expect(item.size).toEqual({ w: 320, h: 240 });
      expect(saveWithoutUndo).toHaveBeenCalledTimes(1);
    });

    it("keeps the domain-only card when the preview fetch fails", async () => {
      fetchPreview.mockRejectedValueOnce(new Error("no net"));
      await drops.addUrlAt({ x: 0, y: 0 }, "https://example.com/page");
      expect(((board.items[0].kind as any).UrlCard).title).toBeNull();
      expect(save).toHaveBeenCalledTimes(1);
      expect(saveWithoutUndo).not.toHaveBeenCalled();
    });

    it("refuses the drop when the default layer is locked", async () => {
      board.layers = [{ id: "default", name: "Default", visible: true, locked: true }] as any;
      await drops.addUrlAt({ x: 0, y: 0 }, "https://example.com/page");
      expect(board.items).toHaveLength(0);
      expect(toast).toHaveBeenCalledWith("Default layer is locked");
    });
  });

  describe("dropPaths", () => {
    it("lands a text file as a Text card", async () => {
      await drops.dropPaths([file("note.txt", "hello world", "text/plain")], { x: 0, y: 0 });
      expect(board.items).toHaveLength(1);
      expect(((board.items[0].kind as any).Text).text).toBe("hello world");
      expect(save).toHaveBeenCalledTimes(1);
      expect(syncWatchedSources).toHaveBeenCalledTimes(1);
    });

    it("lands a hex text file as a Swatch card", async () => {
      await drops.dropPaths([file("c.txt", "#ff0000", "text/plain")], { x: 0, y: 0 });
      expect(((board.items[0].kind as any).Swatch).hex).toBe("#FF0000");
    });

    it("lands an image file at its natural size, capped at 320 wide", async () => {
      await drops.dropPaths(
        [file("photo.png", new Uint8Array([137, 80, 78, 71]), "image/png")],
        { x: 0, y: 0 },
      );
      expect(board.items).toHaveLength(1);
      expect(((board.items[0].kind as any).Image).path).toBe("assets/photo.png");
      expect(board.items[0].size).toEqual({ w: 320, h: 240 });
    });

    it("lands an audio file as an Audio card", async () => {
      await drops.dropPaths([file("song.mp3", new Uint8Array([1, 2]), "audio/mpeg")], { x: 0, y: 0 });
      expect(((board.items[0].kind as any).Audio).path).toBe("assets/song.mp3");
      expect(board.items[0].size).toEqual({ w: 300, h: 104 });
    });

    it("lands a PDF as a PdfCard at the page ratio", async () => {
      await drops.dropPaths([file("doc.pdf", new Uint8Array([37, 80, 68, 70]), "application/pdf")], { x: 0, y: 0 });
      expect(((board.items[0].kind as any).PdfCard).path).toBe("assets/doc.pdf");
      expect(board.items[0].size.w).toBe(260);
    });

    it("lands a video file as a Video card at the video ratio", async () => {
      await drops.dropPaths([file("clip.mp4", new Uint8Array([0, 0, 0, 1]), "video/mp4")], { x: 0, y: 0 });
      expect(board.items).toHaveLength(1);
      expect(((board.items[0].kind as any).Video).remote).toBe(false);
      expect(board.items[0].size).toEqual({ w: 360, h: 203 });
    });

    it("ignores an unknown extension without saving", async () => {
      await drops.dropPaths([file("mystery.xyz", new Uint8Array([1]), "")], { x: 0, y: 0 });
      expect(board.items).toHaveLength(0);
      expect(save).not.toHaveBeenCalled();
    });

    it("lands a .url shortcut as a link card", async () => {
      await drops.dropPaths(
        [file("link.url", "[InternetShortcut]\nURL=https://example.com/page\n", "text/plain")],
        { x: 0, y: 0 },
      );
      expect(board.items).toHaveLength(1);
      expect(((board.items[0].kind as any).UrlCard).url).toBe("https://example.com/page");
    });

    it("refuses the whole drop when the default layer is locked", async () => {
      board.layers = [{ id: "default", name: "Default", visible: true, locked: true }] as any;
      await drops.dropPaths([file("note.txt", "hi", "text/plain")], { x: 0, y: 0 });
      expect(board.items).toHaveLength(0);
      expect(toast).toHaveBeenCalledWith("Default layer is locked");
    });

    it("stops at a board switch mid-import, keeping what already landed", async () => {
      const boardA = board;
      const boardB = { ...board, items: [] } as unknown as Board;
      // The second file's embed runs after the board switched.
      let calls = 0;
      embedFileBytes.mockImplementation(async (name: string) => {
        calls++;
        if (calls === 2) board = boardB;
        return `assets/${name}`;
      });
      await drops.dropPaths(
        [
          file("a.png", new Uint8Array([1]), "image/png"),
          file("b.png", new Uint8Array([2]), "image/png"),
        ],
        { x: 0, y: 0 },
      );
      expect(boardA.items).toHaveLength(1);
      expect(boardB.items).toHaveLength(0);
      expect(toast).toHaveBeenCalledWith("Board switched — import stopped");
    });
  });

  describe("refreshLinkPreviews", () => {
    it("fills an unfilled link card from its preview", async () => {
      board.items.push({
        id: 1, pos: { x: 0, y: 0 }, size: { w: 320, h: 132 }, group: null,
        kind: { UrlCard: { url: "https://example.com/page", title: null, description: null, image: null, icon: null } },
      } as any);
      await drops.refreshLinkPreviews();
      const card = (board.items[0].kind as any).UrlCard;
      expect(card.title).toBe("Example");
      expect(card.image).toBe("https://img.example/x.png");
      expect(board.items[0].size).toEqual({ w: 320, h: 300 });
      expect(saveWithoutUndo).toHaveBeenCalledTimes(1);
    });

    it("skips a card that already has a title and an image", async () => {
      board.items.push({
        id: 1, pos: { x: 0, y: 0 }, size: { w: 320, h: 300 }, group: null,
        kind: { UrlCard: { url: "https://example.com/page", title: "T", description: "D", image: "https://img.example/x.png", icon: null } },
      } as any);
      await drops.refreshLinkPreviews();
      expect(fetchPreview).not.toHaveBeenCalled();
    });

    it("keeps the card when the preview fetch fails", async () => {
      fetchPreview.mockRejectedValueOnce(new Error("no net"));
      board.items.push({
        id: 1, pos: { x: 0, y: 0 }, size: { w: 320, h: 132 }, group: null,
        kind: { UrlCard: { url: "https://example.com/page", title: null, description: null, image: null, icon: null } },
      } as any);
      await drops.refreshLinkPreviews();
      expect(((board.items[0].kind as any).UrlCard).title).toBeNull();
    });
  });

  describe("refreshSource", () => {
    function sourceBoard() {
      board.groups = {
        1: { label: "art.svg", source: { path: "assets/art.svg", kind: "svg", size: 100, mtimeMs: 500 } },
      } as any;
      board.items.push({
        id: 7, pos: { x: 10, y: 20 }, size: { w: 100, h: 100 }, group: 1,
        kind: { Stroke: { points: [], color: "#000000", width: 2, marker: "pen" } },
      } as any);
    }

    it("does nothing when no group links the path", async () => {
      await drops.refreshSource("assets/other.svg", { exists: true, size: 1, mtimeMs: 1 });
      expect(toast).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    });

    it("does nothing when the stored stat matches", async () => {
      sourceBoard();
      await drops.refreshSource("assets/art.svg", { exists: true, size: 100, mtimeMs: 500 });
      expect(save).not.toHaveBeenCalled();
    });

    it("unlinks the group and keeps the cards when the source was deleted", async () => {
      sourceBoard();
      await drops.refreshSource("assets/art.svg", { exists: false, size: 0, mtimeMs: 0 });
      expect((board.groups as any)[1].source).toBeUndefined();
      expect(board.items).toHaveLength(1);
      expect(toast).toHaveBeenCalledWith("Source file deleted — art.svg is no longer linked");
      expect(save).toHaveBeenCalledTimes(1);
      expect(syncWatchedSources).toHaveBeenCalledTimes(1);
    });
  });
});
