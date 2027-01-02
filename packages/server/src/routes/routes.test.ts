/**
 * Integration tests for the routes/WS layer. Real Fastify app (listening on an
 * ephemeral port), real Store + EventBus + service container, with only the SDK
 * `query` (SessionBroker) and `gh`/execa (GitHubService) replaced by scripted
 * fakes — no subprocess, no network, no real git/gh. Exercises REST CRUD, the
 * multiplexed WS event stream, inbound-action dispatch (send-message, permission
 * answer), the global Attention Queue, and a gh-action.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { loadConfig, type ServerConfig } from "../config.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { NoGithubRemoteError } from "../services/gh-fault.js";
import { SessionBroker } from "../services/session-broker.js";
import type { QueryFn } from "@dispatch/plugin-claude/harness";
import { GitHubService, type ExecaLike } from "../services/github.js";
import { CiService } from "../services/ci.js";
import { GLOBAL_PROJECT_ID, providerIds, type WsServerEvent } from "@dispatch/shared";
import { claudeOnlyRegistry, seedDefaultProvider } from "../harness/registry.testkit.js";
import { captureLogs } from "../log.js";
import { removeTemp } from "../temp.testkit.js";

/* --------------------------------------------------------------- scripted SDK */

interface FakeCtl {
  canUseTool?: (
    n: string,
    i: Record<string, unknown>,
    o: Record<string, unknown>,
  ) => Promise<{ behavior: string; [k: string]: unknown }>;
  pushed: string[];
}
type PerTurn = (
  text: string,
  ctl: FakeCtl,
) => Promise<Record<string, unknown>[]> | Record<string, unknown>[];

function extractText(um: unknown): string {
  const content = (um as { message?: { content?: unknown } })?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === "object" && (b as { type?: string }).type === "text")
      .map((b) => (b as { text: string }).text)
      .join("");
  }
  return "";
}
function initMsg(sessionId: string) {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: "claude-test",
    apiKeySource: "none",
    tools: [],
    mcp_servers: [],
    permissionMode: "default",
  };
}
function assistantText(text: string) {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "a-uuid",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}
function resultMsg() {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    result: "ok",
    duration_ms: 5,
  };
}

/** A turn killed by a subscription limit — how the SDK actually reports it. */
function limitResultMsg(text: string) {
  return {
    type: "result",
    subtype: "success",
    is_error: true,
    num_turns: 1,
    result: text,
    duration_ms: 5,
  };
}

function makeFakeQuery(perTurn: PerTurn, sessionId = "sess-1"): QueryFn {
  return ({ prompt, options }) => {
    const ctl: FakeCtl = {
      canUseTool: (options as { canUseTool?: FakeCtl["canUseTool"] } | undefined)?.canUseTool,
      pushed: [],
    };
    async function* gen(): AsyncGenerator<unknown, void> {
      yield initMsg(sessionId);
      for await (const um of prompt as AsyncIterable<unknown>) {
        const text = extractText(um);
        ctl.pushed.push(text);
        const msgs = await perTurn(text, ctl);
        for (const m of msgs) yield m;
      }
    }
    const g = gen() as unknown as Record<string, unknown>;
    g.interrupt = async () => {};
    g.setPermissionMode = async () => {};
    g.setModel = async () => {};
    g.setMaxThinkingTokens = async () => {};
    g.setMcpPermissionModeOverride = async () => ({});
    return g as unknown as ReturnType<QueryFn>;
  };
}

/* ------------------------------------------------------------- scripted gh */

const PR_JSON = {
  number: 5,
  url: "https://github.com/acme/widget/pull/5",
  title: "Test PR",
  state: "OPEN",
  headRefName: "feat/x",
  baseRefName: "main",
  isDraft: false,
  labels: [] as Array<{ name: string }>,
  mergeable: "MERGEABLE",
};

const fakeGhExec: ExecaLike = async (_file, args = []) => {
  const a = args.join(" ");
  if (a.includes("repo view")) return { stdout: "acme/widget", exitCode: 0 };
  if (a.startsWith("pr view")) return { stdout: JSON.stringify(PR_JSON), exitCode: 0 };
  if (a.startsWith("pr checks")) return { stdout: "[]", exitCode: 0 };
  // CI/CD page reads — one run whose jobs load and whose artifacts fail, so a
  // test can show the two sections answer independently.
  if (a === "api repos/acme/widget/actions/runs/55/jobs?filter=latest&per_page=100") {
    return {
      stdout: JSON.stringify({ jobs: [{ id: 9, name: "build", status: "completed", conclusion: "success" }] }),
      exitCode: 0,
    };
  }
  if (a.startsWith("api repos/acme/widget/actions/runs/55/artifacts")) {
    return { stdout: "", stderr: "gh: Server Error (HTTP 500)", exitCode: 1 };
  }
  if (a === "api repos/acme/widget/actions/runs/404") {
    return { stdout: '{"message":"Not Found"}', stderr: "gh: Not Found (HTTP 404)", exitCode: 1 };
  }
  if (a.startsWith("api graphql")) {
    return {
      stdout: JSON.stringify({
        data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } },
      }),
      exitCode: 0,
    };
  }
  return { stdout: "", exitCode: 0 };
};

/* --------------------------------------------------------------- ws helpers */

interface WsClient {
  events: WsServerEvent[];
  send(obj: unknown): void;
  waitFor(pred: (e: WsServerEvent) => boolean, ms?: number): Promise<WsServerEvent>;
  close(): void;
}

function connect(port: number): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const events: WsServerEvent[] = [];
    const waiters: Array<{ pred: (e: WsServerEvent) => boolean; resolve: (e: WsServerEvent) => void }> = [];
    ws.addEventListener("message", (ev) => {
      const e = JSON.parse(String((ev as MessageEvent).data)) as WsServerEvent;
      events.push(e);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(e)) {
          waiters[i].resolve(e);
          waiters.splice(i, 1);
        }
      }
    });
    ws.addEventListener("error", () => reject(new Error("ws error")));
    ws.addEventListener("open", () => {
      resolve({
        events,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor: (pred, ms = 3000) =>
          new Promise<WsServerEvent>((res, rej) => {
            const hit = events.find(pred);
            if (hit) return res(hit);
            const t = setTimeout(() => rej(new Error("waitFor: timeout")), ms);
            waiters.push({ pred, resolve: (e) => { clearTimeout(t); res(e); } });
          }),
        close: () => ws.close(),
      });
    });
  });
}

/* ------------------------------------------------------------------ fixtures */

let dir: string;
let store: Store;
let bus: EventBus;
let app: FastifyInstance;
let port: number;

