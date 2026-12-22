// Opening a board-local file from a card double-click.
//
// A .psd or .ai double-click should land in an editor, not in the
// Mac's default viewer: Preview renders both formats as a flat
// image, so the card opens looking like a PNG. On macOS, try the
// format's editors first and fall back to the system default
// when none of them is installed; on other platforms, and for
// every other extension, the default is the only option, so it
// is used directly.
//
// Each editor is tried two ways. A bundle identifier (`open -b`)
// is version-proof — com.adobe.Photoshop is Photoshop whatever
// year is in its name — while a display name (`open -a`) needs
// the exact name: "Affinity Photo" does NOT match the installed
// "Affinity Photo 2", which is why the first version of this
// file silently fell through to Preview for Affinity users.
// Both forms are listed so either one can hit; a miss fails
// fast with no dialog, so a long list costs nothing. The unified
// Canva-era Affinity app is just "Affinity".
//
// The targets are a hardcoded allowlist — nothing the renderer
// sends reaches the command — and the file is already gated by
// isBoardLocal in main before this runs. execFile takes an argv
// array, so a file name with spaces or quotes cannot escape it.
import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The file types a double-click may open, by extension
// (lowercase, with the dot). Built from the extensions the
// app already knows: the drop gate in src/backend/drops.ts
// (images, svg, psd, ai, pdf, audio, video, text) and
// MODEL3D_EXTENSIONS in src/backend/model3d.ts. The 3D list
// lives in the renderer, which imports three, so it is
// mirrored here rather than imported — keep the two in
// sync. .gltf stays out for the same reason it stays out
// of the drop gate: its geometry lives in a separate .bin
// that would not be embedded with it. .url/.webloc stay
// out too: a drop turns them into a UrlCard, they never
// land as a card path, and opening one would hand an
// arbitrary URL to the browser past the https-only gate.
//
// Anything outside this set is refused: without it, a
// crafted shared board could put an executable (.app,
// .exe, .sh, .command, …) in a card's path and double-click
// would run it through the system default app.
export const OPENABLE_EXTENSIONS = new Set([
  // Images the board can show.
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp",
  // A parsed SVG, or one landed whole as an image card.
  ".svg",
  // Design files, opened in their editor (see below).
  ".psd", ".ai",
  // Documents.
  ".pdf", ".txt", ".md",
  // Audio and video the board can play.
  ".mp3", ".wav", ".flac", ".ogg", ".m4a",
  ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v",
  // 3D models — mirrors MODEL3D_EXTENSIONS.
  ".glb", ".obj", ".fbx", ".stl", ".usdz", ".dae",
]);

export type OpenTarget =
  | { via: "bundle"; id: string }
  | { via: "name"; name: string };

const bundle = (id: string): OpenTarget => ({ via: "bundle", id });
const named = (name: string): OpenTarget => ({ via: "name", name });

// Editors to try, in order. Adobe first, then Affinity newest
// to oldest (v2, v1, the unified app), then the smaller editors.
export function editorCandidates(ext: string): OpenTarget[] {
  if (ext === ".psd") {
    return [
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
    ];
  }
  if (ext === ".ai") {
    return [
      bundle("com.adobe.Illustrator"),
      named("Adobe Illustrator"),
      bundle("com.seriflabs.affinitydesigner2"),
      named("Affinity Designer 2"),
      bundle("com.seriflabs.affinitydesigner"),
      named("Affinity Designer"),
      named("Affinity"),
      named("Inkscape"),
    ];
  }
  return [];
}

export interface OpenBoardFileDeps {
  platform?: NodeJS.Platform;
  // Ask the OS to open the file with the named app or bundle.
  // Defaults to `open -b` / `open -a` on macOS; injected in tests.
  runOpen?: (target: OpenTarget, file: string) => Promise<void>;
  // Open with the system default app. main passes shell.openPath;
  // this module never imports electron, so it stays unit-testable.
  openDefault: (file: string) => Promise<string>;
}

async function defaultRunOpen(target: OpenTarget, file: string): Promise<void> {
  if (target.via === "bundle") await execFileAsync("open", ["-b", target.id, file]);
  else await execFileAsync("open", ["-a", target.name, file]);
}

export async function openBoardFile(local: string, deps: OpenBoardFileDeps): Promise<string> {
  const platform = deps.platform ?? process.platform;
  // Refuse anything the app does not know: the caller is a
  // card path out of a board file, which a shared board can
  // set to anything. The throw reaches the renderer as an
  // ipc rejection, and board-input toasts it plainly
  // ("Could not open …: …"), so nothing opens and the user
  // is told why.
  const ext = path.extname(local).toLowerCase();
  if (!OPENABLE_EXTENSIONS.has(ext)) {
    throw new Error(ext ? `${ext} files can't be opened from a board` : "files without an extension can't be opened from a board");
  }
  if (platform === "darwin") {
    const runOpen = deps.runOpen ?? defaultRunOpen;
    for (const target of editorCandidates(path.extname(local).toLowerCase())) {
      try {
        await runOpen(target, local);
        return "";
      } catch {
        // Not installed, or it would not open the file — try
        // the next editor, and the default after the last one.
      }
    }
  }
  return deps.openDefault(local);
}
