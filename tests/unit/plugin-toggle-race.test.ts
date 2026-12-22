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

function manifest(): PluginManifest {
  return {
    apiVersion: "2",
    id: "test-plugin",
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
  let loaded: Map<string, { manifest: PluginManifest; active: boolean }>;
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
});