async function boot(query: QueryFn, overrides: Partial<ServerConfig> = {}): Promise<void> {
  dir = await mkdtemp(join(tmpdir(), "cm-routes-"));
  store = new Store(dir);
  await store.init();
  await seedDefaultProvider(store);
  bus = new EventBus();
  const config = { ...loadConfig(), dataDir: dir, ...overrides };
  // `maxActiveSessions` mirrors container.ts deliberately: it is the value a
  // CLEARED `AppSettings.maxActiveSessions` falls back to, so a fixture that
  // withheld it would test a fallback production never takes.
  const broker = new SessionBroker({
    harnesses: claudeOnlyRegistry(query),
    store,
    bus,
    maxActiveSessions: config.maxActiveSessions,
    idleSessionMinutes: config.idleSessionMinutes,
    // No sweep timer under test: these suites drive turns by hand, and a
    // background interval retiring a session mid-assertion is a flake with no
    // relationship to what is being tested. `broker.sweep` covers it directly.
    idleSweepMs: 0,
  });
  const github = new GitHubService({ bus, store, exec: fakeGhExec });
  // Its own fake exec too: the default would make real `gh api` calls.
  const ci = new CiService({ resolveRepo: (p) => github.repoForProject(p), exec: fakeGhExec });
  app = await buildApp({ config, store, bus, serviceOverrides: { broker, github, ci } });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
}

afterEach(async () => {
  await app?.close();
  await removeTemp(dir);
});

async function makeProject(): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { name: "Widget", repoPath: dir, worktreeRoot: "wt" },
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

/* -------------------------------------------------------------------- tests */

describe("routes — server defaults", () => {
  // Booted with an env-style override, because the whole point of the endpoint is
  // the case where the effective default is NOT the shared constant.
  beforeEach(async () => {
    await boot(makeFakeQuery(() => [assistantText("hi"), resultMsg()]), {
      maxActiveSessions: 11,
    });
  });

  it("reports what a CLEARED cap falls back to, not the cap in force", async () => {
    const before = await app.inject({ method: "GET", url: "/api/settings/defaults" });
    expect(before.json()).toEqual({ maxActiveSessions: 11, idleSessionMinutes: 30 });

    await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { theme: "dark", maxActiveSessions: 3 },
    });
    expect(app.services.broker.maxActive).toBe(3);
    // Still 11: this endpoint answers what the FIELD must print beside a blank
    // box, which is not the number currently in force.
    const after = await app.inject({ method: "GET", url: "/api/settings/defaults" });
    expect(after.json()).toEqual({ maxActiveSessions: 11, idleSessionMinutes: 30 });

    // And clearing it lands on the env default rather than the shared constant —
    // the bug this endpoint exists to stop the field from reporting.
    await app.inject({ method: "PUT", url: "/api/settings", payload: { theme: "dark" } });
    expect(app.services.broker.maxActive).toBe(11);
  });
});

