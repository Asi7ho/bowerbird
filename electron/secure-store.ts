// Secure storage: secrets like the AI key, main process only.
//
// Pure functions — no electron imports — so the store can be
// unit-tested with a stub backend. main.ts adapts the real
// safeStorage and does the file I/O through the path it gives
// here. A secret is never written in plain text: when the OS
// cannot encrypt, the write is refused instead of falling
// back to a plaintext file, and the caller is told so.

import fs from "node:fs";
import path from "node:path";

export interface SecureEntry {
  encrypted: boolean;
  value: string;
}

export type SecureStore = Record<string, Record<string, SecureEntry>>;

// The OS encryption backend, in safeStorage's shape:
// encrypt returns raw bytes, decrypt takes them back.
export interface SecureBackend {
  isEncryptionAvailable(): Promise<boolean>;
  encryptString(value: string): Promise<Buffer>;
  decryptString(data: Buffer): Promise<string>;
}

export const SECURE_STORE_UNAVAILABLE =
  "No secure store is available on this computer, so the key was not saved.";

// A caller-supplied key must never flow through a plain
// property read or write: obj["__proto__"] sets or reads the
// prototype instead of an own property, so the value is
// silently lost on save — and with "__proto__" as a plugin id
// the bucket IS Object.prototype, so a set pollutes it for
// every object in the process. Read own properties only,
// write with defineProperty.
export function ownValue<T>(obj: Record<string, T> | undefined | null, key: string): T | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}
export function setOwnValue(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true });
}

export function loadSecureStore(filePath: string): SecureStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // No file yet.
  }
  return {};
}

// The file itself gets a second cap: many secrets would
// still grow it without bound, so a write that would push
// the file past its cap is refused — while a write that
// shrinks it still lands, so an over-cap file can always be
// brought back down.
export const MAX_SECURE_STORAGE_FILE_BYTES = 1024 * 1024;

export function saveSecureStore(filePath: string, data: SecureStore): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = JSON.stringify(data);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_SECURE_STORAGE_FILE_BYTES) {
    let oldSize = 0;
    try { oldSize = fs.statSync(filePath).size; } catch { /* no file yet */ }
    if (bytes > oldSize) throw new Error("secure storage exceeds 1 MB");
  }
  const tmp = filePath + ".tmp";
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, filePath);
}

// Read one secret, decrypting it here. A plaintext entry
// from an older version still reads, so the migration can
// see it; the write path below never creates one.
export async function readSecureValue(
  store: SecureStore,
  backend: SecureBackend,
  pluginId: string,
  key: string,
): Promise<string | null> {
  const per = ownValue(store, pluginId);
  if (!per || typeof per !== "object") return null;
  const entry = ownValue(per, key);
  if (!entry) return null;
  if (!entry.encrypted) return entry.value ?? null;
  try {
    return await backend.decryptString(Buffer.from(entry.value, "base64"));
  } catch {
    return null;
  }
}

// A single secret is capped so one plugin cannot grow
// secure-storage.json without bound: an API key is a few
// hundred bytes, so 64 KB is far above anything stored.
export const MAX_SECURE_STORAGE_VALUE_BYTES = 64 * 1024;

// Write one secret, encrypted. When the OS cannot encrypt,
// refuse: a secret the app calls secure must never land in
// plain text on disk.
export async function writeSecureValue(
  store: SecureStore,
  backend: SecureBackend,
  pluginId: string,
  key: string,
  value: string,
): Promise<boolean> {
  if (Buffer.byteLength(String(value), "utf8") > MAX_SECURE_STORAGE_VALUE_BYTES) {
    throw new Error("secure storage value exceeds 64 KB");
  }
  if (!(await backend.isEncryptionAvailable())) {
    throw new Error(SECURE_STORE_UNAVAILABLE);
  }
  let per = ownValue(store, pluginId);
  if (!per || typeof per !== "object") {
    per = {};
    setOwnValue(store, pluginId, per);
  }
  setOwnValue(per, key, {
    encrypted: true,
    value: (await backend.encryptString(String(value))).toString("base64"),
  });
  return true;
}

export interface SecureMigration {
  migrated: string[];
  removed: string[];
}

// Move plaintext entries into the secure store. Where the
// OS can encrypt, a plaintext entry is re-stored encrypted
// and keeps its value. Where it cannot, the entry is
// deleted: no plaintext copy is left behind, and the caller
// is told which keys were removed so it can say so.
export async function migrateSecureStore(
  store: SecureStore,
  backend: SecureBackend,
): Promise<SecureMigration> {
  const out: SecureMigration = { migrated: [], removed: [] };
  const available = await backend.isEncryptionAvailable();
  for (const [pluginId, per] of Object.entries(store)) {
    if (!per || typeof per !== "object") continue;
    for (const [key, entry] of Object.entries(per)) {
      if (!entry || typeof entry !== "object" || entry.encrypted) continue;
      const label = `${pluginId}/${key}`;
      if (available) {
        try {
          per[key] = {
            encrypted: true,
            value: (await backend.encryptString(String(entry.value ?? ""))).toString("base64"),
          };
          out.migrated.push(label);
        } catch {
          delete per[key];
          out.removed.push(label);
        }
      } else {
        delete per[key];
        out.removed.push(label);
      }
    }
  }
  return out;
}
