// Unit tests for the plugin install/enable gate (src/plugins/host.ts
// + electron/main.ts): the host claims a gate token at startup,
// before any plugin activates, and passes it on every enabled-map
// write, so a plugin calling the bridge directly — without the
// token — cannot enable or disable anything. A claim that returns
// nothing leaves toggles refusing instead of writing unguarded.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { PluginBridge, PluginHost, PluginManifest } from "bowerbird-plugin-api";
import * as coreBoard from "../../src/ui/board";
import * as coreDraw from "../../src/ui/drawing-tools";
import * as corePalette from "../../src/ui/command-palette";
import * as coreSettings from "../../src/ui/settings";
import * as coreCards from "../../src/ui/cards";
import * as coreToolbar from "../../src/ui/toolbar";
import * as coreTitlebar from "../../src/ui/titlebar";
import * as coreSearch from "../../src/ui/search";
import { FIRST_PARTY_PLUGIN_IDS } from "../../electron/first-party-ids";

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

describe("plugin enable/disable gate token", () => {
  let bridge: PluginBridge;
  let host: PluginHost;
  let setPluginEnabled: (id: string, enabled: boolean) => Promise<void>;
  let initPlugins: (
    h: PluginHost,
    b: PluginBridge,
    firstParty?: Array<{ manifest: PluginManifest; module: { activate?: () => void | Promise<void>; deactivate?: () => void | Promise<void> } }>,
  ) => Promise<void>;
  let setEnabled: Mock;
  let claimToken: Mock;
  let activate: Mock<() => void>;
  let deactivate: Mock<() => void>;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("document", {
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: () => ({ style: {}, dataset: {}, classList: { add: () => {}, toggle: () => {} }, setAttribute: () => {}, addEventListener: () => {}, appendChild: () => {}, remove: () => {} }),
      head: { appendChild: () => {} },
    });
    setEnabled = vi.fn(async () => true);
    claimToken = vi.fn(async () => "gate-token-123");
    bridge = {
      getAppSettings: async () => ({}),
      getPluginEnabled: async () => ({ "test-plugin": false }),
      listPlugins: async () => [],
      claimPluginGateToken: claimToken,
      setPluginEnabled: setEnabled,
    } as unknown as PluginBridge;
    host = { render: vi.fn(), toast: vi.fn() } as unknown as PluginHost;
    activate = vi.fn((): void => {});
    deactivate = vi.fn((): void => {});
    ({ setPluginEnabled, initPlugins } = await import("../../src/plugins/host"));
  });

  async function init(): Promise<void> {
    await initPlugins(host, bridge, [{ manifest: manifest(), module: { activate, deactivate } }]);
  }

  it("claims the token at startup and passes it on every toggle", async () => {
    await init();
    expect(claimToken).toHaveBeenCalledTimes(1);
    await setPluginEnabled("test-plugin", true);
    expect(setEnabled).toHaveBeenCalledWith("test-plugin", true, "gate-token-123");
    expect(activate).toHaveBeenCalledTimes(1);
    await setPluginEnabled("test-plugin", false);
    expect(setEnabled).toHaveBeenCalledWith("test-plugin", false, "gate-token-123");
    expect(deactivate).toHaveBeenCalledTimes(1);
  });

  it("refuses a toggle when no token was claimed", async () => {
    claimToken.mockResolvedValue(null);
    await init();
    await expect(setPluginEnabled("test-plugin", true)).rejects.toThrow("host gate token was not claimed");
    expect(setEnabled).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });
});

// The first-party id set must stay in step with the
// first-party list src/main.ts passes to initPlugins: an id
// missing from the set could be installed over, shadowing
// the built-in plugin on the next launch.
describe("first-party plugin ids stay in step", () => {
  it("matches the first-party manifests src/main.ts activates", () => {
    const activated = [
      coreBoard.manifest,
      coreDraw.manifest,
      corePalette.manifest,
      coreSettings.manifest,
      coreCards.manifest,
      coreToolbar.manifest,
      coreTitlebar.manifest,
      coreSearch.manifest,
    ].map((m) => m.id);
    expect([...FIRST_PARTY_PLUGIN_IDS].sort()).toEqual([...activated].sort());
  });
});
