/**
 * `ctx.ssh` through the REAL plugin host and the REAL key service: a plugin
 * declaring `ssh` gets an agent of exactly its granted keys, loses it when it
 * goes down, and loses its grants when it is uninstalled. The pieces are
 * unit-tested in context.ssh.test.ts and ssh-keys/service.test.ts; this is
 * the wiring between them (`owned.settling`, `ctxDeps.ssh` in `uninstall`).
 */
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "node:net";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, PluginModule } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import { installCrashNet, recordFault } from "../crash-log.js";
import { Store } from "../store/index.js";
import { plainKeyProtector } from "../services/data-key.js";
import { SshKeysService } from "../services/ssh-keys/service.js";
import { SshKeyStore } from "../services/ssh-keys/store.js";
import { PluginService } from "./service.js";
import { removeTemp } from "../temp.testkit.js";

const dirs: string[] = [];
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  await Promise.all(dirs.splice(0).map((d) => removeTemp(d)));
});

async function writePlugin(configDir: string, id: string, caps: string[]): Promise<void> {
  const dir = join(configDir, "plugins", id);
  await mkdir(join(dir, "server"), { recursive: true });
  await writeFile(
    join(dir, "plugin.yaml"),
    `id: ${id}\nname: ${id}\nversion: 1.0.0\ndispatch: '>=1'\nserver: ./server/index.js\ncapabilities: [${caps.join(", ")}]\n`,
  );
  await writeFile(join(dir, "server", "index.js"), "export function activate() {}\n");
}

/** Does anything answer at this endpoint? */
const answers = (endpoint: string) =>
  new Promise<boolean>((resolve) => {
    const s = connect(endpoint, () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });

interface HostOpts {
  /** What `uses-ssh` does when it starts. */
  activate?: (ctx: PluginContext) => Promise<void>;
  /** Done to the config folder before anything reads it. */
  before?: (configDir: string) => Promise<void>;
  fault?: (kind: string, err: unknown) => void;
}

async function host(opts: HostOpts = {}) {
  const base = await mkdtemp(join(tmpdir(), "dispatch-plugin-ssh-"));
  dirs.push(base);
  const configDir = join(base, "config");
  const dataDir = join(base, "data");
  await mkdir(join(configDir, "plugins"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writePlugin(configDir, "uses-ssh", ["ssh"]);
  await writePlugin(configDir, "no-ssh", ["kv"]);

  await opts.before?.(configDir);

  const store = new Store(dataDir, configDir);
  await store.init();
  cleanup.push(() => store.close());
  const ssh = new SshKeysService({ configDir, dataDir, runDir: base, protector: plainKeyProtector });
  await ssh.store.start();
  cleanup.push(() => ssh.dispose());

  const ctxs: Record<string, PluginContext> = {};
  const mod = (id: string): PluginModule => ({
    activate: async (ctx) => {
      ctxs[id] = ctx as PluginContext;
      if (id === "uses-ssh") await opts.activate?.(ctx as PluginContext);
    },
  });
  const never = () => {
    throw new Error("not in this test");
  };
  const svc = new PluginService({
    configDir,
    store,
    context: {
      bus: new EventBus(),
      secrets: { list: async () => [], resolve: () => undefined } as never,
      inspect: { findChats: never, readChat: never } as never,
      memory: { recall: never, write: never, delete: never } as never,
      attention: { list: () => [], get: () => undefined } as never,
      messenger: { send: never, ask: never, reply: never, state: never, targetOf: () => undefined } as never,
      broker: { answerQuestion: () => false, declineQuestion: () => false },
      ssh,
    },
    importModule: async (url) => mod(url.includes("/plugins/uses-ssh/") ? "uses-ssh" : "no-ssh"),
    log: () => {},
    fault: opts.fault ?? (() => {}),
  });
  cleanup.push(() => svc.dispose());
  await svc.load();
  await svc.activateAll();
  return { svc, ssh, ctxs, dataDir };
}

describe("ctx.ssh through the plugin host", () => {
  it("serves a declaring plugin its grants, and only it gets the member", async () => {
    const { ssh, ctxs } = await host();
    expect(ctxs["no-ssh"]!.ssh).toBeUndefined();
    const key = await ssh.store.create({ mode: "generate", name: "mac" });
    await ssh.store.grantPlugin(key.id, "uses-ssh");
    expect((await ctxs["uses-ssh"]!.ssh!.keys()).map((k) => k.name)).toEqual(["mac"]);
    expect(await answers(await ctxs["uses-ssh"]!.ssh!.agent())).toBe(true);
  });

  it("closes the plugin's agent when it is switched off", async () => {
    const { svc, ctxs } = await host();
    const endpoint = await ctxs["uses-ssh"]!.ssh!.agent();
    expect(await answers(endpoint)).toBe(true);
    await svc.setEnabled("uses-ssh", false);
    expect(await answers(endpoint)).toBe(false);
    await expect(ctxs["uses-ssh"]!.ssh!.agent()).rejects.toThrow(/deactivated/);
  });

  it("drops the plugin's grants on uninstall — and only its", async () => {
    const { svc, ssh } = await host();
    const key = await ssh.store.create({ mode: "generate", name: "mac" });
    await ssh.store.grantPlugin(key.id, "uses-ssh");
    await ssh.store.grantPlugin(key.id, "no-ssh");
    await svc.uninstall("uses-ssh");
    expect((await ssh.store.list()).pluginGrants!.map((g) => g.pluginId)).toEqual(["no-ssh"]);
  });

  it("never puts a damaged key file's content in crash.log or on the row", async () => {
    // The data key of a fake store, its opening quote lost: the fault JSON.parse reports by quoting it.
    const fake = "c2VjcmV0LWZha2Uta2V5";
    const dir = await mkdtemp(join(tmpdir(), "dispatch-crash-log-"));
    dirs.push(dir);
    cleanup.push(installCrashNet({ dataDir: dir, log: () => {} }));
    const { svc } = await host({
      before: async (configDir) => {
        const made = new SshKeyStore({ configDir, protector: plainKeyProtector });
        await made.create({ mode: "generate", name: "mac" });
        await writeFile(join(configDir, "ssh-keys.key"), `{"version":1,"protection":"none","key":${fake}"}`);
      },
      // As docs/plugins.md shows it.
      activate: async (ctx) => void (await ctx.ssh!.keys()),
      fault: recordFault,
    });
    const said = `${await readFile(join(dir, "crash.log"), "utf8")}\n${svc.get("uses-ssh")!.error}`;
    expect(said).toContain('plugin "uses-ssh" failed to activate');
    expect(said).toMatch(/ssh-keys\.key is not valid JSON/);
    expect(said).not.toContain(fake.slice(0, 4));
  });
});
