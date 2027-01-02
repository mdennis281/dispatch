/**
 * Characterization of `createServices`: what gets built, in what order, what
 * each callback handed out does, and what `start()`, `warm()` and `dispose()`
 * do in what order.
 *
 * Every class the container constructs is replaced by a recorder. A recorder
 * notes how it was constructed, every method called on it and every field
 * assigned to it, and when each async answer settled, and answers from a table.
 * So one run is a complete, ordered transcript of the wiring, with no process,
 * timer or file behind it.
 *
 * The tests pin only orderings that something depends on, each as "A before B"
 * with the reason, so adding a service breaks none of them. To show that a
 * refactor changed nothing at all, write the full capture before and after and
 * compare the two files:
 *
 *     CONTAINER_CAPTURE=before.txt npx vitest run src/services/container-wiring.test.ts
 *
 * The full capture also calls every callback, and re-runs the lifecycle and
 * each callback once per call they make, with that call failing. That is what
 * covers the `.catch` on each step. A callback with no arguments listed in
 * `PROBES` fails the capture (not the ordinary run) with `no probe for <path>`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerConfig } from "../config.js";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import type { ServiceOverrides, Services } from "./container.js";
import { removeTemp } from "../temp.testkit.js";

type Fn = (...args: unknown[]) => unknown;
type Dict = Record<string, unknown>;

/* --------------------------------------------------------------- recorder */

/** One line per effect, in order. */
let trace: string[] = [];
/** Every function the container handed to something, by where it went. */
let handed = new Map<string, Fn>();
let counters = new Map<string, number>();
/** Make the nth call of `call` (counted since it was armed) fail. */
let fault: { call: string; nth: number; how: "reject" | "throw" } | undefined;
let faultSeen = 0;
/** Async answers not settled yet. */
let pending = 0;
let tmp = "";

const names = new WeakMap<object, string>();

const nth = (key: string): number => {
  const n = (counters.get(key) ?? 0) + 1;
  counters.set(key, n);
  return n;
};

function portable(s: string): string {
  const out = s.replaceAll("\\", "/");
  return tmp ? out.replaceAll(tmp.replaceAll("\\", "/"), "<TMP>") : out;
}

/** Any value as plain data: recorders by name, functions as `[fn]` (what one does is probed). */
function plain(value: unknown, seen: readonly object[] = []): unknown {
  if (typeof value === "string") return portable(value);
  if (typeof value === "function") return "[fn]";
  if (value === undefined) return "[undefined]";
  if (typeof value !== "object" || value === null) return value;
  const named = names.get(value);
  if (named) return `[${named}]`;
  if (seen.includes(value)) return "[circular]";
  const next = [...seen, value];
  if (value instanceof Error) return `[${value.name}: ${portable(value.message)}]`;
  if (Array.isArray(value)) return value.map((v) => plain(v, next));
  if (value instanceof Set) return { set: [...value].map((v) => plain(v, next)) };
  if (value instanceof Map) return { map: [...value].map((e) => plain(e, next)) };
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v, next)]));
}

const show = (args: readonly unknown[]): string => args.map((a) => JSON.stringify(plain(a))).join(", ");

/** Register every function inside `value`, so it can be called later. */
function hand(path: string, value: unknown, depth = 0): void {
  if (typeof value === "function") handed.set(path, value as Fn);
  else if (value && typeof value === "object" && !names.has(value) && depth < 4) {
    for (const [k, v] of Object.entries(value)) hand(`${path}.${k}`, v, depth + 1);
  }
}

/**
 * An async answer settles on a later turn of the event loop, and the trace says
 * when. Without that a dropped `await` changes nothing: `void x.drain()` and
 * `await x.drain()` make the same calls in the same order.
 */
function later(label: string, answer: Promise<unknown>): Promise<unknown> {
  const mine = trace;
  pending++;
  return new Promise((resolve, reject) => {
    const settleWith = (finish: () => void) => setImmediate(() => {
      pending--;
      mine.push(`settled ${label}`);
      finish();
    });
    answer.then((v) => settleWith(() => resolve(v)), (e) => settleWith(() => reject(e as Error)));
  });
}

/** Record one call, fail it if it is the one armed, else answer. */
function called(label: string, args: readonly unknown[], answer: () => unknown): unknown {
  trace.push(`${label}(${show(args)})`);
  if (fault?.call === label && ++faultSeen === fault.nth) {
    const err = new Error(`${label} broke`);
    if (fault.how === "throw") throw err;
    return later(label, Promise.reject(err));
  }
  const out = answer();
  return out instanceof Promise ? later(label, out) : out;
}

/** A stand-in for one service: records everything, answers from `ANSWERS[kind]`. */
function recorder(name: string, kind = name): never {
  const own: Dict = {};
  const answers = ANSWERS[kind] ?? {};
  const methods = new Map<string, Fn>();
  const proxy = new Proxy(own, {
    has: (_t, key) => typeof key === "string",
    get(_t, key) {
      if (typeof key !== "string" || key === "then" || key === "toJSON") return undefined;
      if (key in own) return own[key];
      const answer = answers[key];
      if (key in answers && typeof answer !== "function") return answer;
      let method = methods.get(key);
      if (!method) {
        method = (...args) => {
          const label = `${name}.${key}`;
          if (args.some((a) => typeof a === "function" || (a && typeof a === "object"))) {
            const path = `${label}#${nth(label)}`;
            args.forEach((a, i) => hand(`${path}[${i}]`, a));
          }
          return called(label, args, () =>
            typeof answer === "function" ? (answer as Fn)(...args) : Promise.resolve(undefined));
        };
        methods.set(key, method);
      }
      return method;
    },
    set(_t, key, value) {
      own[String(key)] = value;
      trace.push(`${name}.${String(key)} = ${show([value])}`);
      hand(`${name}.${String(key)}`, value);
      return true;
    },
  });
  names.set(proxy, name);
  return proxy as never;
}

/** A class whose instances are recorders. */
function recordedClass(name: string): unknown {
  return function Recorded(...args: unknown[]) {
    trace.push(`new ${name}(${show(args)})`);
    args.forEach((a, i) => hand(`${name}[${i}]`, a));
    return recorder(name);
  };
}

/** A helper function the container calls, answering from the table. */
function recordedFn(name: string, answer: Fn): Fn {
  return (...args) => {
    args.forEach((a, i) => hand(`${name}[${i}]`, a));
    return called(name, args, () => answer(...args));
  };
}

/* ---------------------------------------------------------------- answers */

