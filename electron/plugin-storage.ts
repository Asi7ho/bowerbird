// Plugin files: candidate dirs, the enabled-plugins store,
// the per-plugin key/value store, and the secure store for
// secrets. Moved from main.ts; main.ts keeps pluginDirs and
// listPlugins and imports the rest from here.

import { app, safeStorage } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  loadSecureStore,
  migrateSecureStore as migrateSecureStoreIn,
  ownValue,
  readSecureValue as readSecureValueFrom,
  saveSecureStore,
  writeSecureValue as writeSecureValueTo,
  type SecureBackend,
  type SecureMigration,
  type SecureStore,
} from "./secure-store";

export type { SecureEntry, SecureStore } from "./secure-store";
export { ownValue, setOwnValue } from "./secure-store";

// A single stored value is capped so one plugin cannot
// grow plugin-storage.json without bound: a chat history
// or a palette list is kilobytes, so 1 MB is far above
// anything the bundled plugins store.
export const MAX_PLUGIN_STORAGE_VALUE_BYTES = 1024 * 1024;
// The file itself gets a second cap: many keys of 1 MB
// would still grow it without bound, so a write that would
// push the file past its cap is refused — while a write that
// shrinks it still lands, so an over-cap file can always be
// brought back down.
export const MAX_PLUGIN_STORAGE_FILE_BYTES = 10 * 1024 * 1024;

export function pluginCandidates(): Array<{ dir: string; source: "user" | "bundled" }> {
  const out: Array<{ dir: string; source: "user" | "bundled" }> = [];
  if (process.env.BOWERBIRD_PLUGINS_DIR) {
    out.push({ dir: process.env.BOWERBIRD_PLUGINS_DIR, source: "user" });
  }
  const base = process.env.XDG_DATA_HOME
    ? process.env.XDG_DATA_HOME
    : path.join(process.env.HOME || ".", ".local", "share");
  out.push({ dir: path.join(base, "bowerbird", "plugins"), source: "user" });
  for (const dir of [
    path.join(app.getAppPath(), "plugins"),
    path.join(process.cwd(), "plugins"),
    path.join(__dirname, "..", "plugins"),
  ]) {
    out.push({ dir, source: "bundled" });
  }
  return out;
}

export function pluginEnabledPath(): string {
  return path.join(app.getPath("userData"), "plugins.json");
}

export function loadPluginEnabled(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginEnabledPath(), "utf8"));
    if (parsed && typeof parsed.enabled === "object" && parsed.enabled !== null) {
      return parsed.enabled;
    }
  } catch {
    // No file yet: nothing is enabled. Plugins are opt-in —
    // a plugin runs only after the user enables it in
    // Settings → Plugins. Only an explicit true enables one.
  }
  return {};
}

export function savePluginEnabled(enabled: Record<string, boolean>): void {
  try {
    const file = pluginEnabledPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ enabled }));
    fs.renameSync(tmp, file);
  } catch {
    // Plugin toggles are a convenience, not board data.
  }
}

export function pluginStoragePath(): string {
  return path.join(app.getPath("userData"), "plugin-storage.json");
}

export function loadPluginStorage(): Record<string, Record<string, unknown>> {
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginStoragePath(), "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // No file yet.
  }
  return {};
}

export function savePluginStorage(data: Record<string, Record<string, unknown>>): void {
  const file = pluginStoragePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(data);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_PLUGIN_STORAGE_FILE_BYTES) {
    let oldSize = 0;
    try { oldSize = fs.statSync(file).size; } catch { /* no file yet */ }
    if (bytes > oldSize) throw new Error("plugin storage exceeds 10 MB");
  }
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// Secure storage: for secrets like an AI provider key, which
// must survive restarts but must never sit in plain text in
// plugin-storage.json. On macOS this is the Keychain, via
// safeStorage. A secret is never written in plain text: when
// the OS cannot encrypt, the write is refused and the caller
// is told so. The store itself lives in electron/secure-store.ts;
// this module only adapts the real safeStorage and the file
// path. Secure values live in their own file, so a plain
// storage read can never return a secret by accident.
export function secureStoragePath(): string {
  return path.join(app.getPath("userData"), "secure-storage.json");
}
export function loadSecureStorage(): SecureStore {
  return loadSecureStore(secureStoragePath());
}
export function saveSecureStorage(data: SecureStore): void {
  saveSecureStore(secureStoragePath(), data);
}
const electronSecureBackend: SecureBackend = {
  isEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
  encryptString: (value: string) => safeStorage.encryptStringAsync(value),
  decryptString: async (data: Buffer): Promise<string> => {
    // decryptStringAsync resolves to { result, shouldReEncrypt },
    // not a bare string like the old sync decryptString.
    // The defensive string branch stays: an older Electron
    // returned the bare string, and a secret must not be
    // dropped silently if the shape ever differs again.
    const out: unknown = await safeStorage.decryptStringAsync(data);
    if (typeof out === "string") return out;
    if (out && typeof out === "object" && typeof (out as { result: unknown }).result === "string") {
      return (out as { result: string }).result;
    }
    throw new Error("could not decrypt the stored value");
  },
};
// Read one secret from the main-process store, decrypting
// it here so the value never crosses into the renderer.
// Used by ai-chat (the AI key) and by the generic
// secure-storage-get handler below.
export async function readSecureValue(pluginId: string, key: string): Promise<string | null> {
  return readSecureValueFrom(loadSecureStorage(), electronSecureBackend, pluginId, key);
}
// Secure-store read-modify-writes run through one chain:
// the write awaits encryption between load and save, so two
// concurrent sets for different plugins load the same file
// and the last save wins, losing the first — and a delete
// racing a set is resurrected by the set's later save. Every
// read-modify-write runs here, in call order (same pattern
// as the plugin-toggle chain in src/plugins/host.ts). A
// failed write must not break the chain for later ones.
// The startup migration is not chained: it is awaited before
// createWindow, so no renderer exists yet to race it.
let secureWriteChain: Promise<void> = Promise.resolve();
function chainSecureWrite<T>(run: () => Promise<T>): Promise<T> {
  const out = secureWriteChain.then(run);
  secureWriteChain = out.then(() => undefined, () => undefined);
  return out;
}
export async function writeSecureValue(pluginId: string, key: string, value: string): Promise<boolean> {
  return chainSecureWrite(async () => {
    const data = loadSecureStorage();
    const ok = await writeSecureValueTo(data, electronSecureBackend, pluginId, key, value);
    saveSecureStorage(data);
    return ok;
  });
}
export async function deleteSecureValue(pluginId: string, key: string): Promise<void> {
  return chainSecureWrite(async () => {
    const data = loadSecureStorage();
    const per = ownValue(data, pluginId);
    if (per && typeof per === "object") {
      delete per[key];
      saveSecureStorage(data);
    }
  });
}
export async function secureStorageAvailable(): Promise<boolean> {
  // The sync isEncryptionAvailable is deprecated in
  // Electron 45; the async form is the same check.
  try { return await electronSecureBackend.isEncryptionAvailable(); } catch { return false; }
}
// Move plaintext entries from an older version into the
// secure store, or delete them where there is no secure
// store to move them to. The outcome is returned so the
// caller can say which keys were removed.
export async function migrateSecureStore(): Promise<SecureMigration> {
  const data = loadSecureStorage();
  const outcome = await migrateSecureStoreIn(data, electronSecureBackend);
  if (outcome.migrated.length > 0 || outcome.removed.length > 0) {
    saveSecureStorage(data);
  }
  return outcome;
}
