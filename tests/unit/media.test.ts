// Media: audio time, playback state, seek, duration and
// peaks probing, the FileCard/Video/UrlCard size heals,
// clearBoardCaches and the transcribe path. The PDF
// document/render paths need PDF.js and a real DOM canvas,
// so they stay untested here.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  fileCardHeightForWidth,
  fileCardPreviewHeight,
  linkCardHeightForWidth,
  videoCardHeightForWidth,
} from "../../src/backend/live-import";
import type { Board } from "../../src/backend/model";
import type { Media } from "../../src/backend/media";

let failAppFileAudio = false;
let rejectPlay = false;
let decodeCalls = 0;

class FakeAudio {
  src: string;
  preload = "";
  duration = 125;
  currentTime = 0;
  readyState = 4;
  paused = true;
  playCalls = 0;
  onloadedmetadata: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onended: (() => void) | null = null;
  constructor(src: string) {
    this.src = src;
    queueMicrotask(() => {
      if (this.src.startsWith("data:")) this.onloadedmetadata?.();
      else if (failAppFileAudio) this.onerror?.();
      else this.onloadedmetadata?.();
    });
  }
  play(): Promise<void> {
    this.playCalls++;
    if (rejectPlay) return Promise.reject(new Error("nope"));
    this.paused = false;
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }
}

class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 800;
  naturalHeight = 400;
  private _src = "";
  set src(v: string) {
    this._src = v;
    queueMicrotask(() => this.onload?.());
  }
  get src() {
    return this._src;
  }
}

class FakeAudioContext {
  async decodeAudioData(_bytes: ArrayBuffer): Promise<any> {
    decodeCalls++;
    return {
      numberOfChannels: 1,
      length: 1000,
      duration: 1000 / 44100,
      getChannelData: () => new Float32Array(1000).fill(0.5),
    };
  }
  async close(): Promise<void> {}
}