const CHATS: Record<string, Dict> = {
  c1: {
    id: "c1", projectId: "p1", title: "One", harness: "claude", subscriptionId: "acct", modeId: "plan",
    effort: "max", model: "opus", worktrees: ["/wt/one"], status: "running", notifyChatId: "parent",
  },
  bare: { id: "bare", projectId: "p1", title: "Bare", worktrees: [], status: "idle" },
  orphan: { id: "orphan", title: "Orphan", worktrees: [], status: "waiting" },
  off: { id: "off", projectId: "p-off", title: "Off", worktrees: [], status: "queued", archived: true },
  account: { id: "account", projectId: "p-account", title: "Account", worktrees: [], status: "awaiting-input" },
};
for (const chat of Object.values(CHATS)) chat.updatedAt = 1_700_000_000_000;
const PROJECTS: Record<string, Dict> = {
  p1: { id: "p1", name: "P1", repoPath: "/repo", workflow: { pr: { reviewAgent: { effort: "low" } } } },
  "p-off": { id: "p-off", name: "Off", repoPath: "/off" },
  "p-account": { id: "p-account", name: "Account", repoPath: "/account" },
};
const SETTINGS: Dict = {
  maxActiveSessions: 7, reviewersSkipCap: true, uncappedProjects: ["p-off"], idleSessionMinutes: 11, attentionQueue: { q: 1 },
  updateChannel: "unstable", terminalLocations: ["local"], auth: { canonicalUrl: "https://x" },
  worktreeCleanup: { enabled: false, deleteBranch: false }, agentContext: { memory: {} },
  subscriptions: [
    { id: "acct", provider: "claude", label: "Acct" },
    { id: "other", provider: "codex", label: "Other" },
  ],
};
const PR_ROW: Dict = {
  key: "o/r#7", repo: "o/r", number: 7, url: "https://github.com/o/r/pull/7", title: "T", branch: "b",
  state: "open", chatId: "c1",
};
const policy = (extra: Dict): Dict => ({
  policy: {
    enabled: true, identity: "self", harness: "claude", model: "opus", agentId: "rev", maxRounds: 2,
    post: true, instructions: "be kind", ...extra,
  },
  problem: "none",
});

const unreadable = (id: unknown): void => {
  if (id === "unreadable") throw new Error("EBUSY");
};

/** Answers by class or helper name. A method not listed resolves to undefined. */
const ANSWERS: Record<string, Dict> = {
  store: {
    stateDb: { db: "state" },
    getChat: async (id: string) => (unreadable(id), CHATS[id] ?? null),
    chatOrNull: async (id: string) => CHATS[id] ?? null,
    getProject: async (id: string) => (unreadable(id), PROJECTS[id] ?? null),
    projectOrNull: async (id: string) => PROJECTS[id] ?? null,
    getSettings: async () => SETTINGS,
    settingsOrNull: async () => SETTINGS,
    listChats: async () => Object.values(CHATS),
    listProjects: async () => Object.values(PROJECTS),
    listChatWakes: async () => [],
    patchChat: async (id: string, patch: Dict) => (CHATS[id] ? { ...CHATS[id], ...patch } : null),
    getPrRecord: async (key: string) => (key === "o/r#7" ? PR_ROW : null),
    projectConfigDir: (id: string) => `/config/${id}`,
    globalConfigDir: () => "/config/global",
    pauseFile: () => "/data/pause.json",
    chatArtifactsDir: (id: string) => `/data/${id}/artifacts`,
    chatArtifactBlobsDir: (id: string) => `/data/${id}/blobs`,
  },
  HarnessRegistry: { register: () => undefined },
  ProviderLogins: { forget: () => undefined },
  TerminalBackendRegistry: {
    labelOf: (id: string) => (id === "known" ? "Known" : undefined),
    recall: (id: string) => (id === "gone" ? { label: "Gone" } : undefined),
    defaultBackendOf: (c: Dict) => (c.id === "c1" ? "mac" : undefined),
  },
  SshKeysService: { cachedEnv: () => ({ SSH_AUTH_SOCK: "sock" }) },
  TerminalService: { onBackgroundEnd: () => () => undefined, killChat: async () => 2 },
  MetricsBackfill: { run: async () => ({ ran: true, rows: 3, chats: 2 }) },
  TokenBackfill: { run: async () => ({ ran: true, rows: 5, chats: 4 }), fillDurations: async () => 6 },
  SecretsService: { resolverFor: (id: string) => (name: string) => `${id}:${name}`, stop: () => undefined },
  ProjectConfigService: {
    getDefaults: (id: string) => (id === "p1" ? { terminalBackend: "mac", terminalLocations: ["mac"] } : undefined),
    getAgentContext: () => ({ memory: {} }),
    getConfig: () => ({ skillsDir: "/repo/skills" }),
    getIssues: () => ({ enabled: true }),
    getSchedules: () => [{ id: "nightly" }],
  },
  GitHubService: {
    repoForProject: async (p: Dict) => (p.id === "p1" ? "o/r" : p.id === "p-off" ? null : "o/other"),
    projectOpenPrs: async () => [{ number: 7, url: "u", branch: "b", title: "T", state: "open" }],
    pollPrState: async () => ({ polled: true }),
  },
  IssueService: { forProject: async () => ({ tracker: "t" }) },
  SessionBroker: {
    attach: () => undefined,
    mcpPorts: { ports: true },
    mcpPrewarm: { prewarm: true },
    idleTimeoutMinutes: 30,
    getStatus: (id: string) => (CHATS[id]?.status ?? "idle"),
    hasPendingWork: (id: string) => id === "queued-in-broker",
    isWaitingOn: () => true,
    sessionPids: () => [[1, "c1"]],
    interruptionSnapshot: () => [{ chatId: "c1", status: "running", pending: [] }],
    permissionModeOf: async () => "default",
    getContextUsage: () => ({ percentage: 5 }),
  },
  procTableReader: { read: async () => [], workerPid: () => 99, dispose: () => undefined },
  ProcessTracker: {
    read: async (fresh?: boolean) => TABLES[fresh ? "fresh" : "latest"],
    latest: () => TABLES.latest,
  },
  ProcessService: { killPids: async () => 1 },
  ChatProcessService: {
    counts: async () => ({ byChat: { c1: 2, "someone-elses": 1 } }),
    release: async (ids: string[], stop: (id: string) => unknown) => {
      for (const id of ids) await stop(id);
    },
  },
  ReleaseService: { supported: true },
  ResumeScheduler: { isRecovering: (id: string) => id === "recovering" },
  PrRegistry: {
    snapshot: async () => ({ snap: true }),
    refresh: async (key: string) => (key === "o/r#7" ? PR_ROW : null),
    findByThread: async (id: string) => (id === "t1" ? PR_ROW : null),
    reviewAgent: async () => ({ phase: "queued" }),
    noteWatched: async () => "not passed on",
    raiseReviewRoundCap: async () => "not passed on",
  },
  ChatMessenger: { hasPending: (id: string) => id === "peer-waiting", onAnswered: () => () => undefined },
  PluginService: {
    mcpServers: () => [],
    list: () => [{ id: "plug" }],
    get: (id: string) => ({ id }),
    oauthView: (id: string) => ({ view: id }),
    dependencyNodes: () => ["node"],
  },
  BrowserPreviewService: { status: async () => ({ live: true }) },
};

const table = (rows: { pid: number; ppid: number; commandLine?: string }[]) => ({
  rows,
  byPid: new Map(rows.map((r) => [r.pid, r])),
  children: new Map([...new Set(rows.map((r) => r.ppid))].map((p) => [p, rows.filter((r) => r.ppid === p).map((r) => r.pid)])),
});
const TABLES = {
  latest: table([{ pid: 11, ppid: 10, commandLine: "chrome --remote-debugging-port=9222" }]),
  fresh: table([
    { pid: 11, ppid: 10, commandLine: "chrome --remote-debugging-port=9222" },
    { pid: 21, ppid: 20, commandLine: "chrome --remote-debugging-port=9333" },
  ]),
};

