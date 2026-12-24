/**
 * What the memory, house-rules, authored-config, persona and agent-task routes
 * answer when they refuse. Recorded, not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Chat, Project } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { claudeOnlyRegistry, seedDefaultProvider } from "../harness/registry.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";
import { claudeProjectSlug } from "../services/claude-memory.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

const project = (id: string): Project => ({
  id, name: id, repoPath: join(dir, id), worktreeRoot: "wt", subApps: [], createdAt: 1,
});
const chat = (id: string, over: Partial<Chat> = {}): Chat => ({
  id, projectId: "p1", title: id, modeId: "default", effort: "medium", harness: "claude",
  worktrees: [], prs: [], createdAt: 1, ...over,
} as Chat);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-authored-refusals-"));
  // Claude Code's own memory lives under this. Never the real one.
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "claude"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  await store.init();
  await seedDefaultProvider(store);
  app = await buildApp({ store, bus: new EventBus(), serviceOverrides: { harnesses: claudeOnlyRegistry() }, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  await mkdir(join(dir, "p1"));
  await store.saveProject(project("p1"));
  await store.saveChat(chat("c1"));
  await store.saveChat(chat("busy"));
  const memories = join(dir, "claude", "projects", claudeProjectSlug(join(dir, "p1")), "memory");
  await mkdir(memories, { recursive: true });
  await writeFile(join(memories, "MEMORY.md"), "# Index\n");
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const ask = (asks: Ask[]) => answers(app, asks, { [dir]: "<dir>" });

/** The same question with something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");

describe("project memory", () => {
  it("answers one it cannot find or save", async () => {
    expect(await ask([
      "GET /api/projects/nope/memory",
      "GET /api/projects/..%2Fx/memory",
      "GET /api/projects/nope/memory/stats",
      "GET /api/projects/nope/memory/a",
      "GET /api/projects/p1/memory/a",
      "GET /api/projects/..%2Fx/memory/a",
      ["POST /api/projects/nope/memory", { name: "a" }],
      ["POST /api/projects/nope/memory"],
      ["POST /api/projects/p1/memory"],
      ["POST /api/projects/p1/memory", { name: "  " }],
      ["POST /api/projects/p1/memory", { name: "!!!" }],
      ["POST /api/projects/p1/memory", { name: 5 }],
      ["POST /api/projects/p1/memory", { name: "a", type: "opinion" }],
      ["POST /api/projects/p1/memory", { name: "a", description: 5, body: 5 }],
      ["PUT /api/projects/nope/memory/a", { body: "x" }],
      ["PUT /api/projects/p1/memory/a", { type: "opinion" }],
      ["PUT /api/projects/p1/memory/!!!", { body: "x" }],
      "DELETE /api/projects/nope/memory/a",
      "DELETE /api/projects/p1/memory/a",
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/memory | project not found
      404 GET /api/projects/..%2Fx/memory | project not found
      404 GET /api/projects/nope/memory/stats | project not found
      404 GET /api/projects/nope/memory/a | not found
      404 GET /api/projects/p1/memory/a | not found
      500 GET /api/projects/..%2Fx/memory/a | Something went wrong inside Dispatch. The server log has the details.
      404 POST /api/projects/nope/memory {"name":"a"} | project not found
      404 POST /api/projects/nope/memory | project not found
      400 POST /api/projects/p1/memory | name is required
      400 POST /api/projects/p1/memory {"name":"  "} | name is required
      400 POST /api/projects/p1/memory {"name":"!!!"} | memory name must contain a letter or digit
      400 POST /api/projects/p1/memory {"name":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "name" ], "message": "Invalid input: expected string, received number" } ]
      400 POST /api/projects/p1/memory {"name":"a","type":"opinion"} | [ { "code": "invalid_value", "values": [ "user", "feedback", "project", "reference" ], "path": [ "type" ], "message": "Invalid option: expected one of \\"user\\"|…
      400 POST /api/projects/p1/memory {"name":"a","description":5,"body":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "description" ], "message": "Invalid input: expected string, received number" }, { "expected": "stri…
      404 PUT /api/projects/nope/memory/a {"body":"x"} | project not found
      400 PUT /api/projects/p1/memory/a {"type":"opinion"} | [ { "code": "invalid_value", "values": [ "user", "feedback", "project", "reference" ], "path": [ "type" ], "message": "Invalid option: expected one of \\"user\\"|…
      400 PUT /api/projects/p1/memory/!!! {"body":"x"} | memory name must contain a letter or digit
      404 DELETE /api/projects/nope/memory/a | not found
      404 DELETE /api/projects/p1/memory/a | not found"
    `);
  });

  it("does not blame the caller for a bug", async () => {
    vi.spyOn(app.services.memory, "write").mockRejectedValue(bug());
    expect(await ask([
      ["POST /api/projects/p1/memory", { name: "a" }],
      ["PUT /api/projects/p1/memory/a", { body: "x" }],
    ])).toMatchInlineSnapshot(`
      "400 POST /api/projects/p1/memory {"name":"a"} | Cannot read properties of undefined (reading 'secret')
      400 PUT /api/projects/p1/memory/a {"body":"x"} | Cannot read properties of undefined (reading 'secret')"
    `);
  });
});

describe("house rules", () => {
  it("answers a scope, project or text it cannot take", async () => {
    expect(await ask([
      "GET /api/house-rules?projectId=nope",
      "GET /api/house-rules?projectId=..%2Fx",
      ["PUT /api/house-rules/team", { text: "x" }],
      ["PUT /api/house-rules/team"],
      ["PUT /api/house-rules/global"],
      ["PUT /api/house-rules/global", { text: 5 }],
      ["PUT /api/house-rules/project", { text: "x" }],
      ["PUT /api/house-rules/project", { text: "x", projectId: "" }],
      ["PUT /api/house-rules/project", { text: "x", projectId: "nope" }],
      ["PUT /api/house-rules/project", { text: "x", projectId: 5 }],
      ["PUT /api/house-rules/global", { text: "x".repeat(200_000) }],
      ["PUT /api/house-rules/global", { text: "Be kind." }],
    ])).toMatchInlineSnapshot(`
      "404 GET /api/house-rules?projectId=nope | project not found
      404 GET /api/house-rules?projectId=..%2Fx | project not found
      400 PUT /api/house-rules/team {"text":"x"} | scope must be global or project
      400 PUT /api/house-rules/team | scope must be global or project
      400 PUT /api/house-rules/global | [ { "expected": "string", "code": "invalid_type", "path": [ "text" ], "message": "Invalid input: expected string, received undefined" } ]
      400 PUT /api/house-rules/global {"text":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "text" ], "message": "Invalid input: expected string, received number" } ]
      404 PUT /api/house-rules/project {"text":"x"} | project not found
      404 PUT /api/house-rules/project {"text":"x","projectId":""} | project not found
      404 PUT /api/house-rules/project {"text":"x","projectId":"nope"} | project not found
      400 PUT /api/house-rules/project {"text":"x","projectId":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "projectId" ], "message": "Invalid input: expected string, received number" } ]
      400 PUT /api/house-rules/global {"text":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx… | house rules are capped at 1000 characters (got 200000). Raise the cap in Settings → Agent context, or move the overflow into a skill.
      200 PUT /api/house-rules/global {"text":"Be kind."} | ok"
    `);
  });
});

describe("Claude Code's own memory", () => {
  it("answers a file it cannot find, edit or delete", async () => {
    expect(await ask([
      "GET /api/projects/nope/claude-memory",
      "GET /api/projects/..%2Fx/claude-memory",
      ["PUT /api/projects/nope/claude-memory/a.md", { content: "x" }],
      ["PUT /api/projects/p1/claude-memory/a.md"],
      ["PUT /api/projects/p1/claude-memory/a.md", { content: 5 }],
      ["PUT /api/projects/p1/claude-memory/a.md", { content: "x" }],
      ["PUT /api/projects/p1/claude-memory/a.txt", { content: "x" }],
      ["PUT /api/projects/p1/claude-memory/MEMORY.md", { content: "" }],
      "DELETE /api/projects/nope/claude-memory/a.md",
      "DELETE /api/projects/p1/claude-memory/a.md",
      "DELETE /api/projects/p1/claude-memory/a.txt",
      "DELETE /api/projects/p1/claude-memory/MEMORY.md",
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/claude-memory | project not found
      404 GET /api/projects/..%2Fx/claude-memory | project not found
      404 PUT /api/projects/nope/claude-memory/a.md {"content":"x"} | project not found
      400 PUT /api/projects/p1/claude-memory/a.md | [ { "expected": "string", "code": "invalid_type", "path": [ "content" ], "message": "Invalid input: expected string, received undefined" } ]
      400 PUT /api/projects/p1/claude-memory/a.md {"content":5} | [ { "expected": "string", "code": "invalid_type", "path": [ "content" ], "message": "Invalid input: expected string, received number" } ]
      404 PUT /api/projects/p1/claude-memory/a.md {"content":"x"} | no such memory file: a.md
      400 PUT /api/projects/p1/claude-memory/a.txt {"content":"x"} | not a memory file name: a.txt
      200 PUT /api/projects/p1/claude-memory/MEMORY.md {"content":""} | ok
      404 DELETE /api/projects/nope/claude-memory/a.md | project not found
      404 DELETE /api/projects/p1/claude-memory/a.md | no such memory file: a.md
      400 DELETE /api/projects/p1/claude-memory/a.txt | not a memory file name: a.txt
      400 DELETE /api/projects/p1/claude-memory/MEMORY.md | MEMORY.md is the index — edit it rather than delete it"
    `);
  });
});

describe("authored config", () => {
  it("answers a kind, scope, name or text it cannot take", async () => {
    expect(await ask([
      "GET /api/authored/rune",
      "GET /api/authored/rune/global/a",
      "GET /api/authored/skill/team/a",
      "GET /api/authored/skill/project/a",
      "GET /api/authored/skill/global/a",
      "GET /api/authored/persona/shipped/nope",
      ["PUT /api/authored/rune/a", { body: "x" }],
      ["PUT /api/authored/skill/a"],
      ["PUT /api/authored/skill/a", { body: "  " }],
      ["PUT /api/authored/skill/a", { body: 5 }],
      ["PUT /api/authored/skill/a", { body: "x", description: 5 }],
      ["PUT /api/authored/skill/a", { body: "x", description: null }],
      ["PUT /api/authored/skill/Not%20A%20Name", { body: "x" }],
      ["POST /api/authored/rune/a/customize", { from: "shipped" }],
      ["POST /api/authored/persona/product-owner/customize"],
      ["POST /api/authored/persona/product-owner/customize", { from: "global" }],
      ["POST /api/authored/persona/nope/customize", { from: "shipped" }],
      ["POST /api/authored/persona/product-owner/customize", { from: "plugin", plugin: 5 }],
      ["POST /api/authored/persona/product-owner/customize", { from: "shipped" }],
      ["POST /api/authored/persona/product-owner/customize", { from: "shipped" }],
      "DELETE /api/authored/rune/a",
      "DELETE /api/authored/skill/a",
      "DELETE /api/authored/skill/Not%20A%20Name",
    ])).toMatchInlineSnapshot(`
      "400 GET /api/authored/rune | Unknown kind "rune".
      400 GET /api/authored/rune/global/a | Unknown kind or scope.
      400 GET /api/authored/skill/team/a | Unknown kind or scope.
      400 GET /api/authored/skill/project/a | Unknown kind or scope.
      404 GET /api/authored/skill/global/a | No global skill named "a".
      404 GET /api/authored/persona/shipped/nope | No shipped persona named "nope".
      400 PUT /api/authored/rune/a {"body":"x"} | Unknown kind "rune".
      400 PUT /api/authored/skill/a | body must be non-empty text.
      400 PUT /api/authored/skill/a {"body":"  "} | body must be non-empty text.
      400 PUT /api/authored/skill/a {"body":5} | body must be non-empty text.
      400 PUT /api/authored/skill/a {"body":"x","description":5} | description must be text.
      400 PUT /api/authored/skill/a {"body":"x","description":null} | description must be text.
      400 PUT /api/authored/skill/Not%20A%20Name {"body":"x"} | "Not A Name" is not a valid name — use lowercase letters, digits and dashes (starting with a letter or digit), up to 64 characters.
      400 POST /api/authored/rune/a/customize {"from":"shipped"} | Customize needs a kind and from: shipped | plugin.
      400 POST /api/authored/persona/product-owner/customize | Customize needs a kind and from: shipped | plugin.
      400 POST /api/authored/persona/product-owner/customize {"from":"global"} | Customize needs a kind and from: shipped | plugin.
      404 POST /api/authored/persona/nope/customize {"from":"shipped"} | No shipped persona named "nope".
      404 POST /api/authored/persona/product-owner/customize {"from":"plugin","plugin":5} | No plugin persona named "product-owner".
      200 POST /api/authored/persona/product-owner/customize {"from":"shipped"} | ok
      409 POST /api/authored/persona/product-owner/customize {"from":"shipped"} | A global persona named "product-owner" already exists — edit that one instead.
      400 DELETE /api/authored/rune/a | Unknown kind "rune".
      404 DELETE /api/authored/skill/a | Not found.
      400 DELETE /api/authored/skill/Not%20A%20Name | "Not A Name" is not a valid name — use lowercase letters, digits and dashes (starting with a letter or digit), up to 64 characters."
    `);
  });

  it("does not blame the caller for a bug, or for a write that went missing", async () => {
    const { authored } = app.services;
    vi.spyOn(authored, "write").mockRejectedValue(bug());
    vi.spyOn(authored, "customize").mockRejectedValue(bug());
    vi.spyOn(authored, "remove").mockRejectedValue(bug());
    expect(await ask([
      ["PUT /api/authored/skill/a", { body: "x" }],
      ["POST /api/authored/skill/mcp-setup/customize", { from: "shipped" }],
      "DELETE /api/authored/skill/a",
    ])).toMatchInlineSnapshot(`
      "400 PUT /api/authored/skill/a {"body":"x"} | Cannot read properties of undefined (reading 'secret')
      400 POST /api/authored/skill/mcp-setup/customize {"from":"shipped"} | Cannot read properties of undefined (reading 'secret')
      400 DELETE /api/authored/skill/a | Cannot read properties of undefined (reading 'secret')"
    `);

    vi.spyOn(authored, "write").mockResolvedValue("nowhere");
    vi.spyOn(authored, "customize").mockResolvedValue("nowhere");
    expect(await ask([
      ["PUT /api/authored/skill/a", { body: "x" }],
      ["POST /api/authored/skill/mcp-setup/customize", { from: "shipped" }],
    ])).toMatchInlineSnapshot(`
      "500 PUT /api/authored/skill/a {"body":"x"} | Written, but not found on re-read.
      500 POST /api/authored/skill/mcp-setup/customize {"from":"shipped"} | Copied, but not found on re-read."
    `);
  });
});

describe("personas", () => {
  it("answers one a chat cannot take", async () => {
    // What a turn in flight looks like to the check, without a provider to run one.
    await ask([["PUT /api/chats/busy/persona", { personaId: null }]]);
    const live = (app.services.broker as unknown as { sessions: Map<string, { turnOpen: boolean }> }).sessions;
    live.get("busy")!.turnOpen = true;
    expect(await ask([
      "GET /api/projects/nope/personas",
      "GET /api/projects/..%2Fx/personas",
      ["PUT /api/chats/nope/persona", { personaId: null }],
      ["PUT /api/chats/..%2Fx/persona", { personaId: null }],
      ["PUT /api/chats/c1/persona"],
      ["PUT /api/chats/c1/persona", { personaId: 5 }],
      ["PUT /api/chats/c1/persona", { personaId: "Not A Name" }],
      ["PUT /api/chats/c1/persona", { personaId: "nope" }],
      ["PUT /api/chats/busy/persona", { personaId: null }],
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/personas | Project not found
      400 GET /api/projects/..%2Fx/personas | invalid project id
      404 PUT /api/chats/nope/persona {"personaId":null} | Chat not found
      400 PUT /api/chats/..%2Fx/persona {"personaId":null} | invalid chat id
      400 PUT /api/chats/c1/persona | personaId must be a persona name or null (off).
      400 PUT /api/chats/c1/persona {"personaId":5} | personaId must be a persona name or null (off).
      400 PUT /api/chats/c1/persona {"personaId":"Not A Name"} | personaId must be a persona name or null (off).
      400 PUT /api/chats/c1/persona {"personaId":"nope"} | Persona "nope" is unavailable. Choose another persona or turn it off.
      400 PUT /api/chats/busy/persona {"personaId":null} | Wait for the current turn to finish before changing persona."
    `);
    live.get("busy")!.turnOpen = false;
  });

  it("does not blame the caller for a bug", async () => {
    vi.spyOn(app.services.broker, "setPersona").mockRejectedValue(bug());
    expect(await ask([["PUT /api/chats/c1/persona", { personaId: null }]])).toMatchInlineSnapshot(`"400 PUT /api/chats/c1/persona {"personaId":null} | Cannot read properties of undefined (reading 'secret')"`);
  });
});

describe("agent tasks", () => {
  it("answers a task it cannot start", async () => {
    expect(await ask([
      ["POST /api/projects/p1/tasks"],
      ["POST /api/projects/p1/tasks", { taskId: "make:tea" }],
      ["POST /api/projects/p1/tasks", { taskId: "config:skills" }],
      ["POST /api/projects/p1/tasks", { taskId: "config:skills", instructions: "  " }],
      ["POST /api/projects/p1/tasks", { taskId: "git:commit-sweep", effort: "heroic" }],
      ["POST /api/projects/nope/tasks", { taskId: "git:commit-sweep" }],
      ["POST /api/projects/..%2Fx/tasks", { taskId: "git:commit-sweep" }],
      ["POST /api/projects/p1/tasks", { taskId: "git:commit-sweep", harness: "nosuch" }],
    ])).toMatchInlineSnapshot(`
      "400 POST /api/projects/p1/tasks | [ { "code": "invalid_value", "values": [ "project:setup", "config:instructions", "config:agents", "config:modes", "config:skills", "config:personas", "config:mc…
      400 POST /api/projects/p1/tasks {"taskId":"make:tea"} | [ { "code": "invalid_value", "values": [ "project:setup", "config:instructions", "config:agents", "config:modes", "config:skills", "config:personas", "config:mc…
      400 POST /api/projects/p1/tasks {"taskId":"config:skills"} | instructions required for this task
      400 POST /api/projects/p1/tasks {"taskId":"config:skills","instructions":"  "} | instructions required for this task
      400 POST /api/projects/p1/tasks {"taskId":"git:commit-sweep","effort":"heroic"} | [ { "code": "invalid_value", "values": [ "low", "medium", "high", "xhigh", "max" ], "path": [ "effort" ], "message": "Invalid option: expected one of \\"low\\"|\\"…
      404 POST /api/projects/nope/tasks {"taskId":"git:commit-sweep"} | project not found
      404 POST /api/projects/..%2Fx/tasks {"taskId":"git:commit-sweep"} | project not found
      400 POST /api/projects/p1/tasks {"taskId":"git:commit-sweep","harness":"nosuch"} | nosuch is not available — its provider plugin is disabled or not installed."
    `);
  });

  it("does not blame the caller for a bug", async () => {
    vi.spyOn(store, "saveChat").mockRejectedValue(bug());
    expect(await ask([
      ["POST /api/projects/p1/tasks", { taskId: "git:commit-sweep" }],
    ])).toMatchInlineSnapshot(`"400 POST /api/projects/p1/tasks {"taskId":"git:commit-sweep"} | Cannot read properties of undefined (reading 'secret')"`);
  });
});
