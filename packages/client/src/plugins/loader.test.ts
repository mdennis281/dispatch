import { beforeEach, describe, it, expect, vi } from "vitest";
import type { ClientHost, PluginInfo, PluginInstance } from "@dispatch/shared";
import { createClientHost } from "./host.js";
import { ClientPlugins, clientModuleOf, loadable, type LoadDeps } from "./loader.js";
import { replacing } from "./replacing.js";
import { GROUP_HOME, useLayout } from "../stores/layout.js";
import { resetSlots, useSlots } from "./slots.js";
import { unloadable } from "./unload.js";
import { setView, useView } from "../stores/view.js";

function row(id: string, extra: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id,
    name: id,
    dir: `/plugins/${id}`,
    status: "active",
    enabled: true,
    capabilities: ["ui"],
    hasServer: false,
    clientUrl: `/plugins/${id}/index.js`,
    settings: {},
    origin: "unknown",
    ...extra,
  };
}

function deps(rows: PluginInfo[], modules: Record<string, unknown>): LoadDeps & { toasts: string[]; installs: number; hosts: string[] } {
  const d = {
    toasts: [] as string[],
    installs: 0,
    hosts: [] as string[],
    list: async () => rows,
    importModule: async (url: string) => {
      const m = modules[url];
      if (m instanceof Error) throw m;
      return m;
    },
    installDeps: async () => {
      d.installs++;
    },
    toast: (text: string, detail?: string) => {
      d.toasts.push(`${text}: ${detail ?? ""}`);
    },
    makeHost: (id: string) => {
      d.hosts.push(id);
      return { host: { pluginId: id } as unknown as ClientHost, unload: () => {} };
    },
  };
  return d;
}

describe("loadable", () => {
  it("takes only ACTIVE plugins with a client, in id order", () => {
    const rows = [
      row("zeta"),
      row("alpha"),
      row("broken", { status: "error" }),
      row("off", { status: "disabled" }),
      row("serverless", { clientUrl: undefined }),
    ];
    expect(loadable(rows).map((p) => p.id)).toEqual(["alpha", "zeta"]);
  });
});

describe("clientModuleOf", () => {
  it("finds activate on the namespace, a default export, or a `plugin` export", () => {
    const a = { activate() {} };
    expect(clientModuleOf(a)).toBe(a);
    expect(clientModuleOf({ default: a })).toBe(a);
    expect(clientModuleOf({ plugin: a })).toBe(a);
    expect(clientModuleOf({ activate: 1 })).toBeUndefined();
    expect(clientModuleOf(null)).toBeUndefined();
  });
});

describe("a tab that opens", () => {
  it("isolates a failing import and a throwing activate: a toast names the plugin, the next one still loads", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const activated: string[] = [];
    const d = deps([row("a"), row("b"), row("c"), row("d")], {
      "/plugins/a/index.js": new Error("404 Not Found"),
      "/plugins/b/index.js": { activate: (host: ClientHost) => activated.push(host.pluginId) },
      "/plugins/c/index.js": {
        activate: () => {
          throw new Error("slot taken");
        },
      },
      "/plugins/d/index.js": { nope: true },
    });
    const result = await new ClientPlugins(d).sync();
    expect(result).toEqual({ loaded: ["b"], failed: ["a", "c", "d"], unloaded: [] });
    expect(activated).toEqual(["b"]);
    expect(d.toasts).toEqual([
      'Plugin "a" failed to load: 404 Not Found',
      'Plugin "c" failed to load: slot taken',
      'Plugin "d" failed to load: the client entry does not export activate()',
    ]);
    // The shim is installed once, before the first import.
    expect(d.installs).toBe(1);
    err.mockRestore();
  });

  it("does nothing — not even install the shim — when no plugin has a client", async () => {
    const d = deps([row("x", { clientUrl: undefined })], {});
    expect(await new ClientPlugins(d).sync()).toEqual({ loaded: [], failed: [], unloaded: [] });
    expect(d.installs).toBe(0);
  });

  it("a failed list is quiet: no toast, nothing loaded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps([], {});
    d.list = async () => {
      throw new Error("401");
    };
    expect(await new ClientPlugins(d).sync()).toEqual({ loaded: [], failed: [], unloaded: [] });
    expect(d.toasts).toEqual([]);
    warn.mockRestore();
  });
});

