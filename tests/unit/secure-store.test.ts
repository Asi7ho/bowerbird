// Unit tests for the secure store (electron/secure-store.ts):
// the AI key is encrypted, never written in plain text, and a
// plaintext key from an older version is migrated or removed.
// The backend is stubbed — a fake cipher, not the real
// safeStorage — so these run in plain vitest on every push.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadSecureStore,
  migrateSecureStore,
  readSecureValue,
  saveSecureStore,
  writeSecureValue,
  type SecureBackend,
  type SecureStore,
} from "../../electron/secure-store";

// A fake cipher: clearly not the plaintext, and reversible,
// so the tests prove routing, not crypto strength.
function stubBackend(available: boolean): SecureBackend {
  return {
    isEncryptionAvailable: async () => available,
    encryptString: async (value: string) =>
      Buffer.from(`enc:${value}`, "utf8"),
    decryptString: async (data: Buffer) => {
      const text = data.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("not encrypted");
      return text.slice(4);
    },
  };
}

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bowerbird-secure-"));
  return path.join(dir, "secure-storage.json");
}

describe("writeSecureValue", () => {
  it("stores the value encrypted, never in plain text", async () => {
    const file = tmpFile();
    const store: SecureStore = {};
    await writeSecureValue(store, stubBackend(true), "ai", "apiKey", "sk-live-key-123");
    saveSecureStore(file, store);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("sk-live-key-123");
    expect(store.ai.apiKey.encrypted).toBe(true);
    expect(await readSecureValue(store, stubBackend(true), "ai", "apiKey")).toBe("sk-live-key-123");
  });

  it("refuses the write when no encryption is available, and writes nothing", async () => {
    const store: SecureStore = {};
    await expect(
      writeSecureValue(store, stubBackend(false), "ai", "apiKey", "sk-live-key-123"),
    ).rejects.toThrow(/no secure store/i);
    expect(store).toEqual({});
  });

  it("reads back a plaintext entry from an older version", async () => {
    const store: SecureStore = {
      ai: { apiKey: { encrypted: false, value: "sk-old-key" } },
    };
    expect(await readSecureValue(store, stubBackend(true), "ai", "apiKey")).toBe("sk-old-key");
  });

  it("returns null for a missing entry", async () => {
    expect(await readSecureValue({}, stubBackend(true), "ai", "apiKey")).toBeNull();
  });
});

describe("migrateSecureStore", () => {
  it("encrypts a plaintext key in place when encryption is available", async () => {
    const store: SecureStore = {
      ai: { apiKey: { encrypted: false, value: "sk-old-key" } },
    };
    const out = await migrateSecureStore(store, stubBackend(true));
    expect(out).toEqual({ migrated: ["ai/apiKey"], removed: [] });
    expect(store.ai.apiKey.encrypted).toBe(true);
    expect(await readSecureValue(store, stubBackend(true), "ai", "apiKey")).toBe("sk-old-key");
  });

  it("removes a plaintext key when no encryption is available", async () => {
    const store: SecureStore = {
      ai: { apiKey: { encrypted: false, value: "sk-old-key" } },
      other: { token: { encrypted: false, value: "tok" } },
    };
    const out = await migrateSecureStore(store, stubBackend(false));
    expect(out).toEqual({ migrated: [], removed: ["ai/apiKey", "other/token"] });
    expect(store).toEqual({ ai: {}, other: {} });
  });

  it("leaves encrypted entries alone", async () => {
    const store: SecureStore = {
      ai: { apiKey: { encrypted: true, value: Buffer.from("enc:sk-live", "utf8").toString("base64") } },
    };
    const out = await migrateSecureStore(store, stubBackend(true));
    expect(out).toEqual({ migrated: [], removed: [] });
    expect(store.ai.apiKey.value).toBe(Buffer.from("enc:sk-live", "utf8").toString("base64"));
  });
});

describe("loadSecureStore", () => {
  it("loads a file round-tripped through saveSecureStore", () => {
    const file = tmpFile();
    const store: SecureStore = {
      ai: { apiKey: { encrypted: true, value: "AAA" } },
    };
    saveSecureStore(file, store);
    expect(loadSecureStore(file)).toEqual(store);
  });

  it("returns an empty store when the file does not exist", () => {
    expect(loadSecureStore(path.join(os.tmpdir(), "bowerbird-no-such-file.json"))).toEqual({});
  });
});
