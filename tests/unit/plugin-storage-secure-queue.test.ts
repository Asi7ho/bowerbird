// Unit tests for the secure-store write chain
// (electron/plugin-storage.ts): concurrent sets for
// different plugins must not lose one another, and a
// delete racing a set must not be resurrected by the
// set's later save. The Electron module is mocked — a
// fake app path and a reversible fake cipher — so the
// real load-modify-save chain runs in plain vitest.
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const state = vi.hoisted(() => ({ userData: "" }));

vi.mock("electron", () => ({
  app: { getPath: () => state.userData },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(`enc:${value}`, "utf8"),
    decryptStringAsync: async (data: Buffer) => data.toString("utf8").replace(/^enc:/, ""),
  },
}));

describe("secure-store write chain", () => {
  let writeSecureValue: (pluginId: string, key: string, value: string) => Promise<boolean>;
  let deleteSecureValue: (pluginId: string, key: string) => Promise<void>;
  let readSecureValue: (pluginId: string, key: string) => Promise<string | null>;
  let dir: string;

  beforeEach(async () => {
    vi.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bowerbird-secure-queue-"));
    state.userData = dir;
    ({ writeSecureValue, deleteSecureValue, readSecureValue } = await import("../../electron/plugin-storage"));
  });

  it("two concurrent sets for different plugins both land", async () => {
    await Promise.all([
      writeSecureValue("plugin-a", "k", "A"),
      writeSecureValue("plugin-b", "k", "B"),
    ]);
    expect(await readSecureValue("plugin-a", "k")).toBe("A");
    expect(await readSecureValue("plugin-b", "k")).toBe("B");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a delete racing a set is not resurrected by the set", async () => {
    expect(await writeSecureValue("plugin-a", "k", "A")).toBe(true);
    const setP = writeSecureValue("plugin-a", "k", "B");
    const delP = deleteSecureValue("plugin-a", "k");
    await Promise.all([setP, delP]);
    expect(await readSecureValue("plugin-a", "k")).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
