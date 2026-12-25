/**
 * `@dispatch/plugin-sdk/testing` — a fake `PluginContext` so a server plugin's
 * `activate` runs in a unit test with no Dispatch server.
 *
 * Every member the real context has is here, in memory: `kv` is a Map, the bus
 * is a listener list you `publish` into, routes are a table you `call`,
 * settings are a value you `set` to fire `onChange`, sends and asks are
 * recorded. The shape is the SDK's {@link PluginContext}, so a plugin written
 * against it needs no test-only seam — and a test that passes here has
 * exercised the same code the host will call.
 *
 * What it does NOT do: enforce the 30 s activate budget or persist anything.
 * Those are the host's job and its test suite's. Two plugins that depend on
 * each other run together under {@link createTestHost}. Verify against a real
 * instance before shipping (docs/plugins.md → "Testing").
 *
 * The code is in `testing/`. Each name a plugin may import is listed here by
 * hand, because those modules also export helpers to each other and a plugin
 * must not come to depend on one. A module there never imports this file: that
 * is a cycle.
 */
import type {
  AttentionItem,
  PluginApprovalResult,
  PluginReservedPort,
  PluginRunnerProcess,
  PluginAskResult,
  PluginCapability,
  PluginInstance,
  PluginModule,
  PluginShutdownReason,
  PluginSshKey,
  PluginMemoryInput,
  PluginSendResult,
  QuestionAnswer,
  TerminalAfterRunResult,
  TerminalBackend,
  TerminalBeforeRunResult,
  TerminalPortForward,
  TerminalBackendStatusInput,
  TerminalBackendUpdate,
  TerminalRunEvent,
  TerminalRunInFlight,
  WsServerEvent,
  WsServerEventType,
  PluginTool,
  PluginDependencySpec,
  PluginDependencyStatus,
  PluginStatus,
} from "@dispatch/shared";
import {
  PLUGIN_TOOL_LIMITS,
  PLUGIN_TOOL_NAME_PATTERN,
  normalizePluginToolResult,
  pluginToolError,
  pluginToolThrown,
  pluginToolQualifiedName,
  PLUGIN_SHARED_LIMITS,
  PLUGIN_APPROVAL_DEFAULT_TIMEOUT_SECONDS,
  PLUGIN_APPROVAL_LIMITS,
  PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS,
  PLUGIN_CAPABILITIES,
  PLUGIN_RECONCILE_BUDGET_MS,
  grantedPluginCapabilities,
  PLUGIN_SHUTDOWN_BUDGET_MS,
  SECRET_NAME_RE,
  SECRET_VALUE_MAX,
  applySettingsPatch,
  checkPluginSettings,
  compilePluginSettingsSchema,
  pluginSecretAllowed,
  sameSettingsValue,
  blockedReason,
  liveDependencyState,
  resolvePluginDependencies,
} from "@dispatch/shared";
import type { PluginContext, PluginRequest } from "./index.js";
import { withHostBudget } from "./testing/budget.js";
import type { TestContext, TestLogLine } from "./testing/context.js";
import { TEST_INSTANCE, createTestSharedStore } from "./testing/instances.js";
import {
  HOST_BINDINGS,
  type HostBinding,
  TestLinkTable,
  checkUse,
  declaredUses,
  fakeDependencies,
  fakeProvides,
} from "./testing/links.js";
import type { TestContextOptions } from "./testing/options.js";
import { type Route, makeReply, matchRoute } from "./testing/routes.js";
import { testMcpProcess, testRemoteUrl } from "./testing/terminals.js";

