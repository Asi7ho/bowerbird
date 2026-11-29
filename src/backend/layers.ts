import type { Board, Item, Layer } from "bowerbird-plugin-api";

// ---------------------------------------------------------------- layers
// Paint order, visibility and lock of a board's items.

export const DEFAULT_LAYER_ID = "default";
export const DEFAULT_LAYER_NAME = "Default";

export function defaultLayer(): Layer {
  return { id: DEFAULT_LAYER_ID, name: DEFAULT_LAYER_NAME, visible: true, locked: false };
}

export function layerById(board: Board, id: string): Layer | undefined {
  return board.layers?.find((l) => l.id === id);
}

// The layer an item sits on: its `layer` field, or the
// default when it has none (an old board, or an item added
// before layers existed).
export function itemLayerId(item: Item): string {
  return item.layer ?? DEFAULT_LAYER_ID;
}

export function isLayerVisible(board: Board, layerId: string): boolean {
  const layer = layerById(board, layerId);
  // A layer the board does not know (a board mid-edit, or
  // one healed before its layer existed) is visible: an
  // item is never hidden by a missing record.
  return layer ? layer.visible : true;
}

export function isItemVisible(board: Board, item: Item): boolean {
  return isLayerVisible(board, itemLayerId(item));
}

export function isItemLocked(board: Board, item: Item): boolean {
  return layerById(board, itemLayerId(item))?.locked ?? false;
}

// Paint-order index of a layer: its place in the layers
// array. An unknown layer id paints with the default
// layer, so it is never lost off the bottom.
export function layerIndex(board: Board, layerId: string): number {
  const layers = board.layers ?? [];
  const i = layers.findIndex((l) => l.id === layerId);
  if (i >= 0) return i;
  const d = layers.findIndex((l) => l.id === DEFAULT_LAYER_ID);
  return d >= 0 ? d : 0;
}

// Items in paint order: layers bottom-to-top, board order
// within a layer. A stable sort, so items on one layer
// keep the order they have in board.items.
export function sortItemsByLayer(board: Board, items: Item[]): Item[] {
  return [...items].sort((a, b) => layerIndex(board, itemLayerId(a)) - layerIndex(board, itemLayerId(b)));
}

// Layers and per-board plugin data, healed on load —
// in memory only. Every item ends on a layer that exists,
// the default layer is always first, and extensions is
// always an object.
export function healLayers(board: Board): void {
  const layers = Array.isArray(board.layers) ? board.layers : [];
  const seen = new Set<string>();
  const kept: Layer[] = [];
  for (const l of layers) {
    if (!l || typeof l.id !== "string" || seen.has(l.id)) continue;
    seen.add(l.id);
    kept.push({
      id: l.id,
      name: typeof l.name === "string" && l.name.trim() ? l.name : l.id,
      visible: l.visible !== false,
      locked: l.locked === true,
    });
  }
  if (!seen.has(DEFAULT_LAYER_ID)) {
    kept.unshift(defaultLayer());
    seen.add(DEFAULT_LAYER_ID);
  }
  board.layers = kept;
  for (const it of board.items) {
    if (typeof it.layer !== "string" || !seen.has(it.layer)) it.layer = DEFAULT_LAYER_ID;
  }
  if (!board.extensions || typeof board.extensions !== "object" || Array.isArray(board.extensions)) {
    board.extensions = {};
  }
}

export function nextLayerId(board: Board): string {
  let n = 0;
  for (const l of board.layers ?? []) {
    const m = /^layer-(\d+)$/.exec(l.id);
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `layer-${n + 1}`;
}

export function createLayer(board: Board, name?: string): Layer {
  const layers = (board.layers ??= [defaultLayer()]);
  const id = nextLayerId(board);
  const trimmed = name?.trim();
  const layer: Layer = { id, name: trimmed ? trimmed : `Layer ${layers.length + 1}`, visible: true, locked: false };
  layers.push(layer);
  return layer;
}

export function renameLayer(board: Board, id: string, name: string): boolean {
  const layer = layerById(board, id);
  const trimmed = name.trim();
  if (!layer || !trimmed) return false;
  layer.name = trimmed;
  return true;
}

export function moveLayer(board: Board, id: string, toIndex: number): boolean {
  const layers = board.layers ?? [];
  const from = layers.findIndex((l) => l.id === id);
  if (from < 0) return false;
  const [layer] = layers.splice(from, 1);
  const clamped = Math.max(0, Math.min(toIndex, layers.length));
  layers.splice(clamped, 0, layer);
  return true;
}

export function setLayerVisible(board: Board, id: string, visible: boolean): boolean {
  const layer = layerById(board, id);
  if (!layer) return false;
  layer.visible = visible;
  return true;
}

export function setLayerLocked(board: Board, id: string, locked: boolean): boolean {
  const layer = layerById(board, id);
  if (!layer) return false;
  layer.locked = locked;
  return true;
}

// Deleting a layer moves its items onto the default layer,
// so nothing is lost with it. The default layer cannot be
// deleted: every board keeps somewhere for its items.
export function deleteLayer(board: Board, id: string): boolean {
  if (id === DEFAULT_LAYER_ID) return false;
  const layers = board.layers ?? [];
  if (!layers.some((l) => l.id === id)) return false;
  board.layers = layers.filter((l) => l.id !== id);
  for (const it of board.items) {
    if (itemLayerId(it) === id) it.layer = DEFAULT_LAYER_ID;
  }
  return true;
}
