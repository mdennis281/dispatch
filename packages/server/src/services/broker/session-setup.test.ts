/**
 * Characterization of `SessionBroker.buildOptions`: what a session is started
 * with, for a spread of chats.
 *
 * Every service is a fake that answers from a table and records the call, so a
 * capture holds the whole setup (prompt text, MCP servers, the manager-tool
 * context with functions replaced by their names, what was stamped on the
 * session) AND the order in which the build asked its services for things.
 * Every function the build binds into the tool context is then called, because
 * a closure's name says nothing about what it does.
 *
 * The tests pin only the OUTLINE (section order, server set and order, bound
 * tool families), so rewording a prompt does not break them. To show that a
 * refactor changed nothing at all, write the full captures before and after and
 * compare the two files:
 *
 *     SESSION_SETUP_CAPTURE=before.json pnpm vitest run src/services/broker/session-setup
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_REVIEW_ROUNDS, GLOBAL_PROJECT_ID, type Chat, type Project } from "@dispatch/shared";
import { EventBus } from "../../bus.js";
import { captureLogs } from "../../log.js";
import { Store } from "../../store/index.js";
import { SessionBroker } from "../session-broker.js";
import type { SessionBrokerOptions } from "./options.js";
import { removeTemp } from "../../temp.testkit.js";

type Dict = Record<string, unknown>;

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
const MAC = "remote-host/mac";

/* ------------------------------------------------------------------ fakes */

let tmp: string;
let store: Store;
let broker: SessionBroker | undefined;
let trace: string[];
const fakeName = new WeakMap<object, string>();

/** A service answering from `answers`; a name that is not there is absent, like an optional method. */
function fake(name: string, answers: Dict): never {
  const methods = new Map<string, unknown>();
  const proxy = new Proxy({} as Dict, {
    has: (_t, key) => typeof key === "string" && key in answers,
    get(_t, key) {
      if (typeof key !== "string" || !(key in answers)) return undefined;
      const answer = answers[key];
      if (typeof answer !== "function") return answer;
      if (!methods.has(key)) {
        methods.set(key, (...args: unknown[]) => {
          trace.push(`${name}.${key}(${args.map((a) => JSON.stringify(plain(a))).join(", ")})`);
          return (answer as (...a: unknown[]) => unknown)(...args);
        });
      }
      return methods.get(key);
    },
  });
  fakeName.set(proxy, name);
  return proxy as never;
}

/** The real store, with every call recorded. */
function tracedStore(real: Store): Store {
  const proxy = new Proxy(real, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function" || typeof key !== "string") return value;
      return (...args: unknown[]) => {
        trace.push(`store.${key}(${args.map((a) => JSON.stringify(plain(a))).join(", ")})`);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  fakeName.set(proxy, "store");
  return proxy;
}

/** Machine-specific paths out of a string, so two checkouts capture the same text. */
function portable(s: string): string {
  let out = s.replaceAll("\\", "/");
  for (const [path, token] of [[tmp, "<TMP>"], [REPO_ROOT, "<REPO>"], [process.execPath, "<NODE>"]] as const) {
    const p = path.replaceAll("\\", "/");
    out = out.replaceAll(p, token).replaceAll(p.toLowerCase(), token);
  }
  // Names a cache file after a hash of the server's command line, checkout path
  // included. The command line itself is in the capture, right beside it.
  return out.replace(/(\/manifests\/[\w-]+)-[0-9a-f]{16}\.json/g, "$1-<ARGV>.json");
}

/** Any value as plain JSON data: functions by name, live objects by class. */
function plain(value: unknown, seen: readonly object[] = []): unknown {
  if (typeof value === "string") return portable(value);
  if (typeof value === "function") return `[fn ${value.name}]`;
  if (value === undefined) return "[undefined]";
  if (typeof value !== "object" || value === null) return value;
  const named = fakeName.get(value);
  if (named) return `[${named}]`;
  if (seen.includes(value)) return "[circular]";
  const next = [...seen, value];
  if (Array.isArray(value)) return value.map((v) => plain(v, next));
  if (value instanceof Set) return { set: [...value].map((v) => plain(v, next)) };
  if (value instanceof Map) return { map: [...value].map((e) => plain(e, next)) };
  if (value instanceof Error) return `[${value.name}: ${portable(value.message)}]`;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return `[${value.constructor.name}]`;
  // Entries, not an object: key ORDER is part of what is being compared.
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v, next)]));
}

/* --------------------------------------------------------------- services */

const REVIEW_POLICY = {
  enabled: true, identity: "self", login: "review-bot", effort: "high",
  maxRounds: 2, rounds: DEFAULT_REVIEW_ROUNDS, post: true,
};

const PR = {
  number: 7, title: "T", url: "https://github.com/o/r/pull/7", state: "open", branch: "feat/x", baseBranch: "main",
};

const skill = (name: string) => ({
  id: name, name, description: `${name} does things`, dir: name, path: join(tmp, "skills", name, "SKILL.md"), layout: "dir",
});