/* ------------------------------------------------------------------ mocks */

/** Every class the container constructs, by the module it comes from. */
const CLASSES: Record<string, string[]> = {
  "../store/index.js": ["Store"],
  "../harness/index.js": ["HarnessRegistry"],
  "./account-login.js": ["AccountLogins"],
  "./artifacts.js": ["ArtifactService"],
  "./attention.js": ["AttentionQueue"],
  "./authored-config.js": ["AuthoredConfigService"],
  "./browser-preview.js": ["BrowserPreviewService"],
  "./channel-chats.js": ["ChannelChatService"],
  "./chat-completion-notice.js": ["ChatCompletionNotices"],
  "./chat-messenger.js": ["ChatMessenger"],
  "./chat-processes.js": ["ChatProcessService"],
  "./chat-stream.js": ["ChatStreamService"],
  "./chat-summary.js": ["ChatSummaryService"],
  "./checkpoint.js": ["CheckpointService"],
  "./ci.js": ["CiService"],
  "./claude-memory.js": ["ClaudeMemoryService"],
  "./commit-message.js": ["CommitMessageService"],
  "./event-feed.js": ["EventFeedService"],
  "./failover.js": ["FailoverService"],
  "./file-index.js": ["FileIndexService"],
  "./fs-explorer.js": ["FsExplorerService"],
  "./git.js": ["GitService"],
  "./github.js": ["GitHubService"],
  "./growth.js": ["GrowthService"],
  "./home.js": ["HomeService"],
  "./house-rules.js": ["HouseRulesService"],
  "./inspect.js": ["InspectService"],
  "./issue-watcher.js": ["IssueWatcher"],
  "./issues/service.js": ["IssueService"],
  "./limit-ledger.js": ["LimitLedger"],
  "./limit-sampler.js": ["LimitSampler"],
  "./mcp/manager-http.js": ["ManagerMcpBridge"],
  "./mcp/placement.js": ["McpPlacementService"],
  "./memory-committer.js": ["MemoryCommitter"],
  "./memory-history.js": ["MemoryHistoryService"],
  "./memory.js": ["MemoryService"],
  "./metrics-backfill.js": ["MetricsBackfill"],
  "./metrics-reader.js": ["MetricsReader"],
  "./metrics-tokens-backfill.js": ["TokenBackfill"],
  "./metrics-tokens.js": ["TokenLedger"],
  "./metrics.js": ["MetricsService"],
  "./notifier.js": ["Notifier"],
  "./pause.js": ["PauseService"],
  "./pr-flow-ledger.js": ["PrFlowLedger"],
  "./pr-flow.js": ["PrFlowCollector"],
  "./pr-registry.js": ["PrRegistry"],
  "./pr-review-watcher.js": ["PrReviewWatcher"],
  "./process-tracker.js": ["ProcessTracker"],
  "./project-pulse.js": ["ProjectPulseService"],
  "./processes.js": ["ProcessService"],
  "./project-config-archive.js": ["ProjectConfigArchive"],
  "./project-config.js": ["ProjectConfigService"],
  "./provider-logins.js": ["ProviderLogins"],
  "./push.js": ["PushService"],
  "./release.js": ["ReleaseService"],
  "./resource-history/ledger.js": ["ResourceLedger"],
  "./resource-history/service.js": ["ResourceHistory"],
  "./resources.js": ["ResourceService"],
  "./restart-resume.js": ["RestartResumeService"],
  "./resume-scheduler.js": ["ResumeScheduler"],
  "./retention.js": ["RetentionService"],
  "./runner.js": ["RunnerService"],
  "./schedule-runner.js": ["ScheduleRunner"],
  "./secret-refresh.js": ["SecretRefresher"],
  "./secrets.js": ["SecretsService"],
  "./session-broker.js": ["SessionBroker"],
  "./slash-commands.js": ["SlashCommandService"],
  "./ssh-keys/service.js": ["SshKeysService"],
  "./terminal-backends.js": ["TerminalBackendRegistry"],
  "./terminal-exit-notice.js": ["TerminalExitNotices"],
  "./terminal.js": ["TerminalService"],
  "./title.js": ["TitleService"],
  "./workflow-run-watcher.js": ["WorkflowRunWatcher"],
  "./trunk-sync.js": ["TrunkSyncService"],
  "./webhooks.js": ["WebhookService"],
  "./worktree-detector.js": ["WorktreeDetector"],
  "./worktree-reaper.js": ["WorktreeReaper"],
  "./worktree.js": ["WorktreeService"],
  "../plugins/cleanup.js": ["PluginCleanupQueue"],
  "../plugins/inspect/catalogs.js": ["PluginCatalogService"],
  "../plugins/inspect/index.js": ["PluginInspector"],
  "../plugins/inspect/watcher.js": ["PluginUpdateWatcher"],
  "../plugins/oauth.js": ["PluginOAuthService"],
  "../plugins/service.js": ["PluginService"],
  "../plugins/shared-state.js": ["PluginSharedStore"],
  "../plugins/tools.js": ["PluginToolRegistry"],
};

/** Helpers that would reach a disk, a process or a real chat. The rest run for real. */
const HELPERS: Record<string, Record<string, Fn>> = {
  "./agent-tasks.js": { launchAgentTask: async () => ({ chat: { id: "task-chat" } }) },
  "./chat-creation.js": {
    createChat: async (_s, input) => {
      const i = input as { title?: string; projectId: string; harness?: string; parent?: { harness: string }; model?: string };
      return {
        id: "new-chat", title: i.title ?? "New chat", projectId: i.projectId,
        harness: i.harness ?? i.parent?.harness ?? "claude", model: i.model,
      };
    },
    ensureSession: async (_s, id) => CHATS[id as string] ?? null,
  },
  "./chat-deletion.js": { deleteChat: async () => undefined },
  "./commit-message.js": { makeFakeCommitGenerator: () => () => "commit" },
  "./idle-shell-reaper.js": { reapIdleShells: () => ["shell-1"] },
  "./inspect.js": { installedRootPaths: () => ({ dataDir: join(tmp, "stable", "data") }), installedRoots: () => ({ stable: true }) },
  "./instance.js": { resolveInstance: () => ({ id: "instance" }) },
  "./mcp/integration-context.js": { createIntegrationContext: async () => ({ context: true }) },
  "./personas.js": { personasFor: async () => ["persona"] },
  "./proc-table-reader.js": { createProcTableReader: () => recorder("procTableReader") },
  "./project-create.js": { createProject: async () => ({ project: true }) },
  "./reviewer.js": {
    resolveReviewer: async (_s, p) => {
      const id = (p as Dict).id;
      return policy(id === "p-off" ? { enabled: false } : id === "p-account" ? { identity: "account" } : {});
    },
  },
  "./run-outcome.js": { readRunOutcome: async () => ({ outcome: "ok" }) },
  "./terminal-backends.js": { stateDbBackendMemory: () => ({ memory: true }) },
  "./title.js": { makeFakeTitleGenerator: () => () => "title" },
  "../plugins/shipped.js": { findShippedPluginsRoot: () => "/shipped" },
};

