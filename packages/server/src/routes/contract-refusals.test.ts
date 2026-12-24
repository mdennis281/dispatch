/**
 * What the integration API and the OAuth endpoints answer when they refuse, to
 * the byte. Their callers hold a token and code we never see, so this is a
 * CONTRACT: a changed line here is a change someone else has to be told about.
 *
 * Recorded, not written: see http/answers.testkit.ts. This one keeps the whole
 * body and the headers the contract names, where that one keeps the words.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { INTEGRATION_SCOPES, type Chat } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { ProviderUnavailableError } from "../harness/index.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";
import { bearer, bootstrap, invite } from "../http/accounts.testkit.js";
import type { Ask } from "../http/answers.testkit.js";
import { SummaryRateLimitError } from "../services/chat-summary.js";
import { UNEXPECTED_ERROR_MESSAGE } from "../http/error-path.js";

let dir: string;
let app: FastifyInstance;
let store: Store;
let owner: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-contract-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  app = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  await seedDefaultProvider(store);
  owner = await bootstrap(app);
  for (const id of ["mine", "other"]) {
    await mkdir(join(dir, id));
    await store.saveProject({ id, name: id, repoPath: join(dir, id), worktreeRoot: "wt", subApps: [], createdAt: 1 });
    await store.saveChat({
      id: `chat-${id}`, projectId: id, title: id, modeId: "default", effort: "medium", harness: "claude",
      worktrees: [], prs: [], createdAt: 1,
    } as Chat);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/** A token of its own for each test, so none runs into the limit of 60 a minute. */
async function mint(scopes: readonly string[], projectIds?: string[]): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/tokens", headers: bearer(owner),
    payload: { name: "bot", scopes, ...(projectIds ? { projectIds } : {}) } });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { token: string }).token;
}

const HEADERS = ["retry-after", "cache-control", "www-authenticate", "access-control-allow-origin"];

async function wire(token: string, asks: Ask[]): Promise<string> {
  const lines: string[] = [];
  for (const ask of asks) {
    const [line, body, headers] = typeof ask === "string" ? [ask] : ask;
    const [method, url] = line.split(" ") as [InjectOptions["method"], string];
    const res = await app.inject({
      method, url,
      headers: { ...(token ? bearer(token) : {}), ...headers },
      ...(body === undefined ? {} : { payload: body as InjectOptions["payload"] }),
    });
    const sent = body === undefined ? "" : ` ${typeof body === "string" ? body : JSON.stringify(body)}`;
    const said = HEADERS.flatMap((h) => (res.headers[h] === undefined ? [] : [`${h}: ${String(res.headers[h])}`]));
    lines.push([`${res.statusCode} ${line}${sent}`, res.statusCode < 400 ? "ok" : shown(res.body), ...said].join(" | "));
  }
  return lines.join("\n");
}

