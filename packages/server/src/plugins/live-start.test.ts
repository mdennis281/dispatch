/**
 * Plugins that start while the server runs: installed, or switched on. With real
 * files. That every one of a plugin's modules is new is for service/code.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";
import { PluginService } from "./service.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function host({ boot = true, tools }: { boot?: boolean; tools?: object } = {}) {
  const base = await mkdtemp(join(tmpdir(), "dispatch-live-"));
  cleanups.push(() => removeTemp(base));
  const configDir = join(base, "config");
  await mkdir(join(configDir, "plugins"), { recursive: true });
  const store = new Store(join(base, "data"), configDir);
  await store.init();
  cleanups.push(() => store.close());
  const bus = new EventBus();
  const said: unknown[] = [];
  bus.on("plugin-event", (e) => said.push(e.payload));
  const svc = new PluginService({ configDir, store, context: { bus, tools } as never, runner: { list: async () => [] } as never, log: () => {}, fault: () => {} });
  cleanups.push(() => svc.dispose());
  await svc.load();
  if (boot) await svc.activateAll();
  return { configDir, svc, said, bus };
}

/** A plugin that says its version when it starts, and how often this module of it did. */
async function write(dir: string, id: string, version: string, yaml = "") {
  await mkdir(join(dir, "server"), { recursive: true });
  await writeFile(
    join(dir, "plugin.yaml"),
    `id: ${id}\nname: ${id}\nversion: ${version}\ndispatch: '>=1'\nserver: ./server/index.js\ncapabilities: [events]\n${yaml}`,
  );
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(
    join(dir, "server", "index.js"),
    `let starts = 0;\nexport function activate(ctx) { ctx.provides?.serve("x", 1, () => ({})); ctx.emit({ id: "${id}", version: "${version}", starts: ++starts }); }\n`,
  );
}
const said = (id: string, version: string) => ({ id, version, starts: 1 });

describe("a plugin installed while the server runs", () => {
  it("starts", async () => {
    const h = await host();
    await write(join(h.configDir, "plugins", "one"), "one", "1.0.0");
    const row = await h.svc.noteInstalled("one");
    expect(row).toMatchObject({ status: "active", version: "1.0.0" });
    expect(row!.needsRestart).toBeUndefined();
    expect(h.said).toEqual([said("one", "1.0.0")]);
  });

  it("starts what was blocked for want of it", async () => {
    const h = await host({ boot: false });
    await write(join(h.configDir, "plugins", "user"), "user", "1.0.0", "dependencies:\n  base:\n    uses: [x@1]\n");
    await h.svc.load();
    await h.svc.activateAll();
    expect(h.svc.get("user")!.status).toBe("blocked");
    await write(join(h.configDir, "plugins", "base"), "base", "1.0.0", "provides:\n  x: [1]\n");
    await h.svc.noteInstalled("base");
    expect(h.svc.list().map((p) => [p.id, p.status])).toEqual([["base", "active"], ["user", "active"]]);
    expect(h.said).toEqual([said("base", "1.0.0"), said("user", "1.0.0")]);
  });

  it("is blocked, and says by what, when what it needs is not there", async () => {
    const h = await host();
    await write(join(h.configDir, "plugins", "user"), "user", "1.0.0", "dependencies:\n  base:\n    uses: [x@1]\n");
    expect(await h.svc.noteInstalled("user")).toMatchObject({ status: "blocked", error: expect.stringContaining("base") });
    expect(h.said).toEqual([]);
  });

  it("is left to the boot when that has yet to start plugins", async () => {
    const h = await host({ boot: false });
    await write(join(h.configDir, "plugins", "one"), "one", "1.0.0");
    await h.svc.noteInstalled("one");
    expect(h.said).toEqual([]);
    await h.svc.activateAll();
    expect(h.said).toEqual([said("one", "1.0.0")]);
  });

  it("starts in place of one that failed to", async () => {
    const h = await host({ boot: false });
    const dir = join(h.configDir, "plugins", "one");
    await write(dir, "one", "1.0.0");
    await writeFile(join(dir, "server", "index.js"), "export function activate() { throw new Error('no'); }\n");
    await h.svc.load();
    await h.svc.activateAll();
    expect(h.svc.get("one")!.status).toBe("error");
    await write(dir, "one", "1.0.1");
    expect(await h.svc.noteInstalled("one")).toMatchObject({ status: "active", version: "1.0.1" });
    expect(h.said).toEqual([said("one", "1.0.1")]);
  });
});

