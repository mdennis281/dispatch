/**
 * Builds the `PluginContext` a server plugin's `activate` receives.
 *
 * Every member here is a thin adapter over an existing service — nothing a
 * plugin can do through the context is something the host could not already
 * do through the same service. The two rules the adapters keep, from
 * docs/plugins.md → "Server API":
 *
 *   - SENDS GO THROUGH THE MESSENGER, never `broker.sendMessage`. The broker
 *     declines every pending question card on a send; the messenger holds a
 *     message while the target is awaiting input. A plugin's message is not a
 *     human's dismissal of a card they haven't seen.
 *   - EVERYTHING IS OWNED. Bus subscriptions, route registrars and settings
 *     listeners are recorded in {@link OwnedResources} so deactivate can undo
 *     all of it without the plugin's cooperation.
 *
 * Capability gating is by ABSENCE: a member whose capability the manifest does
 * not declare is not on the object. That is enforcement enough for code the
 * owner chose to install; the point is the consent card, not containment.
 */
import type { PluginToolRegistry } from "./tools.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import Router from "find-my-way";
import {
  realProjects,
  pluginSecretAllowed,
  SECRET_NAME_RE,
  SECRET_VALUE_MAX,
  type ChannelSender,
  type Harness,
  type ProviderDescriptor,
  type PluginCapability,
  type TerminalBackend,
  type TerminalPortForward,
  type TerminalPortForwardInput,
  type TerminalBackendStatusInput,
  type TerminalBackendUpdate,
  type TerminalRunEvent,
  type TerminalRunFilter,
  type TerminalRunInFlight,
  type PluginApprovalResult,
  type PluginContext,
  type PluginInstance,
  type PluginLog,
  type PluginManifest,
  type PluginRouteHandler,
  type PluginRouter,
  type QuestionAnswer,
  type WsServerEvent,
  grantedPluginCapabilities,
} from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import type { SecretKey, SecretsService } from "../services/secrets.js";
import type { InspectService } from "../services/inspect.js";
import { renderRead } from "../services/inspect-render.js";
import type { MemoryService } from "../services/memory.js";
import type { AttentionQueue } from "../services/attention.js";
import type { ChatMessenger } from "../services/chat-messenger.js";
import { PluginKv } from "./kv.js";
import { buildPluginShared, type PluginSharedStore } from "./shared-state.js";
import type { PluginOAuthService } from "./oauth.js";
import type { PluginSshHost } from "../services/ssh-keys/service.js";

/** The server's narrowing of the shared context: route handlers see Fastify's request and reply. */
export type ServerPluginContext = PluginContext<FastifyRequest, FastifyReply>;
export type ServerPluginRouteHandler = PluginRouteHandler<FastifyRequest, FastifyReply>;

/**
 * A plugin's route table — find-my-way, which IS Fastify's router, so `:param`
 * syntax and matching behave exactly as a Fastify route would. The real
 * handler rides in find-my-way's `store` slot: its own handler signature is
 * the raw Node one, and what the host calls is a Fastify-shaped handler.
 */
export type PluginRouteTable = Router.Instance<Router.HTTPVersion.V1>;

const TABLE_METHODS = ["get", "post", "put", "delete"] as const;

export function newRouteTable(): PluginRouteTable {
  return Router({ ignoreTrailingSlash: true });
}

/** Adapt a table to the `PluginRouter` a plugin's `define` receives. */
function routerFor(table: PluginRouteTable): PluginRouter<FastifyRequest, FastifyReply> {
  const r = {} as PluginRouter<FastifyRequest, FastifyReply>;
  for (const method of TABLE_METHODS) {
    r[method] = (path, handler) => {
      const normalized = `/${path.replace(/^\/+/, "")}`;
      table.on(method.toUpperCase() as Router.HTTPMethod, normalized, () => undefined, { handler });
    };
  }
  return r;
}

/** The slice of the broker the context needs — narrow so tests can fake it. */
export interface PluginQuestionAnswerer {
  answerQuestion(
    requestId: string,
    answer: { optionId?: string; answer?: string; notes?: string; answers?: QuestionAnswer[] },
  ): boolean;
  declineQuestion(requestId: string, message?: string): boolean;
  /** Why a remote caller may not answer this card (an SSH key grant), if it may not. */
  answerRefusal?(requestId: string): string | undefined;
}

/**
 * Where `ctx.approvals` lands — the broker, which owns the permission channel
 * the card rides. Narrow so tests can fake it.
 */