class FakeOfflineAudioContext {
  constructor(_ch: number, _len: number, _rate: number) {}
  destination = {};
  createBufferSource() {
    return { buffer: null, connect: () => {}, start: () => {} };
  }
  async startRendering(): Promise<any> {
    return { getChannelData: () => new Float32Array(10).fill(0.1) };
  }
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe("media", () => {
  let board: Board;
  let media: Media;
  let toast: Mock<(msg: string) => void>;
  let requestRender: Mock<() => void>;
  let saveWithoutUndo: Mock<() => void>;
  let durEl: { textContent: string };

  beforeEach(async () => {
    vi.resetModules();
    failAppFileAudio = false;
    rejectPlay = false;
    decodeCalls = 0;
    board = {
      items: [
        {
          id: 3, pos: { x: 0, y: 0 }, size: { w: 300, h: 104 }, group: null,
          kind: { Audio: { path: "assets/song.mp3" } },
        },
      ],
      camera: { x: 0, y: 0, zoom: 1 },
      next_id: 4,
      next_group: 0,
      bg: "#ffffff",
      grid: "Dots",
    } as unknown as Board;
    toast = vi.fn((_msg: string) => {});
    requestRender = vi.fn(() => {});
    saveWithoutUndo = vi.fn(() => {});
    durEl = { textContent: "" };
    vi.stubGlobal("window", {
      bowerbird: {
        fileUrl: (p: string) => `app-file://localhost/${p}`,
        readFileBase64: async () => ({ mime: "audio/mpeg", base64: "AAAA" }),
        checkFile: async () => ({ exists: true, size: 100, mtimeMs: 500 }),
        transcribeAudio: async () => "hello transcript",
      },
      addEventListener: () => {},
    });
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("Image", FakeImage);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
    vi.stubGlobal("fetch", async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) }));
    const mod = await import("../../src/backend/media");
    media = mod.createMedia({
      getBoard: () => board,
      getBoardGeneration: () => 1,
      bumpSearchVersion: vi.fn(),
      requestSearchUpdate: vi.fn(),
      requestRender,
      saveWithoutUndo,
      getCardsEl: () =>
        ({
          querySelector: (sel: string) => (sel === '[data-audio-dur="3"]' ? durEl : null),
          querySelectorAll: () => [],
        }) as any,
      toast,
    });
  });

  it("formatAudioTime formats minutes and seconds, and dashes the unknown", () => {
    expect(media.formatAudioTime(0)).toBe("0:00");
    expect(media.formatAudioTime(5)).toBe("0:05");
    expect(media.formatAudioTime(65)).toBe("1:05");
    expect(media.formatAudioTime(600)).toBe("10:00");
    expect(media.formatAudioTime(3599)).toBe("59:59");
    expect(media.formatAudioTime(Number.NaN)).toBe("–:––");
    expect(media.formatAudioTime(-1)).toBe("–:––");
    expect(media.formatAudioTime(Number.POSITIVE_INFINITY)).toBe("–:––");
  });

  it("playVideo tracks the live video card and clearBoardCaches clears it", () => {
    expect(media.getVideoState()).toEqual({ id: null });
    media.playVideo(7);
    expect(media.getVideoState()).toEqual({ id: 7 });
    expect(requestRender).toHaveBeenCalled();
    media.playVideo(9);
    expect(media.getVideoState()).toEqual({ id: 9 });
    media.clearBoardCaches();
    expect(media.getVideoState()).toEqual({ id: null });
  });

  it("toggleAudio starts playback and a second toggle pauses it", async () => {
    media.toggleAudio(3, "assets/song.mp3");
    const first = media.getAudioState();
    expect(first.id).toBe(3);
    expect(first.el).not.toBeNull();
    expect((first.el as unknown as FakeAudio).paused).toBe(false);
    media.toggleAudio(3, "assets/song.mp3");
    expect((media.getAudioState().el as unknown as FakeAudio).paused).toBe(true);
    expect(requestRender).toHaveBeenCalled();
  });

  it("toggleAudio resumes the same paused element instead of starting over", async () => {
    media.toggleAudio(3, "assets/song.mp3");
    const el = media.getAudioState().el as unknown as FakeAudio;
    media.toggleAudio(3, "assets/song.mp3");
    expect(el.paused).toBe(true);
    media.toggleAudio(3, "assets/song.mp3");
    expect(media.getAudioState().el).toBe(el);
    expect(el.paused).toBe(false);
    expect(el.playCalls).toBe(2);
  });

  it("toggleAudio on another card pauses the old one and starts the new", () => {
    media.toggleAudio(3, "assets/song.mp3");
    const old = media.getAudioState().el as unknown as FakeAudio;
    media.toggleAudio(4, "assets/other.mp3");
    expect(old.paused).toBe(true);
    expect(media.getAudioState().id).toBe(4);
  });

  it("a failed play clears the playing state and says so", async () => {
    rejectPlay = true;
    media.toggleAudio(3, "assets/song.mp3");
    await settle();
    expect(media.getAudioState().id).toBeNull();
    expect(toast).toHaveBeenCalledWith("Could not play audio: Error: nope");
  });

  it("stopAudio pauses and clears the audio state", () => {
    media.toggleAudio(3, "assets/song.mp3");
    const el = media.getAudioState().el as unknown as FakeAudio;
    media.stopAudio();
    expect(el.paused).toBe(true);
    expect(media.getAudioState()).toEqual({ el: null, id: null });
  });

  it("seekAudioTo on a silent card loads it paused at that time", async () => {
    media.seekAudioTo(3, "assets/song.mp3", 30);
    await settle();
    const state = media.getAudioState();
    expect(state.id).toBe(3);
    expect((state.el as unknown as FakeAudio).currentTime).toBe(30);
  });

  it("seekAudioTo on the playing card seeks it directly", () => {
    media.toggleAudio(3, "assets/song.mp3");
    media.seekAudioTo(3, "assets/song.mp3", 45);
    expect((media.getAudioState().el as unknown as FakeAudio).currentTime).toBe(45);
  });

  it("loadAudioDuration records the duration and paints it on the card", async () => {
    media.loadAudioDuration(3, "assets/song.mp3");
    await settle();
    expect(media.audioDurations.get("assets/song.mp3")).toBe(125);
    expect(durEl.textContent).toBe("2:05");
  });

  it("loadAudioDuration falls back to a data URL when the app-file load fails", async () => {
    failAppFileAudio = true;
    media.loadAudioDuration(3, "assets/song.mp3");
    await settle();
    expect(media.audioDurations.get("assets/song.mp3")).toBe(125);
    expect(media.mediaDataUrls.get("assets/song.mp3")).toMatch(/^data:audio\/mpeg;base64,/);
  });

  it("loadAudioPeaks decodes once and caches 100 bars", async () => {
    expect(media.getAudioPeaks("assets/song.mp3")).toBeUndefined();
    await media.loadAudioPeaks(3, "assets/song.mp3");
    const peaks = media.getAudioPeaks("assets/song.mp3");
    expect(peaks).toHaveLength(100);
    expect(peaks!.every((p) => p >= 0 && p <= 1)).toBe(true);
    await media.loadAudioPeaks(3, "assets/song.mp3");
    expect(decodeCalls).toBe(1);
  });

  it("loadFileCardSize heals a card still at the stale height", async () => {
    const staleH = Math.round(fileCardPreviewHeight(800, 400, 360 - 24) + 70);
    const correctH = fileCardHeightForWidth(800, 400, 360);
    board.items.push({
      id: 5, pos: { x: 0, y: 0 }, size: { w: 360, h: staleH }, group: null,
      kind: { FileCard: { path: "assets/art.psd", size_bytes: 10, format: "psd", preview: "assets/art-preview.png" } },
    } as any);
    // A hand-resized card sharing the preview stays alone.
    board.items.push({
      id: 6, pos: { x: 0, y: 0 }, size: { w: 360, h: 500 }, group: null,
      kind: { FileCard: { path: "assets/art.psd", size_bytes: 10, format: "psd", preview: "assets/art-preview.png" } },
    } as any);
    media.loadFileCardSize("assets/art-preview.png");
    await settle();
    expect(board.items[1].size.h).toBe(correctH);
    expect(board.items[2].size.h).toBe(500);
    expect(saveWithoutUndo).toHaveBeenCalled();
  });

  it("loadVideoCardSize heals a card still at the stale 16:9 height", async () => {
    board.items.push({
      id: 5, pos: { x: 0, y: 0 }, size: { w: 360, h: 203 }, group: null,
      kind: { Video: { source: "assets/clip.mp4", remote: false, size_bytes: 10, poster: "assets/poster.jpg" } },
    } as any);
    media.loadVideoCardSize("assets/poster.jpg");
    await settle();
    expect(board.items[1].size.h).toBe(videoCardHeightForWidth(800, 400, 360));
    expect(saveWithoutUndo).toHaveBeenCalled();
  });

  it("loadLinkCardSize heals a card still at the stale 320x300 size", async () => {
    board.items.push({
      id: 5, pos: { x: 0, y: 0 }, size: { w: 320, h: 300 }, group: null,
      kind: { UrlCard: { url: "https://example.com", title: "T", description: null, image: "https://img.example/x.png", icon: null } },
    } as any);
    media.loadLinkCardSize("https://img.example/x.png");
    await settle();
    expect(board.items[1].size.h).toBe(linkCardHeightForWidth(800, 400, 320));
    expect(saveWithoutUndo).toHaveBeenCalled();
  });

  it("clearBoardCaches drops durations, peaks and the live video, but audio keeps playing", async () => {
    media.toggleAudio(3, "assets/song.mp3");
    media.loadAudioDuration(3, "assets/song.mp3");
    await media.loadAudioPeaks(3, "assets/song.mp3");
    media.playVideo(7);
    media.clearBoardCaches();
    expect(media.audioDurations.size).toBe(0);
    expect(media.getAudioPeaks("assets/song.mp3")).toBeUndefined();
    expect(media.getVideoState()).toEqual({ id: null });
    // Only the video live-card is cleared: the audio element
    // is not part of the board caches, so it keeps playing.
    expect(media.getAudioState().id).toBe(3);
  });

  it("transcribeAudio decodes and returns the transcript", async () => {
    const text = await media.transcribeAudio(new Blob([new Uint8Array([1, 2, 3])]));
    expect(text).toBe("hello transcript");
    expect(decodeCalls).toBe(1);
  });
});
