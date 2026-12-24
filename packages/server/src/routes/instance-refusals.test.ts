/**
 * What the metrics, log, plugin catalog and MCP routes answer when they refuse,
 * and to whom. Recorded, not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";
import { bearer, bootstrap, invite } from "../http/accounts.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";
import { resetLoggingForTest } from "../log.js";

let dir: string;
let app: FastifyInstance;
let store: Store;
/** The same server with sign-in on, for who may ask. */
let gated: FastifyInstance;

async function makeApp(name: string): Promise<{ app: FastifyInstance; store: Store }> {
  const store = new Store(join(dir, name, "data"), join(dir, name, "config"));
  await store.init();
  await seedDefaultProvider(store);
  const app = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, name, "data"), configDir: join(dir, name, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  return { app, store };
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-instance-refusals-"));
  ({ app, store } = await makeApp("open"));
  ({ app: gated } = await makeApp("gated"));
  // `p1` keeps its config in its repo, so a test can break the file by hand.
  // `lost` says it does too, and its repo is gone.
  await mkdir(join(dir, "p1", ".dispatch"), { recursive: true });
  for (const id of ["p1", "lost"]) {
    await store.saveProject({
      id, name: id, repoPath: join(dir, id), worktreeRoot: "wt", subApps: [], createdAt: 1, configLocation: "repo",
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  resetLoggingForTest({});
  await app?.close();
  await gated?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const ask = (asks: Ask[]) => answers(app, asks, { [dir]: "<dir>" });
/** Something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");

describe("metrics", () => {
  it("answers a query it cannot read", async () => {
    expect(await ask([
      ["POST /api/metrics/series", { from: "yesterday" }],
      ["POST /api/metrics/series", { filter: { planet: ["mars"] } }],
      ["POST /api/metrics/series", { filter: { model: "opus" } }],
      ["POST /api/metrics/series", { limit: 51 }],
      ["POST /api/metrics/series", { bucket: "fortnight" }],
      ["POST /api/metrics/series", { from: null }],
      ["POST /api/metrics/series", [1]],
      ["POST /api/metrics/totals"],
      ["POST /api/metrics/totals", { groupBy: "planet" }],
      ["POST /api/metrics/facets", { to: 1.5 }],
      ["POST /api/metrics/recent", { limit: 501 }],
      ["POST /api/metrics/recent", { limit: 0 }],
      ["POST /api/metrics/limits", { period: "1y" }],
      ["POST /api/metrics/limits", { subscriptionIds: "a" }],
      ["POST /api/metrics/tokens", { measure: "weight" }],
      ["POST /api/metrics/spans/series", { groupBy: "category" }],
      ["POST /api/metrics/spans/totals"],
      ["POST /api/metrics/spans/summary", { from: "x" }],
      ["POST /api/metrics/spans/facets", { filter: { planet: [] } }],
      ["POST /api/metrics/spans/recent", { limit: "many" }],
      ["POST /api/metrics/prune"],
      ["POST /api/metrics/prune", { before: null }],
      ["POST /api/metrics/prune", { before: "2020" }],
      "GET /api/metrics/growth",
      "GET /api/metrics/growth?projectId=",
      "GET /api/metrics/growth?projectId=nope",
      "GET /api/metrics/growth?projectId=..%2Fx",
    ])).toMatchInlineSnapshot(`
      "400 POST /api/metrics/series {"from":"yesterday"} | [ { "expected": "number", "code": "invalid_type", "path": [ "from" ], "message": "Invalid input: expected number, received string" } ]
      400 POST /api/metrics/series {"filter":{"planet":["mars"]}} | [ { "code": "unrecognized_keys", "keys": [ "planet" ], "path": [ "filter" ], "message": "Unrecognized key: \\"planet\\"" } ]
      400 POST /api/metrics/series {"filter":{"model":"opus"}} | [ { "expected": "array", "code": "invalid_type", "path": [ "filter", "model" ], "message": "Invalid input: expected array, received string" } ]
      400 POST /api/metrics/series {"limit":51} | [ { "origin": "number", "code": "too_big", "maximum": 50, "inclusive": true, "path": [ "limit" ], "message": "Too big: expected number to be <=50" } ]
      400 POST /api/metrics/series {"bucket":"fortnight"} | [ { "code": "invalid_value", "values": [ "auto", "hour", "day", "week", "month" ], "path": [ "bucket" ], "message": "Invalid option: expected one of \\"auto\\"|\\"…
      400 POST /api/metrics/series {"from":null} | [ { "expected": "number", "code": "invalid_type", "path": [ "from" ], "message": "Invalid input: expected number, received null" } ]
      400 POST /api/metrics/series [1] | [ { "expected": "object", "code": "invalid_type", "path": [], "message": "Invalid input: expected object, received array" } ]
      400 POST /api/metrics/totals | [ { "code": "invalid_value", "values": [ "category", "identifier", "projectId", "chatId", "agent", "subagent", "model", "harness", "detail", "source" ], "path":…
      400 POST /api/metrics/totals {"groupBy":"planet"} | [ { "code": "invalid_value", "values": [ "category", "identifier", "projectId", "chatId", "agent", "subagent", "model", "harness", "detail", "source" ], "path":…
      400 POST /api/metrics/facets {"to":1.5} | [ { "expected": "int", "format": "safeint", "code": "invalid_type", "path": [ "to" ], "message": "Invalid input: expected int, received number" } ]
      400 POST /api/metrics/recent {"limit":501} | [ { "origin": "number", "code": "too_big", "maximum": 500, "inclusive": true, "path": [ "limit" ], "message": "Too big: expected number to be <=500" } ]
      400 POST /api/metrics/recent {"limit":0} | [ { "origin": "number", "code": "too_small", "minimum": 1, "inclusive": true, "path": [ "limit" ], "message": "Too small: expected number to be >=1" } ]
      400 POST /api/metrics/limits {"period":"1y"} | [ { "code": "invalid_value", "values": [ "1h", "3h", "6h", "1d" ], "path": [ "period" ], "message": "Invalid option: expected one of \\"1h\\"|\\"3h\\"|\\"6h\\"|\\"1d\\"…
      400 POST /api/metrics/limits {"subscriptionIds":"a"} | [ { "expected": "array", "code": "invalid_type", "path": [ "subscriptionIds" ], "message": "Invalid input: expected array, received string" } ]
      400 POST /api/metrics/tokens {"measure":"weight"} | [ { "code": "invalid_value", "values": [ "total", "input", "output", "cacheRead", "cacheWrite", "cost" ], "path": [ "measure" ], "message": "Invalid option: exp…
      400 POST /api/metrics/spans/series {"groupBy":"category"} | [ { "code": "invalid_value", "values": [ "state", "class", "identifier", "projectId", "chatId", "runId", "agent", "subagent", "model", "harness", "detail", "sou…
      400 POST /api/metrics/spans/totals | [ { "code": "invalid_value", "values": [ "state", "class", "identifier", "projectId", "chatId", "runId", "agent", "subagent", "model", "harness", "detail", "sou…
      400 POST /api/metrics/spans/summary {"from":"x"} | [ { "expected": "number", "code": "invalid_type", "path": [ "from" ], "message": "Invalid input: expected number, received string" } ]
      400 POST /api/metrics/spans/facets {"filter":{"planet":[]}} | [ { "code": "unrecognized_keys", "keys": [ "planet" ], "path": [ "filter" ], "message": "Unrecognized key: \\"planet\\"" } ]
      400 POST /api/metrics/spans/recent {"limit":"many"} | [ { "expected": "number", "code": "invalid_type", "path": [ "limit" ], "message": "Invalid input: expected number, received string" } ]
      400 POST /api/metrics/prune | [ { "expected": "number", "code": "invalid_type", "path": [ "before" ], "message": "Invalid input: expected number, received undefined" } ]
      400 POST /api/metrics/prune {"before":null} | [ { "expected": "number", "code": "invalid_type", "path": [ "before" ], "message": "Invalid input: expected number, received null" } ]
      400 POST /api/metrics/prune {"before":"2020"} | [ { "expected": "number", "code": "invalid_type", "path": [ "before" ], "message": "Invalid input: expected number, received string" } ]
      400 GET /api/metrics/growth | projectId required
      400 GET /api/metrics/growth?projectId= | projectId required
      404 GET /api/metrics/growth?projectId=nope | project not found
      400 GET /api/metrics/growth?projectId=..%2Fx | invalid project id"
    `);
  });

  it("answers a read that fails", async () => {
    vi.spyOn(app.services.metricsReader, "call").mockRejectedValue(bug());
    expect(await ask([
      ["POST /api/metrics/series", {}],
      ["POST /api/metrics/limits", {}],
      "GET /api/metrics/stats",
    ])).toMatchInlineSnapshot(`
      "500 POST /api/metrics/series {} | Something went wrong inside Dispatch. The server log has the details.
      500 POST /api/metrics/limits {} | Something went wrong inside Dispatch. The server log has the details.
      500 GET /api/metrics/stats | Something went wrong inside Dispatch. The server log has the details."
    `);
  });
});

describe("the server log", () => {
  it("answers a filter or a level it cannot read", async () => {
    expect(await ask([
      "GET /api/logs?level=loud",
      "GET /api/logs?level=WARN",
      "GET /api/logs?since=whenever",
      "GET /api/logs?until=whenever",
      "GET /api/logs?level=loud&since=whenever",
      "GET /api/logs?limit=abc",
      "GET /api/logs?limit=-1",
      "GET /api/logs?limit=5000",
      "GET /api/logs?limit=",
      "GET /api/logs?level=warn&level=error",
      "GET /api/logs?after=garbage",
      ["PUT /api/logs/level"],
      ["PUT /api/logs/level", { spec: 5 }],
      ["PUT /api/logs/level", { spec: "loud" }],
      ["PUT /api/logs/level", { spec: "debug", forMs: 0 }],
      ["PUT /api/logs/level", { spec: "debug", forMs: "1h" }],
      ["PUT /api/logs/level", { spec: "x".repeat(501) }],
      ["PUT /api/logs/level", { spec: null }],
      ["PUT /api/logs/level", [1]],
    ])).toMatchInlineSnapshot(`
      "400 GET /api/logs?level=loud | level must be debug, info, warn or error
      200 GET /api/logs?level=WARN | ok
      400 GET /api/logs?since=whenever | since must be a duration (1h, 30m) or a date
      400 GET /api/logs?until=whenever | until must be a duration (1h, 30m) or a date
      400 GET /api/logs?level=loud&since=whenever | level must be debug, info, warn or error
      200 GET /api/logs?limit=abc | ok
      200 GET /api/logs?limit=-1 | ok
      200 GET /api/logs?limit=5000 | ok
      200 GET /api/logs?limit= | ok
      500 GET /api/logs?level=warn&level=error | Something went wrong inside Dispatch. The server log has the details.
      200 GET /api/logs?after=garbage | ok
      200 PUT /api/logs/level | ok
      400 PUT /api/logs/level {"spec":5} | expected { spec, forMs? }
      400 PUT /api/logs/level {"spec":"loud"} | Invalid level: "loud" is not a level (debug, info, warn, error)
      400 PUT /api/logs/level {"spec":"debug","forMs":0} | expected { spec, forMs? }
      400 PUT /api/logs/level {"spec":"debug","forMs":"1h"} | expected { spec, forMs? }
      400 PUT /api/logs/level {"spec":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx… | expected { spec, forMs? }
      200 PUT /api/logs/level {"spec":null} | ok
      400 PUT /api/logs/level [1] | expected { spec, forMs? }"
    `);
  });
});

describe("plugin catalogs", () => {
  it("answers one it does not have or cannot take", async () => {
    // Only ones refused before they would fetch: nothing here may reach the network.
    const long = "x".repeat(1025);
    const builtin = (await app.services.pluginCatalogs.status()).catalogs.find((c) => c.builtin)!.id;
    expect(await answers(app, [
      ["POST /api/plugin-catalogs"],
      ["POST /api/plugin-catalogs", { url: "" }],
      ["POST /api/plugin-catalogs", { url: 5 }],
      ["POST /api/plugin-catalogs", { url: "not a url" }],
      ["POST /api/plugin-catalogs", { url: "https://github.com/a/b", label: "x".repeat(81) }],
      ["POST /api/plugin-catalogs", { url: `https://github.com/a/${"b".repeat(2048)}` }],
      ["PUT /api/plugin-catalogs/nope/enabled"],
      ["PUT /api/plugin-catalogs/nope/enabled", { enabled: "yes" }],
      ["PUT /api/plugin-catalogs/nope/enabled", { enabled: null }],
      ["PUT /api/plugin-catalogs/nope/enabled", { enabled: true }],
      "DELETE /api/plugin-catalogs/nope",
      `DELETE /api/plugin-catalogs/${builtin}`,
      "GET /api/plugin-catalogs/nope/plugin",
      `GET /api/plugin-catalogs/${builtin}/plugin?subdir=nope`,
      `GET /api/plugin-catalogs/${builtin}/plugin?subdir=a&subdir=b`,
      `GET /api/plugin-catalogs/${builtin}/plugin?subdir=${long}`,
      ["POST /api/plugin-catalogs/nope/refresh"],
    ], { [builtin]: "<builtin>", [long]: "<long>" })).toMatchInlineSnapshot(`
      "400 POST /api/plugin-catalogs | url is required
      400 POST /api/plugin-catalogs {"url":""} | url is required
      400 POST /api/plugin-catalogs {"url":5} | url is required
      400 POST /api/plugin-catalogs {"url":"not a url"} | not a URL: not a url
      400 POST /api/plugin-catalogs {"url":"https://github.com/a/b","label":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"} | url is required
      400 POST /api/plugin-catalogs {"url":"https://github.com/a/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb… | url is required
      400 PUT /api/plugin-catalogs/nope/enabled | enabled must be a boolean
      400 PUT /api/plugin-catalogs/nope/enabled {"enabled":"yes"} | enabled must be a boolean
      400 PUT /api/plugin-catalogs/nope/enabled {"enabled":null} | enabled must be a boolean
      404 PUT /api/plugin-catalogs/nope/enabled {"enabled":true} | no plugin catalog "nope"
      404 DELETE /api/plugin-catalogs/nope | no plugin catalog "nope"
      409 DELETE /api/plugin-catalogs/<builtin> | the built-in catalog cannot be removed — switch it off instead
      404 GET /api/plugin-catalogs/nope/plugin | no plugin catalog "nope"
      404 GET /api/plugin-catalogs/<builtin>/plugin?subdir=nope | "Dispatch plugins" lists no plugin at nope
      400 GET /api/plugin-catalogs/<builtin>/plugin?subdir=a&subdir=b | subdir must be a string
      400 GET /api/plugin-catalogs/<builtin>/plugin?subdir=<long> | subdir must be a string
      404 POST /api/plugin-catalogs/nope/refresh | no plugin catalog "nope""
    `);
  });
});

describe("mcp servers", () => {
  const at = "/api/projects/p1/mcp/chrome-devtools/enabled";

  it("answers a switch it cannot read or will not throw", async () => {
    expect(await ask([
      "GET /api/projects/nope/mcp",
      "GET /api/projects/..%2Fx/mcp",
      ["PUT /api/projects/nope/mcp/x/enabled", { scope: "app", enabled: true }],
      ["PUT /api/projects/nope/mcp/x/enabled", {}],
      [`PUT ${at}`],
      [`PUT ${at}`, { scope: "chat", enabled: true }],
      [`PUT ${at}`, { scope: "harness", enabled: true }],
      [`PUT ${at}`, { scope: "model", enabled: true }],
      [`PUT ${at}`, { scope: "model", harness: "claude", enabled: true }],
      [`PUT ${at}`, { scope: "harness", harness: "", enabled: true }],
      [`PUT ${at}`, { scope: "harness", harness: 5, enabled: true }],
      [`PUT ${at}`, { scope: "app", enabled: "yes" }],
      [`PUT ${at}`, { scope: "app", enabled: null }],
      [`PUT ${at}`, { scope: "app" }],
      ["PUT /api/projects/p1/mcp/dispatch-memory/enabled", { scope: "app", enabled: false }],
      ["PUT /api/projects/p1/mcp/dispatch-memory/enabled", { scope: "app", enabled: "no" }],
      ["PUT /api/projects/p1/mcp/no%20such%20name/enabled", { scope: "project", enabled: false }],
      ["PUT /api/projects/lost/mcp/chrome-devtools/enabled", { scope: "project", enabled: false }],
      ["PUT /api/projects/__global__/mcp/chrome-devtools/enabled", { scope: "project", enabled: false }],
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/mcp | project not found
      404 GET /api/projects/..%2Fx/mcp | project not found
      404 PUT /api/projects/nope/mcp/x/enabled {"scope":"app","enabled":true} | project not found
      404 PUT /api/projects/nope/mcp/x/enabled {} | project not found
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled | scope must be "app", "project", "harness" or "model"
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"chat","enabled":true} | scope must be "app", "project", "harness" or "model"
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"harness","enabled":true} | scope "harness" requires a harness
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"model","enabled":true} | scope "model" requires a harness
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"model","harness":"claude","enabled":true} | scope "model" requires a model
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"harness","harness":"","enabled":true} | scope "harness" requires a harness
      200 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"harness","harness":5,"enabled":true} | ok
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"app","enabled":"yes"} | enabled must be true, false or null
      200 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"app","enabled":null} | ok
      200 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"app"} | ok
      400 PUT /api/projects/p1/mcp/dispatch-memory/enabled {"scope":"app","enabled":false} | "dispatch-memory" cannot be disabled
      400 PUT /api/projects/p1/mcp/dispatch-memory/enabled {"scope":"app","enabled":"no"} | enabled must be true, false or null
      400 PUT /api/projects/p1/mcp/no%20such%20name/enabled {"scope":"project","enabled":false} | Invalid server name "no such name". Use letters, digits, "-" and "_" (must start alphanumeric).
      400 PUT /api/projects/lost/mcp/chrome-devtools/enabled {"scope":"project","enabled":false} | this project has no writable config dir (repoPath: <dir>/lost)
      400 PUT /api/projects/__global__/mcp/chrome-devtools/enabled {"scope":"project","enabled":false} | "__global__" is the global chat and has no project config"
    `);
  });

  it("answers a project.yaml it cannot write, and a fault of its own", async () => {
    const yaml = join(dir, "p1", ".dispatch", "project.yaml");
    const said: string[] = [];
    for (const text of ["mcpEnabled: [a\n", "mcpEnabled: 5\n"]) {
      await writeFile(yaml, text);
      said.push(await ask([[`PUT ${at}`, { scope: "project", enabled: false }]]));
    }
    await rm(yaml);
    await mkdir(yaml);
    said.push(await ask([[`PUT ${at}`, { scope: "project", enabled: false }]]));
    vi.spyOn(store, "saveSettings").mockRejectedValue(bug());
    said.push(await ask([[`PUT ${at}`, { scope: "app", enabled: false }]]));
    expect(said.join("\n")).toMatchInlineSnapshot(`
      "400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"project","enabled":false} | <dir>/p1/.dispatch/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: mcpEnab…
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"project","enabled":false} | <dir>/p1/.dispatch/project.yaml is not a valid project manifest: name: Invalid input: expected string, received undefined mcpEnabled: Invalid input: expected re…
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"project","enabled":false} | EISDIR: illegal operation on a directory, read
      400 PUT /api/projects/p1/mcp/chrome-devtools/enabled {"scope":"app","enabled":false} | Cannot read properties of undefined (reading 'secret')"
    `);
  });
});

describe("who may ask", () => {
  it("keeps the log and the catalogs the owner's, before it reads what was sent", async () => {
    const owner = await bootstrap(gated);
    const member = (await invite(gated, owner, "member-one", "member")).token;
    const viewer = (await invite(gated, owner, "viewer-one", "viewer")).token;
    const integration = (await gated.inject({ method: "POST", url: "/api/auth/tokens", headers: bearer(owner),
      payload: { name: "bot", scopes: ["chats:read"] } })).json() as { token: string };
    const calls = [
      "GET /api/logs?level=loud",
      "GET /api/logs/files",
      "GET /api/logs/level",
      "PUT /api/logs/level",
      "GET /api/plugin-catalogs",
      "POST /api/plugin-catalogs",
      "POST /api/plugin-catalogs/nope/refresh",
      "PUT /api/plugin-catalogs/nope/enabled",
      "DELETE /api/plugin-catalogs/nope",
      "GET /api/plugin-catalogs/nope/plugin",
    ];
    const lines: string[] = [];
    for (const [who, token] of Object.entries({ owner, member, viewer, integration: integration.token, nobody: "" })) {
      const got = await answers(gated, calls.map((line): Ask => [line, undefined, token ? bearer(token) : {}]));
      lines.push(...got.split("\n").map((line) => `${who}: ${line}`));
    }
    // Apart, because the owner's would fetch the built-in catalog.
    const refresh = vi.spyOn(gated.services.pluginCatalogs, "refreshAll").mockResolvedValue({ intervalHours: 6, catalogs: [] });
    for (const [who, token] of Object.entries({ owner, member, viewer })) {
      lines.push(`${who}: ${await answers(gated, [["POST /api/plugin-catalogs/refresh", undefined, bearer(token)]])}`);
    }
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(lines.join("\n")).toMatchInlineSnapshot(`
      "owner: 400 GET /api/logs?level=loud | level must be debug, info, warn or error
      owner: 200 GET /api/logs/files | ok
      owner: 200 GET /api/logs/level | ok
      owner: 200 PUT /api/logs/level | ok
      owner: 200 GET /api/plugin-catalogs | ok
      owner: 400 POST /api/plugin-catalogs | url is required
      owner: 404 POST /api/plugin-catalogs/nope/refresh | no plugin catalog "nope"
      owner: 400 PUT /api/plugin-catalogs/nope/enabled | enabled must be a boolean
      owner: 404 DELETE /api/plugin-catalogs/nope | no plugin catalog "nope"
      owner: 404 GET /api/plugin-catalogs/nope/plugin | no plugin catalog "nope"
      member: 403 GET /api/logs?level=loud | Only the owner can read the server log.
      member: 403 GET /api/logs/files | Only the owner can read the server log.
      member: 403 GET /api/logs/level | Only the owner can read the server log.
      member: 403 PUT /api/logs/level | Only the owner can read the server log.
      member: 403 GET /api/plugin-catalogs | Only the owner can manage plugin catalogs.
      member: 403 POST /api/plugin-catalogs | Only the owner can manage plugin catalogs.
      member: 403 POST /api/plugin-catalogs/nope/refresh | Only the owner can manage plugin catalogs.
      member: 403 PUT /api/plugin-catalogs/nope/enabled | Only the owner can manage plugin catalogs.
      member: 403 DELETE /api/plugin-catalogs/nope | Only the owner can manage plugin catalogs.
      member: 403 GET /api/plugin-catalogs/nope/plugin | Only the owner can manage plugin catalogs.
      viewer: 403 GET /api/logs?level=loud | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 GET /api/logs/files | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 GET /api/logs/level | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 PUT /api/logs/level | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 GET /api/plugin-catalogs | Only the owner can manage plugin catalogs.
      viewer: 403 POST /api/plugin-catalogs | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 POST /api/plugin-catalogs/nope/refresh | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 PUT /api/plugin-catalogs/nope/enabled | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 DELETE /api/plugin-catalogs/nope | Read-only access: your account can view but not change anything. + {"readOnly":true}
      viewer: 403 GET /api/plugin-catalogs/nope/plugin | Only the owner can manage plugin catalogs.
      integration: 403 GET /api/logs?level=loud | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 GET /api/logs/files | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 GET /api/logs/level | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 PUT /api/logs/level | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 GET /api/plugin-catalogs | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 POST /api/plugin-catalogs | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 POST /api/plugin-catalogs/nope/refresh | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 PUT /api/plugin-catalogs/nope/enabled | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 DELETE /api/plugin-catalogs/nope | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      integration: 403 GET /api/plugin-catalogs/nope/plugin | Integration tokens may only call /api/integration/* and /api/mcp/integration/*.
      nobody: 401 GET /api/logs?level=loud | Authentication required.
      nobody: 401 GET /api/logs/files | Authentication required.
      nobody: 401 GET /api/logs/level | Authentication required.
      nobody: 401 PUT /api/logs/level | Authentication required.
      nobody: 401 GET /api/plugin-catalogs | Authentication required.
      nobody: 401 POST /api/plugin-catalogs | Authentication required.
      nobody: 401 POST /api/plugin-catalogs/nope/refresh | Authentication required.
      nobody: 401 PUT /api/plugin-catalogs/nope/enabled | Authentication required.
      nobody: 401 DELETE /api/plugin-catalogs/nope | Authentication required.
      nobody: 401 GET /api/plugin-catalogs/nope/plugin | Authentication required.
      owner: 200 POST /api/plugin-catalogs/refresh | ok
      member: 403 POST /api/plugin-catalogs/refresh | Only the owner can manage plugin catalogs.
      viewer: 403 POST /api/plugin-catalogs/refresh | Read-only access: your account can view but not change anything. + {"readOnly":true}"
    `);
  });
});
