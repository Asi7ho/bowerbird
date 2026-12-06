// Visual Library — the library's audio preview. One preview
// at a time, played through a plain Audio element (the core's
// audio player belongs to the board). Owns the playing Audio
// element, which card it is wired to, and the per-path
// duration cache. Wired to the board card's own markup —
// button.audio-play, div.audio-timeline, svg.audio-wave —
// the controls the card renders, not the old tile/seek
// inputs the renderer no longer emits.
import type { Item, PluginContext } from "bowerbird-plugin-api";

let libAudio: HTMLAudioElement | null = null;
let libAudioItemId: number | null = null;
let libAudioBtn: HTMLButtonElement | null = null;
let libAudioTimeline: HTMLElement | null = null;
let libAudioDur: Element | null = null;
let libAudioWave: Element | null = null;
// A seek asked for before the metadata loaded: applied on
// loadedmetadata instead of being lost.
let libAudioPendingFrac: number | null = null;
// A drag-scrub in progress: the card id and the element whose
// width maps to the duration — the wave itself, or the
// timeline's track (not the whole row, whose time labels
// flank it). Pointermove keeps seeking without re-hitting
// the card.
let libAudioScrub: { id: number; el: Element } | null = null;

// The board card's own play/pause icons (src/ui/cards.ts):
// the same two glyphs, so a preview reads as the card it is.
const AUDIO_PLAY_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>`;
const AUDIO_PAUSE_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>`;

// Audio durations by path, for the session: every
// library re-render used to spawn a throwaway Audio
// element per audio card just to read its duration, so
// a board with several audio cards re-fetched metadata
// on every board change. A path's duration does not
// change while the app runs.
const libAudioDurations = new Map<string, number>();

export function getLibAudioItemId(): number | null {
  return libAudioItemId;
}

export function hasLibAudio(): boolean {
  return libAudio !== null;
}

function formatAudioTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function setBtnPlaying(btn: HTMLButtonElement, playing: boolean): void {
  btn.innerHTML = playing ? AUDIO_PAUSE_SVG : AUDIO_PLAY_SVG;
  btn.setAttribute("aria-label", playing ? "Pause audio" : "Play audio");
  btn.setAttribute("aria-pressed", String(playing));
}

// The waveform is the progress display, as on the board:
// while the audio plays, the bars up to the playback
// position turn dark. Only the played class moves, a few
// times a second — no re-render.
function paintWaveProgress(wave: Element, pct: number): void {
  const bars = wave.querySelectorAll("rect[data-i]");
  const cut = Math.floor(pct * bars.length);
  bars.forEach((b) => {
    const i = Number((b as HTMLElement).dataset.i);
    b.classList.toggle("played", i < cut);
  });
}

// The timeline is the progress display too: the track fill
// grows and the current time advances, in place.
function paintTimelineProgress(tl: Element, pct: number, cur: number): void {
  const fill = tl.querySelector(".audio-track-fill") as HTMLElement | null;
  if (fill) fill.style.width = `${(pct * 100).toFixed(1)}%`;
  const now = tl.querySelector(".audio-time-current") as HTMLElement | null;
  if (now) now.textContent = formatAudioTime(cur);
  tl.setAttribute("aria-valuenow", String(Math.round(pct * 100)));
}

function paintLibAudioProgress(): void {
  if (!libAudio) return;
  const dur = libAudio.duration;
  if (!isFinite(dur) || dur <= 0) return;
  const pct = Math.min(1, Math.max(0, libAudio.currentTime / dur));
  if (libAudioTimeline) paintTimelineProgress(libAudioTimeline, pct, libAudio.currentTime);
  if (libAudioWave) paintWaveProgress(libAudioWave, pct);
}

export function stopLibraryAudio(): void {
  if (libAudio) libAudio.pause();
  libAudio = null;
  libAudioItemId = null;
  libAudioBtn = null;
  libAudioTimeline = null;
  libAudioDur = null;
  libAudioWave = null;
  libAudioPendingFrac = null;
  libAudioScrub = null;
}

export function rewireLibraryAudio(containers: Array<HTMLElement | null>): void {
  // After a re-render, point the playing preview's
  // controls at the fresh DOM, so the preview keeps
  // playing and its controls keep working instead of
  // going dead on detached nodes.
  if (!libAudio || libAudioItemId === null) return;
  const wrap = containers
    .map((c) => c && c.querySelector(`[data-board-id="${libAudioItemId}"]`))
    .find(Boolean);
  if (!wrap) {
    libAudioBtn = null;
    libAudioTimeline = null;
      libAudioDur = null;
    libAudioWave = null;
    return;
  }
  libAudioBtn = wrap.querySelector("button.audio-play");
  libAudioTimeline = wrap.querySelector(".audio-timeline");
  libAudioDur = wrap.querySelector(".audio-time-total");
  libAudioWave = wrap.querySelector("[data-audio-wave]");
  if (libAudioBtn) setBtnPlaying(libAudioBtn, !libAudio.paused);
  if (libAudioDur && isFinite(libAudio.duration)) libAudioDur.textContent = formatAudioTime(libAudio.duration);
  paintLibAudioProgress();
}

