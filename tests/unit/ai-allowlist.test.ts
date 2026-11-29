// Unit tests for the AI key allowlist (electron/ai-allowlist.ts):
// the key only ever goes to make AI calls, so the base check
// and the redirect-target check are the whole boundary.
import { describe, expect, it } from "vitest";
import {
  AI_PROVIDER_BASES,
  isAllowedAiBase,
  isAllowedAiRedirectTarget,
  isLocalAiHost,
} from "../../electron/ai-allowlist";
import { PROVIDERS } from "../../plugins/ai/settings";

describe("isLocalAiHost", () => {
  it("accepts localhost by name and by loopback address", () => {
    expect(isLocalAiHost("localhost")).toBe(true);
    expect(isLocalAiHost("127.0.0.1")).toBe(true);
    expect(isLocalAiHost("::1")).toBe(true);
    expect(isLocalAiHost("[::1]")).toBe(true);
  });

  it("rejects anything else, including lookalikes", () => {
    expect(isLocalAiHost("localhost.example.com")).toBe(false);
    expect(isLocalAiHost("127.0.0.2")).toBe(false);
    expect(isLocalAiHost("evil.com")).toBe(false);
  });
});

describe("isAllowedAiBase", () => {
  it("accepts every provider base, with or without a trailing slash", () => {
    for (const base of AI_PROVIDER_BASES) {
      expect(isAllowedAiBase(base)).toBe(true);
      expect(isAllowedAiBase(base + "/")).toBe(true);
    }
  });

  it("accepts a local model server", () => {
    expect(isAllowedAiBase("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isAllowedAiBase("http://localhost:8080/v1")).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isAllowedAiBase("https://evil.example/v1")).toBe(false);
    expect(isAllowedAiBase("https://api.openai.com/v2")).toBe(false);
    expect(isAllowedAiBase("https://api.openai.com.evil.com/v1")).toBe(false);
    expect(isAllowedAiBase("https://evil.api.openai.com/v1")).toBe(false);
    expect(isAllowedAiBase("not a url")).toBe(false);
    expect(isAllowedAiBase("")).toBe(false);
  });
});

describe("isAllowedAiRedirectTarget", () => {
  it("accepts another path on a provider host", () => {
    expect(isAllowedAiRedirectTarget(new URL("https://api.openai.com/v1/chat/completions"))).toBe(true);
    expect(isAllowedAiRedirectTarget(new URL("https://api.openai.com/other"))).toBe(true);
  });

  it("accepts a local model server", () => {
    expect(isAllowedAiRedirectTarget(new URL("http://127.0.0.1:8080/v1"))).toBe(true);
  });

  it("rejects a non-provider host", () => {
    expect(isAllowedAiRedirectTarget(new URL("https://evil.example/v1"))).toBe(false);
    expect(isAllowedAiRedirectTarget(new URL("https://evil.api.openai.com/v1"))).toBe(false);
  });

  it("rejects credentials, plain http and private hosts", () => {
    expect(isAllowedAiRedirectTarget(new URL("https://user:pass@api.openai.com/v1"))).toBe(false);
    expect(isAllowedAiRedirectTarget(new URL("http://api.openai.com/v1"))).toBe(false);
    expect(isAllowedAiRedirectTarget(new URL("https://192.168.1.5/v1"))).toBe(false);
    expect(isAllowedAiRedirectTarget(new URL("ftp://api.openai.com/v1"))).toBe(false);
  });
});

describe("provider bases stay in sync with the AI plugin", () => {
  it("the main-process allowlist matches the plugin's provider list", () => {
    const pluginBases = PROVIDERS.map((p) => p.base.replace(/\/+$/, "")).sort();
    expect([...AI_PROVIDER_BASES].sort()).toEqual(pluginBases);
  });
});
