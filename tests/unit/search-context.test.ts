// Unit tests for the search engine's context half
// (src/backend/search.ts): text search over the board,
// plus the local-ML context index that matches media by
// content. The text half is covered by search.test.ts and
// the save binding by PR #89; this file covers matching,
// the query language, jumping, and the context index
// itself — loading it, indexing unindexed media, the
// debounced save, and matching by embedding or labels.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Board, Item } from "../../src/backend/model";
import type { BoardSearch } from "../../src/backend/search";

function textItem(id: number, text: string): Item {
  return {
    id,
    pos: { x: 0, y: 0 },
    size: { w: 320, h: 80 },
    group: null,
    kind: { Text: { text, bold: false, size: 16, color: "#1A1A1A" } },
  } as Item;
}

function imageItem(id: number, p: string): Item {
  return {
    id,
    pos: { x: 0, y: 0 },
    size: { w: 320, h: 240 },
    group: null,
    kind: { Image: { path: p } },
  } as Item;
}

const BOARD: Board = {
  items: [
    textItem(1, "Apple pie"),
    textItem(2, "Banana bread"),
    imageItem(3, "assets/bird.jpg"),
    imageItem(4, "assets/photo.jpg"),
    {
      id: 5,
      pos: { x: 0, y: 0 },
      size: { w: 300, h: 104 },
      group: null,
      kind: { Audio: { path: "assets/song.mp3" } },
    } as Item,
    { id: 6, pos: { x: 0, y: 0 }, size: { w: 80, h: 80 }, group: null, kind: { Swatch: { hex: "#007AFF" } } } as Item,
    textItem(7, "café au lait"),
  ],
  camera: { x: 0, y: 0, zoom: 1 },
  next_id: 8,
  next_group: 0,
  bg: "#ffffff",
  grid: "Dots",
} as Board;

