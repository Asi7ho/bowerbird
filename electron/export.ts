// Board export and import: a portable snapshot of the whole
// Bowerbird install — every board, the user-installed plugins
// with their full folders, and the app state (settings, which
// plugins are enabled, per-plugin storage and secure storage) —
// packed into a ZIP. The exported board.json files rewrite
// asset paths to relative assets/<name>, so the ZIP is
// self-contained: unzipped into any fresh install and imported,
// everything comes back as it was at the moment of the export.
// Bundled plugins are not in the ZIP: they ship with the app,
// so a fresh install already has them, and the enabled states
// in plugins.json cover which ones are on.
// A board folder dropped straight into the boards directory
// works the same way, because loading resolves relative asset
// paths against the board folder (see resolveBoardAssetPaths).
// The import also reads the older single-board export (a ZIP
// with board.json at the root), so an export made before the
// full snapshot existed still restores.
import * as fs from "node:fs";
import * as path from "node:path";
import JSZip from "jszip";

// A ZIP entry name is attacker-controlled, and joining it
// under a destination with `..` would escape the board or
// plugin folder and write anywhere the user can write
// (including into the plugins folder, whose code runs on
// the next launch). Resolve the target and require it to
// stay inside its destination; a `..` that stays inside is
// harmless. JSZip happens to canonicalise `..` out of entry
// names on load today, so this is defence in depth: the
// containment holds even if the unzipper ever changes.
export function joinInside(dest: string, rel: string): string {
  const target = path.resolve(dest, rel);
  if (target !== dest && !target.startsWith(dest + path.sep)) {
    throw new Error("that export contains a file outside its folder");
  }
  return target;
}

export interface ExportDeps {
  baseDir: () => string;
  userDataDir: () => string;
  currentBoardName: () => string | null;
  displayName: (dir: string) => string;
  sanitise: (name: string) => string;
  // Import caps, for tests: the defaults below apply when
  // these are absent.
  maxImportEntryBytes?: number;
  maxImportTotalBytes?: number;
}

export interface ExportResult {
  json: string;
  board_path: string;
  board_dir: string;
}

// A local file a card references, with a handle to rewrite
// it in the parsed board object.
interface AssetRef {
  // The object holding the path (the kind's data), and the
  // field name holding it, so the export can rewrite it.
  holder: Record<string, unknown>;
  field: string;
  value: string;
}

// The asset paths a board carries: Image, Audio, PDF, 3D and
// FileCard cards hold a path (a FileCard also holds a preview);
// a video holds a source when it is local
// (remote videos are URLs, not files) and a poster frame.
// A path is an asset only when it is a string; anything else
// is a corrupt field and is left alone.
function boardAssetRefs(board: unknown): AssetRef[] {
  const refs: AssetRef[] = [];
  if (typeof board !== "object" || board === null) return refs;
  const items = (board as { items?: unknown }).items;
  if (!Array.isArray(items)) return refs;
  for (const it of items) {
    if (typeof it !== "object" || it === null) continue;
    const kind = (it as { kind?: unknown }).kind;
    if (typeof kind !== "object" || kind === null) continue;
    const k = kind as Record<string, unknown>;
    const push = (holder: unknown, field: string): void => {
      if (typeof holder !== "object" || holder === null) return;
      const h = holder as Record<string, unknown>;
      if (typeof h[field] === "string") refs.push({ holder: h, field, value: h[field] as string });
    };
    push(k.Image, "path");
    push(k.Audio, "path");
    push(k.PdfCard, "path");
    push(k.Model3D, "path");
    push(k.FileCard, "path");
    push(k.FileCard, "preview");
    if (typeof k.Video === "object" && k.Video !== null) {
      const v = k.Video as Record<string, unknown>;
      if (v.remote !== true) push(v, "source");
      push(v, "poster");
    }
  }
  return refs;
}

// A path is relative when it is not absolute and not a URL:
// a bare assets/<name> from an export, or a hand-written
// relative path. Absolute paths and URLs are left alone.
function isRelativeAssetPath(p: string): boolean {
  if (!p) return false;
  if (p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(p)) return false;
  return true;
}