describe("an update of a running plugin", () => {
  const source = { type: "local", path: "/x", installedAt: 1 } as const;
  const newer = { type: "local", path: "/x", installedAt: 2 } as const;

  async function updated(write2: (dir: string) => Promise<unknown>, tools?: object) {
    const h = await host({ tools });
    const dir = join(h.configDir, "plugins", "one");
    await write(dir, "one", "1.0.0", "provides:\n  x: [1]\n");
    await h.svc.recordSource("one", source);
    await h.svc.noteInstalled("one");
    await write(join(h.configDir, "plugins", "user"), "user", "1.0.0", "dependencies:\n  one:\n    uses: [x@1]\n");
    await h.svc.noteInstalled("user");
    await h.svc.prepareInstall("one", true);
    await write2(dir);
    await h.svc.recordSource("one", newer);
    expect(await h.svc.noteInstalled("one")).toMatchObject({ status: "active", version: "1.0.0", updateReady: { version: "2.0.0" } });
    h.said.length = 0;
    return h;
  }

  it("is applied without a restart, with what uses it", async () => {
    const h = await updated((dir) => write(dir, "one", "2.0.0", "provides:\n  x: [1]\n"));
    const row = await h.svc.reload("one");
    expect(row).toMatchObject({ status: "active", version: "2.0.0", source: newer });
    expect(row.updateReady ?? row.needsRestart ?? row.updateError).toBeUndefined();
    expect(h.svc.get("user")!.status).toBe("active");
    expect(h.said).toEqual([said("one", "2.0.0"), said("user", "1.0.0")]);
  });

  it("says of the tools of everything that restarts that they are coming back", async () => {
    const away: string[] = [];
    const tools = { unregisterAll: () => {}, list: () => [], setRestarting: (id: string, on: boolean) => void away.push(`${id} ${on}`) };
    const h = await updated((dir) => write(dir, "one", "2.0.0", "provides:\n  x: [1]\n"), tools);
    await h.svc.reload("one");
    expect(away).toEqual(["user true", "one true", "user false", "one false"]);
  });

  it("is announced to open tabs once, when everything that restarts is back", async () => {
    const h = await updated((dir) => write(dir, "one", "2.0.0", "provides:\n  x: [1]\n"));
    const seen: unknown[] = [];
    h.bus.on("plugins-changed", () => seen.push(h.svc.list().map((p) => `${p.id} ${p.status} ${p.version}`)));
    await h.svc.reload("one");
    expect(seen).toEqual([["one active 2.0.0", "user active 1.0.0"]]);
  });

  it("is taken back when it does not start", async () => {
    const h = await updated(async (dir) => {
      await write(dir, "one", "2.0.0", "provides:\n  x: [1]\n");
      await writeFile(join(dir, "server", "index.js"), "export function activate() { throw new Error('no such luck'); }\n");
    });
    const row = await h.svc.reload("one");
    expect(row).toMatchObject({ status: "active", version: "1.0.0", source, updateError: expect.stringContaining("no such luck") });
    expect(row.updateReady).toBeUndefined();
    expect(h.svc.get("user")!.status).toBe("active");
    expect(h.said).toEqual([said("one", "1.0.0"), said("user", "1.0.0")]);
  });

  const broken = async (dir: string, id: string, version: string, yaml: string) => {
    await write(dir, id, version, yaml);
    await writeFile(join(dir, "server", "index.js"), "export function activate() { throw new Error('no such luck'); }\n");
  };
  const serves = "provides:\n  x: [1]\n";

  it("goes back to the version that ran last, not to one before it", async () => {
    const h = await updated((dir) => write(dir, "one", "2.0.0", serves));
    await h.svc.setEnabled("one", false);
    expect(await h.svc.setEnabled("one", true)).toMatchObject({ version: "2.0.0" });
    await h.svc.prepareInstall("one", true);
    await broken(join(h.configDir, "plugins", "one"), "one", "3.0.0", serves);
    await h.svc.noteInstalled("one");
    const row = await h.svc.reload("one");
    expect(row).toMatchObject({ status: "active", version: "2.0.0", updateError: expect.stringContaining("no such luck") });
    // Said of 3.0.0, and not of the one after it.
    await h.svc.prepareInstall("one", true);
    await write(join(h.configDir, "plugins", "one"), "one", "4.0.0", serves);
    const waiting = await h.svc.noteInstalled("one");
    expect(waiting).toMatchObject({ updateReady: { version: "4.0.0" } });
    expect(waiting!.updateError).toBeUndefined();
  });

  it("takes back one that was waiting for a plugin on top of it, too", async () => {
    const h = await updated((dir) => write(dir, "one", "2.0.0", serves));
    await h.svc.prepareInstall("user", true);
    await broken(join(h.configDir, "plugins", "user"), "user", "2.0.0", "dependencies:\n  one:\n    uses: [x@1]\n");
    await h.svc.noteInstalled("user");
    expect(await h.svc.reload("one")).toMatchObject({ status: "active", version: "2.0.0" });
    expect(h.svc.get("user")).toMatchObject({ status: "active", version: "1.0.0", updateError: expect.stringContaining("no such luck") });
  });

  /** And then `user`, whose 2.0.0 does not do with the 1.0.0 of `one` that still runs. */
  async function bothUpdated(writeOne: (dir: string) => Promise<unknown>) {
    const h = await updated(writeOne);
    await h.svc.prepareInstall("user", true);
    await write(join(h.configDir, "plugins", "user"), "user", "2.0.0", "dependencies:\n  one:\n    version: '>=2'\n    uses: [x@1]\n");
    await h.svc.noteInstalled("user");
    return h;
  }

  it("takes along the waiting update of a plugin it needs", async () => {
    const h = await bothUpdated((dir) => write(dir, "one", "2.0.0", serves));
    // Said before anything is halted: the chats of both are in it.
    expect(h.svc.restartsWith("user").map((p) => p.id)).toEqual(["user", "one"]);
    const row = await h.svc.reload("user");
    expect(row).toMatchObject({ id: "user", status: "active", version: "2.0.0" });
    expect(row.updateError).toBeUndefined();
    expect(h.svc.get("one")).toMatchObject({ status: "active", version: "2.0.0" });
    expect(h.said).toEqual([said("one", "2.0.0"), said("user", "2.0.0")]);
  });

  it("is taken back with the one it needs, when that does not start", async () => {
    const h = await bothUpdated((dir) => broken(dir, "one", "2.0.0", serves));
    expect(await h.svc.reload("user")).toMatchObject({ status: "active", version: "1.0.0", updateError: expect.any(String) });
    expect(h.svc.get("one")).toMatchObject({ status: "active", version: "1.0.0", updateError: expect.stringContaining("no such luck") });
  });
});