export function playLibraryAudio(api: PluginContext, item: Item, btn: HTMLButtonElement, wrap: HTMLElement): void {
  // Only audio cards have a play button; the guard is the
  // type narrowing, not a behaviour change.
  if (!("Audio" in item.kind)) return;
  const path = item.kind.Audio.path;
  if (libAudioItemId === item.id && libAudio) {
    if (libAudio.paused) {
      libAudio.play().catch(() => undefined);
      setBtnPlaying(btn, true);
    } else {
      libAudio.pause();
      setBtnPlaying(btn, false);
    }
    return;
  }
  if (libAudio) {
    libAudio.pause();
    if (libAudioBtn && libAudioBtn.isConnected) setBtnPlaying(libAudioBtn, false);
  }
  const url = api.files.fileUrl(path);
  const audio = new Audio(url);
  libAudio = audio;
  libAudioItemId = item.id;
  libAudioBtn = btn;
  libAudioTimeline = wrap.querySelector(".audio-timeline");
  libAudioDur = wrap.querySelector(".audio-time-total");
  libAudioWave = wrap.querySelector("[data-audio-wave]");
  const cached = api.media.getAudioDuration(path);
  if (libAudioDur && cached !== undefined && isFinite(cached)) libAudioDur.textContent = formatAudioTime(cached);
  audio.addEventListener("loadedmetadata", () => {
    if (libAudioDur && libAudioDur.isConnected) libAudioDur.textContent = formatAudioTime(audio.duration);
    if (libAudioPendingFrac !== null && isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = libAudioPendingFrac * audio.duration;
      libAudioPendingFrac = null;
      paintLibAudioProgress();
    }
  });
  audio.addEventListener("timeupdate", () => {
    paintLibAudioProgress();
  });
  audio.addEventListener("ended", () => {
    if (libAudioBtn && libAudioBtn.isConnected) setBtnPlaying(libAudioBtn, false);
    stopLibraryAudio();
  });
  audio.play().catch(() => undefined);
  setBtnPlaying(btn, true);
}

// Move the playing preview's playhead to a fraction of the
// duration. Only the card that is playing seeks.
export function seekLibAudioFraction(itemId: number, frac: number): void {
  if (libAudioItemId !== itemId || !libAudio) return;
  const f = Math.min(1, Math.max(0, frac));
  if (isFinite(libAudio.duration) && libAudio.duration > 0) {
    libAudio.currentTime = f * libAudio.duration;
    paintLibAudioProgress();
  } else {
    libAudioPendingFrac = f;
  }
}

// Step the playing preview's playhead by seconds, clamped
// to the duration. Arrow keys on the timeline or wave.
export function seekLibAudioStep(itemId: number, deltaSec: number): void {
  if (libAudioItemId !== itemId || !libAudio) return;
  if (!isFinite(libAudio.duration) || libAudio.duration <= 0) return;
  libAudio.currentTime = Math.min(libAudio.duration, Math.max(0, libAudio.currentTime + deltaSec));
  paintLibAudioProgress();
}

// Wire an audio card's own controls: the play button
// toggles, and the wave and the timeline are both seek
// controls — pointerdown seeks and dragging across them
// scrubs, arrow keys step. The card the controls belong
// to is the one that plays; the board's own card is
// untouched.
export function bindLibAudioControls(api: PluginContext, wrap: HTMLElement, item: Item): void {
  if (!("Audio" in item.kind)) return;
  const btn = wrap.querySelector<HTMLButtonElement>("button.audio-play");
  if (btn) {
    btn.addEventListener("click", () => playLibraryAudio(api, item, btn, wrap));
  }
  const seekTargets = Array.from(wrap.querySelectorAll<HTMLElement>("[data-audio-wave], [data-audio-timeline]"));
  for (const target of seekTargets) {
    target.addEventListener("pointerdown", (e: PointerEvent) => {
      // The seek range is the wave itself, or the
      // timeline's track — not the whole row, whose time
      // labels flank it.
      const el = target.classList.contains("audio-timeline")
        ? (target.querySelector(".audio-track") ?? target)
        : target;
      const r = el.getBoundingClientRect();
      if (r.width <= 0) return;
      e.preventDefault();
      libAudioScrub = { id: item.id, el };
      seekLibAudioFraction(item.id, (e.clientX - r.left) / r.width);
      const onMove = (me: PointerEvent) => {
        if (!libAudioScrub) return;
        const r2 = libAudioScrub.el.getBoundingClientRect();
        if (r2.width <= 0) return;
        seekLibAudioFraction(item.id, (me.clientX - r2.left) / r2.width);
      };
      const onUp = () => {
        libAudioScrub = null;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
    target.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      // Arrow keys seek here instead of nudging the
      // selection: this handler runs before the window
      // handler, and stopping it keeps the arrows.
      e.preventDefault();
      e.stopPropagation();
      const step = e.shiftKey ? 10 : 5;
      seekLibAudioStep(item.id, e.key === "ArrowRight" ? step : -step);
    });
  }
}

export function loadLibraryAudioDuration(api: PluginContext, wrap: HTMLElement, item: Item): void {
  const dur = wrap.querySelector(".audio-time-total");
  if (!dur || dur.textContent !== "–:––") return;
  // Only audio cards carry a duration element; the
  // guard is the type narrowing, not a behaviour change.
  if (!("Audio" in item.kind)) return;
  const path = item.kind.Audio.path;
  const cached = libAudioDurations.get(path) ?? api.media.getAudioDuration(path);
  if (cached !== undefined && isFinite(cached)) {
    dur.textContent = formatAudioTime(cached);
    return;
  }
  const audio = new Audio(api.files.fileUrl(path));
  audio.addEventListener("loadedmetadata", () => {
    libAudioDurations.set(path, audio.duration);
    if (wrap.isConnected && dur.isConnected) dur.textContent = formatAudioTime(audio.duration);
  });
  audio.addEventListener("error", () => { });
}
