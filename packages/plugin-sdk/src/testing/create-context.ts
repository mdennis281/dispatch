/**
 * The fake `PluginContext`. Each capability's fake is a module in
 * `capabilities/`: `api` is what the plugin gets, the rest is what the test
 * gets. A new capability is a new module there and one `if (has(…))` here.
 */
import type { PluginCapability } from "@dispatch/shared";
import {
  PLUGIN_CAPABILITIES,
  PLUGIN_RECONCILE_BUDGET_MS,
  PLUGIN_SHUTDOWN_BUDGET_MS,
  grantedPluginCapabilities,
} from "@dispatch/shared";
import type { PluginContext } from "../index.js";
import { withHostBudget } from "./budget.js";
import { fakeApprovals } from "./capabilities/approvals.js";
import { fakeChats } from "./capabilities/chats.js";
import { fakeEvents } from "./capabilities/events.js";
import { fakeKv } from "./capabilities/kv.js";
import { fakeMemory } from "./capabilities/memory.js";
import { fakeOauth } from "./capabilities/oauth.js";
import { fakeProcess } from "./capabilities/process.js";
import { fakeProviders } from "./capabilities/providers.js";
import { fakeRoutes } from "./capabilities/routes.js";
import { fakeRunner } from "./capabilities/runner.js";
import { fakeSecrets } from "./capabilities/secrets.js";
import { fakeSettings } from "./capabilities/settings.js";
import { fakeShared } from "./capabilities/shared.js";
import { fakeSsh } from "./capabilities/ssh.js";
import { fakeTerminals } from "./capabilities/terminals.js";
import { fakeTools } from "./capabilities/tools.js";
import type { TestContext, TestLogLine } from "./context.js";
import { TEST_INSTANCE } from "./instances.js";
import { HOST_BINDINGS, TestLinkTable, fakeDependencies, fakeProvides } from "./links.js";
import type { TestContextOptions } from "./options.js";