describe("a plugin switched off and on", () => {
  async function running() {
    const h = await host();
    const dir = join(h.configDir, "plugins", "one");
    await write(dir, "one", "1.0.0", "provides:\n  x: [1]\n");
    await h.svc.noteInstalled("one");
    h.said.length = 0;
    return { ...h, dir };
  }

  it("starts with nothing left of its last run", async () => {
    const h = await running();
    await h.svc.setEnabled("one", false);
    expect(await h.svc.setEnabled("one", true)).toMatchObject({ status: "active", enabled: true });
    expect(h.said).toEqual([said("one", "1.0.0")]);
  });

  it("runs the files that are there now", async () => {
    const h = await running();
    await write(h.dir, "one", "2.0.0");
    expect(await h.svc.noteInstalled("one")).toMatchObject({ status: "active", version: "1.0.0", needsRestart: true });
    await h.svc.setEnabled("one", false);
    const row = await h.svc.setEnabled("one", true);
    expect(row).toMatchObject({ status: "active", version: "2.0.0" });
    expect(row.needsRestart).toBeUndefined();
    expect(h.said).toEqual([said("one", "2.0.0")]);
  });

  it("brings back what went down with it as it is on disk now", async () => {
    const h = await running();
    const user = join(h.configDir, "plugins", "user");
    const needs = "dependencies:\n  one:\n    uses: [x@1]\n";
    await write(user, "user", "1.0.0", needs);
    await h.svc.noteInstalled("user");
    await write(user, "user", "2.0.0", needs);
    expect(await h.svc.noteInstalled("user")).toMatchObject({ version: "1.0.0", needsRestart: true });
    await h.svc.setEnabled("one", false);
    await h.svc.setEnabled("one", true);
    const row = h.svc.get("user")!;
    expect(row).toMatchObject({ status: "active", version: "2.0.0" });
    expect(row.needsRestart).toBeUndefined();
    expect(h.said.at(-1)).toEqual(said("user", "2.0.0"));
  });

  it("starts once what went down with it, switched on by itself meanwhile", async () => {
    const h = await running();
    await write(join(h.configDir, "plugins", "user"), "user", "1.0.0", "dependencies:\n  one:\n    uses: [x@1]\n");
    await h.svc.noteInstalled("user");
    await h.svc.setEnabled("one", false);
    await h.svc.setEnabled("user", false);
    h.said.length = 0;
    await Promise.all([h.svc.setEnabled("one", true), h.svc.setEnabled("user", true)]);
    expect(h.svc.get("user")!.status).toBe("active");
    expect(h.said).toEqual([said("one", "1.0.0"), said("user", "1.0.0")]);
  });

  it("forgets the processes that its update no longer has", async () => {
    const h = await running();
    const declared = () => (h.svc as unknown as { processHost: { declared(id: string): unknown[] } }).processHost.declared("one").length;
    await writeFile(join(h.dir, "processes.yaml"), "processes:\n  - id: side\n    name: Side\n    command: node\n    args: [side.js]\n");
    await write(h.dir, "one", "2.0.0", "optionalCapabilities: [process]\ncontributes:\n  processes: ./processes.yaml\n");
    await h.svc.setEnabled("one", false);
    await h.svc.setEnabled("one", true);
    expect(declared()).toBe(1);
    await write(h.dir, "one", "3.0.0");
    await h.svc.setEnabled("one", false);
    await h.svc.setEnabled("one", true);
    expect(declared()).toBe(0);
  });

  it("brings back what went down with it", async () => {
    const h = await running();
    await write(join(h.configDir, "plugins", "user"), "user", "1.0.0", "dependencies:\n  one:\n    uses: [x@1]\n");
    await h.svc.noteInstalled("user");
    await h.svc.setEnabled("one", false);
    expect(h.svc.get("user")!.status).toBe("blocked");
    await h.svc.setEnabled("one", true);
    expect(h.svc.get("user")!.status).toBe("active");
  });
});