function github(): never {
  return fake("github", {
    isRepository: async () => true,
    isRepositoryRoot: async (p: string) => p.endsWith("wt"),
    sameRepository: async () => true,
    resolveRepo: async () => "o/r",
    pollPrState: async () => ({ pr: PR, checks: [], threads: [] }),
    prDetail: async () => ({ ...PR, checks: [], labels: [] }),
    prReviewState: async () => ({ reviews: [], requested: [] }),
    reviewThreads: async () => [],
    requestReviewers: async () => ({ requested: ["alice"], failed: [] }),
    replyToThread: async () => undefined,
    resolveThread: async () => ({ dismissedReviews: 0 }),
    submitReview: async () => ({ ok: true }),
    copilotQuota: async () => null,
    notePrMerged: () => undefined,
    approve: async () => ({ approved: true }),
    merge: async () => undefined,
    prCreatePreflight: async () => ({ branch: "feat/x", ahead: 1, dirty: false }),
    createPr: async () => PR,
    attachPr: async () => undefined,
  });
}

function prRegistry(name: string): never {
  return fake(name, {
    snapshot: async () => null,
    refresh: async () => null,
    noteWatched: async () => undefined,
    refreshByThread: async () => null,
    snapshotByThread: async () => null,
    reviewAgent: async () => ({ rounds: 1, extraRounds: 0, phase: "idle" }),
    requestReviewAgent: async () => ({ armed: true, reason: "armed" }),
    raiseReviewRoundCap: async () => undefined,
    noteReviewRequestError: async () => undefined,
    notePostedReview: async () => undefined,
  });
}

function projectConfig(over: Dict = {}): never {
  return fake("projectConfig", {
    getAgent: (id: string) =>
      id === "scribe"
        ? { id, name: "Scribe", instructions: "Write it down.", allowedTools: ["Read"], effort: "high", model: "haiku" }
        : null,
    getMode: (id: string) =>
      id === "read-only"
        ? {
            id, name: "Read only", permissionMode: "plan", instructions: "Look, do not touch.",
            disallowedTools: ["Edit", "mcp__dispatch-workspace__terminal"], autoAllowTools: ["Read"],
          }
        : null,
    getConfig: () => ({ instructions: [], skills: [], agents: [] }),
    buildInstructionsInjection: () => "# Project rules\n\nBe kind.",
    listInstructions: () => ["rules", "style"],
    getMcpServers: () => ({
      linear: { type: "http", url: "https://linear.test/mcp", headers: { Authorization: "Bearer ${secret:LINEAR}" } },
      local: { command: "node", args: ["serve.js", "--port", "{mcpPort}", "{worktree}"], mcp: { ports: 1 } },
      off: { command: "nope" },
    }),
    getSkills: () => [skill("project-skill"), skill("shared-skill")],
    getMcpEnabled: () => ({ off: false }),
    getBrowserConfig: () => undefined,
    getSubApps: () => [],
    getDefaults: () => ({ effort: "low" }),
    getSpawnAutoApprove: () => null,
    getSpawnMaxDepth: () => null,
    ...over,
  });
}