export interface PluginApprover {
  requestPluginApproval(
    chatId: string,
    origin: { pluginId: string; pluginName: string },
    req: {
      title: string;
      detail?: string;
      command?: string;
      cwd?: string;
      machine?: string;
      timeoutSeconds?: number;
      signal?: AbortSignal;
    },
  ): Promise<PluginApprovalResult>;
  cancelPluginApprovals(pluginId: string): number;
}

export interface PluginContextDeps {
  store: Store;
  bus: EventBus;
  secrets: SecretsService;
  inspect: InspectService;
  memory: MemoryService;
  attention: AttentionQueue;
  messenger: ChatMessenger;
  broker: PluginQuestionAnswerer;
  /** `ctx.approvals`. Absent in a context built without one; then the member is absent too. */
  approvals?: PluginApprover;
  /** `ctx.tools`: where registered agent tools go, and what every session serves from. */
  tools?: Pick<PluginToolRegistry, "register" | "unregisterAll" | "list"> & Partial<Pick<PluginToolRegistry, "setRestarting">>;
  /**
   * `ctx.shared`'s database in the config root. Absent in a context built
   * without one; then the member is absent too.
   */
  sharedState?: PluginSharedStore;
  log: PluginLog;
  /** The plugin's cached settings — read live so `onChange` and `get` agree. */
  settings: () => Record<string, unknown>;
  /**
   * Merge-patch the plugin's settings (`ctx.settings.set`), bound to its id by
   * the service, which owns the write path. Absent in a context built without
   * one; then the member is absent too.
   */
  setSettings?: (patch: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /**
   * Push a secret change to everything that expanded it — the
   * `SecretRefresher` the Secrets pane's save goes through. Optional so a unit
   * test can build a context without one; then a plugin's write is stored and
   * nothing is refreshed.
   */
  refreshSecrets?: (changed: SecretKey[]) => Promise<unknown>;
  /**
   * `ctx.instance`, read once per process by the container. Undefined when it
   * couldn't be read, and then the member is absent: a plugin that namespaces
   * by it must not get a made-up one.
   */
  instance?: () => PluginInstance | undefined;
  /** The host-run OAuth client flow (`ctx.oauth`). Optional so a unit test can build a context without it. */
  pluginOAuth?: PluginOAuthService;
  /**
   * The plugin's `ctx.processes`, already bound to its id. Supplied by the
   * service (it owns the process host); absent when the host has no runner,
   * in which case the member is absent too, capability or not.
   */
  processes?: PluginContext["processes"];
  /**
   * `ctx.runner` (E10/E26), shared by every plugin — it is a read-only view of
   * the whole machine. Supplied by the service alongside `processes`; absent
   * when the host has no runner.
   */
  runner?: PluginContext["runner"];
  /**
   * Dispatch's own ports for `ctx.runner.reservedPorts()` — this instance's,
   * and the installed one's from its `runtime.json`. Supplied by the container.
   */
  dispatchPorts?: () => Promise<Array<{ port: number; reason: string }>>;
  /**
   * Where `ctx.providers.register` lands — the host's `HarnessRegistry`. Absent
   * in a host built without one (unit tests); then the member is absent too.
   */
  providers?: {
    register(harness: Harness, descriptor: ProviderDescriptor): void;
    unregister(kind: string): Promise<void>;
  };
  /**
   * Where `ctx.terminals` lands — the host's `TerminalBackendRegistry`. Absent
   * in a host built without one; then the member is absent too.
   */
  terminals?: {
    register(backend: TerminalBackend, owner?: string): void;
    unregister(id: string): Promise<void>;
    has(id: string): boolean;
    publishPort(backendId: string, port: TerminalPortForwardInput): () => void;
    ports(chatId?: string): TerminalPortForward[];
    setStatus(id: string, status: TerminalBackendStatusInput): void;
    update(id: string, patch: TerminalBackendUpdate): void;
  };
  /**
   * Where `ctx.terminals.runs` / `onRun` read from — the TerminalService,
   * which is the only thing that knows what every shell is doing. Absent in a
   * host built without one; then those two members are absent.
   */
  terminalRuns?: {
    runs(filter?: TerminalRunFilter): TerminalRunInFlight[];
    onRun(fn: (e: TerminalRunEvent) => void): () => void;
  };
  /**
   * `ctx.dependencies` / `ctx.provides`, already bound to THIS plugin by the
   * service — which is what knows the other plugins, their phases and the
   * links between them. Handed out only when the manifest declares the key.
   */
  dependencies?: NonNullable<PluginContext["dependencies"]>;
  provides?: NonNullable<PluginContext["provides"]>;
  /**
   * Where `ctx.ssh` lands — the SSH key service, which serves each plugin an
   * agent of only the keys the owner granted it. Absent in a host built
   * without one; then the member is absent too.
   */
  ssh?: PluginSshHost;
}

/** What the host must tear down when the plugin goes away. */
export interface OwnedResources {
  /** Bus unsubscribes. */
  offs: Array<() => void>;
  /** The route table the prefix wildcard consults. Emptied on deactivate. */
  routes: PluginRouteTable;
  settingsListeners: Set<(next: unknown) => void>;
  /** The providers it registered: chats on them use this plugin. */
  providers: Set<string>;
  /**
   * Work teardown started and could not finish synchronously (a provider's
   * or a terminal backend's unregister, which runs its `dispose()`). `offs`
   * run synchronously, so they push their promise here and deactivation
   * awaits it — a plugin that depends on this one must not be taken down
   * (or its API cut off) while this one's `dispose()` is still calling it.
   */
  settling: Array<Promise<unknown>>;
}

export function newOwnedResources(): OwnedResources {
  return { offs: [], routes: newRouteTable(), settingsListeners: new Set(), providers: new Set(), settling: [] };
}

/** Default `ask` wait, matching `chat_ask`'s posture of "long, but not forever". */
const DEFAULT_ASK_SECONDS = 600;

export function buildPluginContext(
  manifest: PluginManifest,
  dir: string,
  deps: PluginContextDeps,
  owned: OwnedResources,
): ServerPluginContext {
  const id = manifest.id;
  const caps = new Set<PluginCapability>(grantedPluginCapabilities(manifest));
  const has = (c: PluginCapability) => caps.has(c);
  // The messenger's channel sender for this plugin: rate limits key on the
  // name, and the row is stamped `origin: "channel"` with it.
  const channel = (sender?: string): ChannelSender => ({ name: sender?.trim() || id });
  const instance = deps.instance?.();

  const ctx: ServerPluginContext = {
    id,
    dir,
    version: manifest.version,
    log: deps.log,
    ...(instance ? { instance } : {}),

    settings: {
      get: <T = Record<string, unknown>>() => deps.settings() as T,
      onChange: (fn) => {
        owned.settingsListeners.add(fn);
        return () => owned.settingsListeners.delete(fn);
      },
      ...(deps.setSettings ? { set: deps.setSettings } : {}),
    },

    projects: {
      list: async () =>
        realProjects(await deps.store.listProjects()).map((p) => ({
          id: p.id,
          name: p.name,
          repoPath: p.repoPath,
          worktreeRoot: p.worktreeRoot,
          defaultBranch: p.defaultBranch,
        })),
      get: async (projectId) => {
        const p = await deps.store.getProject(projectId);
        if (!p) return undefined;
        return {
          id: p.id,
          name: p.name,
          repoPath: p.repoPath,
          worktreeRoot: p.worktreeRoot,
          defaultBranch: p.defaultBranch,
        };
      },
    },

    emit: (payload, chatId) => {
      deps.bus.publish({ type: "plugin-event", plugin: id, ...(chatId ? { chatId } : {}), payload });
    },
  };

  if (has("events")) {
    ctx.bus = {
      on: (type, fn) => {
        const off = deps.bus.on(type, fn);
        owned.offs.push(off);
        return off;
      },
      subscribe: (fn: (evt: WsServerEvent) => void) => {
        const off = deps.bus.subscribe(fn);
        owned.offs.push(off);
        return off;
      },
    };
  }

  if (has("routes")) {
    const router = routerFor(owned.routes);
    ctx.routes = (define) => define(router);
  }

  if (has("secrets")) {
    const declared = manifest.secrets ?? [];
    const covered = (name: string) => pluginSecretAllowed(declared, name);
    const secrets: NonNullable<ServerPluginContext["secrets"]> = {
      get: async (name) => {
        if (!covered(name)) {
          deps.log.warn(`secret "${name}" is not listed under secrets: in plugin.yaml`);
          return undefined;
        }
        // `list()` is what refreshes the secrets cache from disk; `resolve`
        // alone reads whatever was last synced.
        await deps.secrets.list();
        return deps.secrets.resolve(undefined, name);
      },
      list: async () =>
        (await deps.secrets.list()).filter((s) => s.scope === "global" && covered(s.name)).map((s) => s.name),
    };
    if (has("secrets:write")) {
      // A write the manifest does not cover THROWS rather than warning like
      // `get`: a pairing flow that believes it saved a key and finds nothing
      // on the next boot is a worse failure than an error at the call.
      const writable = (name: string): SecretKey => {
        if (!SECRET_NAME_RE.test(name)) throw new Error(`"${name}" is not a valid secret name`);
        if (!covered(name)) throw new Error(`secret "${name}" is not listed under secrets: in plugin.yaml`);
        // GLOBAL only: plugins are global, and a project secret is the
        // project's — the same reason `get` resolves without a project.
        return { name, scope: "global" };
      };
      // Awaited so the caller's next step sees the new value everywhere, but
      // never fatal: the value IS stored, and a sub-app that failed to restart
      // is the refresher's to report, not a reason to tell the plugin its
      // write failed.
      const refresh = async (key: SecretKey) => {
        await deps.refreshSecrets?.([key]).catch((err: unknown) => {
          deps.log.warn(`secret "${key.name}" was saved but its consumers were not all refreshed: ${String(err)}`);
        });
      };
      secrets.set = async (name, value) => {
        const key = writable(name);
        if (typeof value !== "string" || !value) throw new Error(`secret "${name}" needs a non-empty string value — use delete() to remove it`);
        if (value.length > SECRET_VALUE_MAX) throw new Error(`secret "${name}" is over ${SECRET_VALUE_MAX / 1024} KiB`);
        await deps.secrets.set(key, value);
        deps.log.info(`stored secret ${name}`);
        await refresh(key);
      };
      secrets.delete = async (name) => {
        const key = writable(name);
        const removed = await deps.secrets.delete(key);
        if (removed) {
          deps.log.info(`deleted secret ${name}`);
          await refresh(key);
        }
        return removed;
      };
    }
    ctx.secrets = secrets;
  }

  if (has("kv")) {
    ctx.kv = new PluginKv(deps.store.stateDb, id);
  }

  if (has("chats:read") || has("chats:write")) {
    ctx.chats = {};
    if (has("chats:read")) {
      ctx.chats.list = async (q = {}) => {
        const chats = await deps.store.listChats(q.projectId);
        return chats
          .filter((c) => (q.archived ? true : !c.archived))
          .filter((c) => (q.status ? c.status === q.status : true))
          .filter((c) => (q.since ? (c.updatedAt ?? c.createdAt) >= q.since : true))
          .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
          .slice(0, q.limit ?? 50)
          .map((c) => ({
            id: c.id,
            title: c.title,
            projectId: c.projectId,
            status: c.status,
            archived: c.archived,
            harness: c.harness,
            model: c.model,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt ?? c.createdAt,
            worktrees: c.worktrees,
            prs: c.prs.map((p) => p.number),
          }));
      };
      ctx.chats.find = async (q) => (await deps.inspect.findChats(q)).chats;
      ctx.chats.read = async (chatId, view = "digest", opts = {}) =>
        renderRead(await deps.inspect.readChat({ chatId, view, ...opts }));
      ctx.chats.state = async (chatId) => {
        const s = await deps.messenger.state(chatId);
        return s && { ...s, prs: s.prs.map((p) => p.number) };
      };
    }
    if (has("chats:write")) {
      ctx.chats.send = async (chatId, text, opts = {}) =>
        deps.messenger.send({
          channel: channel(opts.sender),
          to: chatId,
          message: text,
          delivery: opts.delivery,
        });
      ctx.chats.ask = async (chatId, question, opts = {}) =>
        deps.messenger.ask({
          channel: channel(opts.sender),
          to: chatId,
          question,
          timeoutMs: (opts.timeoutSeconds ?? DEFAULT_ASK_SECONDS) * 1000,
        });
      ctx.chats.reply = async (askId, answer) => {
        // `reply` insists the replier is the chat that was asked — the guard
        // against a third chat answering on another's behalf. A plugin has the
        // host's privileges and answers AS that chat, so it looks the target up.
        const target = deps.messenger.targetOf(askId);
        if (!target) return { ok: false, message: `no pending ask "${askId}"` };
        const result = deps.messenger.reply({ from: target, askId, answer });
        return result.ok ? { ok: true } : { ok: false, message: result.message };
      };
    }
  }

  if (has("chats:read") || has("chats:write")) {
    ctx.attention = {};
    if (has("chats:read")) ctx.attention.list = async () => deps.attention.list();
    if (has("chats:write")) {
      ctx.attention.answer = async (itemId, answer) => {
        const item = deps.attention.get(itemId);
        if (!item) return { ok: false, message: `no attention item "${itemId}"` };
        if (item.kind !== "question" || !item.permissionRequestId) {
          // A permission is the human's to grant; an integration answering a
          // tool-call prompt would be the one thing the consent model forbids.
          return { ok: false, message: `attention item "${itemId}" is a ${item.kind}, not a question` };
        }
        // No actor: a plugin is a remote caller, so a card reserved for a
        // person (an SSH key grant) refuses here — and inside answerQuestion
        // too, so this line is the message, not the guard.
        const refused = "decline" in answer ? undefined : deps.broker.answerRefusal?.(item.permissionRequestId);
        if (refused) return { ok: false, message: refused };
        const ok =
          "decline" in answer
            ? deps.broker.declineQuestion(item.permissionRequestId)
            : deps.broker.answerQuestion(item.permissionRequestId, answer);
        return ok ? { ok: true } : { ok: false, message: "the question is no longer pending" };
      };
    }
  }

  if (has("oauth") && deps.pluginOAuth) {
    // Bound to this plugin's id: a plugin names its own clients and cannot
    // reach another plugin's tokens by naming that plugin.
    const oauth = deps.pluginOAuth;
    ctx.oauth = {
      connectUrl: (name) => oauth.connectUrl(id, name),
      token: (name) => oauth.token(id, name),
      disconnect: (name) => oauth.disconnect(id, name),
    };
  }

  if (has("process") && deps.processes) {
    ctx.processes = deps.processes;
  }

  if (has("providers") && deps.providers) {
    const providers = deps.providers;
    ctx.providers = {
      register: (harness, descriptor) => {
        providers.register(harness, descriptor);
        owned.providers.add(harness.kind);
        // Torn down with the plugin, like a route or a bus listener: a
        // switched-off plugin's runtime must not keep taking new sessions.
        // Caught here: `offs` run synchronously during teardown, and a
        // harness whose `dispose()` rejects would otherwise be an unhandled
        // rejection — fatal to the whole process.
        owned.offs.push(() => {
          owned.settling.push(
            providers.unregister(harness.kind).catch((err: unknown) => {
              deps.log.error(`provider "${harness.kind}" failed to dispose`, err);
            }),
          );
        });
      },
    };
  }

  if (has("terminals") && deps.terminals) {
    const terminals = deps.terminals;
    // Bound to this plugin: it may publish ports only for backends IT
    // registered, so one plugin cannot advertise a URL as another's.
    const mine = new Set<string>();
    const own = (backendId: string): void => {
      if (!mine.has(backendId)) {
        throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
      }
    };
    ctx.terminals = {
      registerBackend: (backend) => {
        terminals.register(backend, id);
        mine.add(backend.id);
        // Torn down with the plugin, like a provider: the shells on it are
        // ended (each says so), its ports withdrawn, its `dispose()` called.
        owned.offs.push(() => {
          // Only if it is still OURS: after `unregisterBackend`, the id may
          // have been claimed by another plugin, whose backend this teardown
          // must not take down.
          if (!mine.delete(backend.id)) return;
          owned.settling.push(
            terminals.unregister(backend.id).catch((err: unknown) => {
              deps.log.error(`terminal backend "${backend.id}" failed to unregister`, err);
            }),
          );
        });
      },
      publishPort: (backendId, port) => {
        own(backendId);
        return terminals.publishPort(backendId, port);
      },
      ports: (chatId) => terminals.ports(chatId),
      setStatus: (backendId, status) => {
        own(backendId);
        terminals.setStatus(backendId, status);
      },
      updateBackend: (backendId, update) => {
        own(backendId);
        terminals.update(backendId, update);
      },
      // Not `async`: a foreign id throws like the calls above, rather than
      // rejecting a promise a caller may never await.
      unregisterBackend: (backendId) => {
        own(backendId);
        // Forgotten first, so the teardown `off` above skips it — by then the
        // id may belong to another plugin.
        mine.delete(backendId);
        return terminals.unregister(backendId);
      },
    };
    if (deps.terminalRuns) {
      const source = deps.terminalRuns;
      // A run on a shell this plugin does not serve is counted, not shown:
      // `terminals` is consent to see the commands run on ITS backends, and a
      // lock needs to know a run exists, never what it is.
      const visible = (run: TerminalRunInFlight): TerminalRunInFlight => {
        if (mine.has(run.backend)) return run;
        const { command: _hidden, ...rest } = run;
        return rest;
      };
      ctx.terminals.runs = (filter) => source.runs(filter).map(visible);
      ctx.terminals.onRun = (fn) => {
        const off = source.onRun((e) => fn({ ...e, run: visible(e.run) }));
        owned.offs.push(off);
        return off;
      };
    }
  }

  if (has("runner") && deps.runner) {
    ctx.runner = deps.runner;
  }

  if (has("shared") && deps.sharedState) {
    const shared = buildPluginShared(deps.sharedState, id, instance);
    ctx.shared = shared.api;
    // Locks are leases and would expire on their own, but a plugin going down
    // gives back what it holds NOW — the other instance should not wait out a
    // TTL for a lock whose holder is gone for certain.
    owned.offs.push(() => shared.dispose());
  }

  if (has("approvals") && deps.approvals) {
    const approvals = deps.approvals;
    ctx.approvals = {
      // `async` so a bad argument is a rejection, never a throw out of a call
      // the plugin may not have wrapped in try.
      request: async (chatId, req) => {
        if (typeof chatId !== "string" || !chatId) throw new Error("approvals.request: chatId is required");
        const r = req ?? ({} as Partial<typeof req>);
        // Field by field: the card shows exactly these and nothing else a
        // plugin might tuck into the object. The NAME is the manifest's, so a
        // plugin cannot ask in another plugin's name.
        return approvals.requestPluginApproval(
          chatId,
          { pluginId: id, pluginName: manifest.name },
          {
            title: r.title as string,
            detail: r.detail,
            command: r.command,
            cwd: r.cwd,
            machine: r.machine,
            timeoutSeconds: r.timeoutSeconds,
            signal: r.signal as AbortSignal | undefined,
          },
        );
      },
    };
    // A plugin going down withdraws its open cards: an answer would resolve a
    // promise nothing is reading, and a stale "approve" must not be clickable.
    owned.offs.push(() => {
      approvals.cancelPluginApprovals(id);
    });
  }

  if (has("tools") && deps.tools) {
    const tools = deps.tools;
    ctx.tools = {
      // Under the MANIFEST's id and name: a plugin cannot serve a tool from
      // another plugin's server, or have its errors read as another's.
      register: (tool) => tools.register(id, manifest.name, tool as never),
    };
    // Deactivation (disable, update, uninstall) takes them all back. A session
    // still holding the server gets "no longer available" from the next call.
    owned.offs.push(() => tools.unregisterAll(id));
  }

  if (has("ssh") && deps.ssh) {
    // Bound to the MANIFEST's id: the grant names a plugin, and a plugin can
    // only ever be handed an agent for its own.
    const binding = deps.ssh.forPlugin(id);
    ctx.ssh = {
      keys: () => binding.keys(),
      agent: (opts) => binding.agent(opts),
      onChange: (fn) => binding.onChange(fn),
    };
    // Going down closes its agents: an ssh2 connection mid-handshake gets a
    // closed socket rather than signatures from a plugin that is gone.
    owned.offs.push(() => {
      owned.settling.push(binding.close());
    });
  }

  if (has("memory")) {
    ctx.memory = {
      recall: async (projectId, query) => {
        const r = await deps.memory.recall(projectId, query);
        if (!r.matches.length) return r.index;
        const bodies = r.matches.map((m) => `## ${m.name}\n${m.description}\n\n${m.body}`);
        return `${r.index}\n\n${bodies.join("\n\n---\n\n")}`;
      },
      remember: async (projectId, m) => {
        await deps.memory.write(projectId, m);
      },
      forget: async (projectId, name) => {
        await deps.memory.delete(projectId, name);
      },
    };
  }

  // Only for a manifest that declares them: a plugin that never said it uses
  // another must find no way in. The owner's consent at install covers what
  // the manifest lists and nothing else.
  if (deps.dependencies && Object.keys(manifest.dependencies ?? {}).length) ctx.dependencies = deps.dependencies;
  if (deps.provides && Object.keys(manifest.provides ?? {}).length) ctx.provides = deps.provides;

  return ctx;
}