export type { TestContextOptions } from "./testing/options.js";
export type {
  TestRouteCall,
  TestRouteResult,
  TestLogLine,
  TestContext,
} from "./testing/context.js";
export { type TestSharedStore, createTestSharedStore, TEST_INSTANCE } from "./testing/instances.js";
export type { TestMcpProcess, TestMcpProcessEvent } from "./testing/terminals.js";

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
  const kv = new Map<string, unknown>(Object.entries(opts.kv ?? {}));
  const secrets = new Map<string, string>(Object.entries(opts.secrets ?? {}));
  let settings: Record<string, unknown> = { ...(opts.settings ?? {}) };
  const settingsListeners = new Set<(next: unknown) => void>();
  const settingsCheck = opts.settingsSchema === undefined ? undefined : compilePluginSettingsSchema(opts.settingsSchema);
  const listeners = new Set<(evt: WsServerEvent) => void>();
  const routes: Route[] = [];
  const sent: TestContext["sent"] = [];
  const asked: TestContext["asked"] = [];
  const replied: TestContext["replied"] = [];
  const answered: TestContext["answered"] = [];
  const approvalLog: TestContext["approvals"] = [];
  const registeredTools = new Map<string, PluginTool>();
  const attention: AttentionItem[] = [];
  const memory = new Map<string, Map<string, PluginMemoryInput>>();
  const processes = new Map<string, { id: string; status: string; ports?: number[]; url?: string }>();
  const runnerProcesses: PluginRunnerProcess[] = [];
  // A real host always reserves these (server `dispatchPorts`), so a plugin's
  // test sees the same floor it will meet in production.
  const reservedPorts: PluginReservedPort[] = [
    { port: 4318, owner: "dispatch", reason: "the installed Dispatch instance's default port" },
    { port: 4319, owner: "dispatch", reason: "the development Dispatch instance's default port" },
    { port: 24678, owner: "dispatch", reason: "a development Dispatch instance's live-reload socket" },
  ];
  const oauthTokens = new Map<string, string>();
  const providers: TestContext["providers"] = [];
  const terminalBackends = new Map<string, TerminalBackend>();
  const terminalPorts: TerminalPortForward[] = [];
  const terminalStatus = new Map<string, TerminalBackendStatusInput>();
  const terminalUpdates = new Map<string, TerminalBackendUpdate>();
  const projects = opts.projects ?? [];
  const chats = opts.chats ?? [];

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
    settings: {
      get: <T = Record<string, unknown>>() => settings as T,
      onChange: (fn) => {
        settingsListeners.add(fn);
        return () => settingsListeners.delete(fn);
      },
      // The host's rule: a top-level merge patch, the schema judged only on
      // the keys it changes, listeners told only when something changed.
      set: async (patch) => {
        const next = applySettingsPatch(settings, patch);
        const { refused } = checkPluginSettings(settingsCheck, settings, next);
        if (refused.length) throw new Error(`settings for "${id}" do not match its schema — ${refused.join("; ")}`);
        if (!sameSettingsValue(settings, next)) {
          settings = next;
          for (const fn of [...settingsListeners]) fn(settings);
        }
        return settings;
      },
    },
    projects: {
      list: async () => [...projects],
      get: async (projectId) => projects.find((p) => p.id === projectId),
    },
    emit: (payload, chatId) => {
      emitted.push(chatId === undefined ? { payload } : { payload, chatId });
    },
  };

  if (has("events")) {
    ctx.bus = {
      on: <T extends WsServerEventType>(type: T, fn: (evt: Extract<WsServerEvent, { type: T }>) => void) => {
        const wrapped = (evt: WsServerEvent) => {
          if (evt.type === type) fn(evt as Extract<WsServerEvent, { type: T }>);
        };
        listeners.add(wrapped);
        return () => listeners.delete(wrapped);
      },
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
  }

  const sshKeys: PluginSshKey[] = [...(opts.sshKeys ?? [])];
  const sshListeners = new Set<(keys: PluginSshKey[]) => void>();
  const sshAgentCalls: TestContext["ssh"]["agentCalls"] = [];
  const sshChanged = () => {
    const snapshot = [...sshKeys].sort((a, b) => a.name.localeCompare(b.name));
    for (const fn of sshListeners) fn(snapshot);
  };
  if (has("ssh")) {
    ctx.ssh = {
      keys: async () => [...sshKeys].sort((a, b) => a.name.localeCompare(b.name)),
      // Resolves a key the way the host does — id, fingerprint, then name —
      // and rejects one that isn't granted, so the plugin's error path runs.
      agent: async (o = {}) => {
        sshAgentCalls.push(o.key === undefined ? {} : { key: o.key });
        let key: PluginSshKey | undefined;
        if (o.key !== undefined) {
          const r = String(o.key).trim();
          key =
            sshKeys.find((k) => k.id === r) ??
            sshKeys.find((k) => k.fingerprint === r || k.fingerprint === `SHA256:${r}`) ??
            sshKeys.find((k) => k.name.toLowerCase() === r.toLowerCase());
          if (!key) throw new Error(`No SSH key "${o.key}" is granted to this plugin. The owner grants keys in Settings → SSH keys.`);
        }
        const a = opts.sshAgent;
        return typeof a === "function" ? a(key) : (a ?? `test-ssh-agent${key ? `:${key.id}` : ""}`);
      },
      onChange: (fn) => {
        sshListeners.add(fn);
        return () => sshListeners.delete(fn);
      },
    };
  }

  if (has("approvals")) {
    ctx.approvals = {
      // The host's refusals, so a plugin's error path is exercised here too.
      request: async (chatId, req) => {
        if (typeof chatId !== "string" || !chatId) throw new Error("approvals.request: chatId is required");
        const title = typeof req?.title === "string" ? req.title.trim() : "";
        if (!title) throw new Error("approvals.request: title is required");
        for (const [key, max] of Object.entries(PLUGIN_APPROVAL_LIMITS)) {
          const v = key === "title" ? title : (req as unknown as Record<string, unknown>)[key];
          if (v === undefined) continue;
          if (typeof v !== "string") throw new Error(`approvals.request: ${key} must be a string`);
          if (v.length > max) throw new Error(`approvals.request: ${key} is over ${max} characters`);
        }
        const timeoutSeconds = req.timeoutSeconds ?? PLUGIN_APPROVAL_DEFAULT_TIMEOUT_SECONDS;
        if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS) {
          throw new Error(`approvals.request: timeoutSeconds must be above 0 and at most ${PLUGIN_APPROVAL_MAX_TIMEOUT_SECONDS}`);
        }
        if (req.signal?.aborted) return { decision: "cancelled", at: Date.now() };
        const entry: TestContext["approvals"][number] = { chatId, request: req };
        approvalLog.push(entry);
        const scripted = Promise.resolve(opts.approve ? opts.approve(chatId, req) : ("timeout" as const)).then(
          (a): PluginApprovalResult => {
            const r = typeof a === "string" ? { decision: a } : a;
            // As on the host: a name only on an answer a person gave.
            const named = r.decision === "approved" || r.decision === "denied";
            return { decision: r.decision, ...(named && r.by ? { by: r.by } : {}), at: Date.now() };
          },
        );
        const withdrawn = new Promise<PluginApprovalResult>((resolve) => {
          req.signal?.addEventListener("abort", () => resolve({ decision: "cancelled", at: Date.now() }), {
            once: true,
          });
        });
        entry.result = await Promise.race([scripted, withdrawn]);
        return entry.result;
      },
    };
  }

  if (has("tools")) {
    ctx.tools = {
      register: (tool) => {
        const t = tool as PluginTool;
        if (!t || typeof t !== "object") throw new Error("tools.register: a tool is an object");
        if (typeof t.name !== "string" || !PLUGIN_TOOL_NAME_PATTERN.test(t.name)) {
          throw new Error(`tools.register: name must match ${PLUGIN_TOOL_NAME_PATTERN} (lower snake case)`);
        }
        const qualified = pluginToolQualifiedName(id, t.name);
        if (qualified.length > PLUGIN_TOOL_LIMITS.qualifiedNameLength) {
          throw new Error(
            `tools.register: "${qualified}" is ${qualified.length} characters; the agent-facing name may be at most ${PLUGIN_TOOL_LIMITS.qualifiedNameLength}`,
          );
        }
        if (typeof t.description !== "string" || !t.description.trim()) {
          throw new Error(`tools.register: ${t.name} needs a description`);
        }
        if (t.description.length > PLUGIN_TOOL_LIMITS.descriptionLength) {
          throw new Error(`tools.register: ${t.name}'s description is over ${PLUGIN_TOOL_LIMITS.descriptionLength} characters`);
        }
        if (typeof t.handler !== "function") throw new Error(`tools.register: ${t.name} needs a handler`);
        if (t.inputSchema !== undefined && t.inputSchema?.type !== "object") {
          throw new Error(`tools.register: ${t.name}'s inputSchema must be a JSON Schema with type "object"`);
        }
        if (registeredTools.has(t.name)) throw new Error(`tools.register: "${t.name}" is already registered; unregister it first`);
        if (registeredTools.size >= PLUGIN_TOOL_LIMITS.toolsPerPlugin) {
          throw new Error(`tools.register: at most ${PLUGIN_TOOL_LIMITS.toolsPerPlugin} tools per plugin`);
        }
        registeredTools.set(t.name, t);
        return () => {
          if (registeredTools.get(t.name) === t) registeredTools.delete(t.name);
        };
      },
    };
  }

  if (has("shared")) {
    const store = opts.sharedStore ?? createTestSharedStore();
    const L = PLUGIN_SHARED_LIMITS;
    const me = opts.instance === null ? undefined : { ...TEST_INSTANCE, ...opts.instance };
    const k = (key: string) => {
      if (typeof key !== "string" || !key || key.length > L.keyLength) throw new Error(`shared: a key is a string of 1–${L.keyLength} characters`);
      return `${id}\u0000${key}`;
    };
    const ln = (name: string) => {
      if (typeof name !== "string" || !name || name.length > L.lockNameLength) {
        throw new Error(`shared: a lock name is a string of 1–${L.lockNameLength} characters`);
      }
      return `${id}\u0000${name}`;
    };
    const copy = (v: unknown) => {
      const json = JSON.stringify(v);
      if (json === undefined) throw new Error("shared: the value has no JSON form");
      if (json.length > L.valueBytes) throw new Error(`shared: the value is over ${L.valueBytes} bytes as JSON`);
      return JSON.parse(json) as unknown;
    };
    const write = (key: string, value: unknown): number => {
      // As on the host: one counter per plugin, so a key deleted and created
      // again never gets back a version a reader may still hold.
      const version = (store.seq.get(id) ?? 0) + 1;
      store.seq.set(id, version);
      store.values.set(key, { value: copy(value), version, updatedAt: store.now(), ...(me ? { updatedBy: me.id } : {}) });
      return version;
    };
    const ttlOf = (t: number | undefined) => {
      const ttl = t ?? L.defaultTtlMs;
      if (!Number.isFinite(ttl) || ttl < L.minTtlMs || ttl > L.maxTtlMs) throw new Error(`shared: ttlMs must be between ${L.minTtlMs} and ${L.maxTtlMs}`);
      return ttl;
    };
    ctx.shared = {
      get: async (key) => {
        const e = store.values.get(k(key));
        return (e ? copy(e.value) : undefined) as never;
      },
      entry: async (key) => {
        const e = store.values.get(k(key));
        return e ? ({ ...e, value: copy(e.value) } as never) : undefined;
      },
      set: async (key, value) => {
        const kk = k(key);
        if (value === undefined) {
          store.values.delete(kk);
          return 0;
        }
        return write(kk, value);
      },
      compareAndSet: async (key, expected, value) => {
        const kk = k(key);
        const cur = store.values.get(kk);
        if ((cur?.version ?? null) !== expected) return { ok: false, ...(cur ? { current: { ...cur, value: copy(cur.value) } } : {}) };
        if (value === undefined) {
          store.values.delete(kk);
          return { ok: true, version: 0 };
        }
        return { ok: true, version: write(kk, value) };
      },
      delete: async (key) => store.values.delete(k(key)),
      list: async (prefix = "") =>
        [...store.values.keys()]
          .filter((key) => key.startsWith(`${id}\u0000${prefix}`))
          .map((key) => key.slice(id.length + 1))
          .sort(),
      lock: async (name, o = {}) => {
        const key = ln(name);
        const ttl = ttlOf(o.ttlMs);
        const deadline = store.now() + (o.waitMs ?? 0);
        for (;;) {
          if (o.signal?.aborted) return undefined;
          const held = store.locks.get(key);
          if (!held || held.expiresAt <= store.now()) {
            const row = {
              token: `${Math.random()}`,
              ...(me ? { instanceId: me.id, role: me.role } : {}),
              acquiredAt: store.now(),
              expiresAt: store.now() + ttl,
            };
            store.locks.set(key, row);
            let lost = false;
            let released = false;
            const lease = {
              name,
              acquiredAt: row.acquiredAt,
              get expiresAt() {
                return row.expiresAt;
              },
              get lost() {
                return lost;
              },
              renew: async (ms?: number) => {
                const cur = store.locks.get(key);
                if (released || lost || cur !== row || row.expiresAt <= store.now()) {
                  if (!released && !lost) {
                    lost = true;
                    o.onLost?.();
                  }
                  return false;
                }
                row.expiresAt = store.now() + ttlOf(ms ?? ttl);
                return true;
              },
              release: async () => {
                if (released) return;
                released = true;
                if (store.locks.get(key) === row) store.locks.delete(key);
              },
            };
            return lease;
          }
          if (store.now() >= deadline) return undefined;
          // No real clock to wait on: a test moves `now` or releases the
          // holder between polls.
          await new Promise((r) => setTimeout(r, 5));
        }
      },
      holder: async (name) => {
        const held = store.locks.get(ln(name));
        if (!held || held.expiresAt <= store.now()) return undefined;
        return {
          ...(held.instanceId ? { instanceId: held.instanceId } : {}),
          ...(held.role ? { role: held.role as PluginInstance["role"] } : {}),
          mine: !!me && held.instanceId === me.id,
          acquiredAt: held.acquiredAt,
          expiresAt: held.expiresAt,
        };
      },
    };
  }

  if (has("routes")) {
    const add = (method: string) => (path: string, handler: Route["handler"]) => {
      routes.push({ method, segments: path.split("/").filter(Boolean), handler });
    };
    ctx.routes = (define) =>
      define({ get: add("GET"), post: add("POST"), put: add("PUT"), delete: add("DELETE") });
  }

  if (has("secrets")) {
    const covered = (name: string) => !opts.manifestSecrets || pluginSecretAllowed(opts.manifestSecrets, name);
    const s: NonNullable<PluginContext["secrets"]> = {
      get: async (name) => (covered(name) ? secrets.get(name) : undefined),
      list: async () => [...secrets.keys()].filter(covered).sort(),
    };
    if (has("secrets:write")) {
      // The host's refusals, word for word where it matters: a test that
      // passes here must not be one that throws on the real store.
      const writable = (name: string) => {
        if (!SECRET_NAME_RE.test(name)) throw new Error(`"${name}" is not a valid secret name`);
        if (!covered(name)) throw new Error(`secret "${name}" is not listed under secrets: in plugin.yaml`);
      };
      s.set = async (name, value) => {
        writable(name);
        if (typeof value !== "string" || !value) throw new Error(`secret "${name}" needs a non-empty string value — use delete() to remove it`);
        if (value.length > SECRET_VALUE_MAX) throw new Error(`secret "${name}" is over ${SECRET_VALUE_MAX / 1024} KiB`);
        secrets.set(name, value);
      };
      s.delete = async (name) => {
        writable(name);
        return secrets.delete(name);
      };
    }
    ctx.secrets = s;
  }

  if (has("kv")) {
    ctx.kv = {
      get: async <T = unknown>(key: string) => kv.get(key) as T | undefined,
      set: async (key, value) => {
        // Mirrors the host: `undefined` has no JSON form, so a set to nothing is a delete.
        if (value === undefined) kv.delete(key);
        else kv.set(key, JSON.parse(JSON.stringify(value)) as unknown);
      },
      delete: async (key) => {
        kv.delete(key);
      },
      list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)).sort(),
    };
  }

  if (has("chats:read") || has("chats:write")) {
    ctx.chats = {};
    ctx.attention = {};
    if (has("chats:read")) {
      ctx.chats.list = async (q = {}) =>
        chats
          .filter((c) => (q.projectId ? c.projectId === q.projectId : true))
          .filter((c) => (q.archived ? true : !c.archived))
          .filter((c) => (q.status ? c.status === q.status : true))
          .filter((c) => (q.since ? c.updatedAt >= q.since : true))
          .slice(0, q.limit ?? 50);
      ctx.chats.find = async (q) =>
        chats.filter((c) => (q.query ? c.title.toLowerCase().includes(q.query.toLowerCase()) : true));
      ctx.chats.read = async (chatId, view = "digest") =>
        opts.readChat ? opts.readChat(chatId, view) : `[${view} of ${chatId}]`;
      ctx.chats.state = async (chatId) => {
        if (opts.stateOf) return opts.stateOf(chatId);
        const chat = chats.find((c) => c.id === chatId);
        if (!chat) return null;
        return {
          chatId,
          title: chat.title,
          projectId: chat.projectId,
          status: "idle",
          dormant: false,
          blockedOnHuman: false,
          updatedAt: chat.updatedAt,
          prs: chat.prs ?? [],
          heldMessages: 0,
        };
      };
      ctx.attention.list = async () => [...attention];
    }
    if (has("chats:write")) {
      ctx.chats.send = async (chatId, text, o = {}): Promise<PluginSendResult> => {
        sent.push({ chatId, text, ...(o.delivery ? { delivery: o.delivery } : {}), ...(o.sender ? { sender: o.sender } : {}) });
        return { ok: true };
      };
      ctx.chats.ask = async (chatId, question, o = {}): Promise<PluginAskResult> => {
        asked.push({
          chatId,
          question,
          ...(o.timeoutSeconds !== undefined ? { timeoutSeconds: o.timeoutSeconds } : {}),
          ...(o.sender ? { sender: o.sender } : {}),
        });
        const answer = opts.answerAsk?.(chatId, question);
        const askId = `ask-${asked.length}`;
        return answer === undefined
          ? { ok: true, askId, answered: false, reason: "timeout" }
          : { ok: true, askId, answered: true, answer };
      };
      ctx.chats.reply = async (askId, answer) => {
        replied.push({ askId, answer });
        return { ok: true };
      };
      ctx.attention.answer = async (itemId, answer: { optionId?: string; answer?: string; notes?: string; answers?: QuestionAnswer[] } | { decline: true }) => {
        const item = attention.find((a) => a.id === itemId);
        if (!item) return { ok: false, message: `no attention item "${itemId}"` };
        if (item.kind !== "question") return { ok: false, message: `attention item "${itemId}" is a ${item.kind}, not a question` };
        answered.push({ itemId, answer });
        return { ok: true };
      };
    }
  }

  if (has("memory")) {
    ctx.memory = {
      recall: async (projectId, query) => {
        const rows = [...(memory.get(projectId)?.values() ?? [])].filter((m) =>
          query ? `${m.name} ${m.description} ${m.body}`.toLowerCase().includes(query.toLowerCase()) : true,
        );
        return rows.map((m) => `## ${m.name}\n${m.description}\n\n${m.body}`).join("\n\n---\n\n");
      },
      remember: async (projectId, m) => {
        if (!memory.has(projectId)) memory.set(projectId, new Map());
        memory.get(projectId)!.set(m.name, m);
      },
      forget: async (projectId, name) => {
        memory.get(projectId)?.delete(name);
      },
    };
  }

  if (has("process")) {
    ctx.processes = {
      start: async (pid) => {
        const p = processes.get(pid);
        if (!p) throw new Error(`no process "${pid}"`);
        p.status = "running";
      },
      stop: async (pid) => {
        const p = processes.get(pid);
        if (!p) throw new Error(`no process "${pid}"`);
        p.status = "stopped";
      },
      list: async () => [...processes.values()].map((p) => ({ ...p })),
    };
  }

  if (has("runner")) {
    ctx.runner = {
      list: async () => runnerProcesses.map((p) => ({ ...p, ports: [...p.ports] })),
      reservedPorts: async () => [...reservedPorts].sort((a, b) => a.port - b.port).map((p) => ({ ...p })),
    };
  }

  if (has("oauth")) {
    ctx.oauth = {
      connectUrl: async (name) => `https://example.invalid/oauth/authorize?client=${encodeURIComponent(name)}`,
      token: async (name) => oauthTokens.get(name),
      disconnect: async (name) => {
        oauthTokens.delete(name);
      },
    };
  }

  if (has("providers")) {
    ctx.providers = {
      // The host's two refusals, so a plugin's test sees them before a real
      // host does: a mismatched id, and an id already taken.
      register: (harness, descriptor) => {
        if (harness.kind !== descriptor.id) {
          throw new Error(`harness kind "${harness.kind}" does not match descriptor id "${descriptor.id}"`);
        }
        if (descriptor.id === "claude" || providers.some((p) => p.descriptor.id === descriptor.id)) {
          throw new Error(`provider "${descriptor.id}" is already registered`);
        }
        providers.push({ harness, descriptor });
      },
    };
  }

  if (has("terminals")) {
    ctx.terminals = {
      // The host's refusals, so a plugin's test sees them before a real host does.
      registerBackend: (backend) => {
        // Mirrors TERMINAL_BACKEND_ID_PATTERN (the SDK takes no values from
        // shared): a bare name, or one qualified by this plugin's own id.
        if (!/^(?:[a-z0-9][a-z0-9-]{0,39}\/)?[a-z0-9][a-z0-9-]{0,47}$/.test(backend.id) || backend.id === "local") {
          throw new Error(`terminal backend id "${backend.id}" is invalid or reserved`);
        }
        const slash = backend.id.indexOf("/");
        if (slash > 0 && backend.id.slice(0, slash) !== id) {
          throw new Error(
            `terminal backend id "${backend.id}": a qualified id must start with the registering plugin's id ("${id}/…")`,
          );
        }
        if (terminalBackends.has(backend.id)) {
          throw new Error(`terminal backend "${backend.id}" is already registered`);
        }
        if (backend.fallback !== undefined && backend.fallback !== "local" && backend.fallback !== "refuse") {
          throw new Error(`terminal backend "${backend.id}": fallback must be "local" or "refuse"`);
        }
        terminalBackends.set(backend.id, backend);
      },
      publishPort: (backendId, port) => {
        if (!terminalBackends.has(backendId)) {
          throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
        }
        if (port.remoteUrl !== undefined && !/^https?:\/\//.test(String(port.remoteUrl))) {
          throw new Error("publishPort: remoteUrl must be an http(s) URL");
        }
        // As the host fills it: the forwarded url with host → localhost and
        // port → the remote one. Duplicated, because the SDK takes no values
        // from shared (`defaultForwardRemoteUrl` there).
        const forward: TerminalPortForward = {
          ...port,
          backend: backendId,
          remoteUrl: port.remoteUrl ?? testRemoteUrl(port.url, port.remotePort),
        };
        const at = terminalPorts.findIndex((p) => p.chatId === port.chatId && p.remotePort === port.remotePort);
        if (at >= 0) terminalPorts.splice(at, 1, forward);
        else terminalPorts.push(forward);
        return () => {
          const i = terminalPorts.indexOf(forward);
          if (i >= 0) terminalPorts.splice(i, 1);
        };
      },
      ports: (chatId) => terminalPorts.filter((p) => p.chatId === chatId),
      setStatus: (backendId, status) => {
        if (!terminalBackends.has(backendId)) {
          throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
        }
        if (!status || !["online", "offline", "degraded"].includes(status.state)) {
          throw new Error(`terminal backend "${backendId}": status.state must be "online", "offline" or "degraded"`);
        }
        terminalStatus.set(backendId, { ...status });
      },
      updateBackend: (backendId, update) => {
        if (!terminalBackends.has(backendId)) {
          throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
        }
        if ("label" in update && (typeof update.label !== "string" || !update.label.trim())) {
          throw new Error(`terminal backend "${backendId}": label must be a non-empty string`);
        }
        terminalUpdates.set(backendId, { ...terminalUpdates.get(backendId), ...update });
      },
      // Throws (not rejects) for a foreign id, as the host does.
      unregisterBackend: (backendId) => {
        const b = terminalBackends.get(backendId);
        if (!b) throw new Error(`terminal backend "${backendId}" was not registered by plugin "${id}"`);
        terminalBackends.delete(backendId);
        terminalStatus.delete(backendId);
        terminalUpdates.delete(backendId);
        for (const f of terminalPorts.filter((p) => p.backend === backendId)) {
          terminalPorts.splice(terminalPorts.indexOf(f), 1);
        }
        return Promise.resolve(b.dispose?.()).then(() => undefined);
      },
    };
  }

  // Runs in flight anywhere, as core would report them, and who is listening.
  const inFlight: TerminalRunInFlight[] = [];
  const runListeners = new Set<(e: TerminalRunEvent) => void>();
  // The host's rule: a run elsewhere is counted, but what it runs is not shown.
  const visibleRun = (run: TerminalRunInFlight): TerminalRunInFlight => {
    if (terminalBackends.has(run.backend)) return { ...run };
    const { command: _hidden, ...rest } = run;
    return rest;
  };
  const fireRun = (kind: TerminalRunEvent["kind"], run: TerminalRunInFlight): void => {
    const event: TerminalRunEvent = { kind, run: visibleRun(run), at: Date.now() };
    for (const fn of [...runListeners]) {
      try {
        fn(event);
      } catch {
        // As on the host: a listener's throw never reaches the run.
      }
    }
  };
  if (ctx.terminals) {
    ctx.terminals.runs = (filter = {}) =>
      inFlight
        .filter(
          (r) =>
            (filter.chatId === undefined || r.chatId === filter.chatId) &&
            (filter.projectId === undefined || r.projectId === filter.projectId) &&
            (filter.backend === undefined || r.backend === filter.backend),
        )
        .sort((a, b) => a.startedAt - b.startedAt)
        .map(visibleRun);
    ctx.terminals.onRun = (fn) => {
      runListeners.add(fn);
      return () => runListeners.delete(fn);
    };
  }

  // A fresh `runId` per call, as core gives each run its own. A test pairing a
  // `beforeRun` with its `afterRun` passes the same `runId` to both.
  let runSeq = 0;
  const runDefaults = () => ({
    runId: `test-run-${++runSeq}`,
    terminal: "main",
    cwd: "/repo",
    background: false,
    signal: new AbortController().signal,
  });

  const backendOf = (backendId: string): TerminalBackend => {
    const b = terminalBackends.get(backendId);
    if (!b) throw new Error(`no terminal backend "${backendId}" registered — have: ${[...terminalBackends.keys()].join(", ") || "(none)"}`);
    return b;
  };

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
    publish: (evt) => {
      for (const fn of [...listeners]) fn(evt);
    },
    emitted,
    kv,
    secrets,
    settings: {
      set: (next) => {
        settings = { ...next };
        for (const fn of [...settingsListeners]) fn(settings);
      },
      get: () => settings,
    },
    routes: {
      call: async (method, path, init = {}) => {
        const [pathname, search] = path.split("?", 2);
        const upper = method.toUpperCase();
        for (const route of routes) {
          if (route.method !== upper) continue;
          const params = matchRoute(route, pathname ?? "/");
          if (!params) continue;
          const query: Record<string, string | string[]> = { ...(init.query ?? {}) };
          if (search) for (const [k, v] of new URLSearchParams(search)) query[k] = v;
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = v;
          const req: PluginRequest = {
            method: upper,
            url: path,
            params: { ...params, ...(init.params ?? {}) },
            query,
            headers,
            body: init.body,
          };
          const { reply, sent: result } = makeReply();
          const returned = await route.handler(req, reply);
          const r = result();
          return { status: r.status, headers: r.headers, body: r.explicit ? r.body : returned };
        }
        throw new Error(`no ${upper} ${pathname} registered — have: ${routes.map((r) => `${r.method} /${r.segments.join("/")}`).join(", ") || "(nothing)"}`);
      },
      list: () => routes.map((r) => `${r.method} /${r.segments.join("/")}`),
    },
    log,
    sent,
    asked,
    replied,
    answered,
    approvals: approvalLog,
    ssh: {
      keys: sshKeys,
      grant: (key) => {
        if (sshKeys.some((k) => k.id === key.id)) return;
        sshKeys.push(key);
        sshChanged();
      },
      revoke: (keyId) => {
        const i = sshKeys.findIndex((k) => k.id === keyId);
        if (i < 0) return;
        sshKeys.splice(i, 1);
        sshChanged();
      },
      agentCalls: sshAgentCalls,
    },
    tools: {
      list: () => [...registeredTools.keys()].sort(),
      get: (name) => {
        const t = registeredTools.get(name);
        if (!t) return undefined;
        return {
          name: t.name,
          qualifiedName: pluginToolQualifiedName(id, t.name),
          description: t.description,
          inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        };
      },
      call: async (name, args = {}, call = {}) => {
        const t = registeredTools.get(name);
        if (!t) return pluginToolError(`The tool ${name} is no longer available`);
        try {
          const out = await t.handler(args, {
            chatId: "test-chat",
            signal: new AbortController().signal,
            ...call,
          });
          // The HOST's normalizer and error text, from shared: a result the
          // host would cut or refuse is cut or refused here too.
          return normalizePluginToolResult(out, opts.name ?? id);
        } catch (err) {
          return pluginToolThrown(err, opts.name ?? id);
        }
      },
    },
    attention,
    memory,
    processes,
    runnerProcesses,
    reservedPorts,
    oauthTokens,
    providers,
    terminalBackends,
    terminalPorts,
    terminalStatus,
    terminalUpdates,
    terminals: {
      startRun: (run) => {
        const full: TerminalRunInFlight = {
          runId: `test-run-${++runSeq}`,
          terminal: "main",
          backend: "local",
          cwd: "/repo",
          command: "true",
          background: false,
          startedAt: Date.now(),
          ...run,
        };
        if (inFlight.some((r) => r.runId === full.runId)) throw new Error(`run "${full.runId}" is already in flight`);
        inFlight.push(full);
        fireRun("started", full);
        return full;
      },
      endRun: (runId) => {
        const i = inFlight.findIndex((r) => r.runId === runId);
        if (i < 0) return false;
        const [run] = inFlight.splice(i, 1);
        fireRun("ended", run!);
        return true;
      },
      spawn: (backendId, info) =>
        backendOf(backendId).spawn({
          name: "main",
          cwd: "/repo",
          signal: new AbortController().signal,
          ...info,
        }),
      chatIdle: async (chatId, projectId) => {
        for (const b of terminalBackends.values()) await b.onChatIdle?.({ chatId, projectId });
      },
      chatDeleted: async (chatId, projectId) => {
        for (const p of terminalPorts.filter((f) => f.chatId === chatId)) terminalPorts.splice(terminalPorts.indexOf(p), 1);
        for (const b of terminalBackends.values()) await b.onChatDeleted?.({ chatId, projectId });
      },
      spawnProcess: async (backendId, info) => {
        const b = backendOf(backendId);
        if (typeof b.spawnProcess !== "function") {
          throw new Error(`terminal backend "${backendId}" has no spawnProcess, so core never places a process on it`);
        }
        const handle = await b.spawnProcess({
          purpose: "mcp",
          name: "test",
          cwd: "/repo",
          signal: new AbortController().signal,
          ...info,
        });
        return testMcpProcess(handle);
      },
      beforeRun: async (backendId, info) => {
        const b = backendOf(backendId);
        if (!b.beforeRun) return { ran: true, notices: [] };
        let verdict: TerminalBeforeRunResult | void;
        try {
          verdict = await b.beforeRun({ ...runDefaults(), ...info });
        } catch (err) {
          return { ran: false, refusal: err instanceof Error ? err.message : String(err), notices: [] };
        }
        const notices = verdict?.notices ?? [];
        return typeof verdict?.refuse === "string"
          ? { ran: false, refusal: verdict.refuse, notices }
          : { ran: true, notices };
      },
      afterRun: async (backendId, info) => {
        const b = backendOf(backendId);
        const r: TerminalAfterRunResult | void = await b.afterRun?.({
          ...runDefaults(),
          exitCode: 0,
          durationMs: 0,
          outcome: "finished",
          ...info,
        });
        return { notices: r?.notices ?? [] };
      },
    },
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
    listenerCount: () => listeners.size,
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