describe("routes — composer send-mode default", () => {
  beforeEach(async () => {
    await boot(makeFakeQuery(() => [assistantText("hi"), resultMsg()]));
  });

  it("pins and clears the default through its own endpoint", async () => {
    const pinned = await app.inject({
      method: "PUT",
      url: "/api/settings/send-mode",
      payload: { mode: "queue" },
    });
    expect(pinned.statusCode).toBe(200);
    expect((pinned.json() as { defaultSendMode?: string }).defaultSendMode).toBe("queue");

    const cleared = await app.inject({
      method: "PUT",
      url: "/api/settings/send-mode",
      payload: { mode: null },
    });
    expect((cleared.json() as { defaultSendMode?: string }).defaultSendMode).toBeUndefined();

    const bad = await app.inject({
      method: "PUT",
      url: "/api/settings/send-mode",
      payload: { mode: "yell" },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("survives a full-replace settings PUT that has never heard of it", async () => {
    // The hazard this test exists for: there is NO row for this in the Settings
    // modal, so every PUT to /api/settings omits the field — and without the
    // preserve, changing your theme would silently put your Send key back to
    // steering. Same arrangement as `auth` and `updateChannel`.
    await app.inject({ method: "PUT", url: "/api/settings/send-mode", payload: { mode: "interrupt" } });
    await app.inject({ method: "PUT", url: "/api/settings", payload: { theme: "light" } });

    const after = await app.inject({ method: "GET", url: "/api/settings" });
    expect(after.json()).toMatchObject({ theme: "light", defaultSendMode: "interrupt" });
  });

  it("keeps the plugin catalog list through a settings PUT, and refuses to remove the built-in one", async () => {
    // Switching off never fetches, so this stays off the network.
    const off = await app.inject({ method: "PUT", url: "/api/plugin-catalogs/dispatch/enabled", payload: { enabled: false } });
    expect(off.statusCode).toBe(200);
    await app.inject({ method: "PUT", url: "/api/settings", payload: { theme: "light" } });

    const list = await app.inject({ method: "GET", url: "/api/plugin-catalogs" });
    expect(list.json().catalogs).toEqual([expect.objectContaining({ id: "dispatch", builtin: true, enabled: false })]);

    const del = await app.inject({ method: "DELETE", url: "/api/plugin-catalogs/dispatch" });
    expect(del.statusCode).toBe(409);
    const unknown = await app.inject({ method: "POST", url: "/api/plugin-catalogs/nope/refresh" });
    expect(unknown.statusCode).toBe(404);
  });
});

describe("routes — REST CRUD", () => {
  beforeEach(async () => {
    await boot(makeFakeQuery(() => [assistantText("hi"), resultMsg()]));
  });

  it("health, project + chat CRUD, messages, attention snapshot", async () => {
    // Only the environment-independent half is asserted here: whether the SPA
    // shell is on disk depends on whether the client happens to have been
    // built, and app.test.ts drives both sides of that deliberately.
    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.json().store).toBe(true);
    expect(health.json().pid).toBe(process.pid);

    const projectId = await makeProject();
    const projects = await app.inject({ method: "GET", url: "/api/projects" });
    expect(projects.json().map((p: { id: string }) => p.id)).toContain(projectId);

    const chatRes = await app.inject({
      method: "POST",
      url: "/api/chats",
      payload: { projectId, title: "First" },
    });
    expect(chatRes.statusCode).toBe(201);
    const chatId = chatRes.json().id as string;

    const chats = await app.inject({
      method: "GET",
      url: `/api/chats?projectId=${projectId}`,
    });
    expect(chats.json().map((c: { id: string }) => c.id)).toContain(chatId);

    const msgs = await app.inject({ method: "GET", url: `/api/chats/${chatId}/messages` });
    expect(msgs.json()).toEqual([]);

    const att = await app.inject({ method: "GET", url: "/api/attention" });
    expect(att.json()).toEqual([]);
  });

  it("DELETE /api/attention clears the finished items and broadcasts a resolve for each", async () => {
    const seen: WsServerEvent[] = [];
    const off = bus.subscribe((e) => seen.push(e));
    for (const kind of ["permission", "idle", "done"] as const) {
      bus.publish({
        type: "attention-add",
        item: { id: kind, chatId: "c1", kind, summary: kind, createdAt: 1 },
      });
    }

    const res = await app.inject({ method: "DELETE", url: "/api/attention" });
    expect(res.json().cleared).toBe(2);
    // The blocking item stays: it is a live agent waiting on an answer, and the
    // only thing marking its chat as needing input.
    const left = await app.inject({ method: "GET", url: "/api/attention" });
    expect(left.json().map((i: { id: string }) => i.id)).toEqual(["permission"]);
    // Every other connected client drops its rows off these, not off the reply.
    expect(
      seen.filter((e) => e.type === "attention-resolve").map((e) => e.id).sort(),
    ).toEqual(["done", "idle"]);

    const bad = await app.inject({ method: "DELETE", url: "/api/attention?kinds=nonsense" });
    expect(bad.statusCode).toBe(400);
    // An empty scope is a malformed scoped request, not a global clear.
    for (const q of ["chatId=", "kinds=", "kinds=,%20,"]) {
      const empty = await app.inject({ method: "DELETE", url: `/api/attention?${q}` });
      expect(empty.statusCode).toBe(400);
    }
    off();
  });

  it("serves each provider's descriptor and answers an unregistered one with nothing", async () => {
    const res = await app.inject({ method: "GET", url: "/api/harnesses" });
    for (const h of res.json() as Array<{ kind: string; descriptor: { id: string } }>) {
      expect(h.descriptor.id).toBe(h.kind);
    }
    // Not the default's catalogue: a chat left on an uninstalled provider must
    // not be offered Claude model ids.
    const models = await app.inject({ method: "GET", url: "/api/models?harness=gemini" });
    expect(models.json()).toEqual([]);
    const windows = await app.inject({ method: "GET", url: "/api/models/context-windows?harness=gemini" });
    expect(windows.json()).toEqual({});
  });

  it("owns the account list at /api/subscriptions and keeps it through a settings PUT", async () => {
    const put = await app.inject({
      method: "PUT",
      url: "/api/subscriptions",
      payload: {
        subscriptions: [
          { id: "claude2", name: "Second", provider: "claude", configDir: join(dir, "absent", ".claude2") },
        ],
      },
    });
    expect(put.statusCode).toBe(200);
    // The stored account plus an implicit one for every provider it didn't
    // mention — derived from the registry so a new provider doesn't fail a test
    // about subscription plumbing.
    expect(put.json().map((s: { id: string }) => s.id)).toEqual([
      "claude2",
      ...providerIds().filter((id) => id !== "claude"),
    ]);
    expect(put.json()[0]).toMatchObject({ loggedIn: false, dirExists: false, isDefault: true });

    // A settings draft loaded before the account existed must not delete it.
    await app.inject({ method: "PUT", url: "/api/settings", payload: { theme: "light" } });
    const listed = await app.inject({ method: "GET", url: "/api/subscriptions" });
    expect(listed.json().map((s: { id: string }) => s.id)).toContain("claude2");

    const bad = await app.inject({
      method: "PUT",
      url: "/api/subscriptions",
      payload: { subscriptions: [{ id: "Bad Id", name: "x", provider: "claude" }] },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("GET /api/subscriptions carries each account's OWN cached login (#428)", async () => {
    // The composer judges a chat by its account's login, the way the broker
    // does; the provider-wide one on /api/harnesses is the default account's.
    // No probes: saving the list starts one in the background, and an answer
    // that arrived late replaced the one recorded below.
    vi.spyOn(app.services.logins, "refresh").mockResolvedValue(undefined);
    const put = await app.inject({
      method: "PUT",
      url: "/api/subscriptions",
      payload: {
        subscriptions: [
          { id: "claude1", name: "Main", provider: "claude" },
          { id: "claude2", name: "Second", provider: "claude", configDir: join(dir, "absent", ".claude2") },
        ],
      },
    });
    const second = put.json().find((s: { id: string }) => s.id === "claude2");
    app.services.logins.record("claude", second.resolvedConfigDir, { checked: true, loggedIn: false });
    const listed = (await app.inject({ method: "GET", url: "/api/subscriptions" })).json();
    expect(listed.find((s: { id: string }) => s.id === "claude2").login).toEqual({
      checked: true,
      loggedIn: false,
    });
    expect(listed.find((s: { id: string }) => s.id === "claude1").login).not.toEqual({ checked: true, loggedIn: false });
  });

  it("GET /api/usage/subscriptions lists only logged-in accounts, each with a window list", async () => {
    // A directory with no login must not become a row of "unavailable" — the
    // card lists accounts you can actually spend.
    await app.inject({
      method: "PUT",
      url: "/api/subscriptions",
      payload: {
        subscriptions: [
          { id: "ghost", name: "Ghost", provider: "claude", configDir: join(dir, "absent", ".ghost") },
        ],
      },
    });
    const res = await app.inject({ method: "GET", url: "/api/usage/subscriptions" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.fetchedAt).toBe("number");
    expect(body.subscriptions.map((s: { subscriptionId: string }) => s.subscriptionId)).not.toContain(
      "ghost",
    );
    for (const row of body.subscriptions) expect(Array.isArray(row.windows)).toBe(true);
  });

  it("PUT /api/settings hands the concurrency cap to the LIVE broker", async () => {
    // The cap is held in memory and never re-read per turn, so a save that only
    // reached config.json would be a setting that does nothing until the next
    // restart — which is what it was before it became a setting at all.
    const saved = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { theme: "dark", maxActiveSessions: 2 },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().maxActiveSessions).toBe(2);
    expect(app.services.broker.maxActive).toBe(2);

    // Cleared → the value the server booted with, NOT "unlimited".
    const cleared = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { theme: "dark" },
    });
    expect(cleared.statusCode).toBe(200);
    expect(app.services.broker.maxActive).toBe(app.cm.config.maxActiveSessions);

    // Zero is refused rather than silently clamped to one: a cap of nothing is a
    // typo, and honouring it would wedge every chat in the app.
    const bad = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { theme: "dark", maxActiveSessions: 0 },
    });
    expect(bad.statusCode).toBe(400);
    expect(app.services.broker.maxActive).toBe(app.cm.config.maxActiveSessions);
  });

  it("GET /messages serves a LEAN window, and /messages/full rehydrates it", async () => {
    const projectId = await makeProject();
    const chatRes = await app.inject({
      method: "POST",
      url: "/api/chats",
      payload: { projectId, title: "Long" },
    });
    const chatId = chatRes.json().id as string;

    const big = "z".repeat(20_000);
    for (let i = 0; i < 12; i++) {
      await store.appendMessage({
        kind: "tool_use",
        id: `u${i}`,
        chatId,
        ts: i * 2,
        toolUseId: `t${i}`,
        name: "Bash",
        input: { command: `run ${i}`, script: big },
      });
      await store.appendMessage({
        kind: "tool_result",
        id: `r${i}`,
        chatId,
        ts: i * 2 + 1,
        toolUseId: `t${i}`,
        ok: true,
        content: big,
      });
    }

    // Default: a bounded window of CLIPPED rows — the collapsed cards' data only.
    const lean = await app.inject({ method: "GET", url: `/api/chats/${chatId}/messages?limit=6` });
    const leanRows = lean.json() as Array<Record<string, unknown>>;
    expect(leanRows).toHaveLength(6);
    expect(leanRows.map((r) => r.id)).toEqual(["u9", "r9", "u10", "r10", "u11", "r11"]);
    expect(lean.body.length).toBeLessThan(6_000); // vs ~120 KB unclipped
    const leanUse = leanRows.find((r) => r.id === "u11")!;
    expect(leanUse.inputOmitted).toBe(true);
    expect((leanUse.input as Record<string, unknown>).command).toBe("run 11");
    expect((leanUse.input as Record<string, unknown>).script).toBeUndefined();

    // Paging upward from the oldest row we hold.
    const older = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/messages?limit=4&beforeId=u9`,
    });
    expect((older.json() as Array<{ id: string }>).map((r) => r.id)).toEqual([
      "u7",
      "r7",
      "u8",
      "r8",
    ]);

    // Hydrate-on-expand: the verbatim rows behind two clipped ones.
    const full = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/messages/full?ids=u11,r11`,
    });
    const fullRows = full.json() as Array<Record<string, unknown>>;
    expect(fullRows.map((r) => r.id)).toEqual(["u11", "r11"]);
    expect((fullRows[0]!.input as Record<string, unknown>).script).toBe(big);
    expect(fullRows[1]!.content).toBe(big);
    expect(fullRows[0]!.inputOmitted).toBeUndefined();

    // `full=1` opts the window itself out of the projection.
    const rawWindow = await app.inject({
      method: "GET",
      url: `/api/chats/${chatId}/messages?limit=2&full=1`,
    });
    expect((rawWindow.json() as Array<{ content?: string }>)[1]!.content).toBe(big);

    const noIds = await app.inject({ method: "GET", url: `/api/chats/${chatId}/messages/full` });
    expect(noIds.statusCode).toBe(400);
  });

  it("POST /api/projects auto-scaffolds config OUTSIDE the repo", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cm-repo-"));
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "Widget", repoPath: repo, worktreeRoot: "wt" },
      });
      expect(res.statusCode).toBe(201);
      const cfg = await app.inject({
        method: "GET",
        url: `/api/projects/${res.json().id}/config`,
      });
      const manifest = join(cfg.json().sourceDir as string, "project.yaml");
      expect(existsSync(manifest)).toBe(true);
      expect(readFileSync(manifest, "utf8")).toContain("name: Widget");
      // Adding a repo to Dispatch leaves nothing behind for anyone to commit.
      expect(existsSync(join(repo, ".dispatch"))).toBe(false);
    } finally {
      await removeTemp(repo);
    }
  });

  it("POST /api/projects honours a repo placement from app settings", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cm-repo-committed-"));
    try {
      const settings = await app.inject({ method: "GET", url: "/api/settings" });
      await app.inject({
        method: "PUT",
        url: "/api/settings",
        payload: { ...(settings.json() as Record<string, unknown>), projectConfigLocation: "repo" },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "Committed", repoPath: repo, worktreeRoot: "wt" },
      });
      expect(res.statusCode).toBe(201);
      const manifest = join(repo, ".dispatch", "project.yaml");
      expect(existsSync(manifest)).toBe(true);
      expect(readFileSync(manifest, "utf8")).toContain("name: Committed");
    } finally {
      await removeTemp(repo);
    }
  });

  it("POST /api/projects with a non-existent repoPath creates no stray dirs", async () => {
    const missing = join(dir, "does-not-exist-repo");
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { name: "Ghost", repoPath: missing, worktreeRoot: "wt" },
    });
    expect(res.statusCode).toBe(201);
    expect(existsSync(missing)).toBe(false);
  });

  it("POST /api/projects with initRepo creates the directory and git-inits it", async () => {
    // The new-project page's "I'm starting a project" path: the human names a
    // directory that doesn't exist yet, and create makes it a repo on the trunk
    // the project record already committed to.
    const fresh = join(dir, "brand-new-project");
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        name: "Brand New",
        repoPath: fresh,
        worktreeRoot: ".worktrees",
        defaultBranch: "trunk",
        initRepo: true,
      },
    });
    expect(res.statusCode).toBe(201);
    expect(existsSync(join(fresh, ".git"))).toBe(true);
    // The initial branch matches the project's declared trunk — a repo that
    // landed on `master` while the config says otherwise breaks diff-vs-base.
    expect(readFileSync(join(fresh, ".git", "HEAD"), "utf8")).toContain("refs/heads/trunk");
    // The scaffold ran too — into the install's config dir, not this brand-new
    // repo, whose very first commit should be the human's code and not ours.
    const cfg = await app.inject({
      method: "GET",
      url: `/api/projects/${res.json().id}/config`,
    });
    expect(existsSync(join(cfg.json().sourceDir as string, "project.yaml"))).toBe(true);
    expect(existsSync(join(fresh, ".dispatch"))).toBe(false);
  });

  it("refuses the reserved project id BEFORE initRepo touches the disk", async () => {
    // `store.saveProject` refuses the id too, and that is the real guard — but
    // it runs after `ensureRepo`, so refusing only there means a request that
    // was never going to succeed still leaves a directory and a `git init`
    // behind at whatever path it named.
    const fresh = join(dir, "reserved-id-repo");
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        id: GLOBAL_PROJECT_ID,
        name: "Sneaky",
        repoPath: fresh,
        worktreeRoot: ".worktrees",
        initRepo: true,
      },
    });
    // The directory first: that is the claim. The status code would be 400
    // either way — `saveProject` refuses the id — but only after the repo is
    // already on disk.
    expect(existsSync(fresh)).toBe(false);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/reserved/);
  });

  it("gives the reserved pseudo-project no config surface at all", async () => {
    // `store.getProject` SYNTHESIZES a record for the reserved id, so every
    // route under /config treated it as an ordinary project. `scaffold` and
    // `import` would create `projects/__global__/project.yaml`, whose MCP
    // servers the broker then attaches to global sessions — arbitrary tool
    // names the fixed denylist cannot cover, which is write-capable tooling
    // back inside the project-less chat by way of its own config.
    const paths: [string, string][] = [
      ["POST", "scaffold"],
      ["POST", "import"],
      ["POST", "reload"],
      ["POST", "location"],
      ["PUT", "workflow"],
      ["PUT", "defaults"],
      ["PUT", "agent-context"],
      ["PUT", "retention"],
      ["PUT", "shell-filter"],
      ["DELETE", "item"],
      ["GET", "export"],
    ];
    for (const [method, leaf] of paths) {
      const res = await app.inject({
        method: method as "GET",
        url: `/api/projects/${GLOBAL_PROJECT_ID}/config/${leaf}`,
        payload: method === "GET" || method === "DELETE" ? undefined : {},
      });
      expect(res.statusCode, `${method} ${leaf}`).toBe(400);
      expect(res.json().error, `${method} ${leaf}`).toMatch(/no project config/);
    }
    // The bare GET too: it LOADS the config when nothing is cached, so leaving
    // it open leaves the attachment path reachable.
    const get = await app.inject({ url: `/api/projects/${GLOBAL_PROJECT_ID}/config` });
    expect(get.statusCode).toBe(400);
    // And nothing was written for it.
    expect(existsSync(join(dir, "projects", GLOBAL_PROJECT_ID))).toBe(false);

    // A real project is untouched by the guard.
    const real = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { name: "Real", repoPath: join(dir, "real-repo"), worktreeRoot: "wt" },
    });
    expect(real.statusCode).toBe(201);
    expect(
      (await app.inject({ url: `/api/projects/${real.json().id}/config` })).statusCode,
    ).toBe(200);
  });

  it("initRepo leaves an existing checkout's git dir alone", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cm-existing-"));
    try {
      // A `.git` that is deliberately NOT a real repo: if create touched it,
      // `git init` would have replaced this with a directory.
      await writeFile(join(repo, ".git"), "gitdir: /elsewhere");
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "Adopted", repoPath: repo, worktreeRoot: "wt", initRepo: true },
      });
      expect(res.statusCode).toBe(201);
      expect(readFileSync(join(repo, ".git"), "utf8")).toBe("gitdir: /elsewhere");
    } finally {
      await removeTemp(repo);
    }
  });

  it("initRepo never nests a repo inside an existing checkout", async () => {
    const outer = await mkdtemp(join(tmpdir(), "cm-monorepo-"));
    try {
      await writeFile(join(outer, ".git"), "gitdir: /elsewhere");
      // A path INSIDE that repo has no `.git` of its own but is already tracked;
      // git-initting it would give it a second, empty history.
      const inner = join(outer, "apps", "service");
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "Nested", repoPath: inner, worktreeRoot: ".worktrees", initRepo: true },
      });
      expect(res.statusCode).toBe(201);
      expect(existsSync(join(inner, ".git"))).toBe(false);
    } finally {
      await removeTemp(outer);
    }
  });

  it("initRepo refuses a relative repoPath instead of git-initting the server's cwd", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        name: "Relative",
        repoPath: "some-relative-dir",
        worktreeRoot: ".worktrees",
        initRepo: true,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/absolute/i);
    expect(existsSync("some-relative-dir")).toBe(false);
  });

  it("initRepo creates nothing when the branch name isn't a legal ref", async () => {
    // `main..` passes the shell-safety filter but git rejects it. The repo must
    // not be left behind on `master` — the create guard would then skip the fix.
    const fresh = join(dir, "bad-branch-project");
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        name: "Bad Branch",
        repoPath: fresh,
        worktreeRoot: ".worktrees",
        defaultBranch: "main..",
        initRepo: true,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(existsSync(join(fresh, ".git"))).toBe(false);
  });

  it("rejects a chat with no projectId and a project with no name", async () => {
    const badChat = await app.inject({ method: "POST", url: "/api/chats", payload: {} });
    expect(badChat.statusCode).toBe(400);
    const badProject = await app.inject({ method: "POST", url: "/api/projects", payload: {} });
    expect(badProject.statusCode).toBe(400);
  });

  it("DELETE /api/chats/:id removes the chat + its transcript", async () => {
    const projectId = await makeProject();
    const chatId = (
      await app.inject({
        method: "POST",
        url: "/api/chats",
        payload: { projectId, title: "Junk" },
      })
    ).json().id as string;

    const del = await app.inject({ method: "DELETE", url: `/api/chats/${chatId}` });
    expect(del.statusCode).toBe(204);

    const after = await app.inject({ method: "GET", url: `/api/chats/${chatId}` });
    expect(after.statusCode).toBe(404);

    const list = await app.inject({
      method: "GET",
      url: `/api/chats?projectId=${projectId}`,
    });
    expect(list.json().map((c: { id: string }) => c.id)).not.toContain(chatId);
  });

  it("DELETE reaps residual owned processes before removing the ownership record", async () => {
    const projectId = await makeProject();
    const chatId = (
      await app.inject({
        method: "POST",
        url: "/api/chats",
        payload: { projectId, title: "Junk" },
      })
    ).json().id as string;
    // The shared reap must run while the chat still exists: its id is the
    // ownership key the tracker attributes a browser shim's orphan by.
    let existedDuringReap = false;
    const release = vi
      .spyOn(app.services.chatProcesses, "release")
      .mockImplementation(async (ids) => {
        expect(ids).toEqual([chatId]);
        existedDuringReap = Boolean(await store.getChat(chatId));
        return { freed: 1, orphans: 1, spared: 0 };
      });

    const del = await app.inject({ method: "DELETE", url: `/api/chats/${chatId}` });

    expect(del.statusCode).toBe(204);
    expect(release).toHaveBeenCalledTimes(1);
    expect(existedDuringReap).toBe(true);
    expect(await store.getChat(chatId)).toBeNull();
  });

  it("keeps a chat's queued message through a kill only when asked to", async () => {
    vi.spyOn(app.services.chatProcesses, "release").mockImplementation(async (ids, stopSession) => {
      for (const id of ids) await stopSession(id);
      return { freed: 0, orphans: 0, spared: 0 };
    });
    const stop = vi.spyOn(app.services.broker, "stop").mockResolvedValue();
    const keep = vi.spyOn(app.services.broker, "stopKeepingQueued").mockResolvedValue();
    const kill = (payload: object) => app.inject({ method: "POST", url: "/api/chats/processes/kill", payload });

    expect((await kill({ chatIds: ["a"] })).statusCode).toBe(200);
    expect([stop.mock.calls.length, keep.mock.calls.length]).toEqual([1, 0]);
    expect((await kill({ chatIds: ["a"], keepQueued: true })).statusCode).toBe(200);
    expect([stop.mock.calls.length, keep.mock.calls.length]).toEqual([1, 1]);
  });

  it("DELETE broadcasts chat-deleted + resolves the 'Session ended' attention of an interacted chat", async () => {
    const projectId = await makeProject();
    const chatId = (
      await app.inject({
        method: "POST",
        url: "/api/chats",
        payload: { projectId, title: "Junk" },
      })
    ).json().id as string;

    // Interact so a live broker session exists — delete then settles it via
    // onDone, which publishes the "Session ended" attention item that (pre-fix)
    // stranded on every client because no resolve/delete event ever followed.
    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");
    ws.send({ type: "send-message", chatId, text: "hi" });
    await ws.waitFor(
      (e) => e.type === "chat-status" && e.chatId === chatId && e.status === "idle",
    );

    // Subscribe just before delete so we capture the delete-driven fan-out.
    const seen: WsServerEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    const del = await app.inject({ method: "DELETE", url: `/api/chats/${chatId}` });
    expect(del.statusCode).toBe(204);

    const added = seen.find(
      (e) => e.type === "attention-add" && e.item.chatId === chatId && e.item.kind === "done",
    );
    expect(added).toBeDefined();
    const addedId = (added as Extract<WsServerEvent, { type: "attention-add" }>).item.id;
    expect(
      seen.some((e) => e.type === "attention-resolve" && e.id === addedId),
    ).toBe(true);
    expect(
      seen.some((e) => e.type === "chat-deleted" && e.chatId === chatId),
    ).toBe(true);

    ws.close();
    // Server queue is empty too (no phantom lingers server-side).
    const att = await app.inject({ method: "GET", url: "/api/attention" });
    expect(att.json()).toEqual([]);
  });
});

