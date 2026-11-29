// Unit tests for the colour wheel (plugins/colours/wheel.ts):
// hue round the wheel, saturation centre to edge, drawn
// pixel by pixel at lightness 50%. The wheel only reports
// picks and moves its marker — the caller owns the colour.
// No jsdom in this repo: the document, canvas and window
// are stubbed by hand, like the other DOM-touching tests.
import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeCtx {
  createImageData: (w: number, h: number) => { width: number; height: number; data: Uint8ClampedArray };
  putImageData: ReturnType<typeof vi.fn>;
}

type TestCtx = FakeCtx & { puts: Array<{ data: Uint8ClampedArray; width: number; height: number }> };

interface FakeEl {
  tagName: string;
  className: string;
  style: Record<string, string>;
  children: FakeEl[];
  setAttribute: ReturnType<typeof vi.fn>;
  appendChild: (child: FakeEl) => FakeEl;
  addEventListener: (type: string, fn: (e: unknown) => void) => void;
  removeEventListener: ReturnType<typeof vi.fn>;
  dispatch: (type: string, e: unknown) => void;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  getContext?: (kind: string) => FakeCtx | null;
  width: number;
  height: number;
}

function makeCtx(): TestCtx {
  const puts: Array<{ data: Uint8ClampedArray; width: number; height: number }> = [];
  return {
    puts,
    createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: vi.fn((img: { data: Uint8ClampedArray; width: number; height: number }) => {
      puts.push(img);
    }),
  };
}

function makeEl(tag: string, ctx?: FakeCtx): FakeEl {
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const el: FakeEl = {
    tagName: tag.toUpperCase(),
    className: "",
    style: {},
    children: [],
    setAttribute: vi.fn(),
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: vi.fn((type: string, fn: (e: unknown) => void) => {
      listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn));
    }),
    dispatch(type, e) {
      for (const fn of listeners.get(type) ?? []) fn(e);
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 180, height: 180 }),
    width: 0,
    height: 0,
  };
  if (ctx) el.getContext = () => ctx;
  return el;
}

describe("createWheel", () => {
  let createWheel: (onPick: (h: number, s: number) => void, onSettle?: () => void) => { element: FakeEl; setMarker: (h: number, s: number) => void };
  let canvases: FakeEl[];
  let ctxs: TestCtx[];
  let windowListeners: Map<string, Array<(e: unknown) => void>>;
  let rafCallbacks: Array<() => void>;

  beforeEach(async () => {
    vi.resetModules();
    canvases = [];
    ctxs = [];
    windowListeners = new Map();
    rafCallbacks = [];
    vi.stubGlobal("window", {
      devicePixelRatio: 1,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
      removeEventListener: vi.fn((type: string, fn: (e: unknown) => void) => {
        windowListeners.set(type, (windowListeners.get(type) ?? []).filter((f) => f !== fn));
      }),
    });
    vi.stubGlobal("document", {
      createElement: (tag: string) => {
        if (tag === "canvas") {
          const ctx = makeCtx();
          ctxs.push(ctx);
          const el = makeEl(tag, ctx);
          canvases.push(el);
          return el;
        }
        return makeEl(tag);
      },
    });
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => {
      rafCallbacks.push(fn);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    ({ createWheel } = (await import("../../plugins/colours/wheel")) as unknown as {
      createWheel: typeof createWheel;
    });
  });

  function runRaf(): void {
    const cbs = rafCallbacks.splice(0);
    for (const cb of cbs) cb();
  }

  it("builds a labelled 180px wheel with a marker", () => {
    const { element } = createWheel(() => {});
    expect(element.className).toBe("col-wheel-wrap");
    expect(element.children).toHaveLength(2);
    const [canvas, marker] = element.children;
    expect(canvas.className).toBe("col-wheel");
    expect(canvas.width).toBe(180);
    expect(canvas.height).toBe(180);
    expect(canvas.style.width).toBe("180px");
    expect(canvas.setAttribute).toHaveBeenCalledWith("aria-label", expect.stringContaining("Color wheel"));
    expect(marker.className).toBe("col-marker");
  });

  it("paints a red top, a grey centre and transparent corners", () => {
    createWheel(() => {});
    expect(ctxs).toHaveLength(1);
    const img = ctxs[0].puts[0];
    const px = (x: number, y: number): [number, number, number, number] => {
      const i = (y * img.width + x) * 4;
      return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
    };
    // Top centre: hue 0, full saturation — red.
    expect(px(90, 0)).toEqual([255, 0, 0, 255]);
    // Centre: saturation 0 — mid grey.
    expect(px(90, 90)).toEqual([128, 128, 128, 255]);
    // Corner: outside the wheel — transparent.
    expect(px(0, 0)[3]).toBe(0);
  });

  it("reports the pick for a pointerdown on the wheel", () => {
    const onPick = vi.fn();
    const { element } = createWheel(onPick);
    // Top of the wheel: hue 0, full saturation.
    element.dispatch("pointerdown", { clientX: 90, clientY: 0 });
    expect(onPick).toHaveBeenCalledWith(0, 100);
    // Right edge: hue 90, full saturation.
    element.dispatch("pointerdown", { clientX: 180, clientY: 90 });
    expect(onPick).toHaveBeenCalledWith(90, 100);
    // Centre: no saturation.
    element.dispatch("pointerdown", { clientX: 90, clientY: 90 });
    expect(onPick).toHaveBeenCalledWith(90, 0);
  });

  it("coalesces a drag to one pick per animation frame and settles on release", () => {
    const onPick = vi.fn();
    const onSettle = vi.fn();
    const { element } = createWheel(onPick, onSettle);
    element.dispatch("pointerdown", { clientX: 90, clientY: 0 });
    expect(onPick).toHaveBeenCalledTimes(1);
    const moves = windowListeners.get("pointermove")!;
    expect(moves).toHaveLength(1);
    moves[0]({ clientX: 180, clientY: 90 });
    moves[0]({ clientX: 90, clientY: 180 });
    // Nothing more until the frame runs; then only the latest point.
    expect(onPick).toHaveBeenCalledTimes(1);
    runRaf();
    expect(onPick).toHaveBeenCalledTimes(2);
    expect(onPick).toHaveBeenLastCalledWith(180, 100);
    windowListeners.get("pointerup")![0]({});
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(windowListeners.get("pointermove")).toHaveLength(0);
  });

  it("moves the marker to the picked colour", () => {
    const { element, setMarker } = createWheel(() => {});
    const [, marker] = element.children;
    // Hue 0, full saturation: top of the wheel.
    setMarker(0, 100);
    expect(marker.style.left).toBe("90px");
    expect(marker.style.top).toBe("0px");
    // Hue 90, half saturation: halfway to the right edge.
    setMarker(90, 50);
    expect(marker.style.left).toBe("135px");
    expect(marker.style.top).toBe("90px");
  });

  it("reuses the cached wheel pixels for a second wheel of the same size", () => {
    createWheel(() => {});
    const firstImg = ctxs[0].puts[0];
    createWheel(() => {});
    expect(ctxs).toHaveLength(2);
    expect(ctxs[1].puts).toHaveLength(1);
    expect(ctxs[1].puts[0]).toBe(firstImg);
  });
});