for (const path of new Set([...Object.keys(CLASSES), ...Object.keys(HELPERS)])) {
  vi.doMock(path, async (importOriginal) => ({
    ...(await importOriginal<Dict>()),
    ...Object.fromEntries((CLASSES[path] ?? []).map((name) => [name, recordedClass(name)])),
    ...Object.fromEntries(Object.entries(HELPERS[path] ?? {}).map(([name, fn]) => [name, recordedFn(name, fn)])),
  }));
}

/* ---------------------------------------------------------------- running */

let container: typeof import("./container.js");
let logging: typeof import("../log.js");
let restoreLogs: (() => void) | undefined;
let logRecords: { level: string; scope: string; msg: string }[] = [];

/** Log lines go into the trace where they were written. */
function drainLogs(): void {
  for (const r of logRecords.splice(0)) {
    const { time: _t, pid: _p, ...rest } = r as unknown as Dict;
    const { err } = rest as { err?: { message?: string } };
    trace.push(`LOG ${JSON.stringify(plain({ ...rest, ...(err ? { err: err.message } : {}) }))}`);
  }
}

/** Until nothing is in flight, and what the last answer set off has had its turn. */
const settle = async (): Promise<void> => {
  for (let quiet = 0; quiet < 6; quiet = pending ? 0 : quiet + 1) await new Promise((r) => setImmediate(r));
  drainLogs();
};

/** A fresh container over recorders, with its construction in `trace`. */
function build(opts: { overrides?: ServiceOverrides; config?: Dict; dev?: boolean } = {}): Services {
  trace = [];
  handed = new Map();
  counters = new Map();
  fault = undefined;
  faultSeen = 0;
  restoreLogs?.();
  // The flood guard counts per process, and this suite repeats itself a lot.
  logging.resetLoggingForTest();
  const logs = logging.captureLogs({ level: "debug" });
  logRecords = logs.records as unknown as typeof logRecords;
  restoreLogs = logs.restore;
  const push = trace.push.bind(trace);
  trace.push = (...lines) => {
    if (logRecords.length && !lines[0]?.startsWith("LOG ")) drainLogs();
    return push(...lines);
  };
  const store = recorder("store");
  const busEvents = {
    publish: (evt: unknown) => called("bus.publish", [evt], () => undefined),
    on: (type: string, fn: Fn) => {
      const path = `bus.on:${type}#${nth(`bus.on:${type}`)}`;
      handed.set(path, fn);
      return called("bus.on", [type], () => () => void trace.push(`unsubscribed ${path}`));
    },
  };
  names.set(busEvents, "bus");
  const services = container.createServices(
    {
      config: { maxActiveSessions: 4, idleSessionMinutes: 9, port: 4000, dataDir: "/data", configDir: "/config", ...opts.config } as unknown as ServerConfig,
      store: store as Store,
      bus: busEvents as unknown as EventBus,
      ...(opts.dev ? { dev: true } : {}),
    },
    opts.overrides ?? {},
  );
  names.set(services, "services");
  drainLogs();
  return services;
}

async function phase(label: string, run: () => Promise<unknown>): Promise<void> {
  trace.push(`--- ${label}`);
  try {
    const out = await run();
    await settle();
    trace.push(`--- ${label} ok ${show([out])}`);
  } catch (err) {
    await settle();
    trace.push(`--- ${label} FAILED ${show([err])}`);
  }
}

async function lifecycle(services: Services): Promise<void> {
  await phase("start", () => services.start());
  await phase("warm", () => services.warm());
  await phase("dispose", () => services.dispose());
}

/** The one timer the container arms itself. The recorders arm none. */
function recordTimers(): void {
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: Fn, ms: number) => {
    handed.set(`setInterval#${nth("setInterval")}`, fn);
    return called("setInterval", [ms], () => ({ unref: () => void trace.push("timer.unref()") }));
  }) as never);
  vi.spyOn(globalThis, "clearInterval").mockImplementation((() => void trace.push("clearInterval()")) as never);
}

beforeAll(async () => {
  // The clock only. Two captures of the same code must be the same file.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05Z") });
  tmp = await mkdtemp(join(tmpdir(), "dispatch-container-wiring-"));
  await mkdir(join(tmp, "stable"));
  await writeFile(join(tmp, "stable", "runtime.json"), JSON.stringify({ port: 4321 }));
  container = await import("./container.js");
  logging = await import("../log.js");
  recordTimers();
});

afterAll(async () => {
  restoreLogs?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await removeTemp(tmp);
});

/* ------------------------------------------------------------- the pinned */

/** Assert that the first `a` comes before the first `b`, within `phase`. */
function expectBefore(lines: readonly string[], a: string, b: string): void {
  const at = (s: string) => lines.findIndex((l) => l.startsWith(s));
  expect(at(a), `${a} never happened`).toBeGreaterThanOrEqual(0);
  expect(at(b), `${b} never happened`).toBeGreaterThanOrEqual(0);
  expect(at(a), `${a} must come before ${b}`).toBeLessThan(at(b));
}

/** The settling of a call nobody waits for (a plain `stop()`), which lands wherever it lands. */
const isLeftover = (line: string): boolean => /^settled \w+\.(stop|dispose|close)$/.test(line);

/** One phase of the last lifecycle. Fails if it did not finish: a slice up to a marker that is not there would pass for a phase. */
function during(label: "start" | "warm" | "dispose"): string[] {
  const from = trace.indexOf(`--- ${label}`);
  const to = trace.findIndex((l) => l.startsWith(`--- ${label} ok`));
  expect(from, `${label}() never ran`).toBeGreaterThanOrEqual(0);
  expect(to, `${label}() did not finish: ${trace.find((l) => l.startsWith(`--- ${label} FAILED`))}`).toBeGreaterThan(from);
  return trace.slice(from, to);
}