describe("routes — usage-limit auto-resume", () => {
  const LIMIT = "You've hit your session limit · resets 4:50pm (America/Chicago)";

  /** Drive a chat into the limit state and hand back its id. */
  async function hitLimit(): Promise<string> {
    const projectId = await makeProject();
    const chatId = (
      await app.inject({
        method: "POST",
        url: "/api/chats",
        payload: { projectId, title: "Long job" },
      })
    ).json().id as string;
    const done = new Promise<void>((resolve) => {
      const off = bus.on("chat-status", (e) => {
        if (e.chatId === chatId && e.status === "failed") {
          off();
          resolve();
        }
      });
    });
    const ws = await connect(port);
    ws.send({ type: "send-message", chatId, text: "do the long thing" });
    await done;
    ws.close();
    return chatId;
  }

  it("schedules a resume off the limit result, and cancels it on request", async () => {
    await boot(makeFakeQuery(() => [assistantText(LIMIT), limitResultMsg(LIMIT)]));
    // The plan is persisted just AFTER the turn fails (the scheduler reads
    // and rewrites the chat), so wait for the broadcast that carries it.
    const planned$ = new Promise<void>((resolve) => {
      const off = bus.on("chat-update", (e) => {
        if (e.chat.resume) {
          off();
          resolve();
        }
      });
    });
    const chatId = await hitLimit();
    await planned$;

    // The chat now carries a plan pointing at the next 4:50pm America/Chicago.
    const planned = (await app.inject({ method: "GET", url: `/api/chats/${chatId}` })).json();
    expect(planned.resume).toMatchObject({ reason: LIMIT });
    expect(planned.resume.at).toBeGreaterThan(Date.now());
    expect(planned.resume.cancelledAt).toBeUndefined();

    // Cancelling records it and returns the updated chat…
    const cancel = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/resume/cancel`,
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().resume.cancelledAt).toBeGreaterThan(0);

    // …and a second cancel is a 409, not a silent success.
    const again = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/resume/cancel`,
    });
    expect(again.statusCode).toBe(409);

    const missing = await app.inject({
      method: "POST",
      url: "/api/chats/nope/resume/cancel",
    });
    expect(missing.statusCode).toBe(404);
  });

  it("leaves an ordinary turn error alone — nothing is scheduled to cancel", async () => {
    await boot(
      makeFakeQuery(() => [assistantText("boom"), limitResultMsg("Error: ECONNRESET")]),
    );
    const chatId = await hitLimit();

    const chat = (await app.inject({ method: "GET", url: `/api/chats/${chatId}` })).json();
    expect(chat.resume).toBeUndefined();
    const cancel = await app.inject({
      method: "POST",
      url: `/api/chats/${chatId}/resume/cancel`,
    });
    expect(cancel.statusCode).toBe(409);
  });
});

