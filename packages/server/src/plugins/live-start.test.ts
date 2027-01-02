/**
 * Plugins that start while the server runs: installed, or switched on. With real
 * files and the real `import()`, because what makes it hard is Node's module cache.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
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

async function host({ boot = true }: { boot?: boolean } = {}) {
  const base = await mkdtemp(join(tmpdir(), "dispatch-live-"));
  cleanups.push(() => removeTemp(base));
  const configDir = join(base, "config");
  const codeDir = join(base, "data", "plugin-code");
  await mkdir(join(configDir, "plugins"), { recursive: true });
  const store = new Store(join(base, "data"), configDir);
  await store.init();
  cleanups.push(() => store.close());
  const bus = new EventBus();
  const said: unknown[] = [];
  bus.on("plugin-event", (e) => said.push(e.payload));
  const svc = new PluginService({ configDir, codeDir, store, context: { bus } as never, log: () => {}, fault: () => {} });
  cleanups.push(() => svc.dispose());
  await svc.load();
  if (boot) await svc.activateAll();
  return { base, configDir, codeDir, svc, said };
}

/** A plugin in two files, each with its version in it. It says both when it starts. */
async function write(dir: string, id: string, version: string, yaml = "") {
  await mkdir(join(dir, "server"), { recursive: true });
  await writeFile(
    join(dir, "plugin.yaml"),
    `id: ${id}\nname: ${id}\nversion: ${version}\ndispatch: '>=1'\nserver: ./server/index.js\ncapabilities: [events]\n${yaml}`,
  );
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  await writeFile(
    join(dir, "server", "index.js"),
    `import { part } from "./part.js";\nlet starts = 0;\nexport function activate(ctx) { ctx.provides?.serve("x", 1, () => ({})); ctx.emit({ id: "${id}", entry: "${version}", part, starts: ++starts }); }\n`,
  );
  await writeFile(join(dir, "server", "part.js"), `export const part = "${version}";\n`);
}
const said = (id: string, version: string) => ({ id, entry: version, part: version, starts: 1 });

describe("a plugin installed while the server runs", () => {
  it("starts, from its own folder", async () => {
    const h = await host();
    await write(join(h.configDir, "plugins", "one"), "one", "1.0.0");
    const row = await h.svc.noteInstalled("one");
    expect(row).toMatchObject({ status: "active", version: "1.0.0" });
    expect(row!.needsRestart).toBeUndefined();
    expect(h.said).toEqual([said("one", "1.0.0")]);
    expect(existsSync(h.codeDir)).toBe(false);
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

  it("runs the files that are there now, all of them", async () => {
    const h = await running();
    await write(h.dir, "one", "2.0.0");
    expect(await h.svc.noteInstalled("one")).toMatchObject({ status: "active", version: "1.0.0", needsRestart: true });
    await h.svc.setEnabled("one", false);
    const row = await h.svc.setEnabled("one", true);
    expect(row).toMatchObject({ status: "active", version: "2.0.0" });
    expect(row.needsRestart).toBeUndefined();
    expect(h.said).toEqual([said("one", "2.0.0")]);
  });

  it("finds its packages when it is linked, and leaves them alone when its copy is deleted", async () => {
    const h = await host();
    const work = join(h.base, "work");
    await write(work, "one", "1.0.0");
    await mkdir(join(work, "node_modules", "dep"), { recursive: true });
    await writeFile(join(work, "node_modules", "dep", "package.json"), '{"type":"module","exports":"./index.js"}');
    await writeFile(join(work, "node_modules", "dep", "index.js"), "export const part = '1.0.0';\n");
    await writeFile(join(work, "server", "part.js"), 'export { part } from "dep";\n');
    await symlink(work, join(h.configDir, "plugins", "one"), process.platform === "win32" ? "junction" : "dir");
    await h.svc.noteInstalled("one");
    await h.svc.setEnabled("one", false);
    await h.svc.setEnabled("one", true);
    expect(h.said).toEqual([said("one", "1.0.0"), said("one", "1.0.0")]);
    expect(existsSync(h.codeDir)).toBe(true);
    await h.svc.dispose();
    expect(existsSync(h.codeDir)).toBe(false);
    expect(await readdir(join(work, "node_modules", "dep"))).toEqual(["index.js", "package.json"]);
  });

  it("runs the new files when the update starts at another one", async () => {
    const h = await running();
    await write(h.dir, "one", "2.0.0");
    const yaml = join(h.dir, "plugin.yaml");
    await writeFile(yaml, (await readFile(yaml, "utf8")).replace("server/index.js", "server/main.js"));
    await rename(join(h.dir, "server", "index.js"), join(h.dir, "server", "main.js"));
    await h.svc.setEnabled("one", false);
    await h.svc.setEnabled("one", true);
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