/* ------------------------------------------------------------ test host */

/** One plugin under {@link createTestHost}: its manifest's identity and keys, and its real module. */
export interface TestHostPlugin {
  manifest: {
    id: string;
    name?: string;
    version?: string;
    capabilities?: readonly PluginCapability[];
    dependencies?: Record<string, PluginDependencySpec>;
    provides?: Record<string, readonly number[]>;
    /** Default true. A plugin switched off is never activated, as on the host. */
    enabled?: boolean;
  };
  module: PluginModule;
  /** Everything else `createTestContext` takes, for this plugin's context. */
  options?: Omit<
    TestContextOptions,
    "id" | "name" | "version" | "capabilities" | "dependencies" | "optionalDependencies" | "provides" | "dependents"
  >;
}

export interface TestHost {
  /** The activation order the host's resolver chose: each plugin after what it uses, ties by id. */
  readonly order: readonly string[];
  /** Activate every plugin in `order`, as the host's boot does: blocked ones are skipped, a throw is an `error`. */
  start(): Promise<void>;
  /** A plugin's fake context — its `kv`, `routes`, `terminalBackends`… as `createTestContext` gives them. */
  context(id: string): TestContext;
  status(id: string): Extract<PluginStatus, "active" | "error" | "blocked" | "disabled">;
  /** Why it is `blocked` or `error`, in the host's words. */
  reason(id: string): string | undefined;
  /**
   * Switch `id` off as the host does: whatever REQUIRES it goes down first,
   * deepest first, as a `disable`, and ends `blocked`; optional dependents
   * hear `onLost` while it is still up; then it goes down, and only then are
   * its links closed.
   */
  disable(id: string): Promise<void>;
  /** A server stop: `onShutdown("stop")` consumers before providers, then `deactivate` in reverse order, closing links. */
  stop(): Promise<void>;
}