function fullServices(over: Partial<SessionBrokerOptions> = {}): Partial<SessionBrokerOptions> {
  const info = { id: "t1", name: "t", status: "idle" };
  return {
    terminals: fake("terminals", {
      run: async () => ({ output: "ok", exitCode: 0, cwd: "/x" }),
      tail: async () => ({ output: "tail", found: true }),
      catalog: () => [info],
      waitForBackground: async () => null,
      backgroundOf: () => undefined,
      killChat: async () => undefined,
    }),
    terminalBackends: fake("terminalBackends", {
      size: 1,
      chatIdle: () => undefined,
      agentNote: async () => undefined,
      ports: () => [{ remotePort: 80, url: "http://localhost:8080", label: "web", backend: MAC }],
      locations: async () => ({ offered: true, allowed: [{ id: "local", label: "Here", isDefault: true }, { id: MAC, label: "Mac", isDefault: false }] }),
      checkLocation: async (_c: unknown, id: string) => (id === "gone" ? { ok: false, error: "not there" } : { ok: true }),
      canHostProcesses: (id: string) => id === MAC,
      defaultBackendOf: () => "local",
      labelOf: () => "Mac",
    }),
    mcpPlacement: fake("mcpPlacement", { socketPath: "/relay.sock", place: () => ({ token: "tok" }) }),
    pluginTools: fake("pluginTools", { bind: () => undefined }),
    memory: fake("memory", {
      buildInjection: async () => "## Project memory\n\n3 facts.",
      write: async () => ({ name: "f" }),
      recall: async () => ({ index: "", matches: [{ name: "f1" }, { name: "f2" }] }),
      delete: async () => true,
      findSimilar: async () => [],
      inventory: async () => [],
      grep: async () => ({ matches: [], truncated: false, scanned: 0 }),
      read: async () => null,
    }),
    memoryHistory: fake("memoryHistory", { forProject: async () => ({ commits: [] }) }),
    secrets: fake("secrets", {
      resolverFor: (id?: string) => (name: string) => `${id ?? "global"}:${name}`,
    }),
    sshKeys: fake("sshKeys", { bind: (b: Dict) => ({ list: b.projectName, request: b.ask, create: b.ask }) }),
    issues: fake("issues", { forProject: async () => ({ kind: "github" }) }),
    artifacts: fake("artifacts", {
      create: async () => ({ id: "a1" }), update: async () => ({ id: "a1" }), read: async () => null, list: async () => [],
    }),
    authored: fake("authored", {
      buildInjection: async () => "# Global\n\nShared advice.",
      listInjected: async () => ["recording"],
      appSkills: () => [skill("shared-skill"), skill("app-skill")],
      list: async (kind: string) =>
        kind === "persona" ? [{ name: "sceptic", scope: "global", path: join(tmp, "sceptic.md") }] : [],
    }),
    houseRules: fake("houseRules", {
      describeInjection: async () => ({ label: "House rules (global)", block: "## House rules\n\n- tidy up" }),
      listInjected: async () => ["house:global"],
    }),
    github: github(),
    runner: fake("runner", {
      list: async () => [
        { id: "r1", projectId: "p1", subAppId: "web", status: "running", url: "http://localhost:3000", branch: "main", port: 3000 },
        { id: "r2", projectId: "other", subAppId: "web", status: "running", branch: "main" },
      ],
      start: async () => ({ subAppId: "web", status: "starting", url: "http://localhost:3001", branch: "dev", port: 3001 }),
      stop: async () => undefined,
    }),
    worktrees: fake("worktrees", {
      create: async () => ({ path: "/wt/new" }),
      listAll: async () => [],
      remove: async () => undefined,
      listBranches: async () => [{ name: "main", isCurrent: true }, { name: "dev", worktreePath: "/wt/dev" }],
      resolveLaunchPath: async () => "/wt/dev",
    }),
    projectConfig: projectConfig(),
    harnesses: fake("harnesses", { find: () => fake("harness", { contextWindow: async () => undefined }) }),
    inspect: fake("inspect", {
      findChats: async () => ({ chats: [] }), readChat: async () => ({ rows: [] }),
      projectInfo: async () => ({}), projectList: async () => [],
    }),
    createProject: async (body) => ({ ...body, id: "new", name: "New", worktreeRoot: "/wt", defaultBranch: "main" }) as never,
    metrics: fake("metrics", { record: () => undefined, recordSpan: () => undefined }),
    ...over,
  };
}

/** The fields `container.ts` assigns after construction; `tag` tells two sets apart in a trace. */
function lateServices(tag: string): Partial<SessionBroker> {
  return {
    armPrWatch: fake(tag, { armPrWatch: () => undefined })["armPrWatch"],
    onReviewRequested: fake(tag, { onReviewRequested: () => undefined })["onReviewRequested"],
    onPrSnapshot: fake(tag, { onPrSnapshot: () => undefined })["onPrSnapshot"],
    resolveReviewer: fake(tag, { resolveReviewer: async () => ({ policy: REVIEW_POLICY, token: "ghs_x" }) })["resolveReviewer"],
    spawnChat: fake(tag, { spawnChat: async () => ({ chatId: "c-new" }) })["spawnChat"],
    browserPreviewStatus: fake(tag, { browserPreviewStatus: async () => ({ available: true }) })["browserPreviewStatus"],
    prRegistry: prRegistry(`${tag}.prRegistry`),
    messenger: fake(`${tag}.messenger`, {
      send: async () => ({ ok: true }), ask: async () => ({ ok: true }), reply: () => ({ ok: true }), state: async () => null,
    }),
    plugins: fake(`${tag}.plugins`, {
      modes: () => [{ id: "plugin-mode", name: "Plugin mode", permissionMode: "acceptEdits" }],
      mcpServers: () => [
        {
          name: "weather", pluginId: "acme", byDefault: true, defaultReason: "on", secrets: ["WEATHER"],
          config: { type: "http", url: "https://weather.test/${secret:WEATHER}/${secret:LINEAR}" },
        },
        { name: "quiet", pluginId: "acme", byDefault: false, defaultReason: "off", secrets: [], config: { command: "quiet" } },
      ],
    }),
  } as Partial<SessionBroker>;
}

/* ---------------------------------------------------------------- fixtures */

interface Outline {
  permissionMode: string;
  /** Section ids of the system prompt, in order. */
  prompt: string;
  /** `name:origin:transport` of every declared server the session gets, in order. */
  servers: string;
  /** Dispatch's own servers, in order, without their `dispatch-` prefix. */
  dispatch: string;
  /** What the manager-tool context binds, in order. */
  bound: string;
}

interface Fixture {
  chat?: Partial<Chat>;
  project?: Partial<Project>;
  settings?: Dict;
  worktree?: boolean;
  services?: () => Partial<SessionBrokerOptions>;
  late?: () => Partial<SessionBroker>;
  outline: Outline | { throws: string };
}

