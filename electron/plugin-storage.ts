// Plugin files: candidate dirs, the enabled-plugins store,
// the per-plugin key/value store, and the secure store for
// secrets. Moved from main.ts; main.ts keeps pluginDirs and
// listPlugins and imports the rest from here.

import { app, safeStorage } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";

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
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

// Secure storage: for secrets like an AI provider key, which
// must survive restarts but must not sit in plain text in
// plugin-storage.json. On macOS this is the Keychain, via
// safeStorage; where the OS cannot encrypt (some Linux
// setups), the value is still stored, but flagged plain, and
// the plugin UI says so plainly instead of pretending it
// is encrypted. Secure values live in their own file, so a
// plain storage read can never return a secret by accident.
export interface SecureEntry {
  encrypted: boolean;
  value: string;
}
export type SecureStore = Record<string, Record<string, SecureEntry>>;
export function secureStoragePath(): string {
  return path.join(app.getPath("userData"), "secure-storage.json");
}
export function loadSecureStorage(): SecureStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(secureStoragePath(), "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // No file yet.
  }
  return {};
}
export function saveSecureStorage(data: SecureStore): void {
  const file = secureStoragePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}
// Read one secret from the main-process store, decrypting
// it here so the value never crosses into the renderer.
// Used by ai-chat (the AI key) and by the generic
// secure-storage-get handler below.
export async function readSecureValue(pluginId: string, key: string): Promise<string | null> {
  const data = loadSecureStorage();
  const per = data[pluginId];
  if (!per || typeof per !== "object" || !per[key]) return null;
  const entry = per[key];
  if (entry.encrypted) {
    try {
      // decryptStringAsync resolves to { result, shouldReEncrypt },
      // not a bare string like the old sync decryptString.
      // The defensive string branch stays: an older Electron
      // returned the bare string, and a secret must not be
      // dropped silently if the shape ever differs again.
      const out: unknown = await safeStorage.decryptStringAsync(Buffer.from(entry.value, "base64"));
      if (typeof out === "string") return out;
      if (out && typeof out === "object" && typeof (out as { result: unknown }).result === "string") {
        return (out as { result: string }).result;
      }
      return null;
    } catch { return null; }
  }
  return entry.value ?? null;
}
export async function writeSecureValue(pluginId: string, key: string, value: string): Promise<boolean> {
  const data = loadSecureStorage();
  let per = data[pluginId];
  if (!per || typeof per !== "object") { per = {}; data[pluginId] = per; }
  if (await secureStorageAvailable()) {
    per[key] = { encrypted: true, value: (await safeStorage.encryptStringAsync(String(value))).toString("base64") };
  } else {
    per[key] = { encrypted: false, value: String(value) };
  }
  saveSecureStorage(data);
  return secureStorageAvailable();
}
export async function secureStorageAvailable(): Promise<boolean> {
  // The sync isEncryptionAvailable is deprecated in
  // Electron 45; the async form is the same check.
  try { return await safeStorage.isAsyncEncryptionAvailable(); } catch { return false; }
}
