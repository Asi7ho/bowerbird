// Unit tests for backups (electron/backups.ts): a backup is
// a full snapshot of one board — board.json plus a copy of
// its assets — in the board's own backups/ folder. At most
// one an hour on save, always before a reset or restore, and
// only the newest 10 are kept. Restoring first backs up the
// board it replaces, so a restore is reversible.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createBackups, type Backups } from "../../electron/backups";

let tmp: string;
let boardFile: string;
let backups: Backups;

function boardJson(n: number): string {
  return JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ id: i + 1 })) });
}

function boardItemCount(file: string): number {
  return (JSON.parse(fs.readFileSync(file, "utf8")) as { items: unknown[] }).items.length;
}

function backupDirs(): string[] {
  const dir = path.join(tmp, "backups");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

function makeOldBackup(name: string, items: number, ageMs: number): void {
  const dir = path.join(tmp, "backups", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "board.json"), boardJson(items));
  const mtime = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, mtime, mtime);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bowerbird-backups-test-"));
  boardFile = path.join(tmp, "board.json");
  fs.writeFileSync(boardFile, boardJson(3));
  backups = createBackups({ boardPath: () => boardFile, boardItemCount });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("makeBackup", () => {
  it("writes board.json plus a copy of the assets and returns the stamp name", () => {
    fs.mkdirSync(path.join(tmp, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "assets", "bird.jpg"), "fake-jpeg");
    const name = backups.makeBackup(tmp, boardJson(3));
    expect(name).toMatch(/^\d{4}-\d{2}-\d{2}-\d{6}$/);
    const dest = path.join(tmp, "backups", name!);
    expect(fs.readFileSync(path.join(dest, "board.json"), "utf8")).toBe(boardJson(3));
    expect(fs.readFileSync(path.join(dest, "assets", "bird.jpg"), "utf8")).toBe("fake-jpeg");
  });

  it("returns null when there is no board json to back up", () => {
    expect(backups.makeBackup(tmp, null)).toBeNull();
    expect(backupDirs()).toEqual([]);
  });

  it("suffixes a second backup made in the same second instead of overwriting", () => {
    const first = backups.makeBackup(tmp, boardJson(1));
    const second = backups.makeBackup(tmp, boardJson(2));
    expect(second).toBe(`${first}-1`);
    expect(fs.readFileSync(path.join(tmp, "backups", second!, "board.json"), "utf8")).toBe(boardJson(2));
  });

  it("prunes to the newest 10", () => {
    for (let i = 0; i < 12; i++) makeOldBackup(`2026-01-01-0000${String(i).padStart(2, "0")}`, 1, 0);
    backups.makeBackup(tmp, boardJson(1));
    const dirs = backupDirs();
    expect(dirs).toHaveLength(10);
    expect(dirs[0]).toBe("2026-01-01-000003");
  });
});

describe("maybeBackup", () => {
  it("makes a backup when none exists, then skips while one is recent", () => {
    backups.maybeBackup(tmp, boardJson(3));
    expect(backupDirs()).toHaveLength(1);
    backups.maybeBackup(tmp, boardJson(3));
    expect(backupDirs()).toHaveLength(1);
  });

  it("makes a backup when the newest is over an hour old", () => {
    makeOldBackup("2026-01-01-000000", 1, 2 * 60 * 60 * 1000);
    backups.maybeBackup(tmp, boardJson(3));
    expect(backupDirs()).toHaveLength(2);
  });

  it("does nothing without board json", () => {
    backups.maybeBackup(tmp, null);
    expect(backupDirs()).toEqual([]);
  });
});

describe("listBackups and listAllBackups", () => {
  it("returns an empty list with no backups folder", () => {
    expect(backups.listBackups(tmp)).toEqual([]);
    expect(backups.listAllBackups(tmp)).toEqual([]);
  });

  it("listBackups returns only the newest, with its item count and size", () => {
    makeOldBackup("2026-01-01-000000", 2, 0);
    makeOldBackup("2026-01-02-000000", 5, 0);
    const list = backups.listBackups(tmp);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("2026-01-02-000000");
    expect(list[0].items).toBe(5);
    expect(list[0].size).toBe(boardJson(5).length);
  });

  it("listAllBackups returns every backup newest first and skips one without board.json", () => {
    makeOldBackup("2026-01-01-000000", 2, 0);
    makeOldBackup("2026-01-02-000000", 5, 0);
    fs.mkdirSync(path.join(tmp, "backups", "2026-01-03-000000"), { recursive: true });
    const list = backups.listAllBackups(tmp);
    expect(list.map((e) => e.name)).toEqual(["2026-01-02-000000", "2026-01-01-000000"]);
    expect(list[0].items).toBe(5);
    expect(list[0].mtimeMs).toBeGreaterThan(0);
  });
});

describe("restoreBackup", () => {
  it("refuses names that could escape the backups folder", () => {
    for (const name of ["../evil", "a/b", "a b", "..", ""]) {
      expect(() => backups.restoreBackup(tmp, name)).toThrow("bad backup name");
    }
  });

  it("refuses a backup that does not exist", () => {
    expect(() => backups.restoreBackup(tmp, "2026-01-01-000000")).toThrow("no such backup");
  });

  it("restores the board and its assets, and first backs up the board it replaces", () => {
    makeOldBackup("2026-01-01-000000", 7, 0);
    const backupAssets = path.join(tmp, "backups", "2026-01-01-000000", "assets");
    fs.mkdirSync(backupAssets, { recursive: true });
    fs.writeFileSync(path.join(backupAssets, "kept.jpg"), "kept");
    fs.mkdirSync(path.join(tmp, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "assets", "old.jpg"), "old");
    const out = backups.restoreBackup(tmp, "2026-01-01-000000");
    expect(out.json).toBe(boardJson(7));
    expect(out.board_path).toBe(boardFile);
    expect(out.board_dir).toBe(tmp);
    expect(fs.readFileSync(boardFile, "utf8")).toBe(boardJson(7));
    // The replaced assets are gone; the backup's are in place.
    expect(fs.existsSync(path.join(tmp, "assets", "old.jpg"))).toBe(false);
    expect(fs.readFileSync(path.join(tmp, "assets", "kept.jpg"), "utf8")).toBe("kept");
    // The pre-restore board was backed up first: two backups now.
    expect(backupDirs()).toHaveLength(2);
  });
});