const WEB_APP = [{ id: "web", name: "Web", command: "pnpm dev", path: ".", ports: [3000], url: "http://localhost:3000" }];
const REVIEW_FLOW = { profile: "review", autoMerge: "on-green", guard: "deny", pr: { reviewers: ["alice"], draft: true } };

const FIXTURES: Record<string, Fixture> = {
  "a project chat with everything wired": {
    project: { subApps: WEB_APP as never, workflow: REVIEW_FLOW as never, mcpServers: { linear: { command: "old" }, store: { command: "store" } } as never },
    settings: { autoCompact: { instructions: "Keep the plan." } },
    outline: {
      permissionMode: "auto",
      prompt:
        "mcp-map workflow house-rules instructions:global instructions:project memory-index compact",
      servers:
        "playwright:bundled:stdio chrome-devtools:bundled:stdio weather:plugin:http linear:project:http store:project:stdio local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers browserTakeover terminals worktrees issues artifacts ssh secrets memory prRegistry github prApproval prCreate prewarm runner chats mcpConfig authoring modes exemptions inspect projects messaging signal onSteer now",
    },
  },
  "a global chat": {
    chat: { projectId: GLOBAL_PROJECT_ID, modeId: undefined },
    outline: {
      permissionMode: "default",
      prompt:
        "mcp-map workflow project-index mode house-rules instructions:global instructions:project memory-index",
      servers: "weather:plugin:http linear:project:http local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals worktrees issues artifacts ssh secrets memory prRegistry github prewarm runner chats mcpConfig authoring modes inspect projects messaging signal onSteer now",
    },
  },
  "a chat with an empty project id": {
    chat: { projectId: "" },
    outline: {
      permissionMode: "auto",
      prompt: "mcp-map workflow house-rules instructions:global",
      servers: "weather:plugin:http",
      dispatch: "secrets confirm session chat github workspace config artifacts project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals artifacts secrets prRegistry github runner chats authoring modes inspect projects messaging signal onSteer now",
    },
  },
  "a worktree chat with a persona, an agent and a provider handoff": {
    worktree: true,
    chat: {
      personaId: "sceptic", agentId: "scribe", harness: "codex",
      harnessHandoff: { from: "claude", to: "codex", at: 50 },
    },
    project: { workflow: { profile: "review" } as never, defaultBranch: "trunk" },
    outline: {
      permissionMode: "auto",
      prompt:
        "mcp-map handoff workflow house-rules instructions:global instructions:project memory-index persona agent",
      servers: "weather:plugin:http linear:project:http local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals worktrees issues artifacts ssh secrets memory prRegistry github prCreate prewarm runner chats mcpConfig authoring modes exemptions inspect projects messaging signal onSteer now",
    },
  },
  "a mode that denies tools": {
    chat: { modeId: "read-only" },
    project: { subApps: WEB_APP as never },
    outline: {
      permissionMode: "plan",
      prompt:
        "mcp-map workflow mode house-rules instructions:global instructions:project memory-index",
      servers:
        "playwright:bundled:stdio chrome-devtools:bundled:stdio weather:plugin:http linear:project:http local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers browserTakeover terminals worktrees issues artifacts ssh secrets memory prRegistry github prewarm runner chats mcpConfig authoring modes inspect projects messaging signal onSteer now",
    },
  },
  "a plugin's mode, with a project server shadowing the plugin's and pins per provider": {
    chat: { modeId: "plugin-mode", model: "sonnet" },
    settings: { mcpEnabled: { quiet: true, store: false }, mcpEnabledFor: { claude: { linear: false } } },
    services: () => fullServices({ projectConfig: projectConfig({ getMcpServers: () => ({ weather: { command: "mine" }, linear: { command: "l" } }) }) }),
    outline: {
      permissionMode: "acceptEdits",
      prompt: "mcp-map workflow house-rules instructions:global instructions:project memory-index",
      servers: "weather:project:stdio quiet:plugin:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals worktrees issues artifacts ssh secrets memory prRegistry github prewarm runner chats mcpConfig authoring modes inspect projects messaging signal onSteer now",
    },
  },
  "a chat whose terminals and MCP servers run on another machine": {
    chat: { terminalBackend: MAC, mcpLocations: { local: MAC } } as Partial<Chat>,
    services: () =>
      fullServices({
        projectConfig: projectConfig({
          getBrowserConfig: () => ({ servers: ["playwright"], headless: true, engine: "chrome", viewport: "1280x800", location: "terminal" }),
        }),
        terminalBackends: fake("terminalBackends", {
          size: 1, chatIdle: () => undefined, ports: () => [],
          agentNote: async () => "Your terminal runs on Mac.",
          canHostProcesses: (id: string) => id === MAC,
          defaultBackendOf: () => MAC,
          labelOf: () => "Mac",
        }),
      }),
    outline: {
      permissionMode: "auto",
      prompt:
        "mcp-map workflow terminal-location house-rules instructions:global instructions:project memory-index mcp-location",
      servers:
        "playwright:bundled:stdio weather:plugin:http linear:project:http local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals worktrees issues artifacts ssh secrets memory prRegistry github prewarm runner chats mcpConfig authoring modes inspect projects messaging signal onSteer now",
    },
  },
  "a reviewer chat under a dedicated reviewer account": {
    worktree: true,
    chat: { reviewOf: "o/r#7" } as Partial<Chat>,
    project: { workflow: REVIEW_FLOW as never },
    late: () => ({
      ...lateServices("late"),
      resolveReviewer: (async () => ({ policy: { ...REVIEW_POLICY, identity: "dedicated" }, reviewers: ["alice", "dispatch-review"], token: "ghs_y" })) as never,
    }),
    outline: {
      permissionMode: "auto",
      prompt: "mcp-map workflow house-rules instructions:global instructions:project memory-index",
      servers: "weather:plugin:http linear:project:http local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals worktrees issues artifacts ssh secrets memory prRegistry github prApproval prCreate prewarm runner chats mcpConfig authoring modes exemptions inspect projects messaging signal onSteer now",
    },
  },
  "a local model with a small window": {
    chat: { harness: "goose", model: "qwen" } as Partial<Chat>,
    project: { subApps: WEB_APP as never },
    services: () => fullServices({ harnesses: fake("harnesses", { find: () => fake("harness", { contextWindow: async () => 32_768 }) }) }),
    outline: {
      permissionMode: "auto",
      prompt: "mcp-map workflow house-rules instructions:global instructions:project memory-index",
      servers: "weather:plugin:http linear:project:http local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals worktrees issues artifacts ssh secrets memory prRegistry github prewarm runner chats mcpConfig authoring modes inspect projects messaging signal onSteer now",
    },
  },
  "a broker with no optional service": {
    services: () => ({}),
    late: () => ({}),
    outline: {
      permissionMode: "auto",
      prompt: "mcp-map workflow",
      servers: "",
      dispatch: "confirm session chat mcp",
      bound: "chatId bus broker toolPolicy browserServers mcpConfig signal onSteer now",
    },
  },
  "services that fail to answer": {
    services: () => {
      const boom = async () => {
        throw new Error("boom");
      };
      return fullServices({
        houseRules: fake("houseRules", { describeInjection: boom }),
        authored: fake("authored", { buildInjection: boom, appSkills: () => [], list: boom }),
        memory: fake("memory", { buildInjection: boom }),
        terminalBackends: fake("terminalBackends", { size: 0, agentNote: async () => undefined, locations: boom, ports: () => [], defaultBackendOf: () => {
          throw new Error("boom");
        } }),
        harnesses: fake("harnesses", { find: () => fake("harness", { contextWindow: boom }) }),
      });
    },
    late: () => ({ ...lateServices("late"), resolveReviewer: async () => Promise.reject(new Error("boom")) }),
    outline: {
      permissionMode: "auto",
      prompt: "mcp-map workflow instructions:project",
      servers: "weather:plugin:http linear:project:http local:project:stdio",
      dispatch:
        "issues secrets confirm session chat github workspace memory mcp config artifacts ssh project",
      bound:
        "chatId bus broker toolPolicy browserServers terminals worktrees issues artifacts ssh secrets memory prRegistry github prewarm runner chats mcpConfig authoring modes inspect projects messaging signal onSteer now",
    },
  },
  "a persona with nowhere to read it from": {
    chat: { personaId: "sceptic" },
    services: () => fullServices({ authored: undefined }),
    outline: { throws: "[Error: Persona configuration is unavailable.]" },
  },
};

