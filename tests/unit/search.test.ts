// Unit tests for the board search engine (src/backend/search.ts):
// a board can carry two items with the same id (an external
// edit can reuse one), and MiniSearch throws on a duplicate
// document id — the search must survive that instead of dying
// silently with an empty count. The engine touches window at
// import time (api = window.bowerbird), so the bridge is stubbed
// and the module is imported fresh per test.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../../src/backend/model";

function textItem(id: number, text: string) {
  return {
    id,
    pos: { x: 0, y: 0 },
    size: { w: 320, h: 80 },
    group: null,
    kind: { Text: { text, bold: false, size: 16, color: "#1A1A1A" } },
  };
}

describe("createBoardSearch", () => {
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
  let search: import("../../src/backend/search").BoardSearch;

  beforeEach(async () => {
    vi.resetModules();
    board = {
      items: [
        // Two cards sharing id 8, as an external board edit
        // once produced; plus the card the query should find.
        textItem(8, "Apple pie"),
        textItem(8, "Banana bread"),
        textItem(9, "Zebra crossing"),
      ],
      camera: { x: 0, y: 0, zoom: 1 },
      next_id: 10,
      next_group: 0,
      bg: "#FFFFFF",
      grid: "Dots",
    };
    vi.stubGlobal("window", {
      bowerbird: {
        contextIndexLoad: async () => ({}),
        contextIndexSave: async () => undefined,
      },
      // The engine registers a beforeunload flush on creation.
      addEventListener: () => { },
    });
    // The input is a real combobox in the app: the mock
    // records the attributes the engine sets on it.
    input = {
      value: "",
      addEventListener: () => { },
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) { this.attrs.set(k, v); },
      removeAttribute(k: string) { this.attrs.delete(k); },
      getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    };
    count = { textContent: "" };
    results = {
      style: {},
      innerHTML: "",
      addEventListener: () => { },
      querySelector: () => null,
    };
    const mod = await import("../../src/backend/search");
    search = mod.createBoardSearch({
      getBoard: () => board,
      getBoardGeneration: () => 1,
      getBoardSearchVersion: () => 1,
      getBoardDir: () => "/boards/test",
      media: {
        indexPdfForSearch: () => { },
        pdfSearchText: new Map(),
      } as unknown as import("../../src/backend/media").Media,
      getCardsEl: () => ({ children: [] }) as unknown as HTMLDivElement,
      onJumpTo: () => { },
    });
    search.setSearchElements({
      input: input as unknown as HTMLInputElement,
      count: count as unknown as HTMLElement,
      clear: { style: {}, addEventListener: () => { } } as unknown as HTMLButtonElement,
      results: results as unknown as HTMLElement,
    });
  });

  it("announces the results as a listbox", () => {
    // The input is the listbox's combobox: it reports the
    // list open and the first row as the active one, and
    // each row carries its option role and selection.
    input.value = "Apple";
    search.updateSearch();
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe("search-result-0");
    expect(results.innerHTML).toContain('role="option"');
    expect(results.innerHTML).toContain('aria-selected="true"');
  });

  it("still finds a match when two cards share an id", async () => {
    input.value = "Zebra";
    expect(() => search.updateSearch()).not.toThrow();
    // The async context part runs after; let it settle so a
    // rejection there would surface instead of leaking.
    await new Promise((r) => setTimeout(r, 50));
    expect(count.textContent.startsWith("1 match")).toBe(true);
  });

  it("shows the first card with a duplicated id, not the last", async () => {
    // MiniSearch indexes the first card per id ("Apple pie");
    // the result row must show that card, not the later
    // "Banana bread" that shares the id.
    input.value = "Apple";
    search.updateSearch();
    await new Promise((r) => setTimeout(r, 50));
    expect(count.textContent.startsWith("1 match")).toBe(true);
    expect(results.innerHTML).toContain("Apple pie");
    expect(results.innerHTML).not.toContain("Banana bread");
  });

});