describe("routes — WebSocket", () => {
  it("connect gets hello; send-message streams assistant + status over the socket", async () => {
    await boot(makeFakeQuery(() => [assistantText("echo"), resultMsg()]));
    const projectId = await makeProject();
    const chatRes = await app.inject({
      method: "POST",
      url: "/api/chats",
      payload: { projectId },
    });
    const chatId = chatRes.json().id as string;

    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");

    const parts = [{ kind: "instructions" as const, label: "Re-answer", text: "hello" }];
    ws.send({ type: "send-message", chatId, parts });

    const user = await ws.waitFor(
      (e) => e.type === "chat-message" && e.chatId === chatId && e.message.kind === "user",
    );
    expect(user.type === "chat-message" && user.message.kind === "user" && user.message.parts).toEqual(
      parts,
    );
    expect(user.type === "chat-message" && user.message.kind === "user" && user.message.text).toBe(
      "**Re-answer**\n\nhello",
    );

    const asst = await ws.waitFor(
      (e) => e.type === "chat-message" && e.chatId === chatId && e.message.kind === "assistant",
    );
    expect(asst.type).toBe("chat-message");
    await ws.waitFor((e) => e.type === "chat-status" && e.chatId === chatId && e.status === "idle");
    ws.close();
  });

  it("echoes a send's clientId on its row and ack, and drops a retry of one already taken", async () => {
    await boot(makeFakeQuery(() => [assistantText("echo"), resultMsg()]));
    const projectId = await makeProject();
    const chatId = (
      await app.inject({ method: "POST", url: "/api/chats", payload: { projectId } })
    ).json().id as string;
    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");
    const seen: WsServerEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    ws.send({ type: "send-message", chatId, text: "hi", clientId: "c-1" });
    const user = await ws.waitFor(
      (e) => e.type === "chat-message" && e.chatId === chatId && e.message.kind === "user",
    );
    expect(user.type === "chat-message" && user.message.kind === "user" && user.message.clientId).toBe("c-1");
    await ws.waitFor((e) => e.type === "send-ack" && e.clientId === "c-1" && !e.error);
    await ws.waitFor((e) => e.type === "chat-status" && e.chatId === chatId && e.status === "idle");

    // The client lost its socket and retried under the same id: acknowledged
    // again so its ghost clears, but the agent does not get the message twice.
    ws.send({ type: "send-message", chatId, text: "hi", clientId: "c-1" });
    await ws.waitFor(
      (e) => e.type === "send-ack" && e.clientId === "c-1" && seen.filter((x) => x.type === "send-ack").length === 2,
    );
    const userRows = seen.filter(
      (e) => e.type === "chat-message" && e.chatId === chatId && e.message.kind === "user",
    );
    expect(userRows).toHaveLength(1);
    ws.close();
  });

  it("settles a refused send's ghost as failed with the reason", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");
    ws.send({ type: "send-message", chatId: "no-such-chat", text: "hi", clientId: "c-2" });
    const ack = await ws.waitFor((e) => e.type === "send-ack" && e.clientId === "c-2");
    expect(ack.type === "send-ack" && ack.error).toBeTruthy();
    ws.close();
  });

  it("set-title renames the chat and broadcasts chat-update", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const projectId = await makeProject();
    const chatId = (
      await app.inject({
        method: "POST",
        url: "/api/chats",
        payload: { projectId, title: "Old title" },
      })
    ).json().id as string;

    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");
    ws.send({ type: "set-title", chatId, title: "Renamed" });

    const upd = await ws.waitFor(
      (e) => e.type === "chat-update" && e.chat.id === chatId && e.chat.title === "Renamed",
    );
    expect(upd.type).toBe("chat-update");

    const persisted = await app.inject({ method: "GET", url: `/api/chats/${chatId}` });
    expect(persisted.json().title).toBe("Renamed");
    ws.close();
  });

  it("detach-worktree unlinks a mis-attributed worktree from the chat (no disk delete)", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const projectId = await makeProject();
    const chatId = (
      await app.inject({
        method: "POST",
        url: "/api/chats",
        payload: { projectId, title: "Task 1" },
      })
    ).json().id as string;

    // Simulate a stale mis-attribution: a sibling task's worktree wrongly recorded
    // on this chat's `worktrees[]`.
    const chat = await store.getChat(chatId);
    await store.saveChat({
      ...chat!,
      worktrees: [`${dir}/wt/feat-mine`, `${dir}/wt/feat-wrong`],
    });

    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");
    ws.send({ type: "detach-worktree", chatId, worktreePath: `${dir}/wt/feat-wrong` });

    const upd = await ws.waitFor(
      (e) =>
        e.type === "chat-update" &&
        e.chat.id === chatId &&
        !e.chat.worktrees.includes(`${dir}/wt/feat-wrong`),
    );
    expect(upd.type).toBe("chat-update");
    if (upd.type === "chat-update") {
      expect(upd.chat.worktrees).toEqual([`${dir}/wt/feat-mine`]);
    }

    // The record is persisted (disk worktree — had there been one — is untouched).
    const persisted = await app.inject({ method: "GET", url: `/api/chats/${chatId}` });
    expect(persisted.json().worktrees).toEqual([`${dir}/wt/feat-mine`]);
    ws.close();
  });

  it("permission request lands in the Attention Queue and answer-permission resolves it", async () => {
    // The fake awaits the broker's canUseTool promise, which only settles once
    // the host answers the permission (via the answer-permission action).
    const query = makeFakeQuery(async (_text, ctl) => {
      if (!ctl.canUseTool) return [assistantText("no-tool"), resultMsg()];
      await ctl.canUseTool("Write", { file_path: "a.txt" }, {});
      return [assistantText("done"), resultMsg()];
    });
    await boot(query);
    const projectId = await makeProject();
    const chatId = (
      await app.inject({ method: "POST", url: "/api/chats", payload: { projectId } })
    ).json().id as string;

    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");
    ws.send({ type: "send-message", chatId, text: "edit the file" });

    const permEvt = await ws.waitFor((e) => e.type === "permission-request");
    const requestId =
      permEvt.type === "permission-request" ? permEvt.request.id : "";
    expect(requestId).toBeTruthy();

    // The global Attention Queue REST snapshot now shows the pending permission.
    const att = await app.inject({ method: "GET", url: "/api/attention" });
    const items = att.json() as Array<{ kind: string; chatId: string }>;
    expect(items.some((i) => i.kind === "permission" && i.chatId === chatId)).toBe(true);

    ws.send({ type: "answer-permission", chatId, requestId, decision: "allow" });
    await ws.waitFor((e) => e.type === "permission-resolved");
    // The canUseTool promise resolved → the fake proceeds to its result → idle.
    await ws.waitFor((e) => e.type === "chat-status" && e.chatId === chatId && e.status === "idle");
    ws.close();
  });

  it("a plugin's approval card is answered over the socket, and only there", async () => {
    // The agent is mid-turn, blocked in a tool call — where a plugin's approval
    // request comes from (an elevated command waiting in a terminal).
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const query = makeFakeQuery(async () => {
      await blocked;
      return [assistantText("done"), resultMsg()];
    });
    await boot(query);
    const projectId = await makeProject();
    const chatId = (
      await app.inject({ method: "POST", url: "/api/chats", payload: { projectId } })
    ).json().id as string;
    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");
    ws.send({ type: "send-message", chatId, text: "install it" });
    await ws.waitFor((e) => e.type === "chat-status" && e.chatId === chatId && e.status === "running");

    const resultP = app.services.broker.requestPluginApproval(
      chatId,
      { pluginId: "remote-host", pluginName: "Remote hosts" },
      { title: "Run a command as root", command: "sudo id -u", machine: "CVX Mac" },
    );
    const permEvt = await ws.waitFor((e) => e.type === "permission-request");
    const requestId = permEvt.type === "permission-request" ? permEvt.request.id : "";
    const att = (await app.inject({ method: "GET", url: "/api/attention" })).json() as Array<{ kind: string; summary: string }>;
    expect(att.some((i) => i.kind === "permission" && i.summary === "Remote hosts: Run a command as root")).toBe(true);

    // The question path names the same id and must not settle it.
    ws.send({ type: "answer-question", chatId, requestId, answer: "Allow" });
    await ws.waitFor((e) => e.type === "error");
    expect(app.services.broker.isPluginApproval(requestId)).toBe(true);

    // Sign-in is off in this app, so this socket IS the owner.
    ws.send({ type: "answer-permission", chatId, requestId, decision: "allow", remember: true });
    expect(await resultP).toMatchObject({ decision: "approved" });
    const settings = (await app.inject({ method: "GET", url: "/api/settings" })).json() as { autoAllowTools?: string[] };
    expect(settings.autoAllowTools ?? []).toEqual([]);
    release();
    await ws.waitFor((e) => e.type === "chat-status" && e.chatId === chatId && e.status === "idle");
    ws.close();
  });
});