/* ----------------------------------------------------------------- probes */

/** Arguments for every function the tool context can bind, by path. */
const PROBES: Record<string, unknown[][]> = {
  "browserTakeover.status": [[]],
  "terminals.run": [[{ name: "t", command: "ls" }], [{ name: "t", command: "ls", location: MAC }], [{ name: "t", command: "ls", location: "gone" }]],
  "terminals.tail": [[{ name: "t", lines: 5, q: "x", since: 1, stream: "stderr" }]],
  "terminals.list": [[{}], [{ scope: "all", q: "x" }]],
  "terminals.waitForBackground": [["t", undefined]],
  "terminals.backgroundOf": [["t"]],
  "worktrees.create": [[{ branch: "b", base: "main", label: "L" }]],
  "worktrees.list": [[{}], [{ scope: "all", q: "x" }]],
  "worktrees.remove": [[{ path: "/wt/b", force: true }]],
  "worktrees.terminalsElsewhere": [["/wt/b"]],
  "issues.tracker": [[]],
  "artifacts.create": [[{ title: "A" }]],
  "artifacts.update": [["a1", { title: "B" }]],
  "artifacts.read": [["a1", 2]],
  "artifacts.list": [[]],
  "artifacts.roots": [[]],
  "ssh.list": [[]],
  "ssh.request": [[{ keyId: "k" }, "Grant?", undefined]],
  "ssh.create": [[{ keyId: "" }, "Create?", undefined]],
  "secrets.request": [[{ name: "S" }, undefined]],
  "secrets.list": [[]],
  "secrets.remove": [[{ name: "S" }]],
  "memory.remember": [[{ name: "f", description: "d", type: "project", body: "b" }]],
  "memory.recall": [["q", { type: "project" }]],
  "memory.forget": [["f"]],
  "memory.findSimilar": [[{ name: "f" }, { limit: 1 }]],
  "memory.inventory": [[{ prefix: "x" }]],
  "memory.grep": [[{ pattern: "x" }]],
  "memory.read": [["f"]],
  "memory.history": [[{ limit: 1 }]],
  "prRegistry.snapshot": [[7]],
  "prRegistry.refresh": [[7, "o/r"]],
  "prRegistry.noteWatched": [[7]],
  "prRegistry.refreshByThread": [["th"]],
  "prRegistry.snapshotByThread": [["th"]],
  "prRegistry.reviewAgent": [[7]],
  "prRegistry.raiseReviewRoundCap": [[7, undefined, 1]],
  "prRegistry.noteReviewRequestError": [[7, undefined, [{ reviewer: "a", error: "e" }]]],
  "prRegistry.notePostedReview": [[7, undefined, { findings: 1, event: "COMMENT" }]],
  "github.pollPrState": [[7]],
  "github.requestReviewers": [[7, ["alice"]]],
  "github.replyToThread": [["th", "hi"]],
  "github.resolveThread": [["th"]],
  "github.submitReview": [[7, { event: "COMMENT", body: "b" }]],
  "github.requestReviewAgent": [[7]],
  "github.copilotQuota": [[]],
  "github.notePrMerged": [[]],
  "prApproval.readiness": [[7]],
  "prApproval.approve": [[7, undefined, "lgtm"]],
  "prApproval.merge": [[7, undefined, "squash"]],
  "prApproval.confirmOverride": [[{ number: 7, title: "T", url: "u", blockers: [{ code: "no-review", message: "m" }] }]],
  "prCreate.preflight": [[]],
  "prCreate.create": [[{ title: "T", body: "B", draft: false }]],
  "prewarm.run": [[]],
  "runner.overview": [["c1"], ["nobody"]],
  "runner.launch": [[{ chatId: "c1", subAppId: "web", branch: "dev" }], [{ chatId: "c1", subAppId: "nope" }], [{ chatId: "nobody", subAppId: "web" }]],
  "runner.stop": [[{ chatId: "c1", subAppId: "web" }], [{ chatId: "c1", subAppId: "web", branch: "dev" }], [{ chatId: "nobody", subAppId: "web" }]],
  "chats.resolveProject": [[], ["p1"], ["nobody"]],
  "chats.listProjects": [[]],
  "chats.nesting": [[{ request: { title: "R" }, project: { id: "p1", name: "P" } }]],
  "chats.consent": [[{ request: { title: "R" }, project: { id: "p1", name: "P" } }]],
  "chats.spawn": [[{ request: { title: "R" }, project: { id: "p1", name: "P" } }]],
  "mcpConfig.list": [[]],
  "mcpConfig.add": [],
  "mcpConfig.remove": [["nothing"]],
  "authoring.list": [[{}]],
  "authoring.read": [],
  "authoring.write": [],
  "authoring.remove": [],
  "modes.list": [[{}]],
  "modes.read": [["plugin-mode"]],
  "modes.write": [],
  "modes.remove": [],
  "exemptions.request": [[{ scope: "commit-on-trunk", reason: "r" }]],
  "exemptions.list": [[]],
  "inspect.findChats": [[{ q: "x" }]],
  "inspect.readChat": [[{ chatId: "c1" }]],
  "inspect.projectInfo": [[{}]],
  "inspect.projectList": [["stable"]],
  "projects.create": [[{ repoPath: "/new", name: "New" }], [{ repoPath: "<repo>" }]],
  "messaging.send": [[{ to: "c2", message: "hi", delivery: "auto" }]],
  "messaging.ask": [[{ to: "c2", question: "?", timeoutMs: 5 }]],
  "messaging.reply": [[{ askId: "a", answer: "yes" }]],
  "messaging.state": [["c2"]],
  "messaging.setMode": [["c2", "plan"]],
  "messaging.setPersona": [["c2", null]],
  "messaging.terminalLocation": [["c2"]],
  "messaging.setTerminalLocation": [["c1", "local"], ["c2", null]],
  onSteer: [[() => undefined]],
  now: [[]],
};

