// Unit tests for the AI chat storage (plugins/ai/chats.ts):
// chats persist in plugin storage, but only once they have
// a message — an empty "New chat" is never stored, so the
// list never fills with blanks. Titles come from the first
// thing the user asked.
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "bowerbird-plugin-api";
import { chatTitle, loadChats, loadCurrentChatId, newChat, saveChats, saveCurrentChatId, type Chat } from "../../plugins/ai/chats";

function apiWith(store: Record<string, unknown>): { api: PluginContext; set: ReturnType<typeof vi.fn> } {
  const set = vi.fn(async (_key: string, _value: unknown) => {});
  const api = {
    storage: {
      get: async (key: string) => store[key] ?? null,
      set,
      delete: async () => {},
    },
  } as unknown as PluginContext;
  return { api, set };
}

describe("newChat", () => {
  it("starts untitled with no messages and a fresh id", () => {
    const before = Date.now();
    const chat = newChat();
    expect(chat.id.startsWith("c")).toBe(true);
    expect(chat.title).toBe("New chat");
    expect(chat.messages).toEqual([]);
    expect(chat.updatedAt).toBeGreaterThanOrEqual(before);
    expect(chat.updatedAt).toBeLessThanOrEqual(Date.now());
    expect(newChat().id).not.toBe(chat.id);
  });
});

describe("chatTitle", () => {
  it("names a chat by the first thing the user asked", () => {
    expect(chatTitle([{ role: "user", content: "How do I draw a cat?" }])).toBe("How do I draw a cat?");
  });

  it("ignores assistant messages and stays New chat without a user message", () => {
    expect(chatTitle([{ role: "assistant", content: "Hello" }])).toBe("New chat");
    expect(chatTitle([])).toBe("New chat");
  });

  it("collapses whitespace and truncates long questions", () => {
    expect(chatTitle([{ role: "user", content: "  what\n is\t this  " }])).toBe("what is this");
    const long = "a".repeat(50);
    const title = chatTitle([{ role: "user", content: long }]);
    expect(title).toBe(`${"a".repeat(40)}…`);
  });
});

describe("loadChats", () => {
  it("returns an empty list when nothing is stored", async () => {
    const { api } = apiWith({});
    expect(await loadChats(api)).toEqual([]);
  });

  it("drops stored entries that are not chats and repairs the rest", async () => {
    const { api } = apiWith({
      chats: [
        null,
        "nope",
        { id: 7, title: "x", messages: [] },
        {
          id: "c1",
          title: "",
          messages: [
            { role: "user", content: "hello there" },
            { role: "system", content: "ignored" },
            { role: "assistant", content: 42 },
            { role: "assistant", content: "hi" },
          ],
          updatedAt: "yesterday",
        },
      ],
    });
    const chats = await loadChats(api);
    expect(chats).toHaveLength(1);
    expect(chats[0].id).toBe("c1");
    // An empty title is re-derived from the first user message.
    expect(chats[0].title).toBe("hello there");
    // Only user/assistant messages with string content survive.
    expect(chats[0].messages).toEqual([
      { role: "user", content: "hello there" },
      { role: "assistant", content: "hi" },
    ]);
    // A non-number updatedAt becomes 0.
    expect(chats[0].updatedAt).toBe(0);
  });
});

describe("saveChats", () => {
  it("drops empty chats so the list never fills with blanks", async () => {
    const { api, set } = apiWith({});
    const empty: Chat = { id: "c1", title: "New chat", messages: [], updatedAt: 1 };
    const full: Chat = { id: "c2", title: "Hi", messages: [{ role: "user", content: "hi" }], updatedAt: 2 };
    await saveChats(api, [empty, full]);
    expect(set).toHaveBeenCalledWith("chats", [full]);
  });
});

describe("current chat id", () => {
  it("loads the stored id, or null when it is not a string", async () => {
    expect(await loadCurrentChatId(apiWith({ currentChatId: "c9" }).api)).toBe("c9");
    expect(await loadCurrentChatId(apiWith({ currentChatId: 42 }).api)).toBeNull();
    expect(await loadCurrentChatId(apiWith({}).api)).toBeNull();
  });

  it("saves the id under the current-chat key", async () => {
    const { api, set } = apiWith({});
    await saveCurrentChatId(api, "c9");
    expect(set).toHaveBeenCalledWith("currentChatId", "c9");
  });
});