describe("host.instance", () => {
  const me: PluginInstance = { id: "inst-1", role: "dev", dataDirFingerprint: "fp", previousId: "inst-0" };

  it("is read once, alongside the list, and every host carries it", async () => {
    const seen: Array<[string, PluginInstance | undefined]> = [];
    const activate = (h: ClientHost) => {
      seen.push([h.pluginId, h.instance]);
    };
    const d = deps([row("a"), row("b")], { "/plugins/a/index.js": { activate }, "/plugins/b/index.js": { activate } });
    d.makeHost = (...args) => unloadable(createClientHost(...args));
    let reads = 0;
    d.instance = async () => {
      reads++;
      return me;
    };
    expect(await new ClientPlugins(d).sync()).toEqual({ loaded: ["a", "b"], failed: [], unloaded: [] });
    expect(seen).toEqual([
      ["a", me],
      ["b", me],
    ]);
    expect(reads).toBe(1);
  });

  it("a failed read leaves it absent and loads every plugin anyway", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hosts: ClientHost[] = [];
    const d = deps([row("a")], { "/plugins/a/index.js": { activate: (h: ClientHost) => hosts.push(h) } });
    d.makeHost = (...args) => unloadable(createClientHost(...args));
    d.instance = async () => {
      throw new Error("500");
    };
    expect(await new ClientPlugins(d).sync()).toEqual({ loaded: ["a"], failed: [], unloaded: [] });
    expect("instance" in hosts[0]!).toBe(false);
    expect(d.toasts).toEqual([]);
    warn.mockRestore();
  });
});