/** The broker's own methods a bound closure may reach. */
const BROKER_METHODS = [
  "askSshKey", "requestSecret", "listSecrets", "deleteSecret", "requestApproval",
  "checkSpawnNesting", "consentToSpawn", "requestExemption", "ensureRegistered", "setMode", "setPersona",
  "setTerminalLocation",
];

async function probe(context: Dict): Promise<Dict[]> {
  const out: Dict[] = [];
  const visit = async (value: unknown, path: string): Promise<void> => {
    if (typeof value === "function") {
      const calls = PROBES[path];
      if (!calls) throw new Error(`no probe for ${path}; add one to PROBES`);
      for (const args of calls) {
        const from = trace.length;
        const given = JSON.parse(JSON.stringify(args).replaceAll("<repo>", portableRepo())) as unknown[];
        const actual = args.some((a) => typeof a === "function") ? args : given;
        const result = await Promise.resolve()
          .then(() => (value as (...a: unknown[]) => unknown)(...actual))
          .then(async (r) => plain(r), (err: unknown) => ({ threw: plain(err) }));
        out.push({ call: path, result, trace: trace.slice(from) });
      }
    } else if (value && typeof value === "object" && !Array.isArray(value) && !fakeName.has(value)) {
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype) return;
      for (const [k, v] of Object.entries(value)) await visit(v, path ? `${path}.${k}` : k);
    }
  };
  await visit(context, "");
  return out;
}

