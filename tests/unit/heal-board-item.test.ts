// Unit tests for healBoardItem (src/boards.ts): one loaded
// item, healed in place. Tags are gone for good, slide
// frames never rotate, text cards grow to fit their text,
// and a voice note with a transcript keeps room for its
// toggle. A healed card never becomes an undo step, so the
// heal itself is pure — it only rewrites the item.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Item } from "../../src/backend/model";
import { AUDIO_TRANSCRIPT_HIDDEN_H } from "../../src/backend/model";

function textItem(h: number): Item {
  return {
    id: 1,
    pos: { x: 0, y: 0 },
    size: { w: 320, h },
    group: null,
    kind: { Text: { text: "hello", bold: false, size: 16, color: "#1A1A1A" } },
  } as Item;
}

describe("healBoardItem", () => {
  let healBoardItem: (it: Item, measure?: (text: string, fontSize: number, width: number) => number) => void;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal("window", { bowerbird: {} });
    vi.stubGlobal("document", { getElementById: () => null });
    ({ healBoardItem } = await import("../../src/boards"));
  });

  it("drops stale tags from any item", () => {
    const it = { ...textItem(80), tags: ["old"] } as Item;
    healBoardItem(it);
    expect("tags" in it).toBe(false);
  });

  it("un-rotates a slide frame, but leaves other cards rotated", () => {
    const slide = {
      id: 2,
      pos: { x: 0, y: 0 },
      size: { w: 320, h: 180 },
      group: null,
      rotation: 12,
      kind: { Plugin: { plugin: "presentation", kind: "slide", data: {} } },
    } as unknown as Item;
    healBoardItem(slide);
    expect("rotation" in slide).toBe(false);
    const note = { ...textItem(80), rotation: 12 } as Item;
    healBoardItem(note);
    expect((note as { rotation?: number }).rotation).toBe(12);
  });

  it("grows a text card to the measured height and leaves a tall one alone", () => {
    const short = textItem(80);
    healBoardItem(short, () => 200);
    expect(short.size.h).toBe(200);
    const tall = textItem(300);
    healBoardItem(tall, () => 200);
    expect(tall.size.h).toBe(300);
  });

  it("measures from the text by default, not from a guess", () => {
    const it = textItem(40);
    const long = { ...it, kind: { Text: { text: "word ".repeat(200), bold: false, size: 16, color: "#1A1A1A" } } } as Item;
    healBoardItem(long);
    expect(long.size.h).toBeGreaterThan(40);
  });

  it("grows a voice note with a transcript so its toggle fits", () => {
    const audio = {
      id: 3,
      pos: { x: 0, y: 0 },
      size: { w: 300, h: 104 },
      group: null,
      kind: { Audio: { path: "assets/note.m4a", transcript: "hello world" } },
    } as unknown as Item;
    healBoardItem(audio);
    expect(audio.size.h).toBe(AUDIO_TRANSCRIPT_HIDDEN_H);
  });

  it("leaves audio alone without a transcript, or with a blank one", () => {
    for (const transcript of [undefined, "", "   "]) {
      const audio = {
        id: 3,
        pos: { x: 0, y: 0 },
        size: { w: 300, h: 104 },
        group: null,
        kind: { Audio: { path: "assets/note.m4a", ...(transcript === undefined ? {} : { transcript }) } },
      } as unknown as Item;
      healBoardItem(audio);
      expect(audio.size.h).toBe(104);
    }
    const tall = {
      id: 3,
      pos: { x: 0, y: 0 },
      size: { w: 300, h: 200 },
      group: null,
      kind: { Audio: { path: "assets/note.m4a", transcript: "hello world" } },
    } as unknown as Item;
    healBoardItem(tall);
    expect(tall.size.h).toBe(200);
  });
});
