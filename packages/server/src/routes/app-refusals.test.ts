/**
 * What the app-level routes answer when they refuse: attention, home, commands,
 * usage, the browser preview, updates, stop and restart, the reviewer account,
 * traces and plugin clients. Recorded, not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Chat } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { claudeOnlyRegistry, seedDefaultProvider } from "../harness/registry.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-app-refusals-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  await store.init();
  await seedDefaultProvider(store);
  app = await buildApp({ store, bus: new EventBus(), serviceOverrides: { harnesses: claudeOnlyRegistry() }, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  await mkdir(join(dir, "p1"));
  await store.saveProject({ id: "p1", name: "p1", repoPath: join(dir, "p1"), worktreeRoot: "wt", subApps: [], createdAt: 1 });
  await store.saveChat({
    id: "c1", projectId: "p1", title: "c1", modeId: "default", effort: "medium", harness: "claude",
    worktrees: [], prs: [], createdAt: 1,
  } as Chat);
});

afterEach(() => {
  vi.restoreAllMocks();
  app.requestRestart = undefined;
  app.shuttingDown = undefined;
});

afterAll(async () => {
  await app?.close();
  await removeTemp(dir);
});

const ask = (asks: Ask[]) => answers(app, asks, { [dir]: "<dir>" });

/** The same question with something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");

describe("reading the app", () => {
  it("answers a filter, chat or window it cannot take", async () => {
    vi.spyOn(app.services.home, "overview").mockResolvedValue({} as never);
    vi.spyOn(app.services.resources, "snapshot").mockResolvedValue({} as never);
    expect(await ask([
      "GET /api/attention?chatId=nope",
      "DELETE /api/attention?chatId=",
      "DELETE /api/attention?kinds=",
      "DELETE /api/attention?kinds=,,",
      "DELETE /api/attention?kinds=mystery",
      "GET /api/home?window=year",
      "GET /api/home?window=",
      "GET /api/home?force=maybe",
      "GET /api/resources?fresh=maybe",
      "GET /api/chats/nope/commands",
      "GET /api/chats/..%2Fx/commands",
      "GET /api/chats/nope/browser",
      "GET /api/chats/..%2Fx/browser",
      "GET /plugins/nope/index.js",
    ])).toMatchInlineSnapshot(`
      "200 GET /api/attention?chatId=nope | ok
      400 DELETE /api/attention?chatId= | chatId required
      400 DELETE /api/attention?kinds= | kinds must name at least one attention kind, got ""
      400 DELETE /api/attention?kinds=,, | kinds must name at least one attention kind, got ",,"
      400 DELETE /api/attention?kinds=mystery | kinds must name at least one attention kind, got "mystery"
      400 GET /api/home?window=year | window must be 24h, 7d or 30d
      400 GET /api/home?window= | window must be 24h, 7d or 30d
      400 GET /api/home?force=maybe | force must be true or false
      400 GET /api/resources?fresh=maybe | fresh must be true or false
      404 GET /api/chats/nope/commands | chat not found
      400 GET /api/chats/..%2Fx/commands | invalid chat id
      404 GET /api/chats/nope/browser | chat not found
      400 GET /api/chats/..%2Fx/browser | invalid chat id
      404 GET /plugins/nope/index.js | no plugin "nope" serves a client"
    `);
  });
});

describe("resource history", () => {
  it("answers a window or grouping it cannot take, and a stop that names nothing", async () => {
    vi.spyOn(app.services.chatProcesses, "stopProcesses").mockResolvedValue({} as never);
    expect(await ask([
      "GET /api/resources/history",
      "GET /api/resources/history?from=1&to=2&groupBy=pid",
      "GET /api/resources/history?from=5&to=5&groupBy=chat",
      "GET /api/resources/history?from=1&to=2&groupBy=chat&buckets=9999",
      ["POST /api/resources/processes/stop"],
      ["POST /api/resources/processes/stop", { ids: [] }],
      ["POST /api/resources/processes/stop", { ids: [5] }],
    ])).toMatchInlineSnapshot(`
      "400 GET /api/resources/history | from, to and groupBy required
      400 GET /api/resources/history?from=1&to=2&groupBy=pid | groupBy must be one of project, chat, role, process
      400 GET /api/resources/history?from=5&to=5&groupBy=chat | to must be after from
      400 GET /api/resources/history?from=1&to=2&groupBy=chat&buckets=9999 | buckets must be at most 500
      400 POST /api/resources/processes/stop | ids required
      400 POST /api/resources/processes/stop {"ids":[]} | ids required
      400 POST /api/resources/processes/stop {"ids":[5]} | ids[0] must be text"
    `);
  });

  it("reads one chat or several, however they are listed", async () => {
    const report = vi.spyOn(app.services.resourceHistory, "report");
    for (const ids of ["chatIds=a&chatIds=b", "chatIds=a,b"]) {
      const res = await app.inject(`/api/resources/history?from=60000&to=7260000&groupBy=chat&buckets=2&${ids}`);
      expect(res.json()).toMatchObject({ from: 0, to: 7_260_000, groups: [], recordedSince: null });
      expect(report.mock.lastCall![0]).toMatchObject({ chatIds: ["a", "b"], groupBy: "chat", buckets: 2 });
    }
  });
});

describe("usage", () => {
  it("answers an account it cannot read or reset", async () => {
    vi.spyOn(app.services.harnesses, "find").mockReturnValue({
      spendReset: () => Promise.reject(new Error("the provider said no")),
    } as never);
    await store.saveSettings({ ...(await store.getSettings()), subscriptions: [
      { id: "second", name: "Second", provider: "claude", configDir: join(dir, "second") },
    ] });
    const refused = await ask([
      "GET /api/usage/subscriptions?refresh=maybe",
      "POST /api/usage/reset",
      "POST /api/usage/reset?subscription=nope",
      "POST /api/usage/reset?subscription=second",
    ]);
    // A plugin need not declare it async, so it can fail with no promise to reject.
    vi.spyOn(app.services.harnesses, "find").mockReturnValue({
      spendReset: () => { throw new Error("the provider threw at once"); },
    } as never);
    const threw = await ask(["POST /api/usage/reset?subscription=second"]);
    vi.spyOn(app.services.harnesses, "find").mockReturnValue({} as never);
    expect([refused, threw, await ask(["POST /api/usage/reset?subscription=second"])].join("\n")).toMatchInlineSnapshot(`
      "400 GET /api/usage/subscriptions?refresh=maybe | refresh must be true or false
      400 POST /api/usage/reset | subscription required
      404 POST /api/usage/reset?subscription=nope | unknown account
      502 POST /api/usage/reset?subscription=second | the provider said no
      502 POST /api/usage/reset?subscription=second | the provider threw at once
      409 POST /api/usage/reset?subscription=second | this provider's resets can only be spent from its own client"
    `);
  });
});

describe("updates, stop and restart", () => {
  it("answers one that cannot happen", async () => {
    const { release } = app.services;
    vi.spyOn(release, "setChannel").mockResolvedValue({} as never);
    const status = (over: object) =>
      vi.spyOn(release, "check").mockResolvedValue({ ...release.status(), channel: "stable", supported: true, ...over } as never);
    const said: string[] = [];
    status({ supported: false });
    said.push(await ask([
      ["PUT /api/update/channel"],
      ["PUT /api/update/channel", { channel: "nightly" }],
      ["PUT /api/update/channel", "stable"],
      "POST /api/update/install",
    ]));
    status({ available: false });
    said.push(await ask([
      "POST /api/update/install",
      ["POST /api/update/install", { tag: "v1" }],
      ["POST /api/update/install", { tag: 5 }],
      ["POST /api/update/install", { tag: null }],
    ]));
    vi.spyOn(release, "status").mockReturnValue({ installing: true } as never);
    status({ available: true, latest: { version: "2", tag: "v2" } });
    said.push(await ask(["POST /api/update/install", "POST /api/shutdown", "POST /api/restart"]));
    app.requestRestart = async () => {};
    app.shuttingDown = () => true;
    said.push(await ask([["POST /api/restart", { resumeAgents: "no" }], "POST /api/restart"]));
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "400 PUT /api/update/channel | channel required
      400 PUT /api/update/channel {"channel":"nightly"} | channel must be stable or unstable
      415 PUT /api/update/channel "stable" | Unsupported Media Type
      409 POST /api/update/install | this Dispatch was not installed from a release, so it cannot update itself — rebuild it from source instead
      409 POST /api/update/install | there is no newer release to install
      409 POST /api/update/install {"tag":"v1"} | only the head of the stable channel can be installed
      409 POST /api/update/install {"tag":5} | only the head of the stable channel can be installed
      409 POST /api/update/install {"tag":null} | only the head of the stable channel can be installed
      409 POST /api/update/install | an update is already running
      503 POST /api/shutdown | this server was not started with shutdown wiring — stop it from the terminal (pnpm app:stop, or Ctrl-C)
      503 POST /api/restart | this server wasn't started by the Dispatch launcher, so nothing would start it again. Under pnpm dev, restart the dev process yourself
      400 POST /api/restart {"resumeAgents":"no"} | resumeAgents must be true or false
      409 POST /api/restart | Dispatch is already shutting down"
    `);
  });
});

describe("the reviewer account", () => {
  it("answers a token it cannot take", async () => {
    vi.spyOn(app.services.github, "whoami").mockResolvedValue({ error: "Bad credentials" } as never);
    const refused = await ask([
      ["PUT /api/reviewer"],
      ["PUT /api/reviewer", { token: "" }],
      ["PUT /api/reviewer", { token: 5 }],
      ["PUT /api/reviewer", { token: "x", projectId: 5 }],
      ["PUT /api/reviewer", { token: "x" }],
      ["POST /api/reviewer/verify", { token: 5 }],
    ]);
    vi.spyOn(app.services.github, "whoami").mockRejectedValue(bug());
    expect([refused, await ask([["PUT /api/reviewer", { token: "x" }]])].join("\n")).toMatchInlineSnapshot(`
      "400 PUT /api/reviewer | token required
      400 PUT /api/reviewer {"token":""} | token required
      400 PUT /api/reviewer {"token":5} | token must be text
      400 PUT /api/reviewer {"token":"x","projectId":5} | projectId must be text
      400 PUT /api/reviewer {"token":"x"} | GitHub rejected this token: Bad credentials. A classic token needs the \`repo\` scope; a fine-grained one must not be expired and must list this repository under … + {"verify":{"ok":false,"checks":[{"id":"token","state":"fail","detail":"GitHub rejected this token: Bad credentials. A classic token needs the \`repo\` scope; a fine-grained one must not be expired and must list this repository under its resource access — which it can only do for repositories the reviewer account itself owns."}]}}
      400 POST /api/reviewer/verify {"token":5} | token must be text
      500 PUT /api/reviewer {"token":"x"} | Something went wrong inside Dispatch. The server log has the details."
    `);
  });
});

describe("traces", () => {
  it("answers one it cannot take or find", async () => {
    expect(await ask([
      ["POST /api/debug/trace"],
      ["POST /api/debug/trace", { entries: "none" }],
      ["POST /api/debug/trace", [1]],
      "GET /api/debug/trace/state.db",
      "GET /api/debug/trace/2026-01-01T00-00-00-000Z.json",
    ])).toMatchInlineSnapshot(`
      "400 POST /api/debug/trace | entries required
      400 POST /api/debug/trace {"entries":"none"} | entries must be a list
      400 POST /api/debug/trace [1] | the request body must be an object
      400 GET /api/debug/trace/state.db | not a trace name
      404 GET /api/debug/trace/2026-01-01T00-00-00-000Z.json | no such trace"
    `);
  });
});