describe("routes — WebSocket liveness", () => {
  it("answers a ping with a pong carrying the same nonce", async () => {
    // The client's only way to tell an idle socket from a dead one. The
    // transport ping the server already sends cannot do it: browsers expose no
    // ping/pong event to JavaScript, so nothing observes those.
    await boot(makeFakeQuery(() => [resultMsg()]));
    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");

    ws.send({ type: "ping", nonce: "abc123" });
    const pong = await ws.waitFor((e) => e.type === "pong");
    expect(pong.type === "pong" && pong.nonce).toBe("abc123");
    ws.close();
  });

  it("does not answer a ping with an error the way an unknown action would", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const ws = await connect(port);
    await ws.waitFor((e) => e.type === "hello");

    ws.send({ type: "ping", nonce: "n1" });
    await ws.waitFor((e) => e.type === "pong");
    expect(ws.events.some((e) => e.type === "error")).toBe(false);

    // …whereas something genuinely unknown still is an error, so the heartbeat
    // isn't accidentally swallowing schema failures.
    ws.send({ type: "definitely-not-an-action" });
    const err = await ws.waitFor((e) => e.type === "error");
    expect(err.type === "error" && err.message).toBe("invalid client action");
    ws.close();
  });
});

describe("routes — gh-action", () => {
  it("POST /api/github/action refresh publishes a pr-update", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const projectId = await makeProject();
    const seen: WsServerEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    const res = await app.inject({
      method: "POST",
      url: "/api/github/action",
      payload: { op: "refresh", projectId, prNumber: 5 },
    });
    expect(res.statusCode).toBe(202);
    // Every window hears this, and a PR number alone does not say whose PR it is.
    expect(seen.find((e) => e.type === "pr-update")).toMatchObject({ projectId, pr: { number: 5 } });
  });

  it("GET /api/github/pr/:number names the project in the pr-update it publishes", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const projectId = await makeProject();
    const seen: WsServerEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    const res = await app.inject({ method: "GET", url: `/api/github/pr/5?projectId=${projectId}` });
    expect(res.statusCode).toBe(200);
    expect(seen.find((e) => e.type === "pr-update")).toMatchObject({ projectId, pr: { number: 5 } });
  });

  it("resolves a panel thread with Dispatch's dedicated reviewer identity", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const projectId = await makeProject();
    const project = await store.getProject(projectId);
    await store.saveProject({
      ...project!,
      workflow: {
        profile: "review",
        pr: { reviewAgent: { enabled: true, identity: "dedicated", post: true } },
      },
    });
    await store.saveReviewer({
      login: "dispatch-review",
      token: "github_pat_test",
      addedAt: Date.now(),
    });
    const resolve = vi
      .spyOn(app.services.github, "resolveThread")
      .mockResolvedValue({ dismissedReviews: 1 });

    const res = await app.inject({
      method: "POST",
      url: "/api/github/action",
      payload: { op: "resolve-thread", projectId, threadId: "PRRT_panel" },
    });

    expect(res.statusCode).toBe(202);
    expect(resolve).toHaveBeenCalledWith("PRRT_panel", {
      chatId: undefined,
      projectId,
      reviewAgentLogin: "dispatch-review",
    });
  });

  it("reports when a panel resolve closes the thread but cannot clear the verdict", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const projectId = await makeProject();
    const project = await store.getProject(projectId);
    await store.saveProject({
      ...project!,
      workflow: {
        profile: "review",
        pr: { reviewAgent: { enabled: true, identity: "dedicated", post: true } },
      },
    });
    await store.saveReviewer({
      login: "dispatch-review",
      token: "github_pat_test",
      addedAt: Date.now(),
    });
    vi.spyOn(app.services.github, "resolveThread").mockResolvedValue({
      dismissedReviews: 0,
      dismissalError: "HTTP 403: insufficient permission",
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/github/action",
      payload: { op: "resolve-thread", projectId, threadId: "PRRT_panel" },
    });

    expect(res.statusCode).toBe(502);
    expect(res.json().error).toContain("thread resolved");
    expect(res.json().error).toContain("HTTP 403");
  });
});

