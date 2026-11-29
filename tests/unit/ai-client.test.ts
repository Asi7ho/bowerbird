// Unit tests for the AI chat call (plugins/ai/client.ts): a
// thin wrapper around api.ai.chat. No key means a plain
// instruction to add one; a provider failure reaches the
// chat as the provider's own message, without the IPC
// wrapper or the "Error: " prefix Electron adds.
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "bowerbird-plugin-api";
import { sendChat } from "../../plugins/ai/client";

function apiWith(opts: { hasKey: boolean; chat?: (args: unknown) => Promise<string>; provider?: string; model?: string }): PluginContext {
  const chat = opts.chat ?? (async () => "hello");
  return {
    storage: {
      get: async (key: string) => {
        if (key === "provider") return opts.provider;
        if (key === "model") return opts.model;
        return null;
      },
      set: async () => {},
      delete: async () => {},
    },
    ai: {
      hasKey: async () => opts.hasKey,
      chat: vi.fn(chat),
      setKey: async () => true,
    },
  } as unknown as PluginContext;
}

describe("sendChat", () => {
  it("throws a plain instruction when no key is saved", async () => {
    const api = apiWith({ hasKey: false });
    await expect(sendChat(api, [{ role: "user", content: "hi" }])).rejects.toThrow(
      "No API key saved yet. Add one in Settings → Plugin settings → AI.",
    );
    expect(api.ai.chat).not.toHaveBeenCalled();
  });

  it("calls api.ai.chat with the configured base and model", async () => {
    const api = apiWith({ hasKey: true, provider: "deepseek", model: "deepseek-chat" });
    const messages = [{ role: "user", content: "hi" }] as const;
    const reply = await sendChat(api, [...messages]);
    expect(reply).toBe("hello");
    expect(api.ai.chat).toHaveBeenCalledWith({
      base: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      messages,
    });
  });

  it("falls back to the provider's default model when none is stored", async () => {
    const api = apiWith({ hasKey: true });
    await sendChat(api, [{ role: "user", content: "hi" }]);
    expect(api.ai.chat).toHaveBeenCalledWith({
      base: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("strips the IPC wrapper and the Error prefix from a provider failure", async () => {
    const api = apiWith({
      hasKey: true,
      chat: async () => {
        throw new Error("Error invoking remote method 'bowerbird:ai-chat': Error: provider is down");
      },
    });
    await expect(sendChat(api, [{ role: "user", content: "hi" }])).rejects.toThrow("provider is down");
  });

  it("leaves a plain provider message alone", async () => {
    const api = apiWith({
      hasKey: true,
      chat: async () => {
        throw new Error("rate limited");
      },
    });
    await expect(sendChat(api, [{ role: "user", content: "hi" }])).rejects.toThrow("rate limited");
  });
});