// Resolve a board's relative asset paths against its folder,
// so a board.json carried over from another machine (whose
// paths are relative assets/<name>) loads with absolute
// paths the renderer can serve. Absolute paths and URLs are
// untouched, so resolving is idempotent and a normal board
// passes through unchanged.
export function resolveBoardAssetPaths(json: string, dir: string): string {
  let board: unknown;
  try {
    board = JSON.parse(json);
  } catch {
    return json;
  }
  let changed = false;
  for (const ref of boardAssetRefs(board)) {
    if (!isRelativeAssetPath(ref.value)) continue;
    ref.holder[ref.field] = path.resolve(dir, ref.value);
    changed = true;
  }
  return changed ? JSON.stringify(board) : json;
}

// A file is exportable when it exists and lives inside the
// board folder (the board-local check): a card pointing
// outside the board cannot be carried over, and is left
// pointing where it was.
function isInside(dir: string, file: string): boolean {
  const d = path.resolve(dir);
  const f = path.resolve(file);
  return f === d || f.startsWith(d + path.sep);
}

function dedupeName(used: Set<string>, name: string): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let n = 1;
  let next = ext ? `${stem}-${n}${ext}` : `${stem}-${n}`;
  while (used.has(next)) {
    n += 1;
    next = ext ? `${stem}-${n}${ext}` : `${stem}-${n}`;
  }
  used.add(next);
  return next;
}

// Copy a directory tree into a JSZip under a prefix, skipping
// nothing: a plugin folder's extra files come along with its
// code, and a board folder's backups, library and context
// index come along with its board.
function addDirToZip(zip: JSZip, src: string, prefix: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const dest = `${prefix}${entry.name}`;
    if (entry.isDirectory()) addDirToZip(zip, s, `${dest}/`);
    else if (entry.isFile()) {
      try {
        zip.file(dest, fs.readFileSync(s));
      } catch { /* a file that vanishes mid-export is skipped */ }
    }
  }
}

// A ZIP is loaded whole into memory before it is read:
// refuse an absurdly large file first, so a crafted export
// cannot OOM the main process. 2 GB is far above any real
// export (the largest files inside it, the media, are
// written to disk one entry at a time).
export const MAX_IMPORT_ZIP_BYTES = 2 * 1024 * 1024 * 1024;

// A ZIP entry decompresses on read, so its compressed size
// says nothing about the memory it needs: a few kilobytes
// of zeros inflate to gigabytes (a zip bomb). Entries are
// therefore streamed, never materialised unchecked, with a
// per-entry cap and a running total for the whole import.
// A board asset is at most 50 MB (the embed cap), so 1 GB
// per entry and 4 GB total are far above any real export.
export const MAX_IMPORT_ENTRY_BYTES = 1 * 1024 * 1024 * 1024;
export const MAX_IMPORT_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;
// Board and manifest JSON are parsed, so they get the
// tighter caps their readers already enforce.
export const MAX_IMPORT_BOARD_JSON_BYTES = 50 * 1024 * 1024;
export const MAX_IMPORT_MANIFEST_BYTES = 1024 * 1024;
export const MAX_IMPORT_STATE_BYTES = 10 * 1024 * 1024;

// A running budget shared by one import: every entry read
// draws from it, so many medium entries cannot add up to
// a bomb either.
export interface ImportBudget { remaining: number; }
export function newImportBudget(totalBytes: number = MAX_IMPORT_TOTAL_BYTES): ImportBudget {
  return { remaining: totalBytes };
}

// Read one ZIP entry as a buffer, streaming it so a
// decompression bomb aborts instead of landing in memory:
// past the per-entry cap, or past the import's remaining
// budget, the stream is destroyed and the import refused.
// JSZip's nodeStream is not async-iterable, so this reads
// it with data/end/error events; the abort lands as soon
// as a chunk crosses the cap, before the rest is inflated.
export const IMPORT_TOO_LARGE_MESSAGE = "that export contains a file too large to import";
export function readZipEntryCapped(
  entry: JSZip.JSZipObject,
  maxEntryBytes: number,
  budget: ImportBudget,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stream = entry.nodeStream() as unknown as NodeJS.ReadableStream & { destroy(): void };
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = (err: Error): void => {
      if (done) return;
      done = true;
      try { stream.destroy(); } catch { /* already torn down */ }
      reject(err);
    };
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      budget.remaining -= chunk.length;
      if (size > maxEntryBytes || budget.remaining < 0) {
        fail(new Error(IMPORT_TOO_LARGE_MESSAGE));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, size));
    });
    stream.on("error", (err: Error) => fail(err));
  });
}