describe("routes — CI/CD", () => {
  beforeEach(async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
  });

  it("404s an unknown project before touching the provider", async () => {
    const res = await app.inject({ url: "/api/projects/nope/ci/workflows" });
    expect(res.statusCode).toBe(404);
  });

  it("answers each section on its own — jobs load while artifacts fail", async () => {
    const projectId = await makeProject();
    const jobs = await app.inject({ url: `/api/projects/${projectId}/ci/runs/55/jobs` });
    const artifacts = await app.inject({ url: `/api/projects/${projectId}/ci/runs/55/artifacts` });
    expect(jobs.statusCode).toBe(200);
    expect(jobs.json()[0]).toMatchObject({ id: 9, name: "build", conclusion: "success" });
    expect(artifacts.statusCode).toBe(502);
    expect(artifacts.json().error).toContain("HTTP 500");
  });

  it("maps the provider's not-found to 404, and a project with no remote to 409", async () => {
    const projectId = await makeProject();
    const gone = await app.inject({ url: `/api/projects/${projectId}/ci/runs/404` });
    expect(gone.statusCode).toBe(404);

    vi.spyOn(app.services.github, "repoForProject").mockRejectedValue(new NoGithubRemoteError());
    // A second project, so the first one's cached repo isn't what answers.
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { name: "Local", repoPath: join(dir, "local"), worktreeRoot: "wt" },
    });
    const none = await app.inject({ url: `/api/projects/${res.json().id}/ci` });
    expect(none.statusCode).toBe(409);
    expect(none.json().error).toBe("This project has no GitHub remote");
  });

  it("validates query and body before acting", async () => {
    const projectId = await makeProject();
    const badPage = await app.inject({ url: `/api/projects/${projectId}/ci/runs?page=abc` });
    expect(badPage.statusCode).toBe(400);
    const noRef = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/ci/workflows/4/dispatch`,
      payload: { inputs: { a: "b" } },
    });
    expect(noRef.statusCode).toBe(400);
  });

  it("acts through the service and answers 202", async () => {
    const projectId = await makeProject();
    const cancel = vi.spyOn(app.services.ci, "cancel").mockResolvedValue();
    const rerun = vi.spyOn(app.services.ci, "rerun").mockResolvedValue();
    const c = await app.inject({ method: "POST", url: `/api/projects/${projectId}/ci/runs/55/cancel` });
    const r = await app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/ci/runs/55/rerun`,
      payload: { failedOnly: true },
    });
    expect([c.statusCode, r.statusCode]).toEqual([202, 202]);
    expect(cancel.mock.calls[0][1]).toBe(55);
    expect(rerun.mock.calls[0].slice(1)).toEqual([55, { failedOnly: true }]);
  });
});