const portableRepo = () => join(tmp, "repo").replaceAll("\\", "/");

/* ---------------------------------------------------------------- capture */

const STAMPED = [
  "modeId", "effort", "modelOverride", "account", "agentEffort", "workflow", "modeName", "allowedTools", "deniedTools",
  "modeAutoAllow", "planning", "trunk", "branch", "inWorktree", "contextWindow", "materializedSkillDirs", "exposedSkills",
  "pendingSentContext",
];

async function capture(name: string, fixture: Fixture): Promise<Dict> {
  const repo = join(tmp, "repo");
  const project = {
    id: "p1", name: "P", repoPath: repo, worktreeRoot: join(tmp, "wts"), defaultBranch: "main", subApps: [], createdAt: 1,
    ...fixture.project,
  } as Project;
  await store.saveProject(project);
  const chat = {
    id: "c1", projectId: "p1", harness: "claude", title: "Untitled", modeId: "auto", worktrees: [], prs: [], createdAt: 1,
    ...fixture.chat,
    ...(fixture.worktree ? { worktrees: [join(tmp, "wt")] } : {}),
  } as Chat;
  await store.saveChat(chat);
  if (fixture.settings) await store.updateSettings((s) => ({ ...s, ...fixture.settings }) as never);
  if (chat.harnessHandoff) {
    await store.appendMessage({ id: "m1", chatId: "c1", ts: 10, kind: "user", text: "Do the thing" } as never);
    await store.appendMessage({ id: "m2", chatId: "c1", ts: 20, kind: "tool_use", toolUseId: "tu1", name: "Read", input: { path: "a" } } as never);
    await store.appendMessage({ id: "m3", chatId: "c1", ts: 99, kind: "user", text: "After the switch" } as never);
  }

  broker = new SessionBroker({
    store: tracedStore(store),
    bus: new EventBus(),
    idleSweepMs: 0,
    deps: { genId: () => "id", now: () => 1000 },
    ...(fixture.services ?? fullServices)(),
  });
  Object.assign(broker, (fixture.late ?? (() => lateServices("late")))());
  const inner = broker as unknown as Dict & {
    sessions: Map<string, Dict & { managerMcp?: { context: Dict; servers: Record<string, unknown> } }>;
    buildOptions(session: unknown): Promise<Dict>;
  };
  inner.mcpPorts = fake("mcpPorts", { lease: async () => [45_001] });
  if (inner.mcpPrewarm) inner.mcpPrewarm = fake("mcpPrewarm", { prewarm: async () => [{ server: "local", ok: true }] });
  broker.create(chat, fixture.chat?.projectId !== undefined ? null : undefined, fixture.worktree ? join(tmp, "wt") : undefined);
  const session = inner.sessions.get("c1")!;
  session.abortController = new AbortController();

  trace = [];
  const logs = captureLogs();
  try {
    const setup = await inner.buildOptions(session).then(
      (ok) => plain(ok) as Dict,
      (err: unknown) => ({ threw: plain(err) }) as Dict,
    );
    const buildTrace = trace;
    const context = session.managerMcp?.context;
    const captured: Dict = {
      fixture: name,
      setup,
      session: Object.fromEntries(STAMPED.map((k) => [k, plain(session[k])])),
      context: plain(context),
      tools: Object.fromEntries(
        Object.entries(session.managerMcp?.servers ?? {}).map(([server, s]) => [
          server,
          Object.entries((s as { _registeredTools: Record<string, { description?: string }> })._registeredTools).map(
            ([tool, def]) => `${tool}: ${portable(def.description ?? "")}`,
          ),
        ]),
      ),
      trace: buildTrace,
    };
    // Swap everything assigned late for a second set, and the broker's own
    // methods for stubs, BEFORE calling the bound functions: a closure that
    // captured a value at build time where it used to read the broker's current
    // one shows up as a call to the wrong set.
    Object.assign(broker, lateServices("later"));
    for (const m of BROKER_METHODS) inner[m] = fake("broker", { [m]: async () => `${m} result` })[m];
    trace = [];
    captured.probes = context ? await probe(context) : [];
    captured.logs = logs.records.map((r) => plain({ level: r.level, scope: r.scope, msg: r.msg }));
    return captured;
  } finally {
    logs.restore();
  }
}

