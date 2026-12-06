import { describe, expect, it, vi } from "vitest";
import { editorCandidates, OPENABLE_EXTENSIONS, openBoardFile, type OpenTarget } from "../../electron/open-with";

const bundle = (id: string): OpenTarget => ({ via: "bundle", id });
const named = (name: string): OpenTarget => ({ via: "name", name });

describe("editorCandidates", () => {
  it("lists editors for .psd, bundle ids first, in order", () => {
    expect(editorCandidates(".psd")).toEqual([
      bundle("com.adobe.Photoshop"),
      named("Adobe Photoshop"),
      bundle("com.seriflabs.affinityphoto2"),
      named("Affinity Photo 2"),
      bundle("com.seriflabs.affinityphoto"),
      named("Affinity Photo"),
      named("Affinity"),
      bundle("com.pixelmatorteam.pixelmator"),
      named("Pixelmator Pro"),
      named("GIMP"),
    ]);
  });

  it("lists editors for .ai, in order", () => {
    expect(editorCandidates(".ai")).toEqual([
      bundle("com.adobe.Illustrator"),
      named("Adobe Illustrator"),
      bundle("com.seriflabs.affinitydesigner2"),
      named("Affinity Designer 2"),
      bundle("com.seriflabs.affinitydesigner"),
      named("Affinity Designer"),
      named("Affinity"),
      named("Inkscape"),
    ]);
  });

  it("has no editors for other formats", () => {
    expect(editorCandidates(".png")).toEqual([]);
    expect(editorCandidates(".pdf")).toEqual([]);
    expect(editorCandidates("")).toEqual([]);
  });
});

describe("OPENABLE_EXTENSIONS", () => {
  it("covers every extension the drop gate knows", () => {
    // The drop gate in src/backend/drops.ts, plus the 3D
    // list in src/backend/model3d.ts — the allowlist must
    // not silently drop a type the board can already show.
    for (const ext of [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".psd", ".ai", ".pdf", ".txt", ".md", ".mp3", ".wav", ".flac", ".ogg", ".m4a", ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v", ".glb", ".obj", ".fbx", ".stl", ".usdz", ".dae"]) {
      expect(OPENABLE_EXTENSIONS.has(ext)).toBe(true);
    }
  });

  it("leaves out executables, scripts and shortcuts", () => {
    for (const ext of [".app", ".exe", ".sh", ".command", ".bat", ".js", ".html", ".url", ".webloc", ".gltf", ""]) {
      expect(OPENABLE_EXTENSIONS.has(ext)).toBe(false);
    }
  });
});

describe("openBoardFile", () => {
  const file = "/boards/main/welcome-garden.psd";

  it("opens a .psd with the first installed editor and skips the default", async () => {
    const runOpen = vi.fn().mockResolvedValue(undefined);
    const openDefault = vi.fn().mockResolvedValue("default-called");
    const out = await openBoardFile(file, { platform: "darwin", runOpen, openDefault });
    expect(out).toBe("");
    expect(runOpen).toHaveBeenCalledTimes(1);
    expect(runOpen).toHaveBeenCalledWith(bundle("com.adobe.Photoshop"), file);
    expect(openDefault).not.toHaveBeenCalled();
  });

  it("tries the next editor when the first one is not installed", async () => {
    const runOpen = vi
      .fn()
      .mockRejectedValueOnce(new Error("Unable to find application"))
      .mockResolvedValue(undefined);
    const openDefault = vi.fn().mockResolvedValue("");
    await openBoardFile(file, { platform: "darwin", runOpen, openDefault });
    expect(runOpen).toHaveBeenCalledTimes(2);
    expect(runOpen).toHaveBeenNthCalledWith(2, named("Adobe Photoshop"), file);
    expect(openDefault).not.toHaveBeenCalled();
  });

  it("falls back to the default app when no editor is installed", async () => {
    const runOpen = vi.fn().mockRejectedValue(new Error("Unable to find application"));
    const openDefault = vi.fn().mockResolvedValue("opened-by-default");
    const out = await openBoardFile(file, { platform: "darwin", runOpen, openDefault });
    expect(out).toBe("opened-by-default");
    expect(runOpen).toHaveBeenCalledTimes(10);
    expect(openDefault).toHaveBeenCalledTimes(1);
    expect(openDefault).toHaveBeenCalledWith(file);
  });

  it("matches the extension case-insensitively", async () => {
    const runOpen = vi.fn().mockResolvedValue(undefined);
    const openDefault = vi.fn();
    await openBoardFile("/boards/main/File.PSD", { platform: "darwin", runOpen, openDefault });
    expect(runOpen).toHaveBeenCalledWith(bundle("com.adobe.Photoshop"), "/boards/main/File.PSD");
  });

  it("uses the default directly on other platforms", async () => {
    const runOpen = vi.fn();
    const openDefault = vi.fn().mockResolvedValue("");
    await openBoardFile(file, { platform: "linux", runOpen, openDefault });
    expect(runOpen).not.toHaveBeenCalled();
    expect(openDefault).toHaveBeenCalledWith(file);
  });

  it("uses the default directly for formats with no editor", async () => {
    const runOpen = vi.fn();
    const openDefault = vi.fn().mockResolvedValue("");
    await openBoardFile("/boards/main/sample.pdf", { platform: "darwin", runOpen, openDefault });
    expect(runOpen).not.toHaveBeenCalled();
    expect(openDefault).toHaveBeenCalledWith("/boards/main/sample.pdf");
  });

  it("refuses an executable and opens nothing", async () => {
    const runOpen = vi.fn();
    const openDefault = vi.fn();
    await expect(openBoardFile("/boards/main/evil.app", { platform: "darwin", runOpen, openDefault })).rejects.toThrow(".app files can't be opened from a board");
    expect(runOpen).not.toHaveBeenCalled();
    expect(openDefault).not.toHaveBeenCalled();
  });

  it("refuses a script on a non-Mac platform too", async () => {
    const runOpen = vi.fn();
    const openDefault = vi.fn();
    await expect(openBoardFile("/boards/main/run.sh", { platform: "linux", runOpen, openDefault })).rejects.toThrow(".sh files can't be opened from a board");
    expect(runOpen).not.toHaveBeenCalled();
    expect(openDefault).not.toHaveBeenCalled();
  });

  it("refuses a file with no extension", async () => {
    const openDefault = vi.fn();
    await expect(openBoardFile("/boards/main/noext", { platform: "linux", runOpen: vi.fn(), openDefault })).rejects.toThrow("files without an extension can't be opened from a board");
    expect(openDefault).not.toHaveBeenCalled();
  });

  it("refuses a shortcut file, whose URL must go through the https gate", async () => {
    const openDefault = vi.fn();
    await expect(openBoardFile("/boards/main/link.url", { platform: "darwin", runOpen: vi.fn(), openDefault })).rejects.toThrow(".url files can't be opened from a board");
    expect(openDefault).not.toHaveBeenCalled();
  });
});
