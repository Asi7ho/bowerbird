// Ids the app's own first-party plugins hold (src/main.ts,
// initPlugins). listPlugins only sees plugin folders, so a
// first-party id is invisible to the clash check — without
// this, installing over one would shadow it on the next
// launch, and the routing gate relies on the palette id
// belonging only to the palette. Keep this in step with the
// first-party list in src/main.ts; the install-gate unit
// tests enforce it.
export const FIRST_PARTY_PLUGIN_IDS = new Set([
  "core-board",
  "core-draw",
  "command-palette",
  "core-settings",
  "core-cards",
  "core-toolbar",
  "core-titlebar",
  "core-search",
]);