describe("search context indexing", () => {
  let search: BoardSearch;
  let board: Board;
  let input: {
    value: string;
    addEventListener: () => void;
    attrs: Map<string, string>;
    setAttribute: (k: string, v: string) => void;
    removeAttribute: (k: string) => void;
    getAttribute: (k: string) => string | null;
  };
  let count: { textContent: string };
  let results: { style: Record<string, string>; innerHTML: string; addEventListener: () => void; querySelector: () => null };
  let onJumpTo: Mock<(target: Item) => void>;
  let cardEls: Map<number, { classes: Set<string> }>;
  let savedIndex: Record<string, unknown>;
  let contextIndexLoad: ReturnType<typeof vi.fn>;
  let contextIndexSave: ReturnType<typeof vi.fn>;
  let contextIndexSaveSync: ReturnType<typeof vi.fn>;
  let contextEmbedImage: ReturnType<typeof vi.fn>;
  let contextEmbedText: ReturnType<typeof vi.fn>;

  async function init(): Promise<void> {
    vi.resetModules();
    cardEls = new Map();
    for (const it of board.items) cardEls.set(it.id, { classes: new Set() });
    const getCardsEl = () => ({
      children: board.items.map((it) => {
        const record = cardEls.get(it.id)!;
        return {
          dataset: { id: String(it.id) },
          classList: {
            toggle: (name: string, on: boolean) => {
              if (on) record.classes.add(name);
              else record.classes.delete(name);
            },
            remove: (...names: string[]) => {
              for (const n of names) record.classes.delete(n);
            },
          },
        };
      }),
    });
    vi.stubGlobal("window", {
      bowerbird: {
        contextIndexLoad,
        contextIndexSave,
        contextIndexSaveSync,
        contextEmbedImage,
        contextEmbedText,
        contextEmbedFrame: async () => [1, 0],
        contextClassifyAudio: async () => [{ label: "Bird song", score: 0.9 }],
        fileUrl: (p: string) => `app-file://localhost${p}`,
      },
      addEventListener: () => {},
    });
    // The input is a real combobox in the app: the mock
    // records the attributes the engine sets on it.
    input = {
      value: "",
      addEventListener: () => {},
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) { this.attrs.set(k, v); },
      removeAttribute(k: string) { this.attrs.delete(k); },
      getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    };
    count = { textContent: "" };
    results = { style: {}, innerHTML: "", addEventListener: () => {}, querySelector: () => null };
    const mod = await import("../../src/backend/search");
    search = mod.createBoardSearch({
      getBoard: () => board,
      getBoardGeneration: () => 1,
      getBoardSearchVersion: () => 1,
      getBoardDir: () => "main",
      media: { indexPdfForSearch: () => {}, pdfSearchText: new Map() } as unknown as import("../../src/backend/media").Media,
      getCardsEl: getCardsEl as unknown as () => HTMLDivElement,
      onJumpTo,
    });
    search.setSearchElements({
      input: input as unknown as HTMLInputElement,
      count: count as unknown as HTMLElement,
      clear: { style: {}, addEventListener: () => {} } as unknown as HTMLButtonElement,
      results: results as unknown as HTMLElement,
    });
  }

  beforeEach(async () => {
    board = JSON.parse(JSON.stringify(BOARD)) as Board;
    savedIndex = {};
    onJumpTo = vi.fn((_target: Item) => {});
    contextIndexLoad = vi.fn(async () => savedIndex);
    contextIndexSave = vi.fn(async () => true);
    contextIndexSaveSync = vi.fn(() => true);
    contextEmbedImage = vi.fn(async () => [1, 0]);
    // Orthogonal to the image embeddings by default, so a
    // query embedding matches nothing unless a test says so:
    // a constant [1, 0] here would context-match every image
    // for every query.
    contextEmbedText = vi.fn(async () => [0, 1]);
    await init();
  });

  function settle(): Promise<void> {
    return new Promise((r) => setTimeout(r, 50));
  }

  it("matches text, filenames, type words and colour names", async () => {
    input.value = "bird";
    search.updateSearch();
    await settle();
    console.log("BIRD COUNT:", count.textContent, "ROWS:", results.innerHTML);
    expect(count.textContent).toBe("1 match");
    input.value = "image";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("2 matches");
    input.value = "blue";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("1 match");
    expect(results.innerHTML).toContain("#007AFF");
  });

  it("marks matches and dims the rest on the card elements", async () => {
    input.value = "bird";
    search.updateSearch();
    await settle();
    expect(cardEls.get(3)!.classes.has("search-match")).toBe(true);
    expect(cardEls.get(3)!.classes.has("search-dim")).toBe(false);
    expect(cardEls.get(1)!.classes.has("search-dim")).toBe(true);
    expect(cardEls.get(1)!.classes.has("search-match")).toBe(false);
  });

  it("an empty query clears the matches and the count", async () => {
    input.value = "bird";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("1 match");
    input.value = "";
    search.updateSearch();
    expect(count.textContent).toBe("");
    expect(cardEls.get(3)!.classes.has("search-match")).toBe(false);
    expect(cardEls.get(3)!.classes.has("search-dim")).toBe(false);
  });

  it("understands phrases, exclusions, extensions and diacritics", async () => {
    input.value = '"apple pie"';
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("1 match");
    input.value = "banana -bread";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("No matches");
    input.value = ".jpg";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("2 matches");
    input.value = "cafe";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("1 match");
  });

  it("jumpToSearchIndex cycles, wraps and calls onJumpTo", async () => {
    input.value = "image";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("2 matches");
    // The two image cards, in the order the engine ranked them.
    const ids = [...results.innerHTML.matchAll(/data-id="(\d+)"/g)].map((m) => Number(m[1]));
    expect(ids).toHaveLength(2);
    search.jumpToSearchIndex(0);
    expect(onJumpTo).toHaveBeenCalledWith(expect.objectContaining({ id: ids[0] }));
    search.jumpToSearchIndex(1);
    expect(onJumpTo).toHaveBeenCalledWith(expect.objectContaining({ id: ids[1] }));
    search.jumpToSearchIndex(5);
    expect(onJumpTo).toHaveBeenCalledWith(expect.objectContaining({ id: ids[1] }));
    search.jumpToSearchIndex(-1);
    expect(onJumpTo).toHaveBeenCalledWith(expect.objectContaining({ id: ids[1] }));
  });

  it("jumpToSearchIndex does nothing with no matches", () => {
    search.jumpToSearchIndex(0);
    expect(onJumpTo).not.toHaveBeenCalled();
  });

  it("clearSearch empties the input and the matches", async () => {
    input.value = "bird";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("1 match");
    search.clearSearch();
    expect(input.value).toBe("");
    expect(count.textContent).toBe("");
  });

  it("loads a saved context index, skipping invalid entries", async () => {
    savedIndex = {
      "assets/photo.jpg": { embedding: [1, 0] },
      "__query:cat": { embedding: [1, 0] },
      bad: { nope: 1 },
    };
    // Two concurrent loads share one in-flight read.
    await Promise.all([search.loadContextIndex(), search.loadContextIndex()]);
    expect(contextIndexLoad).toHaveBeenCalledTimes(1);
    // The photo is already indexed, so only the bird is embedded.
    await search.startContextIndexing();
    expect(contextEmbedImage).toHaveBeenCalledTimes(1);
    expect(contextEmbedImage).toHaveBeenCalledWith("assets/bird.jpg");
  });

  it("a failed index load resolves quietly and indexing starts empty", async () => {
    contextIndexLoad = vi.fn(async () => {
      throw new Error("no file yet");
    });
    await init();
    await expect(search.loadContextIndex()).resolves.toBeUndefined();
    await search.startContextIndexing();
    expect(contextEmbedImage).toHaveBeenCalledWith("assets/bird.jpg");
    expect(contextEmbedImage).toHaveBeenCalledWith("assets/photo.jpg");
  });

  it("matches an image by embedding when its filename does not match", async () => {
    savedIndex = {
      "assets/photo.jpg": { embedding: [1, 0] },
      "__query:cat": { embedding: [1, 0] },
    };
    await search.loadContextIndex();
    input.value = "cat";
    search.updateSearch();
    await settle();
    expect(count.textContent).toBe("1 match");
    expect(results.innerHTML).toContain("photo.jpg");
    expect(results.innerHTML).toContain("Visual");
    // The query embedding came from the saved cache, not the model.
    expect(contextEmbedText).not.toHaveBeenCalled();
  });

  it("saves the index at the end of an indexing batch", async () => {
    await search.startContextIndexing();
    expect(contextEmbedImage).toHaveBeenCalledTimes(2);
    // The batch-end flush saves immediately; the 1s debounce
    // only delays saves triggered mid-session (a new query
    // word), not the batch itself.
    expect(contextIndexSave).toHaveBeenCalledTimes(1);
    const saved = contextIndexSave.mock.calls[0][0] as Record<string, { embedding: number[] }>;
    expect(saved["assets/bird.jpg"]).toEqual({ embedding: [1, 0] });
    expect(saved["assets/photo.jpg"]).toEqual({ embedding: [1, 0] });
  });

  it("a query word's embedding is saved debounced, and cancel drops it", async () => {
    // Both images already indexed, so indexing itself saves
    // nothing; the only save comes from caching the new
    // query word's embedding.
    savedIndex = {
      "assets/bird.jpg": { embedding: [1, 0] },
      "assets/photo.jpg": { embedding: [1, 0] },
      "assets/song.mp3": { labels: ["bird song"] },
    };
    await search.loadContextIndex();
    input.value = "cat";
    search.updateSearch();
    await vi.waitFor(() => expect(contextEmbedText).toHaveBeenCalled());
    // Let getQueryEmbedding finish: it schedules the save after the embed lands.
    await settle();
    expect(contextIndexSave).not.toHaveBeenCalled();
    search.cancelContextIndexSave();
    await new Promise((r) => setTimeout(r, 1200));
    expect(contextIndexSave).not.toHaveBeenCalled();
  });

  it("flush saves the pending query-word embedding immediately", async () => {
    savedIndex = {
      "assets/bird.jpg": { embedding: [1, 0] },
      "assets/photo.jpg": { embedding: [1, 0] },
      "assets/song.mp3": { labels: ["bird song"] },
    };
    await search.loadContextIndex();
    input.value = "cat";
    search.updateSearch();
    await vi.waitFor(() => expect(contextEmbedText).toHaveBeenCalled());
    await settle();
    search.flushContextIndex();
    expect(contextIndexSave).toHaveBeenCalledTimes(1);
    const saved = contextIndexSave.mock.calls[0][0] as Record<string, { embedding: number[] }>;
    expect(saved["__query:cat"]).toEqual({ embedding: [0, 1] });
  });

  it("flush with sync uses the synchronous channel", async () => {
    savedIndex = {
      "assets/bird.jpg": { embedding: [1, 0] },
      "assets/photo.jpg": { embedding: [1, 0] },
      "assets/song.mp3": { labels: ["bird song"] },
    };
    await search.loadContextIndex();
    input.value = "cat";
    search.updateSearch();
    await vi.waitFor(() => expect(contextEmbedText).toHaveBeenCalled());
    await settle();
    search.flushContextIndex(true);
    expect(contextIndexSaveSync).toHaveBeenCalledTimes(1);
    expect(contextIndexSave).not.toHaveBeenCalled();
  });

  it("clearBoardCaches drops the index so media is indexed again", async () => {
    await search.startContextIndexing();
    expect(contextEmbedImage).toHaveBeenCalledTimes(2);
    search.clearBoardCaches();
    await search.startContextIndexing();
    expect(contextEmbedImage).toHaveBeenCalledTimes(4);
  });
});