describe("routes — first-run setup", () => {
  beforeEach(async () => {
    await boot(makeFakeQuery(() => [assistantText("hi"), resultMsg()]));
  });

  it("reports the wizard as owed until it is completed", async () => {
    // `buildApp` does not run `ensureSetupState` (only the real entrypoint
    // does), so an untouched store is the "never decided" case.
    const before = await app.inject({ method: "GET", url: "/api/setup" });
    expect(before.json()).toEqual({ completed: false });

    const done = await app.inject({ method: "POST", url: "/api/setup/complete" });
    expect(done.json().completed).toBe(true);
    expect(done.json().completedAt).toBeGreaterThan(0);

    const after = await app.inject({ method: "GET", url: "/api/setup" });
    expect(after.json()).toEqual(done.json());
  });

  /**
   * PUT /api/settings is a full REPLACE and no client sends `setup`. Without the
   * hand-preservation in the route, changing your theme would drop the key — and
   * the next load would put a four-step wizard over a working install that
   * already has projects in it.
   */
  it("survives an unrelated settings save", async () => {
    await app.inject({ method: "POST", url: "/api/setup/complete" });

    const saved = await app.inject({
      method: "PUT",
      url: "/api/settings",
      payload: { theme: "light" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().theme).toBe("light");

    const after = await app.inject({ method: "GET", url: "/api/setup" });
    expect(after.json().completed).toBe(true);
  });

  it("is idempotent — completing twice keeps the first timestamp", async () => {
    const first = await app.inject({ method: "POST", url: "/api/setup/complete" });
    const second = await app.inject({ method: "POST", url: "/api/setup/complete" });
    expect(second.json().completedAt).toBe(first.json().completedAt);
  });

  it("logs who connected, why the browser lost the one before, and how this one ended", async () => {
    await boot(makeFakeQuery(() => [resultMsg()]));
    const logs = captureLogs({ level: "info" });
    try {
      const ws = await connect(port);
      await ws.waitFor((e) => e.type === "hello");
      const loss = { type: "connection-lost", cause: "suspended", code: 1006, page: "returned", upMs: 9, quietMs: 8, downMs: 7, attempts: 1 };
      ws.send(loss);
      ws.send(loss); // only the first counts
      ws.send({ type: "ping", nonce: "n" });
      await ws.waitFor((e) => e.type === "pong");
      ws.close();
      const lines = () => logs.records.filter((r) => r.scope === "socket");
      await vi.waitFor(() => expect(lines().map((r) => r.msg)).toEqual(["connected", "previous connection was lost", "disconnected"]));
      const [opened, lost, ended] = lines();
      expect(lost).toMatchObject({ cause: "suspended", page: "returned", downMs: 7, reqId: opened!.reqId });
      expect(ended).toMatchObject({ reqId: opened!.reqId, upMs: expect.any(Number), quietMs: expect.any(Number), code: expect.any(Number) });
    } finally {
      logs.restore();
    }
  });
});
