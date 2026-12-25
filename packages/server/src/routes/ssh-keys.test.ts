/**
 * The plugin half of Settings → SSH keys over REST: which plugins are offered,
 * who a key can be handed to, and that a plugin grant lists and revokes like
 * any other. Who may ask is in sensitive-refusals.test.ts.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginInfo } from "@dispatch/shared";
import { Store } from "../store/index.js";
import { plainKeyProtector } from "../services/data-key.js";
import { SshKeysService } from "../services/ssh-keys/service.js";
import { registerErrorPath } from "../http/error-path.js";
import { registerSshKeyRoutes } from "./ssh-keys.js";
import { removeTemp } from "../temp.testkit.js";

let root: string;
let store: Store;
let ssh: SshKeysService;
let app: FastifyInstance;

const plugin = (id: string, capabilities: string[], status = "active"): PluginInfo =>
  ({ id, name: `${id} plugin`, dir: "/x", status, enabled: true, capabilities, hasServer: true }) as PluginInfo;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dispatch-ssh-route-"));
  store = new Store(root);
  await store.init();
  ssh = new SshKeysService({ configDir: root, dataDir: root, runDir: root, protector: plainKeyProtector });
  await ssh.store.start();
  const plugins = { list: () => [plugin("remote-host", ["ssh"]), plugin("off-one", ["ssh"], "disabled"), plugin("kv-only", ["kv"])] };
  app = Fastify();
  registerErrorPath(app, { isContractPath: () => false, ownsNotFound: true });
  app.decorate("services", { store, sshKeys: ssh, plugins } as unknown as FastifyInstance["services"]);
  registerSshKeyRoutes(app);
});
afterEach(async () => {
  await app.close();
  await ssh.dispose();
  store.close();
  await removeTemp(root);
});

it("offers the plugins granted `ssh`, and hands a key to one", async () => {
  const key = await ssh.store.create({ mode: "generate", name: "mac" });
  const before = (await app.inject({ url: "/api/ssh-keys" })).json();
  expect(before.plugins).toEqual([
    { id: "remote-host", name: "remote-host plugin", canUse: true, active: true },
    { id: "off-one", name: "off-one plugin", canUse: true, active: false },
  ]);

  const r = await app.inject({ method: "POST", url: `/api/ssh-keys/${key.id}/grants`, payload: { pluginId: "remote-host" } });
  expect(r.statusCode).toBe(200);
  expect(r.json().grant).toMatchObject({ keyId: key.id, pluginId: "remote-host", via: "settings" });

  const after = (await app.inject({ url: "/api/ssh-keys" })).json();
  expect(after.pluginGrants).toHaveLength(1);
  // Never a chat or project grant: the plugin grant is its own kind.
  expect(after.grants).toEqual([]);
  expect(ssh.store.identitiesForPlugin("remote-host")).toHaveLength(1);

  const revoked = await app.inject({ method: "DELETE", url: `/api/ssh-keys/grants/${r.json().grant.id}` });
  expect(revoked.json()).toEqual({ revoked: true });
  expect(ssh.store.identitiesForPlugin("remote-host")).toEqual([]);
});

it("refuses a plugin that doesn't declare `ssh`, one that isn't installed, and a body naming both or neither", async () => {
  const key = await ssh.store.create({ mode: "generate", name: "mac" });
  const post = (payload: unknown) => app.inject({ method: "POST", url: `/api/ssh-keys/${key.id}/grants`, payload: payload as object });
  const noCap = await post({ pluginId: "kv-only" });
  expect(noCap.statusCode).toBe(400);
  expect(noCap.json().error).toMatch(/ssh capability/);
  expect((await post({ pluginId: "ghost" })).statusCode).toBe(404);
  expect((await post({ pluginId: "remote-host", projectId: "p1" })).statusCode).toBe(400);
  expect((await post({})).statusCode).toBe(400);
  expect(ssh.store.snapshot().pluginGrants).toEqual([]);
});