export function createExport(deps: ExportDeps): {
  buildFullExportZip: () => Promise<Buffer>;
  importExport: (sourcePath: string) => Promise<ExportResult>;
} {
  // Add one board folder to the ZIP under a prefix: board.json
  // with its asset paths rewritten to relative assets/<name>,
  // the display name, and the whole folder (assets, backups,
  // library, context index). A missing or outside file is left
  // pointing where it was, so the card keeps its "File missing"
  // behaviour instead of gaining a broken relative path.
  function addBoardToZip(zip: JSZip, boardFolder: string, prefix: string): void {
    const jsonFile = path.join(boardFolder, "board.json");
    let json: string;
    try {
      json = fs.readFileSync(jsonFile, "utf8");
    } catch {
      return;
    }
    let board: unknown;
    try {
      board = JSON.parse(json);
    } catch {
      return;
    }
    const used = new Set<string>();
    for (const ref of boardAssetRefs(board)) {
      const abs = path.resolve(boardFolder, ref.value);
      if (!isInside(boardFolder, abs)) continue;
      let data: Buffer;
      try {
        data = fs.readFileSync(abs);
      } catch {
        continue;
      }
      const name = dedupeName(used, path.basename(abs));
      zip.file(`${prefix}assets/${name}`, data);
      ref.holder[ref.field] = `assets/${name}`;
    }
    zip.file(`${prefix}board.json`, JSON.stringify(board));
    try {
      zip.file(`${prefix}display-name.txt`, deps.displayName(boardFolder));
    } catch { /* a board without a display name still exports */ }
    // The rest of the folder comes along whole: backups, the
    // Visual Library, and the search context index. Assets are
    // already in the ZIP under their deduped names, so they are
    // not copied twice.
    for (const sub of ["backups", "library"]) {
      addDirToZip(zip, path.join(boardFolder, sub), `${prefix}${sub}/`);
    }
    const index = path.join(boardFolder, "context-index.json");
    if (fs.existsSync(index)) {
      try {
        zip.file(`${prefix}context-index.json`, fs.readFileSync(index));
      } catch { /* the index is rebuildable, so it is optional */ }
    }
  }

  // Build the full-data ZIP: a manifest, every board (Main at
  // the data root, named boards under boards/), every
  // user-installed plugin with its full folder, and the app
  // state files. Bundled plugins are not included: they ship
  // with the app.
  async function buildFullExportZip(): Promise<Buffer> {
    const zip = new JSZip();
    const base = deps.baseDir();
    const current = deps.currentBoardName();
    zip.file("bowerbird-export.json", JSON.stringify({
      version: 1,
      kind: "bowerbird-data",
      exportedAt: new Date().toISOString(),
      currentBoard: current,
    }, null, 2));
    // Main lives at the data root, not under boards/.
    if (fs.existsSync(path.join(base, "board.json"))) {
      addBoardToZip(zip, base, "boards/Main/");
    }
    const boardsRoot = path.join(base, "boards");
    let folders: string[] = [];
    try {
      folders = fs.readdirSync(boardsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch { /* no named boards yet */ }
    for (const folder of folders) {
      addBoardToZip(zip, path.join(boardsRoot, folder), `boards/${deps.sanitise(folder)}/`);
    }
    // User-installed plugins, whole folders: a plugin is more
    // than its manifest and main code, and its extra files are
    // what the user asked to carry over.
    const pluginsRoot = path.join(base, "plugins");
    let plugins: string[] = [];
    try {
      plugins = fs.readdirSync(pluginsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch { /* no user plugins yet */ }
    for (const id of plugins) {
      addDirToZip(zip, path.join(pluginsRoot, id), `plugins/${deps.sanitise(id)}/`);
    }
    // App state: settings, which plugins are enabled, and
    // per-plugin storage. These are the user's own data; the
    // ZIP is theirs. Secure storage is left out on purpose:
    // the key belongs to this machine's secure store, not to
    // a board file, so an export must carry no key material.
    for (const name of ["settings.json", "plugins.json", "plugin-storage.json"]) {
      const file = path.join(deps.userDataDir(), name);
      if (fs.existsSync(file)) {
        try {
          zip.file(name, fs.readFileSync(file));
        } catch { /* a state file that cannot be read is skipped */ }
      }
    }
    return zip.generateAsync({ type: "nodebuffer" });
  }

  // Install a full-data export: every board, every user
  // plugin, and the state files. A named board whose folder
  // already exists is installed under a deduped name, so an
  // import never overwrites a board the user already has;
  // Main replaces the board at the data root (the welcome
  // board on a fresh install), and a user plugin whose id
  // already exists is skipped. Returns the board that was
  // current at export time, resolved to this machine, ready
  // to load; the board.json files on disk keep their relative
  // paths, so the folders stay portable.
  async function importFullExport(zip: JSZip, budget: ImportBudget, maxEntryBytes: number): Promise<ExportResult> {
    const base = deps.baseDir();
    const boardsRoot = path.join(base, "boards");
    const pluginsRoot = path.join(base, "plugins");
    fs.mkdirSync(boardsRoot, { recursive: true });
    let manifest: { currentBoard?: string | null } = {};
    const manifestFile = zip.file("bowerbird-export.json");
    if (manifestFile) {
      try {
        manifest = JSON.parse((await readZipEntryCapped(manifestFile, MAX_IMPORT_MANIFEST_BYTES, budget)).toString("utf8")) as { currentBoard?: string | null };
      } catch (err) {
        // An over-cap manifest is a bomb, not a missing
        // file: refuse the import. A malformed one still
        // imports the boards.
        if (err instanceof Error && err.message === IMPORT_TOO_LARGE_MESSAGE) throw err;
      }
    }
    let current: ExportResult | null = null;
    // The dest folder is computed once per board, not once
    // per file: the first entry creates the folder, and
    // recomputing the dedupe for every later entry would
    // scatter one board across My_Board, My_Board-1, ...
    const installedBoards = new Map<string, string>();
    for (const [name, entry] of Object.entries(zip.files)) {
      if (!name.startsWith("boards/") || entry.dir) continue;
      const rest = name.slice("boards/".length);
      const slash = rest.indexOf("/");
      if (slash < 0) continue;
      const boardName = rest.slice(0, slash);
      const rel = rest.slice(slash + 1);
      const isMain = boardName === "Main";
      let dest = installedBoards.get(boardName);
      if (dest === undefined) {
        dest = isMain ? base : path.join(boardsRoot, deps.sanitise(boardName));
        // A named board that already exists gets a deduped
        // folder, so the import never overwrites one. Main is
        // the exception: it replaces the board at the root.
        if (!isMain) {
          let n = 1;
          while (fs.existsSync(dest)) {
            dest = path.join(boardsRoot, `${deps.sanitise(boardName)}-${n++}`);
          }
        }
        installedBoards.set(boardName, dest);
      }
      fs.mkdirSync(path.dirname(joinInside(dest, rel)), { recursive: true });
      // board.json is parsed, so it gets its own 50 MB cap
      // rather than the per-entry one.
      const cap = rel === "board.json" ? MAX_IMPORT_BOARD_JSON_BYTES : maxEntryBytes;
      const data = await readZipEntryCapped(entry, cap, budget);
      fs.writeFileSync(joinInside(dest, rel), data);
      if (rel === "board.json") {
        const boardJson = data.toString("utf8");
        const out = { json: resolveBoardAssetPaths(boardJson, dest), board_path: path.join(dest, "board.json"), board_dir: dest };
        const wanted = manifest.currentBoard ?? null;
        if ((wanted === null && isMain) || (wanted !== null && boardName === deps.sanitise(wanted))) {
          current = out;
        }
        // If the manifest names no current board, the first
        // board found becomes the one to load.
        if (!current && !manifestFile) current = out;
      }
    }
    // User plugins, whole folders. One whose id already
    // existed before this import is skipped, so an import
    // never overwrites a plugin the user already has. The
    // check is against the ids present before the import
    // started: the first file of a plugin creates its folder,
    // and checking existence per file would skip every later
    // file of that same plugin.
    const existingPlugins = new Set<string>();
    try {
      for (const e of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
        if (e.isDirectory()) existingPlugins.add(e.name);
      }
    } catch { /* no plugins yet */ }
    for (const [name, entry] of Object.entries(zip.files)) {
      if (!name.startsWith("plugins/") || entry.dir) continue;
      const rest = name.slice("plugins/".length);
      const slash = rest.indexOf("/");
      if (slash < 0) continue;
      const id = deps.sanitise(rest.slice(0, slash));
      const rel = rest.slice(slash + 1);
      if (existingPlugins.has(id)) continue;
      const dest = path.join(pluginsRoot, id);
      fs.mkdirSync(path.dirname(joinInside(dest, rel)), { recursive: true });
      fs.writeFileSync(joinInside(dest, rel), await readZipEntryCapped(entry, maxEntryBytes, budget));
    }
    // App state files, restored as they were. Secure storage
    // is never restored, even from an older export that
    // carries it: the key belongs to this machine's secure
    // store, not to a board file.
    for (const stateName of ["settings.json", "plugins.json", "plugin-storage.json"]) {
      const file = zip.file(stateName);
      if (!file) continue;
      try {
        fs.mkdirSync(deps.userDataDir(), { recursive: true });
        fs.writeFileSync(path.join(deps.userDataDir(), stateName), await readZipEntryCapped(file, MAX_IMPORT_STATE_BYTES, budget));
      } catch (err) {
        // An over-cap state file is a bomb, not an unwritable
        // file: refuse the import instead of skipping it.
        if (err instanceof Error && err.message === IMPORT_TOO_LARGE_MESSAGE) throw err;
        /* a state file that cannot be written is skipped */
      }
    }
    if (!current) throw new Error("that export has no board to open");
    return current;
  }

  // Install a single-board export (the older format: board.json
  // at the ZIP root, or a folder with board.json at its root).
  // The board gets its own folder under the boards directory,
  // named after its display name, with -1, -2 appended when
  // that name is taken.
  async function importSingleBoard(zip: JSZip | null, folder: string | null, budget: ImportBudget, maxEntryBytes: number): Promise<ExportResult> {
    const boardsRoot = path.join(deps.baseDir(), "boards");
    let displayName = "";
    let boardJson = "";
    // Assets are written to disk one at a time, as they are
    // read — never accumulated in memory. The writer runs
    // only after board.json parses and the dest folder
    // exists, so a refused import writes nothing.
    let writeAssets: ((dest: string) => Promise<void>) | null = null;
    if (folder !== null) {
      const jsonFile = path.join(folder, "board.json");
      if (!fs.existsSync(jsonFile)) throw new Error("that folder is not a board export (no board.json)");
      // Stat first: a folder board.json is read straight
      // off disk, so it needs the same cap as the ZIP entry.
      if (fs.statSync(jsonFile).size > MAX_IMPORT_BOARD_JSON_BYTES) throw new Error(IMPORT_TOO_LARGE_MESSAGE);
      boardJson = fs.readFileSync(jsonFile, "utf8");
      const nameFile = path.join(folder, "display-name.txt");
      try {
        if (fs.existsSync(nameFile) && fs.statSync(nameFile).size > MAX_IMPORT_MANIFEST_BYTES) throw new Error(IMPORT_TOO_LARGE_MESSAGE);
        displayName = fs.readFileSync(nameFile, "utf8").trim();
      } catch (err) {
        if (err instanceof Error && err.message === IMPORT_TOO_LARGE_MESSAGE) throw err;
        displayName = path.basename(folder);
      }
      const assets = path.join(folder, "assets");
      writeAssets = async (dest: string) => {
        if (!fs.existsSync(assets)) return;
        const outDir = path.join(dest, "assets");
        for (const entry of fs.readdirSync(assets, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const src = path.join(assets, entry.name);
          // Stat first, like the folder import: each asset
          // draws from the same per-entry cap and budget.
          let size: number;
          try {
            size = fs.statSync(src).size;
          } catch {
            continue;
          }
          if (size > maxEntryBytes || budget.remaining - size < 0) {
            throw new Error(IMPORT_TOO_LARGE_MESSAGE);
          }
          budget.remaining -= size;
          fs.mkdirSync(outDir, { recursive: true });
          try {
            fs.writeFileSync(path.join(outDir, deps.sanitise(entry.name)), fs.readFileSync(src));
          } catch { /* a file that vanishes mid-import is skipped */ }
        }
      };
    } else if (zip !== null) {
      const boardFile = zip.file("board.json");
      if (!boardFile) throw new Error("that zip is not a board export (no board.json)");
      boardJson = (await readZipEntryCapped(boardFile, MAX_IMPORT_BOARD_JSON_BYTES, budget)).toString("utf8");
      const nameFile = zip.file("display-name.txt");
      displayName = nameFile ? (await readZipEntryCapped(nameFile, MAX_IMPORT_MANIFEST_BYTES, budget)).toString("utf8").trim() : "board";
      writeAssets = async (dest: string) => {
        const outDir = path.join(dest, "assets");
        for (const [name, entry] of Object.entries(zip.files)) {
          if (!name.startsWith("assets/") || entry.dir) continue;
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, deps.sanitise(path.basename(name))), await readZipEntryCapped(entry, maxEntryBytes, budget));
        }
      };
    } else {
      throw new Error("nothing to import");
    }
    // The board.json must parse, or the import is refused
    // before anything is written.
    JSON.parse(boardJson);
    const clean = deps.sanitise(displayName || "board");
    let dest = path.join(boardsRoot, clean);
    let n = 1;
    while (fs.existsSync(dest)) {
      dest = path.join(boardsRoot, `${clean}-${n++}`);
    }
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "board.json"), boardJson);
    fs.writeFileSync(path.join(dest, "display-name.txt"), displayName || path.basename(dest));
    if (writeAssets) await writeAssets(dest);
    const boardPath = path.join(dest, "board.json");
    return { json: resolveBoardAssetPaths(boardJson, dest), board_path: boardPath, board_dir: dest };
  }

  // Install an export into this install: a ZIP file, or a
  // folder (the unzipped export). A full-data export is
  // recognised by its manifest (or a boards/ folder); anything
  // else with a board.json at the root is a single-board
  // export.
  async function importExport(sourcePath: string): Promise<ExportResult> {
    // One budget for the whole import: every entry read
    // draws from it, so a bomb of many medium entries is
    // refused just like one huge entry.
    const budget = newImportBudget(deps.maxImportTotalBytes ?? MAX_IMPORT_TOTAL_BYTES);
    const maxEntryBytes = deps.maxImportEntryBytes ?? MAX_IMPORT_ENTRY_BYTES;
    const stat = fs.statSync(sourcePath);
    if (stat.isDirectory()) {
      const manifest = path.join(sourcePath, "bowerbird-export.json");
      const boards = path.join(sourcePath, "boards");
      if (fs.existsSync(manifest) || fs.existsSync(boards)) {
        // A full-data export as a folder: load it into a ZIP
        // in memory so the same importer handles both forms.
        const zip = new JSZip();
        const addDir = (dir: string, prefix: string): void => {
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            const s = path.join(dir, entry.name);
            const dest = `${prefix}${entry.name}`;
            if (entry.isDirectory()) addDir(s, `${dest}/`);
            else if (entry.isFile()) {
              // Stat first, like the ZIP entries: a folder
              // import must not read an absurd file whole
              // into the in-memory ZIP. Each file draws from
              // the same per-entry cap and import budget as
              // the ZIP path, so a folder of huge files is
              // refused just like a bomb ZIP.
              let size: number;
              try {
                size = fs.statSync(s).size;
              } catch {
                continue;
              }
              if (size > maxEntryBytes || budget.remaining - size < 0) {
                throw new Error(IMPORT_TOO_LARGE_MESSAGE);
              }
              budget.remaining -= size;
              try {
                zip.file(dest, fs.readFileSync(s));
              } catch { /* a file that vanishes mid-export is skipped */ }
            }
          }
        };
        addDir(sourcePath, "");
        return importFullExport(zip, budget, maxEntryBytes);
      }
      return importSingleBoard(null, sourcePath, budget, maxEntryBytes);
    }
    if (path.extname(sourcePath).toLowerCase() !== ".zip") throw new Error("pick a .zip export, or the folder it unzips to");
    if (stat.size > MAX_IMPORT_ZIP_BYTES) throw new Error("that export is too large to import (over 2 GB)");
    const zip = await JSZip.loadAsync(fs.readFileSync(sourcePath));
    if (zip.file("bowerbird-export.json") || Object.keys(zip.files).some((n) => n.startsWith("boards/"))) {
      return importFullExport(zip, budget, maxEntryBytes);
    }
    return importSingleBoard(zip, null, budget, maxEntryBytes);
  }

  return { buildFullExportZip, importExport };
}
