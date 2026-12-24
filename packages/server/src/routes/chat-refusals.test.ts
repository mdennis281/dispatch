/**
 * What the chat, schedule, pause and runner routes answer when they refuse.
 * Recorded, not written: see http/answers.testkit.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Chat } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { claudeOnlyRegistry, seedDefaultProvider } from "../harness/registry.testkit.js";
import { answers, type Ask } from "../http/answers.testkit.js";

let dir: string;
let app: FastifyInstance;
let store: Store;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-chat-refusals-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  await store.init();
  await seedDefaultProvider(store);
  app = await buildApp({ store, bus: new EventBus(), serviceOverrides: { harnesses: claudeOnlyRegistry() }, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  await mkdir(join(dir, "p1"));
  await store.saveProject({
    id: "p1", name: "p1", repoPath: join(dir, "p1"), worktreeRoot: "wt", createdAt: 1,
    subApps: [{ id: "web", name: "Web", path: "." }],
  });
  await store.saveProject({ id: "adrift", name: "adrift", repoPath: "", worktreeRoot: "wt", subApps: [], createdAt: 1 });
  await store.saveChat({
    id: "c1", projectId: "p1", title: "c1", modeId: "default", effort: "medium", harness: "claude",
    worktrees: [], prs: [], createdAt: 1,
  } as Chat);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const ask = (asks: Ask[]) => answers(app, asks, { [dir]: "<dir>" });

/** The same question with something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");

describe("chats", () => {
  it("answers one it cannot start", async () => {
    expect(await ask([
      ["POST /api/chats"],
      ["POST /api/chats", { projectId: 5 }],
      ["POST /api/chats", { projectId: "" }],
      ["POST /api/chats", { projectId: "nope" }],
      ["POST /api/chats", { projectId: "../x" }],
      ["POST /api/chats", { projectId: "p1", personaId: "Not A Name" }],
      ["POST /api/chats", { projectId: "p1", personaId: null }],
      ["POST /api/chats", { projectId: "p1", personaId: "nope" }],
      ["POST /api/chats", { projectId: "p1", effort: "heroic" }],
      ["POST /api/chats", { projectId: "p1", harness: "nosuch" }],
      ["POST /api/chats", { projectId: "p1", harness: 5 }],
      ["POST /api/chats", { projectId: "p1", title: 5 }],
    ])).toMatchInlineSnapshot(`
      "400 POST /api/chats | projectId required
      400 POST /api/chats {"projectId":5} | projectId must be text
      400 POST /api/chats {"projectId":""} | projectId required
      404 POST /api/chats {"projectId":"nope"} | project "nope" not found
      400 POST /api/chats {"projectId":"../x"} | invalid project id
      400 POST /api/chats {"projectId":"p1","personaId":"Not A Name"} | personaId must be a persona name; omit it for off
      201 POST /api/chats {"projectId":"p1","personaId":null} | ok
      400 POST /api/chats {"projectId":"p1","personaId":"nope"} | Persona "nope" is unavailable. Choose another persona or turn it off.
      400 POST /api/chats {"projectId":"p1","effort":"heroic"} | effort must be low, medium, high, xhigh or max
      409 POST /api/chats {"projectId":"p1","harness":"nosuch"} | nosuch is not available — its provider plugin is disabled or not installed. + {"code":"provider-unavailable","provider":"nosuch","reason":"unregistered"}
      400 POST /api/chats {"projectId":"p1","harness":5} | harness must be text
      400 POST /api/chats {"projectId":"p1","title":5} | title must be text"
    `);
  });

  it("answers one it cannot find, change or read", async () => {
    expect(await ask([
      "GET /api/chats?all=maybe",
      "GET /api/chats/search",
      "GET /api/chats/search?q=%20",
      "GET /api/chats/nope",
      "GET /api/chats/..%2Fx",
      ["PUT /api/chats/nope", { title: "x" }],
      ["PUT /api/chats/c1", { title: 5 }],
      ["PUT /api/chats/c1", { title: null }],
      ["PUT /api/chats/c1", { effort: "heroic" }],
      ["PUT /api/chats/c1", { personaId: "product-owner" }],
      ["PUT /api/chats/c1", { ext: "voice" }],
      ["PUT /api/chats/c1", { ext: [1] }],
      ["PUT /api/chats/nope", { ext: { voice: 1 } }],
      ["PUT /api/chats/c1", { effort: null, ext: null }],
      "DELETE /api/chats/nope",
      "GET /api/chats/c1/messages?limit=ten",
      "GET /api/chats/c1/messages?limit=-1",
      "GET /api/chats/c1/messages?limit=2.5",
      "GET /api/chats/c1/messages?full=maybe",
      "GET /api/chats/nope/messages",
      "GET /api/chats/..%2Fx/messages",
      "GET /api/chats/c1/messages/full",
      "GET /api/chats/c1/messages/full?ids=,,",
      `GET /api/chats/c1/messages/full?ids=${Array.from({ length: 51 }, (_, i) => i).join(",")}`,
      "GET /api/chats/nope/sent-context",
      "GET /api/chats/nope/checkpoints",
      "POST /api/chats/nope/resume/cancel",
      "POST /api/chats/c1/resume/cancel",
      "GET /api/chats/nope/exemptions",
      "DELETE /api/chats/c1/exemptions/nope",
      "GET /api/chats/nope/context-usage",
      ["POST /api/chats/processes/kill"],
      ["POST /api/chats/processes/kill", { chatIds: "c1" }],
      ["POST /api/chats/processes/kill", { chatIds: [5, ""] }],
    ])).toMatchInlineSnapshot(`
      "400 GET /api/chats?all=maybe | all must be true or false
      400 GET /api/chats/search | q required
      400 GET /api/chats/search?q=%20 | q required
      404 GET /api/chats/nope | chat not found
      400 GET /api/chats/..%2Fx | invalid chat id
      404 PUT /api/chats/nope {"title":"x"} | chat not found
      400 PUT /api/chats/c1 {"title":5} | title must be text
      400 PUT /api/chats/c1 {"title":null} | title required
      400 PUT /api/chats/c1 {"effort":"heroic"} | effort must be low, medium, high, xhigh or max
      400 PUT /api/chats/c1 {"personaId":"product-owner"} | Use the chat persona endpoint to change persona.
      400 PUT /api/chats/c1 {"ext":"voice"} | ext must be an object keyed by plugin id
      400 PUT /api/chats/c1 {"ext":[1]} | ext must be an object keyed by plugin id
      404 PUT /api/chats/nope {"ext":{"voice":1}} | chat not found
      200 PUT /api/chats/c1 {"effort":null,"ext":null} | ok
      204 DELETE /api/chats/nope | ok
      400 GET /api/chats/c1/messages?limit=ten | limit must be a number
      400 GET /api/chats/c1/messages?limit=-1 | limit must be at least 0
      400 GET /api/chats/c1/messages?limit=2.5 | limit must be a whole number
      400 GET /api/chats/c1/messages?full=maybe | full must be true or false
      200 GET /api/chats/nope/messages | ok
      400 GET /api/chats/..%2Fx/messages | invalid chat id
      400 GET /api/chats/c1/messages/full | ids required
      400 GET /api/chats/c1/messages/full?ids=,, | ids required
      400 GET /api/chats/c1/messages/full?ids=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50 | ids must name at most 50 messages
      200 GET /api/chats/nope/sent-context | ok
      200 GET /api/chats/nope/checkpoints | ok
      404 POST /api/chats/nope/resume/cancel | chat not found
      409 POST /api/chats/c1/resume/cancel | no pending auto-resume
      200 GET /api/chats/nope/exemptions | ok
      404 DELETE /api/chats/c1/exemptions/nope | no such exemption
      200 GET /api/chats/nope/context-usage | ok
      400 POST /api/chats/processes/kill | chatIds required
      400 POST /api/chats/processes/kill {"chatIds":"c1"} | chatIds must be a list
      400 POST /api/chats/processes/kill {"chatIds":[5,""]} | chatIds[1] required; chatIds[0] must be text"
    `);
  });

  it("does not blame the caller for a bug", async () => {
    vi.spyOn(store, "saveChat").mockRejectedValue(bug());
    expect(await ask([
      ["POST /api/chats", { projectId: "p1" }],
      ["PUT /api/chats/c1", { title: "x" }],
    ])).toMatchInlineSnapshot(`
      "500 POST /api/chats {"projectId":"p1"} | Something went wrong inside Dispatch. The server log has the details.
      500 PUT /api/chats/c1 {"title":"x"} | Something went wrong inside Dispatch. The server log has the details."
    `);
  });
});

describe("schedules", () => {
  const nightly = { name: "Nightly", cron: "0 3 * * *", prompt: "Look around." };

  it("answers one it cannot save, delete or run", async () => {
    expect(await ask([
      "GET /api/projects/nope/schedules",
      "GET /api/projects/..%2Fx/schedules",
      ["PUT /api/projects/p1/schedules/Not%20An%20Id", nightly],
      ["PUT /api/projects/p1/schedules/nightly"],
      ["PUT /api/projects/p1/schedules/nightly", { ...nightly, cron: 5 }],
      ["PUT /api/projects/p1/schedules/nightly", { ...nightly, cron: "whenever" }],
      ["PUT /api/projects/p1/schedules/nightly", { ...nightly, timezone: "Mars/Olympus" }],
      ["PUT /api/projects/p1/schedules/nightly", { ...nightly, prompt: "" }],
      ["PUT /api/projects/nope/schedules/nightly", nightly],
      ["PUT /api/projects/..%2Fx/schedules/nightly", nightly],
      ["PUT /api/projects/adrift/schedules/nightly", nightly],
      "DELETE /api/projects/p1/schedules/Not%20An%20Id",
      "DELETE /api/projects/p1/schedules/nightly",
      "DELETE /api/projects/nope/schedules/nightly",
      "POST /api/projects/p1/schedules/nightly/run",
      "POST /api/projects/nope/schedules/nightly/run",
    ])).toMatchInlineSnapshot(`
      "404 GET /api/projects/nope/schedules | project not found
      400 GET /api/projects/..%2Fx/schedules | invalid project id
      400 PUT /api/projects/p1/schedules/Not%20An%20Id {"name":"Nightly","cron":"0 3 * * *","prompt":"Look around."} | Schedule id must be lowercase letters, digits and dashes.
      400 PUT /api/projects/p1/schedules/nightly | name, cron and prompt required
      400 PUT /api/projects/p1/schedules/nightly {"name":"Nightly","cron":5,"prompt":"Look around."} | cron must be text
      400 PUT /api/projects/p1/schedules/nightly {"name":"Nightly","cron":"whenever","prompt":"Look around."} | cron "whenever": expected 5 fields (minute hour day month weekday), got 1
      400 PUT /api/projects/p1/schedules/nightly {"name":"Nightly","cron":"0 3 * * *","prompt":"Look around.","timezone":"Mars/Olympus"} | cron "0 3 * * *": CronDate: Failed to convert date to timezone 'Mars/Olympus'. This may happen with invalid timezone names or dates. Original error: toTZ: Inval…
      400 PUT /api/projects/p1/schedules/nightly {"name":"Nightly","cron":"0 3 * * *","prompt":""} | prompt required
      404 PUT /api/projects/nope/schedules/nightly {"name":"Nightly","cron":"0 3 * * *","prompt":"Look around."} | project not found
      400 PUT /api/projects/..%2Fx/schedules/nightly {"name":"Nightly","cron":"0 3 * * *","prompt":"Look around."} | invalid project id
      200 PUT /api/projects/adrift/schedules/nightly {"name":"Nightly","cron":"0 3 * * *","prompt":"Look around."} | ok
      400 DELETE /api/projects/p1/schedules/Not%20An%20Id | Schedule id must be lowercase letters, digits and dashes.
      404 DELETE /api/projects/p1/schedules/nightly | schedule not found
      404 DELETE /api/projects/nope/schedules/nightly | project not found
      404 POST /api/projects/p1/schedules/nightly/run | no schedule "nightly" in this project
      404 POST /api/projects/nope/schedules/nightly/run | project not found"
    `);
  });

  it("answers a run that could not start", async () => {
    const runner = app.services.scheduleRunner;
    vi.spyOn(runner, "runNow").mockRejectedValue(bug());
    expect(await ask(["POST /api/projects/p1/schedules/nightly/run"])).toMatchInlineSnapshot(`"500 POST /api/projects/p1/schedules/nightly/run | Something went wrong inside Dispatch. The server log has the details."`);
  });

  it("answers a manifest that is broken, or a file it cannot write", async () => {
    const config = join(dir, "config", "projects", "p1");
    await mkdir(join(config, "schedules", "held.md"), { recursive: true });
    await writeFile(join(config, "project.yaml"), "name: P1\n");
    const held = await ask([
      ["PUT /api/projects/p1/schedules/held", nightly],
      "DELETE /api/projects/p1/schedules/held",
    ]);
    await writeFile(join(config, "project.yaml"), "name: [unclosed\n");
    expect([held, await ask([["PUT /api/projects/p1/schedules/nightly", nightly]])].join("\n")).toMatchInlineSnapshot(`
      "400 PUT /api/projects/p1/schedules/held {"name":"Nightly","cron":"0 3 * * *","prompt":"Look around."} | held.md is a folder
      400 DELETE /api/projects/p1/schedules/held | held.md is a folder
      400 PUT /api/projects/p1/schedules/nightly {"name":"Nightly","cron":"0 3 * * *","prompt":"Look around."} | <dir>/config/projects/p1/project.yaml is not valid YAML: Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 1: n…"
    `);
    await rm(join(config, "project.yaml"));
  });
});

describe("pause", () => {
  it("answers what cannot be paused or run", async () => {
    expect(await ask([
      "POST /api/pause/kill",
      "POST /api/pause/chats/nope",
      "POST /api/pause/chats/..%2Fx",
      "POST /api/pause/chats/nope/resume",
      "POST /api/pause/projects/nope",
      "POST /api/pause/projects/..%2Fx",
      "POST /api/pause/projects/nope/resume",
      "POST /api/scheduler/run/c1",
    ])).toMatchInlineSnapshot(`
      "409 POST /api/pause/kill | Pause all chats before killing their processes.
      404 POST /api/pause/chats/nope | chat not found
      400 POST /api/pause/chats/..%2Fx | invalid chat id
      200 POST /api/pause/chats/nope/resume | ok
      404 POST /api/pause/projects/nope | project not found
      400 POST /api/pause/projects/..%2Fx | invalid project id
      200 POST /api/pause/projects/nope/resume | ok
      409 POST /api/scheduler/run/c1 | That chat is not waiting in the queue — or everything is paused."
    `);
  });

  it("does not call a bug an unpaused app", async () => {
    vi.spyOn(app.services.pause, "killProcesses").mockRejectedValue(bug());
    expect(await ask(["POST /api/pause/kill"])).toMatchInlineSnapshot(`"500 POST /api/pause/kill | Something went wrong inside Dispatch. The server log has the details."`);
  });
});

describe("runners", () => {
  it("answers one it cannot start", async () => {
    // Nothing may really be killed here: `processes.killPids` takes any pid it is given.
    vi.spyOn(app.services.processes, "killPids").mockResolvedValue([]);
    expect(await ask([
      ["POST /api/runners"],
      ["POST /api/runners", { subAppId: "web" }],
      ["POST /api/runners", { subAppId: 5, worktreePath: dir }],
      ["POST /api/runners", { subAppId: "web", worktreePath: dir }],
      ["POST /api/runners", { subAppId: "web", worktreePath: dir, chatId: "nope" }],
      ["POST /api/runners", { subAppId: "web", worktreePath: dir, projectId: "nope" }],
      ["POST /api/runners", { subAppId: "web", worktreePath: dir, projectId: "../x" }],
      ["POST /api/runners", { subAppId: "nope", worktreePath: dir, projectId: "p1" }],
      ["POST /api/runners", { subAppId: "web", worktreePath: dir, projectId: "p1" }],
      ["POST /api/runners", { subAppId: "web", worktreePath: 5, projectId: "p1" }],
      ["POST /api/runners", { subAppId: "web", branch: "no-such-branch", projectId: "p1" }],
      "DELETE /api/runners/nope",
      "GET /api/runners/nope/logs",
      "GET /api/projects/nope/processes",
      ["POST /api/projects/p1/processes/kill"],
      ["POST /api/projects/p1/processes/kill", { pids: 5 }],
      ["POST /api/projects/p1/processes/kill", { pids: ["5"] }],
      ["POST /api/projects/p1/processes/kill", { pids: [-1] }],
    ])).toMatchInlineSnapshot(`
      "400 POST /api/runners | subAppId required
      400 POST /api/runners {"subAppId":"web"} | worktreePath or branch required
      400 POST /api/runners {"subAppId":5,"worktreePath":"<dir>"} | subAppId must be text
      400 POST /api/runners {"subAppId":"web","worktreePath":"<dir>"} | projectId or chatId required
      404 POST /api/runners {"subAppId":"web","worktreePath":"<dir>","chatId":"nope"} | chat not found
      404 POST /api/runners {"subAppId":"web","worktreePath":"<dir>","projectId":"nope"} | project not found
      400 POST /api/runners {"subAppId":"web","worktreePath":"<dir>","projectId":"../x"} | invalid project id
      404 POST /api/runners {"subAppId":"nope","worktreePath":"<dir>","projectId":"p1"} | subApp not found
      400 POST /api/runners {"subAppId":"web","worktreePath":"<dir>","projectId":"p1"} | subApp "web" declares neither dev nor dockerCompose
      400 POST /api/runners {"subAppId":"web","worktreePath":5,"projectId":"p1"} | worktreePath must be text
      502 POST /api/runners {"subAppId":"web","branch":"no-such-branch","projectId":"p1"} | git worktree list --porcelain failed (exit 128): fatal: not a git repository (or any of the parent directories): .git
      204 DELETE /api/runners/nope | ok
      200 GET /api/runners/nope/logs | ok
      200 GET /api/projects/nope/processes | ok
      400 POST /api/projects/p1/processes/kill | pids required
      400 POST /api/projects/p1/processes/kill {"pids":5} | pids must be a list
      400 POST /api/projects/p1/processes/kill {"pids":["5"]} | pids[0] must be a number
      400 POST /api/projects/p1/processes/kill {"pids":[-1]} | pids[0] must be more than 0"
    `);
  });

  it("does not pass a bug off as a sub-app that would not start", async () => {
    vi.spyOn(app.services.runner, "start").mockRejectedValue(bug());
    expect(await ask([
      ["POST /api/runners", { subAppId: "web", worktreePath: dir, projectId: "p1" }],
    ])).toMatchInlineSnapshot(`"500 POST /api/runners {"subAppId":"web","worktreePath":"<dir>","projectId":"p1"} | Something went wrong inside Dispatch. The server log has the details."`);
  });
});
