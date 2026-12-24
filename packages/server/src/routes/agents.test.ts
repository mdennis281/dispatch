/**
 * The agent routes: what a create fills in, what an edit leaves alone, and what
 * a refusal says. The refusals are recorded, not written: see answers.testkit.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AgentConfig } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { answers } from "../http/answers.testkit.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

const GOOD = { name: "Reviewer", instructions: "Read it.", permissionMode: "default" };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-agents-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  app = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

async function send(method: "POST" | "PUT", url: string, payload: object): Promise<AgentConfig> {
  const res = await app.inject({ method, url, payload });
  expect(res.statusCode, res.body).toBe(method === "POST" ? 201 : 200);
  return res.json() as AgentConfig;
}

describe("creating an agent", () => {
  it("fills in the id, the scope and the time", async () => {
    for (const id of [undefined, ""]) {
      const made = await send("POST", "/api/agents", { ...GOOD, id });
      expect(made).toMatchObject({ ...GOOD, scope: "global" });
      expect(made.id).toMatch(/^[\w-]{21}$/);
      expect(Date.now() - (made.createdAt ?? 0)).toBeLessThan(60_000);
    }
  });

  it("keeps the ones it is given", async () => {
    const given = { ...GOOD, id: "mine", scope: "project", projectId: "p1", createdAt: 5 };
    expect(await send("POST", "/api/agents", given)).toEqual(given);
    expect((await send("POST", "/api/agents", { ...GOOD, createdAt: null })).createdAt).toBeGreaterThan(5);
  });
});

describe("editing an agent", () => {
  it("changes what is named and leaves the rest, the id included", async () => {
    await send("POST", "/api/agents", { ...GOOD, id: "edit", model: "m1", effort: "high" });
    const after = await send("PUT", "/api/agents/edit", { id: "other", name: "Renamed" });
    expect(after).toMatchObject({ ...GOOD, id: "edit", name: "Renamed", model: "m1", effort: "high" });
    expect(await store.getAgent("other")).toBeNull();
  });

  it("clears the effort with a null", async () => {
    await send("POST", "/api/agents", { ...GOOD, id: "pinned", effort: "high" });
    expect((await send("PUT", "/api/agents/pinned", { effort: null })).effort).toBeUndefined();
    expect((await store.getAgent("pinned"))?.effort).toBeUndefined();
  });

  it("makes the agent when there is none by that id", async () => {
    expect(await send("PUT", "/api/agents/fresh", GOOD)).toMatchObject({ ...GOOD, id: "fresh", scope: "global" });
  });
});

it("says what is wrong with a request", async () => {
  await store.saveAgent({ ...GOOD, id: "a", scope: "global" } as AgentConfig);
  expect(await answers(app, [
    ["POST /api/agents"],
    ["POST /api/agents", { ...GOOD, id: 5, permissionMode: "root", allowedTools: "Bash" }],
    ["POST /api/agents", { ...GOOD, model: null }],
    ["POST /api/agents", { ...GOOD, id: "../up" }],
    ["POST /api/agents", { ...GOOD, createdAt: "today" }],
    ["POST /api/agents", [1]],
    "GET /api/agents/nope",
    "GET /api/agents/..%2Fup",
    ["PUT /api/agents/nope", { name: "x" }],
    ["PUT /api/agents/a", { name: 5 }],
    ["PUT /api/agents/a", { name: null }],
    ["PUT /api/agents/a", { effort: "heroic" }],
    ["PUT /api/agents/a", [1]],
    ["PUT /api/agents/..%2Fup", GOOD],
    "DELETE /api/agents/nope",
    "DELETE /api/agents/..%2Fup",
  ])).toMatchInlineSnapshot(`
    "400 POST /api/agents | [ { "expected": "string", "code": "invalid_type", "path": [ "name" ], "message": "Invalid input: expected string, received undefined" }, { "expected": "string",…
    400 POST /api/agents {"name":"Reviewer","instructions":"Read it.","permissionMode":"root","id":5,"allowedTools":"Bash"} | [ { "expected": "string", "code": "invalid_type", "path": [ "id" ], "message": "Invalid input: expected string, received number" }, { "code": "invalid_value", "…
    400 POST /api/agents {"name":"Reviewer","instructions":"Read it.","permissionMode":"default","model":null} | [ { "expected": "string", "code": "invalid_type", "path": [ "model" ], "message": "Invalid input: expected string, received null" } ]
    400 POST /api/agents {"name":"Reviewer","instructions":"Read it.","permissionMode":"default","id":"../up"} | invalid agent id
    400 POST /api/agents {"name":"Reviewer","instructions":"Read it.","permissionMode":"default","createdAt":"today"} | [ { "expected": "number", "code": "invalid_type", "path": [ "createdAt" ], "message": "Invalid input: expected number, received string" } ]
    400 POST /api/agents [1] | [ { "expected": "string", "code": "invalid_type", "path": [ "name" ], "message": "Invalid input: expected string, received undefined" }, { "expected": "string",…
    404 GET /api/agents/nope | not found
    400 GET /api/agents/..%2Fup | invalid agent id
    400 PUT /api/agents/nope {"name":"x"} | [ { "expected": "string", "code": "invalid_type", "path": [ "instructions" ], "message": "Invalid input: expected string, received undefined" }, { "code": "inva…
    400 PUT /api/agents/a {"name":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "name" ], "message": "Invalid input: expected string, received number" } ]
    400 PUT /api/agents/a {"name":null} | [ { "expected": "string", "code": "invalid_type", "path": [ "name" ], "message": "Invalid input: expected string, received null" } ]
    400 PUT /api/agents/a {"effort":"heroic"} | [ { "code": "invalid_value", "values": [ "low", "medium", "high", "xhigh", "max" ], "path": [ "effort" ], "message": "Invalid option: expected one of \\"low\\"|\\"…
    200 PUT /api/agents/a [1] | ok
    400 PUT /api/agents/..%2Fup {"name":"Reviewer","instructions":"Read it.","permissionMode":"default"} | invalid agent id
    204 DELETE /api/agents/nope | ok
    400 DELETE /api/agents/..%2Fup | invalid agent id"
  `);
});

it("answers a fault of its own as a 500 that gives nothing away", async () => {
  vi.spyOn(store, "getAgent").mockRejectedValue(new Error("EBUSY: C:/secret/a.json"));
  vi.spyOn(store, "saveAgent").mockRejectedValue(new Error("EBUSY: C:/secret/a.json"));
  expect(await answers(app, [
    "GET /api/agents/a",
    ["PUT /api/agents/a", { name: "x" }],
    ["POST /api/agents", GOOD],
  ])).toMatchInlineSnapshot(`
    "500 GET /api/agents/a | Something went wrong inside Dispatch. The server log has the details.
    500 PUT /api/agents/a {"name":"x"} | Something went wrong inside Dispatch. The server log has the details.
    500 POST /api/agents {"name":"Reviewer","instructions":"Read it.","permissionMode":"default"} | Something went wrong inside Dispatch. The server log has the details."
  `);
  vi.restoreAllMocks();
});