describe("a tab that stays open", () => {
  beforeEach(() => {
    resetSlots();
    useView.setState({ view: "chat", settingsReturn: "chat" });
  });
  const page = (label: string) => ({ id: "todos", label, icon: () => null, render: () => null });
  const labels = () => useSlots.getState().pages.map((p) => p.def.label);

  /** A tab with `a` in it, whose bundle registers a page named after its version. */
  async function open() {
    const log: string[] = [];
    const version = (v: string) => ({
      activate: (h: ClientHost) => {
        log.push(`activate ${v}`);
        h.slots.page!(page(v));
      },
      deactivate: () => void log.push(`deactivate ${v}, with ${labels().length} pages`),
    });
    const modules: Record<string, unknown> = { "/a/1.js": version("1"), "/a/2.js": version("2") };
    const rows = [row("a", { clientUrl: "/a/1.js" })];
    const d = deps(rows, modules);
    d.makeHost = (...args) => unloadable(createClientHost(...args));
    d.replacing = () => replacing();
    const plugins = new ClientPlugins(d);
    await plugins.sync();
    return { d, rows, modules, plugins, log };
  }

  it("takes the new version in the place of the old one, and leaves somebody on its page there", async () => {
    const { rows, plugins, log } = await open();
    setView("plugin:a:todos");
    rows[0] = row("a", { clientUrl: "/a/2.js" });
    expect(await plugins.sync()).toEqual({ loaded: ["a"], failed: [], unloaded: [] });
    expect(log).toEqual(["activate 1", "deactivate 1, with 0 pages", "activate 2"]);
    expect(labels()).toEqual(["2"]);
    expect(useView.getState().view).toBe("plugin:a:todos");
  });

  it("goes back to the chat when the new version has no such page", async () => {
    const { rows, modules, plugins } = await open();
    setView("plugin:a:todos");
    modules["/a/2.js"] = { activate: () => {} };
    rows[0] = row("a", { clientUrl: "/a/2.js" });
    await plugins.sync();
    expect(useView.getState().view).toBe("chat");
  });

  it("leaves the right panel on a tab that is there", async () => {
    const { rows, modules, plugins } = await open();
    const tab = { activate: (h: ClientHost) => void h.slots.panelTab({ id: "log", label: "Log", group: "ship", render: () => null }) };
    const selected = () => useLayout.getState().panelTab;
    modules["/a/2.js"] = modules["/a/3.js"] = tab;
    rows[0] = row("a", { clientUrl: "/a/2.js" });
    await plugins.sync();
    useLayout.setState({ panelTab: "a:log", pane: "chat" });
    rows[0] = row("a", { clientUrl: "/a/3.js" });
    await plugins.sync();
    expect(selected()).toBe("a:log");
    rows.length = 0;
    await plugins.sync();
    expect(selected()).toBe(GROUP_HOME.ship);
    expect(useLayout.getState().pane).toBe("chat");
  });

  it("gives up on one that never finishes, and hears of what comes after", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { d, rows, modules, plugins } = await open();
    d.budgetMs = 20;
    modules["/a/2.js"] = { activate: () => new Promise(() => {}) };
    rows[0] = row("a", { clientUrl: "/a/2.js" });
    setView("plugin:a:todos");
    expect(await plugins.sync()).toMatchObject({ failed: ["a"] });
    expect(d.toasts).toEqual(['Plugin "a" failed to load: activate() did not finish within 0.02s']);
    expect(useView.getState().view).toBe("chat");
    rows[0] = row("a", { clientUrl: "/a/1.js" });
    expect(await plugins.sync()).toMatchObject({ loaded: ["a"] });
    err.mockRestore();
  });

  it("does nothing when the code is the same", async () => {
    const { plugins, log } = await open();
    expect(await plugins.sync()).toEqual({ loaded: [], failed: [], unloaded: [] });
    expect(log).toEqual(["activate 1"]);
  });

  it("drops one that was switched off, and has it again when it is back on", async () => {
    const { rows, plugins, log } = await open();
    rows[0] = row("a", { clientUrl: "/a/1.js", status: "disabled", enabled: false });
    expect(await plugins.sync()).toEqual({ loaded: [], failed: [], unloaded: ["a"] });
    expect(labels()).toEqual([]);
    rows[0] = row("a", { clientUrl: "/a/1.js" });
    await plugins.sync();
    expect(labels()).toEqual(["1"]);
    expect(log).toHaveLength(3);
  });

  it("keeps the version that runs while its update waits", async () => {
    const { rows, plugins } = await open();
    rows[0] = row("a", { clientUrl: undefined, updateReady: {} });
    expect(await plugins.sync()).toEqual({ loaded: [], failed: [], unloaded: [] });
    expect(labels()).toEqual(["1"]);
  });

  it("keeps what it has when the list cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { d, plugins } = await open();
    d.list = async () => {
      throw new Error("restarting");
    };
    await plugins.sync();
    expect(labels()).toEqual(["1"]);
    warn.mockRestore();
  });

  it("has nothing left of one that failed half way, and says so once", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { d, rows, modules, plugins } = await open();
    modules["/a/2.js"] = {
      activate: (h: ClientHost) => {
        h.slots.page!(page("half"));
        throw new Error("no");
      },
    };
    rows[0] = row("a", { clientUrl: "/a/2.js" });
    expect(await plugins.sync()).toMatchObject({ failed: ["a"] });
    await plugins.sync();
    expect(labels()).toEqual([]);
    expect(d.toasts).toEqual(['Plugin "a" failed to load: no']);
    err.mockRestore();
  });

  it("asks again for what plugins share, when that did not arrive", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = deps([row("b")], { "/plugins/b/index.js": { activate: () => {} } });
    const { installDeps } = d;
    d.installDeps = async () => {
      throw new Error("offline");
    };
    const plugins = new ClientPlugins(d);
    expect(await plugins.sync()).toMatchObject({ loaded: [], failed: [] });
    d.installDeps = installDeps;
    expect(await plugins.sync()).toMatchObject({ loaded: ["b"] });
    warn.mockRestore();
  });

  it("looks again when it is told to during a pass", async () => {
    const { d, rows, plugins } = await open();
    const { list } = d;
    d.list = async () => {
      const now = [...(await list())];
      d.list = list;
      // Updated after this pass read its list.
      rows[0] = row("a", { clientUrl: "/a/2.js" });
      void plugins.sync();
      return now;
    };
    await plugins.sync();
    expect(labels()).toEqual(["2"]);
  });

  it("lets a version that is gone register nothing more", async () => {
    const { rows, modules, plugins } = await open();
    let late!: () => void;
    modules["/a/2.js"] = { activate: (h: ClientHost) => void (late = () => h.slots.page!(page("late"))) };
    rows[0] = row("a", { clientUrl: "/a/2.js" });
    await plugins.sync();
    rows[0] = row("a", { clientUrl: "/a/1.js" });
    await plugins.sync();
    late();
    expect(labels()).toEqual(["1"]);
  });
});