describe("the order start(), warm() and dispose() do things in", () => {
  beforeAll(async () => {
    await lifecycle(build());
  });

  it.each(["start", "warm", "dispose"] as const)("%s finishes with nothing logged as a problem", (label) => {
    // Every best-effort step hides its own failure in the log, a service wired
    // up as undefined included.
    expect(during(label).filter((l) => /^LOG .*"level":"(warn|error)"/.test(l))).toEqual([]);
  });

  it.each([
    // Read after the port opens, a chat pinned to a Mac quietly ran in PowerShell.
    ["store.patchChat", "TerminalBackendRegistry.seed"],
    // A placed server's shim attaches to it, so it listens before any session is built.
    ["McpPlacementService.start", "PauseService.restore"],
    // The first sweep runs the idle-shell reaper, which reads this window.
    ["SessionBroker.setIdleTimeout", "ProcessTracker.start"],
    // The load events `projectConfig.start()` fires drive the migration on boot.
    [`bus.on("project-config-update")`, "ProjectConfigService.start"],
    // The first config load expands `${secret:NAME}`.
    ["SecretsService.start", "ProjectConfigService.start"],
    // Crash recovery closes the last run's spans before the rollup build reads them.
    ["MetricsService.start", "MetricsReader.start"],
    ["PluginService.load", "PluginService.activateShipped"],
    // So the sampler's first pass sees the built-in providers' accounts.
    ["PluginService.activateShipped", "LimitSampler.start"],
    // A check before the subscription loads asks the stable endpoint for an unstable install.
    ["ReleaseService.hydrate", "ReleaseService.start"],
  ])("start: %s, then %s", (a, b) => {
    expectBefore(during("start"), a, b);
  });

  it.each([
    // A resumed turn must not finish before the baseline it is compared with exists.
    ["WorktreeDetector.start", "ResumeScheduler.restore"],
    // PRs opened before the catalog existed appear without a sweep having seen them.
    ["PrRegistry.backfill", "PrReviewWatcher.start"],
    // A plugin's autostart asks the runner whether its process is already up.
    ["RunnerService.reconcile", "PluginService.activateAll"],
    ["PluginService.activateAll", "WorktreeDetector.heal"],
  ])("warm: %s, then %s", (a, b) => {
    expectBefore(during("warm"), a, b);
  });

  it.each([
    // Provisional tickets first: a drain below can outlast the shutdown grace.
    ["RestartResumeService.dispose", "RestartResumeService.capture"],
    ["RestartResumeService.capture", "WorktreeDetector.stop"],
    // Each stops first, then lets what is in flight land.
    ["WorktreeReaper.stop", "WorktreeReaper.drain"],
    ["RetentionService.stop", "RetentionService.drain"],
    ["WorktreeDetector.stop", "WorktreeDetector.drain"],
    ["MemoryCommitter.stop", "MemoryCommitter.drain"],
    ["PrReviewWatcher.dispose", "PrReviewWatcher.drain"],
    ["IssueWatcher.dispose", "IssueWatcher.drain"],
    ["ScheduleRunner.dispose", "ScheduleRunner.drain"],
    ["ResumeScheduler.dispose", "ResumeScheduler.drain"],
    ["settled ResumeScheduler.drain", "SessionBroker.dispose"],
    // The plugin carrying a placed browser must be up to deliver its stdin EOF.
    ["settled McpPlacementService.dispose", "PluginService.dispose"],
    // A `deactivate` may still send a last message or read a chat.
    ["settled PluginService.dispose", "ChatMessenger.dispose"],
    ["settled PluginService.dispose", "PluginSharedStore.close"],
    // A chat blocked in `chat_ask` is told no answer is coming.
    ["ChatMessenger.dispose", "SessionBroker.dispose"],
    ["settled RunnerService.stopAll", "SessionBroker.dispose"],
    // The sessions' shells are the agents' only clients.
    ["settled SessionBroker.dispose", "SshKeysService.dispose"],
    // The broker is still recording until it is gone.
    ["settled SessionBroker.dispose", "MetricsService.dispose"],
    ["MetricsService.dispose", "MetricsReader.dispose"],
    // A sweep mid-teardown would run the idle reaper over shells being shut down.
    ["ProcessTracker.stop", "TerminalService.reap"],
    // A sweep after the last write would be lost.
    ["ProcessTracker.stop", "ResourceHistory.stop"],
  ])("dispose: %s, then %s", (a, b) => {
    expectBefore(during("dispose"), a, b);
  });

  it("dispose: finishes only once everything it asked to drain has", () => {
    // `Store` closes the database next, under whatever is still running.
    const steps = during("dispose");
    const drained = steps.filter((l) => /^\w+\.drain\(/.test(l)).map((l) => l.slice(0, l.indexOf("(")));
    expect(drained.length).toBeGreaterThan(5);
    for (const [i, line] of steps.entries()) {
      if (!/^\w+\.drain\(/.test(line)) continue;
      const label = line.slice(0, line.indexOf("("));
      const next = steps.slice(i + 1).find((l) => /^(settled )?\w+\.\w+/.test(l) && !isLeftover(l));
      expect(next, `${label} is not awaited`).toBe(`settled ${label}`);
    }
  });

  it("takes the authoritative resume tickets immediately before the broker goes", () => {
    const steps = during("dispose").filter((l) => !/^(LOG|settled) /.test(l));
    const gone = steps.findIndex((l) => l.startsWith("SessionBroker.dispose("));
    expect(steps.slice(gone - 2, gone).map((l) => l.split("(")[0])).toEqual([
      "SessionBroker.interruptionSnapshot",
      "RestartResumeService.capture",
    ]);
  });

  it("drops every bus subscription start() made", () => {
    const made = during("start").filter((l) => l.startsWith("bus.on(")).length;
    const dropped = during("dispose").filter((l) => l.startsWith("unsubscribed ")).length;
    expect(made).toBeGreaterThan(0);
    expect(dropped).toBe(made);
  });
});

describe("overrides", () => {
  it("uses every override it is given, and builds none of those itself", () => {
    build({ overrides: allOverrides() });
    const built = new Set(trace.filter((l) => l.startsWith("new ")).map((l) => l.slice(4, l.indexOf("("))));
    // What has no override. A name appearing here lost its `overrides.x ??`.
    expect([...built].sort()).toEqual([
      "AccountLogins", "ArtifactService", "BrowserPreviewService", "ChannelChatService", "ChatSummaryService",
      "LimitLedger", "LimitSampler", "McpPlacementService", "MetricsReader", "PauseService", "PluginCleanupQueue",
      "PluginSharedStore", "PluginToolRegistry", "PrFlowCollector", "PrFlowLedger", "ResourceHistory", "ResourceLedger", "SecretRefresher",
      "TerminalExitNotices", "TokenBackfill", "WorkflowRunWatcher",
    ]);
  });
});

/** Every key of `ServiceOverrides`; the compiler rejects a missing one. */
const OVERRIDE_KEYS: Record<Exclude<keyof ServiceOverrides, "metricsWorker">, true> = {
  secrets: true, sshKeys: true, issues: true, harnesses: true, logins: true, managerMcp: true, broker: true,
  terminals: true, terminalBackends: true, memory: true, authored: true, houseRules: true, claudeMemory: true,
  slashCommands: true, memoryCommitter: true, memoryHistory: true, projectConfig: true, projectConfigArchive: true,
  inspect: true, title: true, checkpoints: true, worktrees: true, worktreeDetector: true, worktreeReaper: true,
  retention: true, git: true, growth: true, projectPulse: true, commitMessage: true, runner: true, processes: true, chatProcesses: true,
  processTracker: true, resources: true, github: true, ci: true, notifier: true, webhooks: true, eventFeed: true,
  chatStream: true, push: true, attention: true, home: true, release: true, resume: true, failover: true,
  restartResume: true, fileIndex: true, metrics: true, metricsBackfill: true, tokens: true, fsExplorer: true,
  trunkSync: true, prReviewWatcher: true, issueWatcher: true, scheduleRunner: true, prRegistry: true,
  chatMessenger: true, chatCompletionNotices: true, noticeGate: true, plugins: true, pluginApply: true, pluginInspector: true,
  pluginUpdates: true, pluginCatalogs: true, pluginOAuth: true,
};

function allOverrides(): ServiceOverrides {
  return {
    ...Object.fromEntries(Object.keys(OVERRIDE_KEYS).map((k) => [k, recorder(`overrides.${k}`)])),
    metricsWorker: true,
  } as ServiceOverrides;
}

/* ------------------------------------------------------- the full capture */

const err = new Error("oops");
const PR_REF = { number: 7, url: "u", branch: "b", repo: "o/r", title: "T", state: "open" };
const IDS = [["c1"], ["bare"], ["orphan"], ["off"], ["missing"], ["unreadable"]];
const PROJECT_IDS = [["p1"], ["missing"]];
const SPAWN = { request: { prompt: "go" }, project: { id: "p1", name: "P1" }, parentChatId: "c1" };
const spawnWith = (request: Dict, parentChatId = "c1") => [{ ...SPAWN, request: { prompt: "go", ...request }, parentChatId }];
const ISSUE_POLICY = { effort: "low", harness: "claude", model: "m", agentId: "a", personaId: "p", mode: "triage", claimLabel: "l", instructions: "i" };

/** Arguments for each callback, by the path it was handed out on. Zero-argument ones need no entry. */
const PROBES: [RegExp, unknown[][]][] = [
  [/^PluginCleanupQueue\[0\]\.run$/, [[{ target: "b", chatId: "c1", projectId: "p1" }]]],
  [/\.log$/, [["m"], ["m", err]]],
  [/^TerminalBackendRegistry\[0\]\.(chat)$/, IDS],
  [/^TerminalBackendRegistry\[0\]\.allowedLocations$/, [["p1"], ["other"], [undefined]]],
  [/^TerminalBackendRegistry\[0\]\.(projectDefault|repoPath)$/, PROJECT_IDS],
  [/^TerminalBackendRegistry\[0\]\.branchOf$/, [["/wt"]]],
  [/^TerminalBackendRegistry\.onDetach#\d\[0\]$/, [["mac"]]],
  [/^TerminalBackendRegistry\.onChange#1\[0\]$/, [["mac", { label: "Mac" }]]],
  [/^bus\.on:chat-deleted#\d$/, [[{ chatId: "c1" }]]],
  [/^bus\.on:project-config-update#1$/, [[{ projectId: "p1", config: {} }], [{ projectId: "p1" }]]],
  [/^bus\.on:chat-message#\d$/, [
    [{ chatId: "c1", message: { id: "m", kind: "user" } }],
    [{ chatId: "c1", message: { id: "m", kind: "result" } }],
    [{ chatId: "c1", message: { id: "m", kind: "assistant" } }],
    [{ chatId: "c1", message: { id: "m", kind: "assistant", uuid: "u" } }],
    [{ chatId: "bare", message: { id: "m", kind: "assistant", uuid: "u" } }],
    [{ chatId: "unreadable", message: { id: "m", kind: "assistant", uuid: "u" } }],
  ]],
  [/^bus\.on:chat-status#1$/, [[{ chatId: "c1", status: "idle" }], [{ chatId: "c1", status: "done" }], [{ chatId: "c1", status: "running" }]]],
  [/^TerminalService\[0\]\.envFor$/, [["c1", "p1", "web"]]],
  [/^McpPlacementService\[0\]\.host\.spawnProcess$/, [["mac", { command: "x" }]]],
  [/^McpPlacementService\[0\]\.host\.labelOf$/, [["known"], ["gone"], ["never"]]],
  [/^HouseRulesService\[0\]\.projectDir$/, PROJECT_IDS],
  [/\.agentContext$/, [["p1"], [undefined]]],
  [/^SlashCommandService\[0\]\.projectSkillsDir$/, [["p1"]]],
  [/^MemoryCommitter\[0\]\.trunkSync\.syncForProject$/, [["p1", "merge"]]],
  [/^InspectService\[0\]\.makeStore$/, [["/d", "/c"]]],
  [/^CiService\[0\]\.resolveRepo$/, [[PROJECTS.p1]]],
  [/^IssueService\[0\]\.(getProject|getConfig)$/, PROJECT_IDS],
  [/^ArtifactService\[0\]\.(dirFor|blobDirFor)$/, [["c1"]]],
  [/^ArtifactService\[0\]\.onWrite$/, [
    ["c1", { id: "a", title: "A", kind: "page", createdAt: 1, updatedAt: 2, versions: [{ n: 3, createdAt: 2, size: 9 }] }],
    ["missing", { id: "a", title: "A", kind: "page", createdAt: 1, updatedAt: 2, versions: [{ n: 3, createdAt: 2, size: 9 }] }],
  ]],
  [/^RunnerService\[0\]\.expandSecrets$/, [["p1", "a-${secret:TOKEN}-b"]]],
  [/^RunnerService\[0\]\.sshEnv$/, [["p1", { A: "1" }]]],
  [/^SessionBroker\[0\]\.createProject$/, [[{ name: "n" }]]],
  [/^ProcessTracker\[0\]\.read$/, [[]]],
  [/^ProcessTracker\[0\]\.ownsChat$/, [["c1"], ["someone-elses"]]],
  [/^ProcessTracker\[0\]\.onSweep$/, [[{ snap: true }]]],
  [/^ResourceHistory\[0\]\.(projectOf|turnRunning)$/, [["c1"], ["missing"]]],
  [/^ChatProcessService\[0\]\.killShells$/, [["c1"]]],
  [/^ChatProcessService\[0\]\.killPids$/, [[[1, 2]]]],
  [/^WorktreeService\.onWorktreeRemoved$/, [["/wt"]]],
  [/^RetentionService\[0\]\.deleteChat$/, [["c1"]]],
  [/\.isBusy$/, [...IDS, ["account"]]],
  [/\.getStatus$/, [["c1"]]],
  [/\.hasPendingWork$/, [["c1"], ["queued-in-broker"], ["peer-waiting"], ["recovering"]]],
  [/^PushService\[0\]\.onError$/, [[err]]],
  [/^LimitSampler\[0\]\.onRead$/, [[{ id: "acct", provider: "claude", label: "Acct" }, { ok: true, windows: [], readAt: 5 }]]],
  [/^TokenLedger\[1\]\.onRecord$/, [[[{ subscriptionId: "a" }, { subscriptionId: "a" }, { subscriptionId: "b" }]]]],
  [/^ReleaseService\[0\]\.channelStore\.write$/, [["stable"]]],
  [/^FailoverService\[0\]\.switchTo$/, [["c1", "other"]]],
  [/^ResumeScheduler\[0\]\.send$/, [["c1", "text", [{ kind: "text" }]]]],
  [/^SessionBroker\.attach#1\[0\]\.onTurnError$/, [["c1", "limit", { hit: true }]]],
  [/^RestartResumeService\[0\]\.send$/, [["c1", "text"], ["c1", "text", { peer: { chatId: "x" } }]]],
  [/^RestartResumeService\[0\]\.interrupt$/, [["c1"]]],
  [/^PauseService\[0\]\.killChat$/, [["c1"]]],
  [/^PauseService\[0\]\.send$/, [["c1", "text", { parts: [] }]]],
  [/^GitHubService\[0\]\.onMerged$/, [[{ chatId: "c1" }], [{}]]],
  [/^PrFlowCollector\[0\]\.graphql$/, [["{viewer{login}}"]]],
  [/^PrRegistry\[0\]\.poll$/, [["o/r", 7]]],
  [/^SessionBroker\[0\]\.onPrSnapshot$/, [["c1", { pr: 7 }]]],
  [/^SessionBroker\[0\]\.prRegistry\.(snapshot|noteWatched|reviewAgent)$/, [["o/r", 7]]],
  [/^SessionBroker\[0\]\.prRegistry\.refresh$/, [["o/r", 7], ["o/r", 8]]],
  [/^SessionBroker\[0\]\.prRegistry\.(refreshByThread|snapshotByThread)$/, [["t1"], ["t2"]]],
  [/^SessionBroker\[0\]\.prRegistry\.raiseReviewRoundCap$/, [["o/r", 7, 2]]],
  [/^SessionBroker\[0\]\.prRegistry\.requestReviewAgent$/, [["o/r", 7, "c1", { roundCap: 3 }, "later"]]],
  [/^SessionBroker\[0\]\.prRegistry\.(notePostedReview|noteReviewRequestError)$/, [["o/r", 7, "by"]]],
  [/^PrReviewWatcher\[0\]\.github\.pollPrState$/, [["o/r", 7]]],
  [/^PrReviewWatcher\[0\]\.resume$/, [["c1", "text", [{ kind: "text" }]]]],
  [/^PrReviewWatcher\[0\]\.reviewAgent\.policyFor$/, [["p1"], ["missing"], [undefined]]],
  [/^PrReviewWatcher\[0\]\.reviewAgent\.spawn$/, [
    [{ projectId: "p1", repo: "o/r", number: 7, round: 1, policy: policy({}).policy }],
    [{ projectId: "missing", repo: "o/r", number: 7, round: 1, policy: policy({}).policy }],
  ]],
  [/^IssueWatcher\[0\]\.(configFor|trackerFor)$/, [["p1"]]],
  [/^IssueWatcher\[0\]\.chatExists$/, [["c1"], ["missing"], ["unreadable"]]],
  [/^IssueWatcher\[0\]\.spawn$/, [[{ projectId: "p1", issues: [{ number: 3 }], policy: ISSUE_POLICY, sourceLabel: "GitHub" }]]],
  [/^ScheduleRunner\[0\]\.schedulesFor$/, [["p1"]]],
  [/^ScheduleRunner\[0\]\.spawn$/, [[{
    projectId: "p1", trigger: "manual", previous: [], runNumber: 1,
    schedule: { id: "nightly", name: "Nightly", prompt: "do it", cron: "0 0 * * *", personaId: "po", model: "m", effort: "low", harness: "claude", modeId: "auto" },
  }]]],
  [/^SessionBroker\.attach#1\[0\]\.armPrWatch$/, [["c1", PR_REF], ["off", PR_REF], ["account", PR_REF], ["orphan", PR_REF], ["missing", PR_REF], ["c1", { ...PR_REF, repo: undefined }]]],
  [/^SessionBroker\.attach#1\[0\]\.onReviewRequested$/, [["c1", "o/r", 7], ["orphan", "o/r", 7], ["missing", "o/r", 7]]],
  [/^SessionBroker\[0\]\.resolveReviewer$/, [["p1"], ["missing"], [undefined]]],
  [/^ChatMessenger\[0\]\.(getChat|ensureSession|getContextUsage)$/, [["c1"]]],
  [/^ChatMessenger\[0\]\.isBlockedOnHuman$/, [["c1"], ["account"]]],
  [/^ChatMessenger\[0\]\.send$/, [["c1", "text", { peer: { chatId: "x" }, channel: { id: "y" }, extra: 1 }]]],
  [/^ChatMessenger\[0\]\.getPrRecord$/, [["o/r#7"]]],
  [/^ChatMessenger\[0\]\.family$/, [[CHATS.c1]]],
  [/^ChannelChatService\[0\]\.(getProject)$/, PROJECT_IDS],
  [/^ChannelChatService\[0\]\.createChat$/, [[{ projectId: "p1" }]]],
  [/^ChannelChatService\[0\]\.(ensureSession|getChat|interrupt|release)$/, [["c1"]]],
  [/^ChannelChatService\[0\]\.permissionModeOf$/, [["auto", "p1"]]],
  [/^ChannelChatService\[0\]\.send$/, [[{ to: "c1" }]]],
  [/^ChannelChatService\[0\]\.archive$/, [["c1"], ["c1", false], ["missing"]]],
  [/^ManagerMcpBridge\.setIntegrationContext#1\[0\]$/, [[{ token: "t" }]]],
  [/^createIntegrationContext\[0\]\.(getProject|listPersonas)$/, [["p1"]]],
  [/^createIntegrationContext\[0\]\.chatTree$/, [["c1"], ["c1", 1], ["missing"]]],
  [/^PluginOAuthService\[0\]\.resolve$/, [["plug"]]],
  [/^PluginService\[0\]\.context\.refreshSecrets$/, [[["A"]]]],
  [/^PluginService\[0\]\.context\.providers\.register$/, [[{ kind: "claude" }, { id: "claude" }]]],
  [/^PluginService\[0\]\.context\.providers\.unregister$/, [["claude"]]],
  [/^PluginInspector\[0\]\.(hostInfo|noteInstalled)$/, [["plug"]]],
  [/^PluginInspector\[0\]\.prepareInstall$/, [["plug", false]]],
  [/^PluginInspector\[0\]\.recordSource$/, [["plug", { kind: "git" }]]],
  [/^PluginUpdateWatcher\[0\]\.notice$/, [["info", "text"]]],
  [/^PluginCatalogService\[0\]\.settings\.update$/, [[(s: unknown) => s]]],
  [/^BrowserPreviewService\[0\]\.browserProcess$/, [
    [{}], [{ pid: 10, port: 9222 }], [{ pid: 20, port: 9333 }], [{ pid: 30, port: 9444 }],
  ]],
  [/^SessionBroker\.attach#1\[0\]\.browserPreviewStatus$/, [["c1"]]],
  [/^ChatCompletionNotices\[0\]\.(getTarget|getTitle)$/, IDS],
  [/^ChatCompletionNotices\[0\]\.isWaitingOn$/, [["parent", "c1"]]],
  [/^ChatCompletionNotices\[0\]\.getOutcome$/, [["c1", "idle"]]],
  [/^ChatCompletionNotices\[0\]\.send$/, [[{ from: "c1", to: "parent", message: "m", extra: 1 }]]],
  [/^ChatMessenger\.onAnswered#1\[0\]$/, [[{ asker: "a", answerer: "b" }]]],
  [/^TerminalExitNotices\[0\]\.onBackgroundEnd$/, [[() => undefined]]],
  [/^TerminalExitNotices\[0\]\.isMidTurn$/, IDS],
  [/^TerminalExitNotices\[0\]\.send$/, [["c1", "text", [{ kind: "text" }]]]],
  [/^SessionBroker\[0\]\.chatNestingDepth$/, [["c1"], ["missing"]]],
  [/^SessionBroker\.attach#1\[0\]\.spawnChat$/, [
    spawnWith({}),
    spawnWith({ title: "T", modeId: "auto", provider: "codex", agentId: "a", personaId: "p", effort: "low", model: "m" }),
    spawnWith({ subscription: "acct" }),
    spawnWith({ subscription: "acct", provider: "codex" }),
    spawnWith({ subscription: "nope" }),
    spawnWith({ detached: true }),
    spawnWith({ notifyWhenComplete: true }),
    spawnWith({ notifyWhenComplete: true, detached: true }),
    spawnWith({ notifyWhenComplete: true }, "bare"),
    spawnWith({}, "missing"),
    spawnWith({}, "unreadable"),
  ]],
  [/^SecretRefresher\[0\]\.pluginMcpServersUsing$/, [["TOKEN"]]],
  [/^SecretsService\.onExternalChange#1\[0\]$/, [[["A", "B"]]]],
];

const probesFor = (path: string, fn: Fn): unknown[][] | undefined =>
  PROBES.find(([re]) => re.test(path))?.[1] ?? (fn.length === 0 ? [[]] : undefined);

/** Callbacks that only exist once another callback ran: child path prefix → its parent and arguments. */
const REVEALED_BY: [string, string][] = [["createIntegrationContext[0]", "ManagerMcpBridge.setIntegrationContext#1[0]"]];

async function reach(path: string): Promise<Fn | undefined> {
  if (handed.has(path)) return handed.get(path);
  const via = REVEALED_BY.find(([prefix]) => path.startsWith(prefix))?.[1];
  if (via) await handed.get(via)?.(...probesFor(via, () => undefined)![0]!);
  return handed.get(path);
}

const labelOf = (line: string): string => line.slice(0, line.indexOf("("));
/** Recorded calls (not constructions, assignments, logs or markers) with their occurrence number. */
function callsIn(lines: readonly string[]): { call: string; nth: number }[] {
  const seen = new Map<string, number>();
  const out: { call: string; nth: number }[] = [];
  for (const line of lines) {
    if (/^(new |LOG |--- |unsubscribed |clearInterval|timer\.)/.test(line) || !/^[\w.]+\(/.test(line)) continue;
    const call = labelOf(line);
    const n = (seen.get(call) ?? 0) + 1;
    seen.set(call, n);
    out.push({ call, nth: n });
  }
  return out;
}

/** A container that has started AND warmed: the terminal sweep's timer is armed in `warm()`. */
async function running(): Promise<void> {
  const services = build();
  await services.start();
  await services.warm();
  await settle();
}

/** Run one callback on a fresh, running container and return what it did. */
async function probe(path: string, args: unknown[], broken?: typeof fault): Promise<string[]> {
  await running();
  const fn = await reach(path);
  if (!fn) return [`${path} was not handed out`];
  await settle();
  const from = trace.length;
  fault = broken;
  faultSeen = 0;
  let result: string;
  try {
    const out = fn(...args);
    result = `${out instanceof Promise ? "async " : ""}=> ${show([await out])}`;
  } catch (e) {
    result = `threw ${show([e])}`;
  }
  await settle();
  fault = undefined;
  return [...trace.slice(from), result];
}

const capturePath = process.env.CONTAINER_CAPTURE;

describe.skipIf(!capturePath)("full capture", () => {
  it("writes everything the container does", { timeout: 1_800_000 }, async () => {
    // A rejection nobody handles is fatal in production, so it belongs in the
    // capture. Vitest's own listeners would fail the run on it instead.
    const theirs = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", (e) => void trace.push(`UNHANDLED ${show([e])}`));

    const out: string[] = [];
    const section = (title: string, lines: readonly string[]): void => {
      out.push(`\n===== ${title}`, ...lines);
    };
    const run = async (services: Services): Promise<string[]> => {
      await lifecycle(services);
      return [...trace];
    };

    section("no overrides", await run(build()));
    const baseline = [...trace];
    section("services object", Object.entries(build()).map(([k, v]) => `${k}: ${show([v])}`));
    section("every override", await run(build({ overrides: allOverrides() })));
    section("no config or data directory", await run(build({ config: { dataDir: undefined, configDir: undefined } })));
    process.env.DISPATCH_FAKE_SDK = "1";
    section("fake SDK", await run(build()));
    delete process.env.DISPATCH_FAKE_SDK;
    section("disposed without starting", await (async () => {
      await phase("dispose", ((s) => () => s.dispose())(build()));
      return [...trace];
    })());

    section("disposed while warming, asked to warm twice", await (async () => {
      const s = build();
      await s.start();
      await phase("warm and dispose", () => Promise.all([s.warm(), s.warm(), s.dispose()]));
      return [...trace];
    })());
    section("instance identity: a dev server, read twice, then unavailable", await (async () => {
      const read = (): void => void trace.push(`=> ${show([handed.get("PluginService[0].context.instance")!()])}`);
      build({ dev: true });
      const from = trace.length;
      read();
      read();
      const lines = trace.slice(from);
      build();
      fault = { call: "resolveInstance", nth: 1, how: "throw" };
      const again = trace.length;
      read();
      read();
      await settle();
      return [...lines, "---", ...trace.slice(again)];
    })());

    // Every callback, then every callback with each call it makes failing.
    await running();
    for (const via of REVEALED_BY) await reach(`${via[0]}.x`);
    const paths = [...handed.keys()].sort();
    expect(paths).toContain("setInterval#1");
    const missing = paths.filter((p) => !probesFor(p, handed.get(p)!));
    expect(missing, `no probe for ${missing.join(", ")}`).toEqual([]);
    const variants = paths.map((p) => [p, probesFor(p, handed.get(p)!)!] as const);
    section("callbacks handed out", paths);
    for (const [path, sets] of variants) {
      for (const [i, args] of sets.entries()) {
        const good = await probe(path, args);
        // Wrong probe arguments, not behaviour: the callback was barely entered.
        expect(good.at(-1), `${path} (${i}) needs better probe arguments`).not.toContain("TypeError");
        section(`${path} (${i})`, good);
        for (const at of callsIn(good)) {
          for (const how of ["reject", "throw"] as const) {
            section(`${path} (${i}) when ${at.call} #${at.nth} ${how}s`, await probe(path, args, { ...at, how }));
          }
        }
      }
    }
    for (const [name, values] of [["DISPATCH_ISSUE_WATCHER", "IssueWatcher"], ["DISPATCH_SCHEDULES", "ScheduleRunner"]] as const) {
      for (const v of ["1", "true", "0", "false", "other"]) {
        process.env[name] = v;
        section(`${values}[0].active with ${name}=${v}`, await probe(`${values}[0].active`, []));
        delete process.env[name];
      }
    }

    // The lifecycle, with each call it makes failing in turn.
    const begun = baseline.findIndex((l) => l === "--- start");
    for (const at of callsIn(baseline.slice(begun))) {
      for (const how of ["reject", "throw"] as const) {
        const services = build();
        fault = { ...at, how };
        faultSeen = 0;
        await lifecycle(services);
        section(`lifecycle when ${at.call} #${at.nth} ${how}s`, trace.slice(trace.indexOf("--- start")));
      }
    }
    fault = undefined;
    process.removeAllListeners("unhandledRejection");
    for (const l of theirs) process.on("unhandledRejection", l);
    await writeFile(capturePath!, `${out.join("\n")}\n`);
  });
});
