// Unit tests for the setPluginEnabled in-flight guard
// (src/plugins/host.ts): two toggles for the same plugin
// must run one after the other, not interleaved. Without
// the guard, a disable landing while an enable was still
// persisting skipped its deactivate (nothing was active
// yet) and the enable then activated a plugin the enabled
// map says is off — persisted and active disagree. The
// mirror (enable landing mid-disable) leaves the map
// saying on while the plugin is off.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { PluginBridge, PluginHost, PluginManifest } from "bowerbird-plugin-api";

function manifest(id = "test-plugin"): PluginManifest {
  return {
    apiVersion: "2",
    id,
    name: "Test",
    version: "1.0.0",
    main: "main.js",
    permissions: [],
  };
}

describe("setPluginEnabled concurrency", () => {
  let bridge: PluginBridge;
  let host: PluginHost;
  let setPluginEnabled: (id: string, enabled: boolean) => Promise<void>;
  let initPlugins: (
    h: PluginHost,
    b: PluginBridge,
    firstParty?: Array<{ manifest: PluginManifest; module: { activate?: () => void | Promise<void>; deactivate?: () => void | Promise<void> } }>,
  ) => Promise<void>;
  let loaded: Map<string, { manifest: PluginManifest; active: boolean; failed: boolean }>;
  let activate: Mock<() => void>;
  let deactivate: Mock<() => void>;
  let persisted: boolean[];
  let releasePersist: () => void;
  let persistGate: Promise<void>;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("document", {
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({ style: {}, dataset: {}, classList: { add: () => {}, toggle: () => {} }, setAttribute: () => {}, addEventListener: () => {}, appendChild: () => {}, remove: () => {} }),
      head: { appendChild: () => {} },
    });
    persisted = [];
    persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
    const setEnabled = vi.fn(async (_id: string, enabled: boolean) => {
      persisted.push(enabled);
      await persistGate;
      return true;
    });
    bridge = {
      getAppSettings: async () => ({}),
      getPluginEnabled: async () => ({}),
      listPlugins: async () => [],
      claimPluginGateToken: async () => "test-token",
      setPluginEnabled: setEnabled,
    } as unknown as PluginBridge;
    host = { render: vi.fn(), toast: vi.fn() } as unknown as PluginHost;
    activate = vi.fn((): void => {});
    deactivate = vi.fn((): void => {});
    ({ setPluginEnabled, initPlugins } = await import("../../src/plugins/host"));
    ({ loaded } = await import("../../src/plugins/host-state"));
  });

  async function initWith(enabledMap: Record<string, boolean>): Promise<void> {
    (bridge.getPluginEnabled as unknown as () => Promise<Record<string, boolean>>) = async () => enabledMap;
    await initPlugins(host, bridge, [{ manifest: manifest(), module: { activate, deactivate } }]);
  }

  it("an enable followed by a disable ends disabled, not active", async () => {
    await initWith({ "test-plugin": false });
    expect(loaded.get("test-plugin")?.active).toBe(false);
    const p1 = setPluginEnabled("test-plugin", true);
    const p2 = setPluginEnabled("test-plugin", false);
    releasePersist();
    await Promise.all([p1, p2]);
    expect(persisted).toEqual([true, false]);
    expect(loaded.get("test-plugin")?.manifest.enabled).toBe(false);
    expect(loaded.get("test-plugin")?.active).toBe(false);
    expect(deactivate).toHaveBeenCalledTimes(1);
  });

  it("a disable followed by an enable ends enabled and active", async () => {
    await initWith({});
    expect(loaded.get("test-plugin")?.active).toBe(true);
    const p1 = setPluginEnabled("test-plugin", false);
    const p2 = setPluginEnabled("test-plugin", true);
    releasePersist();
    await Promise.all([p1, p2]);
    expect(persisted).toEqual([false, true]);
    expect(loaded.get("test-plugin")?.manifest.enabled).toBe(true);
    expect(loaded.get("test-plugin")?.active).toBe(true);
    expect(deactivate).toHaveBeenCalledTimes(1);
    // Once at boot, once for the re-enable: the enable must
    // not have been skipped because the disable was mid-flight.
    expect(activate).toHaveBeenCalledTimes(2);
  });

  it("a disable during init activation ends disabled, not active", async () => {
    // Without the shared chain, the disable lands while the
    // init activation is still running, sees nothing active,
    // skips its deactivate, and the activation then finishes
    // and leaves the plugin on while the map says off.
    let releaseActivate: () => void = () => {};
    const activateGate = new Promise<void>((resolve) => { releaseActivate = resolve; });
    const slowActivate = vi.fn(async () => { await activateGate; });
    const initPromise = initPlugins(host, bridge, [{ manifest: manifest(), module: { activate: slowActivate, deactivate } }]);
    await vi.waitFor(() => expect(slowActivate).toHaveBeenCalledTimes(1));
    const toggle = setPluginEnabled("test-plugin", false);
    // Release the persist gate while the activation is still
    // in flight: an unchained toggle would run to completion
    // now — persist, see nothing active, skip its deactivate —
    // and the activation finishing afterwards would leave the
    // plugin on while the map says off. With the shared chain
    // the toggle cannot run yet, so nothing has persisted.
    releasePersist();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(persisted).toEqual([]);
    releaseActivate();
    await Promise.all([initPromise, toggle]);
    expect(persisted).toEqual([false]);
    expect(loaded.get("test-plugin")?.manifest.enabled).toBe(false);
    expect(loaded.get("test-plugin")?.active).toBe(false);
    expect(deactivate).toHaveBeenCalledTimes(1);
  });

  it("a toggle for a plugin init has not reached yet waits for its activation", async () => {
    // User plugins are all registered before any of them
    // activates, so one can be toggled while init is still
    // on an earlier plugin. The init activations are enqueued
    // up front, so the toggle chains behind its own plugin's
    // activation instead of running ahead of it. Without the
    // up-front enqueue the toggle would persist off first and
    // the init loop would then skip the plugin on its
    // enabled check — the end state agrees, but the toggle
    // raced the activation instead of waiting for it. The
    // slow plugin's activation is gated on its stylesheet
    // load; both activations fail at the module import in
    // this environment (no plugin: scheme), which is why the
    // assertion is on the ordering — the toggle persists
    // nothing until the slow activation settles — and on the
    // fast plugin's init activation having run at all.
    let releaseStyle: () => void = () => {};
    const styleGate = new Promise<void>((resolve) => { releaseStyle = resolve; });
    const readPluginFile = vi.fn(async () => {
      await styleGate;
      return "";
    });
    (bridge as unknown as { readPluginFile: unknown }).readPluginFile = readPluginFile;
    (bridge as unknown as { listPlugins: unknown }).listPlugins = async () => [
      { ...manifest("slow-plugin"), styles: ["style.css"] },
      manifest("fast-plugin"),
    ];
    const initPromise = initPlugins(host, bridge);
    await vi.waitFor(() => expect(readPluginFile).toHaveBeenCalledTimes(1));
    const toggle = setPluginEnabled("fast-plugin", false);
    // The toggle waits for the fast plugin's init activation,
    // which is queued behind the slow one: nothing persisted yet.
    expect(persisted).toEqual([]);
    releaseStyle();
    releasePersist();
    await Promise.all([initPromise, toggle]);
    expect(persisted).toEqual([false]);
    // The fast plugin's init activation ran before the toggle
    // (it failed at the import, as the slow one did), rather
    // than the toggle pre-empting it.
    expect(loaded.get("fast-plugin")?.failed).toBe(true);
    expect(loaded.get("fast-plugin")?.manifest.enabled).toBe(false);
    expect(loaded.get("fast-plugin")?.active).toBe(false);
  });
});