function outlineOf(captured: Dict): Outline | { throws: string } {
  const setup = captured.setup as { permissionMode?: string; threw?: string };
  if (setup.threw) return { throws: setup.threw };
  const sent = (captured.session as Dict).pendingSentContext as {
    sections: { id: string }[];
    mcpServers: { name: string; origin: string; transport: string }[];
  };
  return {
    permissionMode: setup.permissionMode!,
    prompt: sent.sections.map((s) => s.id).join(" "),
    servers: sent.mcpServers
      .filter((s) => s.origin !== "dispatch")
      .map((s) => `${s.name}:${s.origin}:${s.transport}`)
      .join(" "),
    dispatch: sent.mcpServers
      .filter((s) => s.origin === "dispatch")
      .map((s) => s.name.replace(/^dispatch-/, ""))
      .join(" "),
    bound: Object.entries(captured.context as Dict).filter(([, v]) => v !== "[undefined]").map(([k]) => k).join(" "),
  };
}

/* ------------------------------------------------------------------ tests */

const captures: Dict[] = [];

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "cm-setup-"));
  trace = [];
  await mkdir(join(tmp, "repo", ".git", "worktrees", "wt"), { recursive: true });
  await writeFile(join(tmp, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(tmp, "repo", ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/feat/x\n");
  await mkdir(join(tmp, "wt"));
  await writeFile(join(tmp, "wt", ".git"), `gitdir: ${join(tmp, "repo", ".git", "worktrees", "wt")}\n`);
  await writeFile(join(tmp, "sceptic.md"), "# The sceptic\n\nDoubt it.\n");
  for (const name of ["project-skill", "shared-skill", "app-skill"]) {
    await mkdir(join(tmp, "skills", name), { recursive: true });
    await writeFile(join(tmp, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
  store = new Store(join(tmp, "data"));
  await store.init();
});

afterEach(async () => {
  await broker?.dispose().catch(() => undefined);
  broker = undefined;
  store.close();
  await removeTemp(tmp);
});

afterAll(async () => {
  const out = process.env.SESSION_SETUP_CAPTURE;
  if (out) await writeFile(out, `${JSON.stringify(captures, null, 1)}\n`);
});

describe("what a session is started with", () => {
  for (const [name, fixture] of Object.entries(FIXTURES)) {
    it(name, async () => {
      const captured = await capture(name, fixture);
      captures.push(captured);
      expect(outlineOf(captured)).toEqual(fixture.outline);
    });
  }

  // `weather` and `quiet` come from a plugin; in the second chat the project
  // declares its own `weather`, which shadows the plugin's.
  const SERVER_LINES: Record<string, string[]> = {
    "a project chat with everything wired": [
      "- Bundled: `playwright`, `chrome-devtools` — browser/UI automation.",
      "- Plugins: `weather` — added by installed Dispatch plugins.",
      "- Project: `linear`, `store`, `local` — project-specific integrations.",
    ],
    "a plugin's mode, with a project server shadowing the plugin's and pins per provider": [
      "- Plugins: `quiet` — added by installed Dispatch plugins.",
      "- Project: `weather` — project-specific integrations.",
    ],
  };
  for (const [name, lines] of Object.entries(SERVER_LINES)) {
    it(`tells the agent where each MCP server came from: ${name}`, async () => {
      const captured = await capture(name, FIXTURES[name]!);
      const sent = (captured.session as Dict).pendingSentContext as { sections: { id: string; text: string }[] };
      const map = sent.sections.find((s) => s.id === "mcp-map")!.text.split("\n");
      expect(map.filter((l) => /^- (Bundled|Plugins|Project):/.test(l))).toEqual(lines);
    });
  }

  it("asks the dedicated reviewer everywhere a PR's reviewers are named, though the workflow lists only alice", async () => {
    const { context } = await capture("asked reviewers", FIXTURES["a reviewer chat under a dedicated reviewer account"]!);
    const asked = ["alice", "dispatch-review"];
    expect(context).toMatchObject({
      prCreate: { reviewers: asked },
      github: { defaultReviewers: asked },
      prApproval: { policy: { reviewers: asked } },
    });
  });

  it("reads what the container assigns later when a tool is called, not when the session is built", async () => {
    const captured = await capture("late binding", FIXTURES["a project chat with everything wired"]!);
    const calledBy = (path: string) =>
      (captured.probes as { call: string; trace: string[] }[]).filter((p) => p.call === path).flatMap((p) => p.trace);
    expect(calledBy("chats.spawn")).toEqual([expect.stringMatching(/^later\.spawnChat\(/)]);
    expect(calledBy("messaging.send")).toEqual([expect.stringMatching(/^later\.messenger\.send\(/)]);
    expect(calledBy("github.requestReviewAgent")).toContainEqual(expect.stringMatching(/^later\.onReviewRequested\(/));
    expect(calledBy("browserTakeover.status")).toEqual([expect.stringMatching(/^later\.browserPreviewStatus\(/)]);
  });
});