export function createTestContext(opts: TestContextOptions = {}): TestContext {
  const id = opts.id ?? "test-plugin";
  const caps = new Set<PluginCapability>(
    opts.capabilities
      ? grantedPluginCapabilities({ capabilities: [...opts.capabilities], optionalCapabilities: [...(opts.optionalCapabilities ?? [])] })
      : PLUGIN_CAPABILITIES,
  );
  const has = (c: PluginCapability) => caps.has(c);

  const log: TestLogLine[] = [];
  const emitted: TestContext["emitted"] = [];
  const kv = fakeKv(opts);
  const secrets = fakeSecrets(opts, has);
  const settings = fakeSettings(opts, id);
  const projects = opts.projects ?? [];
  const chats = fakeChats(opts, has);

  const ctx: PluginContext = {
    id,
    dir: opts.dir ?? `/plugins/${id}`,
    version: opts.version ?? "0.0.0",
    ...(opts.instance === null ? {} : { instance: { ...TEST_INSTANCE, ...opts.instance } }),
    log: {
      info: (message) => log.push({ level: "info", message }),
      warn: (message) => log.push({ level: "warn", message }),
      error: (message, err) => log.push({ level: "error", message, err }),
    },
    settings: settings.api,
    projects: {
      list: async () => [...projects],
      get: async (projectId) => projects.find((p) => p.id === projectId),
    },
    emit: (payload, chatId) => {
      emitted.push(chatId === undefined ? { payload } : { payload, chatId });
    },
  };

  const events = fakeEvents();
  const ssh = fakeSsh(opts);
  const approvals = fakeApprovals(opts);
  const tools = fakeTools(opts, id);
  const routes = fakeRoutes();
  const memory = fakeMemory();
  const processes = fakeProcess();
  const runner = fakeRunner();
  const oauth = fakeOauth();
  const providers = fakeProviders();
  const terminals = fakeTerminals(id);

  if (has("events")) ctx.bus = events.api;
  if (has("ssh")) ctx.ssh = ssh.api;
  if (has("approvals")) ctx.approvals = approvals.api;
  if (has("tools")) ctx.tools = tools.api;
  if (has("shared")) ctx.shared = fakeShared(opts, id);
  if (has("routes")) ctx.routes = (define) => define(routes.registrar());
  if (has("secrets")) ctx.secrets = secrets.api;
  if (has("kv")) ctx.kv = kv.api;
  if (has("chats:read") || has("chats:write")) {
    ctx.chats = chats.api;
    ctx.attention = chats.attentionApi;
  }
  if (has("memory")) ctx.memory = memory.api;
  if (has("process")) ctx.processes = processes.api;
  if (has("runner")) ctx.runner = runner.api;
  if (has("oauth")) ctx.oauth = oauth.api;
  if (has("providers")) ctx.providers = providers.api;
  if (has("terminals")) ctx.terminals = terminals.api;

  // `ctx.dependencies` / `ctx.provides` — from createTestHost when this
  // context is one of its plugins, else the single-plugin fakes. Either way
  // only when declared, as the host builds them only for a manifest that
  // declares the key.
  const bound = HOST_BINDINGS.get(opts);
  const links = bound?.links ?? new TestLinkTable();
  if (bound) {
    if (bound.dependencies) ctx.dependencies = bound.dependencies;
    if (bound.provides) ctx.provides = bound.provides;
  } else {
    if (opts.dependencies) ctx.dependencies = fakeDependencies(opts, id, [...caps], links);
    if (opts.provides) ctx.provides = fakeProvides(opts, id, links);
  }

  return {
    ctx,
    publish: events.test.publish,
    emitted,
    kv: kv.store,
    secrets: secrets.store,
    settings: settings.test,
    routes: routes.test,
    log,
    sent: chats.sent,
    asked: chats.asked,
    replied: chats.replied,
    answered: chats.answered,
    approvals: approvals.log,
    ssh: ssh.test,
    tools: tools.test,
    attention: chats.attention,
    memory: memory.store,
    processes: processes.processes,
    runnerProcesses: runner.runnerProcesses,
    reservedPorts: runner.reservedPorts,
    oauthTokens: oauth.tokens,
    providers: providers.providers,
    terminalBackends: terminals.terminalBackends,
    terminalPorts: terminals.terminalPorts,
    terminalStatus: terminals.terminalStatus,
    terminalUpdates: terminals.terminalUpdates,
    terminals: terminals.test,
    lifecycle: {
      shutdown: async (mod, reason, o = {}) => {
        const result = await withHostBudget(o.budgetMs ?? PLUGIN_SHUTDOWN_BUDGET_MS, (deadline, signal) =>
          mod.onShutdown?.({ reason, deadline, signal }),
        );
        await mod.deactivate?.();
        return result;
      },
      reconcile: (mod, liveChats, o = {}) =>
        withHostBudget(o.budgetMs ?? PLUGIN_RECONCILE_BUDGET_MS, (deadline, signal) =>
          mod.reconcile?.({ chats: liveChats, deadline, signal }),
        ),
    },
    listenerCount: events.test.listenerCount,
    served: links.served(id),
    callAs: <T = unknown>(
      callerId: string,
      name: string,
      major: number,
      who: { name?: string; version?: string; capabilities?: readonly PluginCapability[] } = {},
    ): T => {
      // The host lets a dependent in only once `activate` has resolved.
      links.seal(id);
      const use = `${name}@${major}`;
      const api = links.open(
        { id: callerId, name: who.name ?? callerId, version: who.version ?? "0.0.0", capabilities: [...(who.capabilities ?? [])] },
        { id, name: opts.name ?? id },
        use,
      );
      if (api === undefined) throw new Error(`"${id}" does not serve ${use}${links.isDown(id) ? " any more" : ""}`);
      return api as T;
    },
    revoke: (other) => {
      void links.withdraw(other, () => false);
      links.close(other);
    },
    lose: async (other) => {
      const errors = await links.withdraw(other, (consumer) => consumer === id);
      links.close(other);
      if (errors.length) throw errors[0];
    },
  };
}