/** The body as sent. A zod dump, which is pages, is cut down to where and what. */
function shown(body: string): string {
  const text = body.replace(/"requestId":"[0-9a-f]{10}"/, '"requestId":"<id>"');
  const error = body.startsWith("{") ? (JSON.parse(body) as { error?: unknown }).error : undefined;
  if (typeof error !== "string" || !error.startsWith("[\n")) return text;
  const issues = JSON.parse(error) as { path: (string | number)[]; message: string }[];
  return `DUMP ${issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
}

/** Something inside failing that nobody planned for. */
const bug = () => new TypeError("Cannot read properties of undefined (reading 'secret')");
const unavailable = () => new ProviderUnavailableError({ provider: "claude", reason: "signed-out", message: "Claude is signed out." } as never);

describe("the integration API", () => {
  let token: string;
  beforeEach(async () => {
    token = await mint(INTEGRATION_SCOPES.filter((s) => !s.startsWith("tools:")), ["mine"]);
  });

  it("names the scope a token is missing", async () => {
    const calls: Ask[] = [
      "GET /api/integration/chats",
      "GET /api/integration/chats/chat-mine",
      "GET /api/integration/chats/chat-mine/messages",
      ["POST /api/integration/chats/chat-mine/messages", { text: "hi" }],
      ["POST /api/integration/chats", { projectId: "mine", text: "hi" }],
      ["POST /api/integration/chats/chat-mine/stop", {}],
      ["POST /api/integration/chats/chat-mine/archive", { archived: true }],
      "GET /api/integration/chats/chat-mine/summary",
      "GET /api/integration/chats/chat-mine/stream",
      "GET /api/integration/attention",
      ["POST /api/integration/attention/dismiss", {}],
      ["POST /api/integration/attention/x/answer", {}],
      "GET /api/integration/events",
      "GET /api/integration/projects/mine/personas",
    ];
    // A bad request from a token without the scope is still told about the scope.
    calls.push(["POST /api/integration/chats/chat-mine/messages", { text: 5 }]);
    const none = await mint(["chats:create"]);
    const reader = await mint(["projects:read"]);
    expect([
      await wire(reader, calls),
      await wire(none, ["GET /api/integration/projects", "GET /api/integration/projects/mine/personas", "GET /api/integration/events"]),
      await wire("", ["GET /api/integration/chats"]),
      await wire("dsp_nope", ["GET /api/integration/chats"]),
    ].join("\n")).toMatchInlineSnapshot(`
      "403 GET /api/integration/chats | {"error":"This token does not have the \\"chats:read\\" scope.","scope":"chats:read"}
      403 GET /api/integration/chats/chat-mine | {"error":"This token does not have the \\"chats:read\\" scope.","scope":"chats:read"}
      403 GET /api/integration/chats/chat-mine/messages | {"error":"This token does not have the \\"chats:read\\" scope.","scope":"chats:read"}
      403 POST /api/integration/chats/chat-mine/messages {"text":"hi"} | {"error":"This token does not have the \\"chats:write\\" scope.","scope":"chats:write"}
      403 POST /api/integration/chats {"projectId":"mine","text":"hi"} | {"error":"This token does not have the \\"chats:create\\" scope.","scope":"chats:create"}
      403 POST /api/integration/chats/chat-mine/stop {} | {"error":"This token does not have the \\"chats:write\\" scope.","scope":"chats:write"}
      403 POST /api/integration/chats/chat-mine/archive {"archived":true} | {"error":"This token does not have the \\"chats:write\\" scope.","scope":"chats:write"}
      403 GET /api/integration/chats/chat-mine/summary | {"error":"This token does not have the \\"chats:read\\" scope.","scope":"chats:read"}
      403 GET /api/integration/chats/chat-mine/stream | {"error":"This token does not have the \\"chats:read\\" scope.","scope":"chats:read"}
      403 GET /api/integration/attention | {"error":"This token does not have the \\"attention:read\\" scope.","scope":"attention:read"}
      403 POST /api/integration/attention/dismiss {} | {"error":"This token does not have the \\"attention:answer\\" scope.","scope":"attention:answer"}
      403 POST /api/integration/attention/x/answer {} | {"error":"This token does not have the \\"attention:answer\\" scope.","scope":"attention:answer"}
      200 GET /api/integration/events | ok
      200 GET /api/integration/projects/mine/personas | ok
      403 POST /api/integration/chats/chat-mine/messages {"text":5} | {"error":"This token does not have the \\"chats:write\\" scope.","scope":"chats:write"}
      403 GET /api/integration/projects | {"error":"This token does not have the \\"projects:read\\" scope.","scope":"projects:read"}
      403 GET /api/integration/projects/mine/personas | {"error":"This token does not have the \\"projects:read\\" scope.","scope":"projects:read"}
      403 GET /api/integration/events | {"error":"This token has no read scope any event falls under (chats:read, projects:read or attention:read)."}
      401 GET /api/integration/chats | {"error":"Authentication required."}
      401 GET /api/integration/chats | {"error":"Invalid or revoked integration token."}"
    `);
  });

  it("refuses a chat or a project the token may not see as one that is not there", async () => {
    expect(await wire(token, [
      "GET /api/integration/chats?projectId=other",
      "GET /api/integration/chats?projectId=nope",
      ...["chat-other", "nope", "..%2Fx"].flatMap((id): Ask[] => [
        `GET /api/integration/chats/${id}`,
        `GET /api/integration/chats/${id}/messages`,
        [`POST /api/integration/chats/${id}/messages`, { text: "hi" }],
        [`POST /api/integration/chats/${id}/stop`, {}],
        [`POST /api/integration/chats/${id}/archive`, { archived: true }],
        `GET /api/integration/chats/${id}/summary`,
        `GET /api/integration/chats/${id}/stream`,
        `GET /api/integration/events?chatId=${id}`,
      ]),
      ["POST /api/integration/chats", { projectId: "other", text: "hi" }],
      ["POST /api/integration/chats", { projectId: "nope", text: "hi" }],
      ["POST /api/integration/attention/dismiss", { projectId: "other" }],
      "GET /api/integration/events?projectId=other",
      "GET /api/integration/projects/other/personas",
      "GET /api/integration/projects/nope/personas",
    ])).toMatchInlineSnapshot(`
      "403 GET /api/integration/chats?projectId=other | {"error":"This token cannot see that project."}
      403 GET /api/integration/chats?projectId=nope | {"error":"This token cannot see that project."}
      404 GET /api/integration/chats/chat-other | {"error":"No such chat."}
      404 GET /api/integration/chats/chat-other/messages | {"error":"No such chat."}
      404 POST /api/integration/chats/chat-other/messages {"text":"hi"} | {"error":"No such chat."}
      404 POST /api/integration/chats/chat-other/stop {} | {"error":"No such chat."}
      404 POST /api/integration/chats/chat-other/archive {"archived":true} | {"error":"No such chat."}
      404 GET /api/integration/chats/chat-other/summary | {"error":"No such chat."}
      404 GET /api/integration/chats/chat-other/stream | {"error":"No such chat."}
      404 GET /api/integration/events?chatId=chat-other | {"error":"No such chat."}
      404 GET /api/integration/chats/nope | {"error":"No such chat."}
      404 GET /api/integration/chats/nope/messages | {"error":"No such chat."}
      404 POST /api/integration/chats/nope/messages {"text":"hi"} | {"error":"No such chat."}
      404 POST /api/integration/chats/nope/stop {} | {"error":"No such chat."}
      404 POST /api/integration/chats/nope/archive {"archived":true} | {"error":"No such chat."}
      404 GET /api/integration/chats/nope/summary | {"error":"No such chat."}
      404 GET /api/integration/chats/nope/stream | {"error":"No such chat."}
      404 GET /api/integration/events?chatId=nope | {"error":"No such chat."}
      404 GET /api/integration/chats/..%2Fx | {"error":"No such chat."}
      404 GET /api/integration/chats/..%2Fx/messages | {"error":"No such chat."}
      404 POST /api/integration/chats/..%2Fx/messages {"text":"hi"} | {"error":"No such chat."}
      404 POST /api/integration/chats/..%2Fx/stop {} | {"error":"No such chat."}
      404 POST /api/integration/chats/..%2Fx/archive {"archived":true} | {"error":"No such chat."}
      404 GET /api/integration/chats/..%2Fx/summary | {"error":"No such chat."}
      404 GET /api/integration/chats/..%2Fx/stream | {"error":"No such chat."}
      404 GET /api/integration/events?chatId=..%2Fx | {"error":"No such chat."}
      404 POST /api/integration/chats {"projectId":"other","text":"hi"} | {"error":"No project \\"other\\"."}
      404 POST /api/integration/chats {"projectId":"nope","text":"hi"} | {"error":"No project \\"nope\\"."}
      404 POST /api/integration/attention/dismiss {"projectId":"other"} | {"error":"No project \\"other\\"."}
      404 GET /api/integration/events?projectId=other | {"error":"No project \\"other\\"."}
      404 GET /api/integration/projects/other/personas | {"error":"No such project."}
      404 GET /api/integration/projects/nope/personas | {"error":"No such project."}"
    `);
  });

  it("refuses a query it cannot read", async () => {
    expect(await wire(token, [
      "GET /api/integration/chats?limit=0",
      "GET /api/integration/chats?limit=500&since=-1&before=x&archived=maybe&unmerged=2",
      "GET /api/integration/chats?projectId=",
      "GET /api/integration/chats?status=asleep",
      "GET /api/integration/chats?since=5&before=2",
      "GET /api/integration/chats?cursor=garbage",
      "GET /api/integration/chats/chat-mine/messages?limit=501",
      "GET /api/integration/chats/chat-mine/messages?before=",
      "GET /api/integration/chats/chat-mine/messages?kinds=nonsense",
      `GET /api/integration/chats/chat-mine/summary?focus=${"x".repeat(501)}`,
      "GET /api/integration/chats/chat-mine/stream?thinking=maybe",
      "GET /api/integration/chats/chat-mine/stream?kinds=nonsense",
      "GET /api/integration/events?limit=0",
      "GET /api/integration/events?types=chat.exploded",
      "GET /api/integration/events?since=whenever",
      "GET /api/integration/events?cursor=garbage",
    ])).toMatchInlineSnapshot(`
      "400 GET /api/integration/chats?limit=0 | DUMP limit: Too small: expected number to be >0
      400 GET /api/integration/chats?limit=500&since=-1&before=x&archived=maybe&unmerged=2 | DUMP unmerged: Invalid option: expected one of "0"|"1"|"true"|"false"; since: Too small: expected number to be >=0; before: Invalid input: expected number, received NaN; limit: Too big: expected number to be <=200; archived: Invalid option: expected one of "0"|"1"|"true"|"false"
      400 GET /api/integration/chats?projectId= | DUMP projectId: Too small: expected string to have >=1 characters
      400 GET /api/integration/chats?status=asleep | {"error":"Unknown status \\"asleep\\". Valid statuses: idle, queued, running, waiting, awaiting-input, done, failed, error."}
      400 GET /api/integration/chats?since=5&before=2 | {"error":"\`before\` is not after \`since\`, so no chat can match — swap them or widen the window."}
      400 GET /api/integration/chats?cursor=garbage | {"error":"That cursor is not one chat_find handed out. Run the search again without it."}
      400 GET /api/integration/chats/chat-mine/messages?limit=501 | DUMP limit: Too big: expected number to be <=500
      400 GET /api/integration/chats/chat-mine/messages?before= | DUMP before: Too small: expected string to have >=1 characters
      200 GET /api/integration/chats/chat-mine/messages?kinds=nonsense | ok
      400 GET /api/integration/chats/chat-mine/summary?focus=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx | DUMP focus: Too big: expected string to have <=500 characters
      400 GET /api/integration/chats/chat-mine/stream?thinking=maybe | DUMP thinking: Invalid option: expected one of "0"|"1"|"true"|"false"
      400 GET /api/integration/chats/chat-mine/stream?kinds=nonsense | {"error":"Unknown row kind(s): nonsense. Valid: user, assistant, tool_use, tool_result, result, system, permission, notice, task_status."}
      400 GET /api/integration/events?limit=0 | DUMP limit: Too small: expected number to be >0
      400 GET /api/integration/events?types=chat.exploded | {"error":"Unknown event type(s): chat.exploded. Valid: chat.settled, pr.opened, pr.merged, pr.closed, attention.raised, attention.resolved."}
      400 GET /api/integration/events?since=whenever | {"error":"\\"whenever\\" is not a time — pass epoch ms or ISO 8601."}
      400 GET /api/integration/events?cursor=garbage | {"error":"\\"garbage\\" is not a cursor — pass the \`id\` of the last event you saw (a whole number)."}"
    `);
  });

  it("refuses a body it cannot read", async () => {
    const send = "POST /api/integration/chats/chat-mine/messages";
    const create = "POST /api/integration/chats";
    const dismiss = "POST /api/integration/attention/dismiss";
    const answer = "POST /api/integration/attention/x/answer";
    expect(await wire(token, [
      [send],
      [send, { text: "" }],
      [send, { text: null }],
      [send, { text: "hi", delivery: "shout", sender: " " }],
      [send, { text: "hi", sender: null }],
      [send, [1]],
      [create],
      [create, { projectId: "mine" }],
      [create, { projectId: 5, text: 5, title: 5, modeId: 5, provider: 5, model: 5, effort: "heroic" }],
      [create, { projectId: "mine", text: "hi", title: null }],
      ["POST /api/integration/chats/chat-mine/stop", { archive: "yes" }],
      ["POST /api/integration/chats/chat-mine/stop", { archive: null }],
      ["POST /api/integration/chats/chat-mine/archive"],
      ["POST /api/integration/chats/chat-mine/archive", { archived: null }],
      [dismiss, { ids: [] }],
      [dismiss, { ids: ["a"], kinds: ["idle"] }],
      [dismiss, { ids: null }],
      [dismiss, { kinds: ["explosion"] }],
      [answer, { answer: 5 }],
      [answer, { answer: null }],
      [answer, { answers: [{ question: 5 }] }],
      [answer, { answer: "x" }],
    ])).toMatchInlineSnapshot(`
      "400 POST /api/integration/chats/chat-mine/messages | DUMP text: Invalid input: expected string, received undefined
      400 POST /api/integration/chats/chat-mine/messages {"text":""} | DUMP text: Too small: expected string to have >=1 characters
      400 POST /api/integration/chats/chat-mine/messages {"text":null} | DUMP text: Invalid input: expected string, received null
      400 POST /api/integration/chats/chat-mine/messages {"text":"hi","delivery":"shout","sender":" "} | DUMP delivery: Invalid option: expected one of "queue"|"interrupt"; sender: Too small: expected string to have >=1 characters
      400 POST /api/integration/chats/chat-mine/messages {"text":"hi","sender":null} | DUMP sender: Invalid input: expected string, received null
      400 POST /api/integration/chats/chat-mine/messages [1] | DUMP : Invalid input: expected object, received array
      400 POST /api/integration/chats | DUMP projectId: Invalid input: expected string, received undefined; text: Invalid input: expected string, received undefined
      400 POST /api/integration/chats {"projectId":"mine"} | DUMP text: Invalid input: expected string, received undefined
      400 POST /api/integration/chats {"projectId":5,"text":5,"title":5,"modeId":5,"provider":5,"model":5,"effort":"heroic"} | DUMP projectId: Invalid input: expected string, received number; text: Invalid input: expected string, received number; title: Invalid input: expected string, received number; modeId: Invalid input: expected string, received number; provider: Invalid input: expected string, received number; model: Invalid input: expected string, received number; effort: Invalid option: expected one of "low"|"medium"|"high"|"xhigh"|"max"
      400 POST /api/integration/chats {"projectId":"mine","text":"hi","title":null} | DUMP title: Invalid input: expected string, received null
      400 POST /api/integration/chats/chat-mine/stop {"archive":"yes"} | DUMP archive: Invalid input: expected boolean, received string
      400 POST /api/integration/chats/chat-mine/stop {"archive":null} | DUMP archive: Invalid input: expected boolean, received null
      400 POST /api/integration/chats/chat-mine/archive | DUMP archived: Invalid input: expected boolean, received undefined
      400 POST /api/integration/chats/chat-mine/archive {"archived":null} | DUMP archived: Invalid input: expected boolean, received null
      400 POST /api/integration/attention/dismiss {"ids":[]} | DUMP ids: Too small: expected array to have >=1 items
      400 POST /api/integration/attention/dismiss {"ids":["a"],"kinds":["idle"]} | {"error":"Pass either ids, or kinds/chatId/projectId to sweep — not both."}
      400 POST /api/integration/attention/dismiss {"ids":null} | DUMP ids: Invalid input: expected array, received null
      400 POST /api/integration/attention/dismiss {"kinds":["explosion"]} | DUMP kinds.0: Invalid option: expected one of "permission"|"question"|"idle"|"done"|"review"
      400 POST /api/integration/attention/x/answer {"answer":5} | DUMP answer: Invalid input: expected string, received number
      400 POST /api/integration/attention/x/answer {"answer":null} | DUMP answer: Invalid input: expected string, received null
      400 POST /api/integration/attention/x/answer {"answers":[{"question":5}]} | DUMP answers.0.questionIndex: Invalid input: expected number, received undefined
      404 POST /api/integration/attention/x/answer {"answer":"x"} | {"error":"No attention item \\"x\\". List them with attention_list."}"
    `);
  });

  it("says no in the words of whatever refused", async () => {
    const { chatMessenger, channelChats, chatSummaries, chatStream, attention } = app.services;
    const lines: string[] = [];
    const send: Ask = ["POST /api/integration/chats/chat-mine/messages", { text: "hi" }];
    vi.spyOn(chatMessenger, "send").mockResolvedValueOnce({ ok: false, refusal: "rate-limited-pair", message: "Too many messages.", retryAt: 5 } as never)
      .mockResolvedValueOnce({ ok: false, refusal: "archived", message: "That chat is archived." } as never);
    lines.push(await wire(token, [send, send]));

    const create: Ask = ["POST /api/integration/chats", { projectId: "mine", text: "hi" }];
    lines.push(await wire(token, [["POST /api/integration/chats", { projectId: "mine", text: "hi", modeId: "yolo" }]]));
    vi.spyOn(channelChats, "create").mockRejectedValue(unavailable());
    lines.push(await wire(token, [create]));
    // Not started by this token, so it may interrupt it and not archive it.
    lines.push(await wire(token, [
      ["POST /api/integration/chats/chat-mine/stop", { archive: true }],
      ["POST /api/integration/chats/chat-mine/archive", { archived: true }],
    ]));

    vi.spyOn(chatSummaries, "summarize").mockRejectedValueOnce(new SummaryRateLimitError(90_500, 6))
      .mockRejectedValueOnce(unavailable());
    lines.push(await wire(token, ["GET /api/integration/chats/chat-mine/summary", "GET /api/integration/chats/chat-mine/summary"]));

    vi.spyOn(chatStream, "admit").mockReturnValue(null as never);
    lines.push(await wire(token, ["GET /api/integration/chats/chat-mine/stream"]));

    attention.add({ id: "idle-1", chatId: "chat-mine", projectId: "mine", kind: "idle", summary: "idle", createdAt: 1 });
    attention.add({ id: "gone-1", chatId: "chat-mine", projectId: "mine", kind: "question", summary: "which?", permissionRequestId: "gone", createdAt: 1 });
    attention.add({ id: "idle-2", chatId: "chat-other", projectId: "other", kind: "idle", summary: "idle", createdAt: 1 });
    lines.push(await wire(token, ["idle-1", "gone-1", "idle-2"].map((id): Ask => [`POST /api/integration/attention/${id}/answer`, { answer: "x" }])));
    expect(lines.join("\n")).toMatchInlineSnapshot(`
      "429 POST /api/integration/chats/chat-mine/messages {"text":"hi"} | {"error":"Too many messages.","refusal":"rate-limited-pair","retryAt":5}
      400 POST /api/integration/chats/chat-mine/messages {"text":"hi"} | {"error":"That chat is archived.","refusal":"archived"}
      403 POST /api/integration/chats {"projectId":"mine","text":"hi","modeId":"yolo"} | {"error":"Mode \\"yolo\\" bypasses permission prompts, which an integration may not start a chat in. Omit modeId to use the project's default, or pick a mode from mode_list that keeps prompts on."}
      409 POST /api/integration/chats {"projectId":"mine","text":"hi"} | {"error":"Claude is signed out."}
      403 POST /api/integration/chats/chat-mine/stop {"archive":true} | {"error":"Chat chat-mine was not started by bot, so it cannot archive it — archiving hides a chat from the owner's sidebar. Call chat_stop without archive to interrupt its turn instead."}
      403 POST /api/integration/chats/chat-mine/archive {"archived":true} | {"error":"Chat chat-mine was not started by bot, so it cannot archive it — archiving hides a chat from the owner's sidebar."}
      429 GET /api/integration/chats/chat-mine/summary | {"error":"Summary limit reached (6 per hour) — try again in 2 min, or re-ask about a chat that has not changed (cached answers are free)."} | retry-after: 91
      409 GET /api/integration/chats/chat-mine/summary | {"error":"Claude is signed out."}
      429 GET /api/integration/chats/chat-mine/stream | {"error":"This caller already has 8 open streams. Close one first.","limit":8} | retry-after: 30
      409 POST /api/integration/attention/idle-1/answer {"answer":"x"} | {"error":"Only question items can be answered; this one is \\"idle\\". Dismiss it with attention_dismiss.","kind":"idle"}
      409 POST /api/integration/attention/gone-1/answer {"answer":"x"} | {"error":"That question is no longer pending — it was answered or the turn moved on.","kind":"question"}
      404 POST /api/integration/attention/idle-2/answer {"answer":"x"} | {"error":"No attention item \\"idle-2\\". List them with attention_list."}"
    `);
  });

  it("says nothing about a fault of its own", async () => {
    const { inspect, chatMessenger, channelChats, chatSummaries, attention, eventFeed } = app.services;
    vi.spyOn(inspect, "findChats").mockRejectedValue(bug());
    vi.spyOn(inspect, "readChat").mockRejectedValue(bug());
    vi.spyOn(inspect, "projectList").mockRejectedValue(bug());
    vi.spyOn(chatMessenger, "send").mockRejectedValue(bug());
    vi.spyOn(channelChats, "create").mockRejectedValue(bug());
    vi.spyOn(channelChats, "stop").mockRejectedValue(bug());
    vi.spyOn(channelChats, "setArchived").mockRejectedValue(bug());
    vi.spyOn(chatSummaries, "summarize").mockRejectedValue(bug());
    vi.spyOn(attention, "list").mockImplementation(() => { throw bug(); });
    vi.spyOn(attention, "dismiss").mockImplementation(() => { throw bug(); });
    vi.spyOn(eventFeed, "poll").mockImplementation(() => { throw bug(); });
    const lines = (await wire(token, [
      "GET /api/integration/chats",
      "GET /api/integration/chats/chat-mine",
      "GET /api/integration/chats/chat-mine/messages",
      ["POST /api/integration/chats/chat-mine/messages", { text: "hi" }],
      ["POST /api/integration/chats", { projectId: "mine", text: "hi" }],
      ["POST /api/integration/chats/chat-mine/stop", {}],
      ["POST /api/integration/chats/chat-mine/archive", { archived: true }],
      "GET /api/integration/chats/chat-mine/summary",
      "GET /api/integration/attention",
      ["POST /api/integration/attention/dismiss", {}],
      "GET /api/integration/events",
      "GET /api/integration/projects",
    ])).split("\n");
    for (const line of lines) {
      expect(line).toMatch(/^500 /);
      expect(line.split(" | ")[1]).toBe(JSON.stringify({ error: UNEXPECTED_ERROR_MESSAGE }));
    }
  });
});

describe("tokens, at Settings", () => {
  it("answers a person, and only a person", async () => {
    const member = (await invite(app, owner, "member-one", "member")).token;
    const token = await mint(["chats:read"]);
    const calls: Ask[] = [
      "GET /api/auth/tokens",
      ["POST /api/auth/tokens"],
      ["POST /api/auth/tokens", { name: "x", scopes: ["everything"] }],
      ["POST /api/auth/tokens", { name: "", scopes: ["chats:read"] }],
      ["POST /api/auth/tokens", { name: "x", scopes: ["chats:read"], trust: "total", expiresAt: "soon", projectIds: "mine" }],
      ["POST /api/auth/tokens", { name: "x", scopes: ["chats:read"], projectIds: null }],
      ["PATCH /api/auth/tokens/nope", { trust: "total" }],
      ["PATCH /api/auth/tokens/nope", { scopes: null }],
      ["PATCH /api/auth/tokens/nope", { trust: "owner" }],
      "DELETE /api/auth/tokens/nope",
    ];
    const lines: string[] = [];
    for (const [who, held] of Object.entries({ owner, member, token, nobody: "" })) {
      lines.push(...(await wire(held, calls)).split("\n").map((line) => `${who}: ${line}`));
    }
    expect(lines.join("\n")).toMatchInlineSnapshot(`
      "owner: 200 GET /api/auth/tokens | ok
      owner: 400 POST /api/auth/tokens | DUMP name: Invalid input: expected string, received undefined; scopes: Invalid input: expected array, received undefined
      owner: 400 POST /api/auth/tokens {"name":"x","scopes":["everything"]} | {"error":"unknown scope(s): everything","requestId":"<id>"}
      owner: 400 POST /api/auth/tokens {"name":"","scopes":["chats:read"]} | {"error":"a token needs a name","requestId":"<id>"}
      owner: 400 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"trust":"total","expiresAt":"soon","projectIds":"mine"} | DUMP projectIds: Invalid input: expected array, received string; expiresAt: Invalid input: expected number, received string; trust: Invalid option: expected one of "external"|"owner"
      owner: 400 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"projectIds":null} | DUMP projectIds: Invalid input: expected array, received null
      owner: 400 PATCH /api/auth/tokens/nope {"trust":"total"} | DUMP trust: Invalid option: expected one of "external"|"owner"
      owner: 400 PATCH /api/auth/tokens/nope {"scopes":null} | DUMP scopes: Invalid input: expected array, received null
      owner: 404 PATCH /api/auth/tokens/nope {"trust":"owner"} | {"error":"Token not found.","requestId":"<id>"}
      owner: 404 DELETE /api/auth/tokens/nope | {"error":"Token not found.","requestId":"<id>"}
      member: 403 GET /api/auth/tokens | {"error":"Owner access required.","requestId":"<id>"}
      member: 400 POST /api/auth/tokens | DUMP name: Invalid input: expected string, received undefined; scopes: Invalid input: expected array, received undefined
      member: 403 POST /api/auth/tokens {"name":"x","scopes":["everything"]} | {"error":"Owner access required.","requestId":"<id>"}
      member: 403 POST /api/auth/tokens {"name":"","scopes":["chats:read"]} | {"error":"Owner access required.","requestId":"<id>"}
      member: 400 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"trust":"total","expiresAt":"soon","projectIds":"mine"} | DUMP projectIds: Invalid input: expected array, received string; expiresAt: Invalid input: expected number, received string; trust: Invalid option: expected one of "external"|"owner"
      member: 400 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"projectIds":null} | DUMP projectIds: Invalid input: expected array, received null
      member: 400 PATCH /api/auth/tokens/nope {"trust":"total"} | DUMP trust: Invalid option: expected one of "external"|"owner"
      member: 400 PATCH /api/auth/tokens/nope {"scopes":null} | DUMP scopes: Invalid input: expected array, received null
      member: 403 PATCH /api/auth/tokens/nope {"trust":"owner"} | {"error":"Owner access required.","requestId":"<id>"}
      member: 403 DELETE /api/auth/tokens/nope | {"error":"Owner access required.","requestId":"<id>"}
      token: 403 GET /api/auth/tokens | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/auth/tokens | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/auth/tokens {"name":"x","scopes":["everything"]} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/auth/tokens {"name":"","scopes":["chats:read"]} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"trust":"total","expiresAt":"soon","projectIds":"mine"} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"projectIds":null} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 PATCH /api/auth/tokens/nope {"trust":"total"} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 PATCH /api/auth/tokens/nope {"scopes":null} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 PATCH /api/auth/tokens/nope {"trust":"owner"} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 DELETE /api/auth/tokens/nope | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      nobody: 401 GET /api/auth/tokens | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/auth/tokens | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/auth/tokens {"name":"x","scopes":["everything"]} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/auth/tokens {"name":"","scopes":["chats:read"]} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"trust":"total","expiresAt":"soon","projectIds":"mine"} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/auth/tokens {"name":"x","scopes":["chats:read"],"projectIds":null} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 PATCH /api/auth/tokens/nope {"trust":"total"} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 PATCH /api/auth/tokens/nope {"scopes":null} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 PATCH /api/auth/tokens/nope {"trust":"owner"} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 DELETE /api/auth/tokens/nope | {"error":"Authentication required.","requestId":"<id>"}"
    `);
  });
});

describe("oauth", () => {
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const basic = (id: string, secret: string) => ({ ...form, authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}` });

  it("refuses a client in the shape its RFCs give", async () => {
    expect(await wire("", [
      ["POST /api/oauth/register"],
      ["POST /api/oauth/register", { redirect_uris: "x" }],
      ["POST /api/oauth/register", { client_name: "x", redirect_uris: ["http://example.com/cb"] }],
      ["POST /api/oauth/token", "", form],
      ["POST /api/oauth/token", "grant_type=password&client_id=nope", form],
      ["POST /api/oauth/token", "grant_type=authorization_code&code=x&client_id=nope", form],
      ["POST /api/oauth/token", "grant_type=authorization_code&code=x", basic("nope", "wrong")],
      ["POST /api/oauth/token", { grant_type: "refresh_token" }],
      ["POST /api/oauth/revoke", "", form],
      ["POST /api/oauth/revoke", "token=x&client_id=nope", form],
      "GET /oauth/authorize",
      "GET /oauth/authorize?client_id=nope&redirect_uri=http://localhost/cb",
      "GET /oauth/authorize?client_id=a&client_id=b",
    ])).toMatchInlineSnapshot(`
      "400 POST /api/oauth/register | {"error":"invalid_client_metadata","error_description":"redirect_uris (a non-empty array) is required."} | cache-control: no-store | access-control-allow-origin: *
      400 POST /api/oauth/register {"redirect_uris":"x"} | {"error":"invalid_client_metadata","error_description":"redirect_uris (a non-empty array) is required."} | cache-control: no-store | access-control-allow-origin: *
      400 POST /api/oauth/register {"client_name":"x","redirect_uris":["http://example.com/cb"]} | {"error":"invalid_redirect_uri","error_description":"redirect_uri \\"http://example.com/cb\\" must be https, a loopback http URL, or a custom scheme, with no fragment."} | cache-control: no-store | access-control-allow-origin: *
      400 POST /api/oauth/token  | {"error":"unsupported_grant_type","error_description":"grant_type must be authorization_code or refresh_token."} | cache-control: no-store | access-control-allow-origin: *
      400 POST /api/oauth/token grant_type=password&client_id=nope | {"error":"unsupported_grant_type","error_description":"grant_type must be authorization_code or refresh_token."} | cache-control: no-store | access-control-allow-origin: *
      401 POST /api/oauth/token grant_type=authorization_code&code=x&client_id=nope | {"error":"invalid_client","error_description":"Client authentication failed."} | cache-control: no-store | access-control-allow-origin: *
      401 POST /api/oauth/token grant_type=authorization_code&code=x | {"error":"invalid_client","error_description":"Client authentication failed."} | cache-control: no-store | www-authenticate: Basic realm="dispatch" | access-control-allow-origin: *
      401 POST /api/oauth/token {"grant_type":"refresh_token"} | {"error":"invalid_client","error_description":"Client authentication failed."} | cache-control: no-store | access-control-allow-origin: *
      401 POST /api/oauth/revoke  | {"error":"invalid_client","error_description":"Client authentication failed."} | cache-control: no-store | access-control-allow-origin: *
      401 POST /api/oauth/revoke token=x&client_id=nope | {"error":"invalid_client","error_description":"Client authentication failed."} | cache-control: no-store | access-control-allow-origin: *
      400 GET /oauth/authorize | <!doctype html><meta charset="utf-8"><title>Dispatch — authorization refused</title><body style="font-family:system-ui;margin:3rem auto;max-width:36rem;line-height:1.5"><h1 style="font-size:1.25rem">Authorization refused</h1><p>Unknown client_id.</p><p style="color:#666">Dispatch did not redirect you back to the application because it could not verify where the request came from.</p></body>
      400 GET /oauth/authorize?client_id=nope&redirect_uri=http://localhost/cb | <!doctype html><meta charset="utf-8"><title>Dispatch — authorization refused</title><body style="font-family:system-ui;margin:3rem auto;max-width:36rem;line-height:1.5"><h1 style="font-size:1.25rem">Authorization refused</h1><p>Unknown client_id.</p><p style="color:#666">Dispatch did not redirect you back to the application because it could not verify where the request came from.</p></body>
      400 GET /oauth/authorize?client_id=a&client_id=b | <!doctype html><meta charset="utf-8"><title>Dispatch — authorization refused</title><body style="font-family:system-ui;margin:3rem auto;max-width:36rem;line-height:1.5"><h1 style="font-size:1.25rem">Authorization refused</h1><p>The authorization request is malformed.</p><p style="color:#666">Dispatch did not redirect you back to the application because it could not verify where the request came from.</p></body>"
    `);
  });

  it("answers the owner about consent, grants and plugin connections, and nobody else", async () => {
    const member = (await invite(app, owner, "member-two", "member")).token;
    const token = await mint(["chats:read"]);
    const calls: Ask[] = [
      "GET /api/oauth/requests/nope",
      ["POST /api/oauth/requests/nope/decision"],
      ["POST /api/oauth/requests/nope/decision", { approve: "yes" }],
      ["POST /api/oauth/requests/nope/decision", { approve: null }],
      ["POST /api/oauth/requests/nope/decision", { approve: true }],
      "GET /api/auth/oauth/grants",
      ["PATCH /api/auth/oauth/grants/nope"],
      ["PATCH /api/auth/oauth/grants/nope", { trust: "total" }],
      ["PATCH /api/auth/oauth/grants/nope", { trust: "owner" }],
      "DELETE /api/auth/oauth/grants/nope",
      ["POST /api/plugins/nope/oauth/x/connect"],
      "DELETE /api/plugins/nope/oauth/x",
    ];
    const lines: string[] = [];
    for (const [who, held] of Object.entries({ owner, member, token, nobody: "" })) {
      lines.push(...(await wire(held, calls)).split("\n").map((line) => `${who}: ${line}`));
    }
    expect(lines.join("\n")).toMatchInlineSnapshot(`
      "owner: 404 GET /api/oauth/requests/nope | {"error":"invalid_request","error_description":"This authorization request has expired. Start again from the application.","requestId":"<id>"} | cache-control: no-store
      owner: 400 POST /api/oauth/requests/nope/decision | {"error":"approve (boolean) is required.","requestId":"<id>"}
      owner: 400 POST /api/oauth/requests/nope/decision {"approve":"yes"} | {"error":"approve (boolean) is required.","requestId":"<id>"}
      owner: 400 POST /api/oauth/requests/nope/decision {"approve":null} | {"error":"approve (boolean) is required.","requestId":"<id>"}
      owner: 404 POST /api/oauth/requests/nope/decision {"approve":true} | {"error":"invalid_request","error_description":"This authorization request has expired. Start again from the application.","requestId":"<id>"} | cache-control: no-store
      owner: 200 GET /api/auth/oauth/grants | ok
      owner: 400 PATCH /api/auth/oauth/grants/nope | DUMP trust: Invalid option: expected one of "external"|"owner"
      owner: 400 PATCH /api/auth/oauth/grants/nope {"trust":"total"} | DUMP trust: Invalid option: expected one of "external"|"owner"
      owner: 404 PATCH /api/auth/oauth/grants/nope {"trust":"owner"} | {"error":"Grant not found.","requestId":"<id>"}
      owner: 404 DELETE /api/auth/oauth/grants/nope | {"error":"Grant not found.","requestId":"<id>"}
      owner: 404 POST /api/plugins/nope/oauth/x/connect | {"error":"plugin \\"nope\\" declares no OAuth client \\"x\\"","requestId":"<id>"}
      owner: 404 DELETE /api/plugins/nope/oauth/x | {"error":"plugin \\"nope\\" declares no OAuth client \\"x\\"","requestId":"<id>"}
      member: 403 GET /api/oauth/requests/nope | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 POST /api/oauth/requests/nope/decision | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 POST /api/oauth/requests/nope/decision {"approve":"yes"} | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 POST /api/oauth/requests/nope/decision {"approve":null} | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 POST /api/oauth/requests/nope/decision {"approve":true} | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 GET /api/auth/oauth/grants | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 PATCH /api/auth/oauth/grants/nope | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 PATCH /api/auth/oauth/grants/nope {"trust":"total"} | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 PATCH /api/auth/oauth/grants/nope {"trust":"owner"} | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 DELETE /api/auth/oauth/grants/nope | {"error":"Only the owner can authorize connectors.","requestId":"<id>"}
      member: 403 POST /api/plugins/nope/oauth/x/connect | {"error":"Only the owner can connect a plugin to an account.","requestId":"<id>"}
      member: 403 DELETE /api/plugins/nope/oauth/x | {"error":"Only the owner can disconnect a plugin from its account.","requestId":"<id>"}
      token: 403 GET /api/oauth/requests/nope | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/oauth/requests/nope/decision | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/oauth/requests/nope/decision {"approve":"yes"} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/oauth/requests/nope/decision {"approve":null} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/oauth/requests/nope/decision {"approve":true} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 GET /api/auth/oauth/grants | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 PATCH /api/auth/oauth/grants/nope | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 PATCH /api/auth/oauth/grants/nope {"trust":"total"} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 PATCH /api/auth/oauth/grants/nope {"trust":"owner"} | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 DELETE /api/auth/oauth/grants/nope | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 POST /api/plugins/nope/oauth/x/connect | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      token: 403 DELETE /api/plugins/nope/oauth/x | {"error":"Integration tokens may only call /api/integration/* and /api/mcp/integration/*.","requestId":"<id>"}
      nobody: 401 GET /api/oauth/requests/nope | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/oauth/requests/nope/decision | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/oauth/requests/nope/decision {"approve":"yes"} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/oauth/requests/nope/decision {"approve":null} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/oauth/requests/nope/decision {"approve":true} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 GET /api/auth/oauth/grants | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 PATCH /api/auth/oauth/grants/nope | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 PATCH /api/auth/oauth/grants/nope {"trust":"total"} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 PATCH /api/auth/oauth/grants/nope {"trust":"owner"} | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 DELETE /api/auth/oauth/grants/nope | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 POST /api/plugins/nope/oauth/x/connect | {"error":"Authentication required.","requestId":"<id>"}
      nobody: 401 DELETE /api/plugins/nope/oauth/x | {"error":"Authentication required.","requestId":"<id>"}"
    `);
  });

  it("says nothing about a fault of its own", async () => {
    vi.spyOn(app.oauthServer, "register").mockRejectedValue(bug());
    vi.spyOn(app.oauthServer, "token").mockRejectedValue(bug());
    vi.spyOn(app.oauthServer, "revoke").mockRejectedValue(bug());
    vi.spyOn(app.oauthServer, "listGrants").mockImplementation(() => { throw bug(); });
    expect([
      await wire("", [["POST /api/oauth/register", {}], ["POST /api/oauth/token", "", form], ["POST /api/oauth/revoke", "", form]]),
      await wire(owner, ["GET /api/auth/oauth/grants"]),
    ].join("\n")).toMatchInlineSnapshot(`
      "500 POST /api/oauth/register {} | {"error":"Something went wrong inside Dispatch. The server log has the details."} | access-control-allow-origin: *
      500 POST /api/oauth/token  | {"error":"Something went wrong inside Dispatch. The server log has the details."} | access-control-allow-origin: *
      500 POST /api/oauth/revoke  | {"error":"Something went wrong inside Dispatch. The server log has the details."} | access-control-allow-origin: *
      500 GET /api/auth/oauth/grants | {"error":"Something went wrong inside Dispatch. The server log has the details.","requestId":"<id>"}"
    `);
  });
});