/**
 * Run several REAL plugin modules together, linked as the host links them
 * (docs/plugins.md → "Dependencies"): resolved with the host's own
 * `resolvePluginDependencies`, activated in its order, each `serve` sealed
 * when its `activate` resolves, every `get` through shared `openPluginLink`,
 * and the host's teardown order on `disable` and `stop`. For the contract
 * between a provider and its consumer — remote-host's `machines@1` and
 * proxmox-terminal's forwarder — rather than either alone.
 *
 * Each plugin gets a `createTestContext` of its own, so everything else (its
 * kv, routes, backends) is the single-plugin fake, inspectable through
 * `context(id)`.
 */
export function createTestHost(plugins: readonly TestHostPlugin[]): TestHost {
  const links = new TestLinkTable();
  const byId = new Map(plugins.map((p) => [p.manifest.id, p]));
  type Status = ReturnType<TestHost["status"]>;
  const state = new Map<string, { status: Status; running: boolean; activating: boolean; reason?: string }>();
  for (const p of plugins) {
    state.set(p.manifest.id, { status: p.manifest.enabled === false ? "disabled" : "active", running: false, activating: false });
  }
  const resolution = resolvePluginDependencies(
    plugins.map((p) => ({
      id: p.manifest.id,
      version: p.manifest.version ?? "0.0.0",
      valid: true,
      enabled: p.manifest.enabled !== false,
      ...(p.manifest.dependencies ? { dependencies: p.manifest.dependencies } : {}),
      ...(p.manifest.provides ? { provides: Object.fromEntries(Object.entries(p.manifest.provides).map(([k, v]) => [k, [...v]])) } : {}),
    })),
  );
  const nameOf = (id: string) => byId.get(id)?.manifest.name ?? id;
  const capabilitiesOf = (id: string): PluginCapability[] => [...(byId.get(id)?.manifest.capabilities ?? [])];
  const phaseOf = (id: string) => {
    const s = state.get(id)!;
    if (s.activating) return "activating" as const;
    if (s.running) return "active" as const;
    if (s.status === "error") return "error" as const;
    if (s.status === "blocked") return "blocked" as const;
    return "inactive" as const;
  };
  const live = (consumer: string): PluginDependencyStatus[] =>
    (resolution.dependencies.get(consumer) ?? []).map((d) => {
      const s = state.get(d.id);
      return liveDependencyState(
        d,
        s && { phase: phaseOf(d.id), enabled: s.status !== "disabled", ...(s.reason ? { error: s.reason } : {}) },
        links.isSealed(d.id) ? links.served(d.id) : undefined,
      );
    });

  const contexts = new Map<string, TestContext>();
  for (const p of plugins) {
    const id = p.manifest.id;
    const opts: TestContextOptions = {
      ...p.options,
      id,
      name: nameOf(id),
      version: p.manifest.version ?? "0.0.0",
      capabilities: capabilitiesOf(id),
    };
    const binding: HostBinding = { links };
    const declared = new Map(Object.entries(p.manifest.dependencies ?? {}).map(([k, v]) => [k, v.uses]));
    if (declared.size) {
      binding.dependencies = {
        get: <T = unknown>(other: string, name: string, major: number): T | undefined => {
          const use = `${name}@${major}`;
          checkUse(id, declaredUses(id, declared, other), other, use);
          const me = state.get(id)!;
          if (!me.running && !me.activating) return undefined;
          if (!state.get(other)?.running) return undefined;
          if (live(id).find((d) => d.id === other)?.state !== "ok") return undefined;
          return links.open({ id, name: nameOf(id), version: opts.version!, capabilities: capabilitiesOf(id) }, { id: other, name: nameOf(other) }, use) as
            | T
            | undefined;
        },
        state: (other) => {
          declaredUses(id, declared, other);
          const d = live(id).find((x) => x.id === other);
          return d && { ...d, uses: [...d.uses] };
        },
        onLost: (other, fn) => {
          declaredUses(id, declared, other);
          if (typeof fn !== "function") throw new TypeError("onLost needs a function");
          return links.onLost(id, other, fn);
        },
      };
    }
    const provided = p.manifest.provides ?? {};
    if (Object.keys(provided).length) {
      binding.provides = {
        serve: (name, major, factory) => {
          if (!provided[name]?.includes(major)) throw new Error(`"${id}" does not declare provides.${name}: [${major}] in its plugin.yaml`);
          if (!state.get(id)!.activating) throw new Error(`serve() is accepted only while activate() runs — ${name}@${major} was not served`);
          links.serve(id, name, major, factory);
        },
        dependents: () =>
          plugins
            .filter((q) => q.manifest.id !== id && q.manifest.dependencies && Object.hasOwn(q.manifest.dependencies, id))
            .map((q) => ({
              id: q.manifest.id,
              installed: true as const,
              status: state.get(q.manifest.id)!.status,
              uses: [...q.manifest.dependencies![id]!.uses],
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
      };
    }
    HOST_BINDINGS.set(opts, binding);
    contexts.set(id, createTestContext(opts));
  }

  const must = (id: string) => {
    const s = state.get(id);
    if (!s) throw new Error(`no plugin "${id}" in this test host — have: ${[...state.keys()].join(", ")}`);
    return s;
  };

  /** One plugin down, the host's way: onLost to whoever still runs, its hook, deactivate, then its links. */
  const down = async (id: string, reason?: PluginShutdownReason): Promise<void> => {
    const s = must(id);
    const mod = byId.get(id)!.module;
    if (s.running) await links.withdraw(id, (consumer) => state.get(consumer)?.running === true);
    if (reason && mod.onShutdown) {
      await mod.onShutdown({ reason, deadline: Date.now() + PLUGIN_SHUTDOWN_BUDGET_MS, signal: new AbortController().signal });
    }
    await mod.deactivate?.();
    links.close(id);
    s.running = false;
  };

  /** Everything that REQUIRES `id`, directly or through another, deepest first. */
  const requiredDependentsOf = (id: string): string[] => {
    const needs = new Set<string>();
    const walk = (provider: string) => {
      for (const p of plugins) {
        const spec = p.manifest.dependencies?.[provider];
        if (!spec || spec.optional || needs.has(p.manifest.id) || p.manifest.id === id) continue;
        needs.add(p.manifest.id);
        walk(p.manifest.id);
      }
    };
    walk(id);
    return [...resolution.order].reverse().filter((x) => needs.has(x));
  };

  return {
    order: resolution.order,
    context: (id) => {
      must(id);
      return contexts.get(id)!;
    },
    status: (id) => must(id).status,
    reason: (id) => must(id).reason,
    start: async () => {
      for (const id of resolution.order) {
        const s = state.get(id)!;
        if (s.status === "disabled" || s.running) continue;
        const early = resolution.blocked.get(id);
        const unmet = early
          ? undefined
          : live(id).find((d) => !d.optional && (d.state !== "ok" || !state.get(d.id)?.running));
        if (early || unmet) {
          s.status = "blocked";
          s.reason = early ?? blockedReason(unmet!.state === "ok" ? { ...unmet!, state: "failed", detail: `${unmet!.id} has not started` } : unmet!);
          continue;
        }
        s.activating = true;
        try {
          await byId.get(id)!.module.activate(contexts.get(id)!.ctx);
          links.seal(id);
          s.running = true;
          s.status = "active";
        } catch (err) {
          s.status = "error";
          s.reason = err instanceof Error ? err.message : String(err);
          links.discard(id);
          links.close(id);
        } finally {
          s.activating = false;
        }
      }
    },
    disable: async (id) => {
      const s = must(id);
      for (const dep of requiredDependentsOf(id)) {
        const d = state.get(dep)!;
        if (d.running) await down(dep, "disable");
        if (d.status !== "disabled") {
          d.status = "blocked";
          d.reason = byId.get(dep)!.manifest.dependencies?.[id]
            ? `needs ${id}, which was switched off`
            : `needs a plugin that needs ${id}, which was switched off`;
        }
      }
      if (s.running) await down(id, "disable");
      s.status = "disabled";
    },
    stop: async () => {
      const running = resolution.order.filter((id) => state.get(id)!.running);
      // Consumers' hooks before their providers', as the host's shutdown waves run them.
      const depth = new Map<string, number>();
      const depthOf = (id: string, seen = new Set<string>()): number => {
        if (depth.has(id)) return depth.get(id)!;
        if (seen.has(id)) return 0;
        seen.add(id);
        let d = 0;
        for (const c of running) if (byId.get(c)!.manifest.dependencies?.[id]) d = Math.max(d, depthOf(c, seen) + 1);
        depth.set(id, d);
        return d;
      };
      const waves: string[][] = [];
      for (const id of running) (waves[depthOf(id)] ??= []).push(id);
      const signal = new AbortController().signal;
      const deadline = Date.now() + PLUGIN_SHUTDOWN_BUDGET_MS;
      for (const wave of waves.filter(Boolean)) {
        // As the host: a wave's plugins stop handing out links when their turn
        // comes, not before — their consumers' hooks ran with them reachable.
        for (const id of wave) void links.withdraw(id, () => false);
        await Promise.all(wave.map((id) => byId.get(id)!.module.onShutdown?.({ reason: "stop", deadline, signal })));
      }
      for (const id of [...running].reverse()) await down(id);
    },
  };
}
