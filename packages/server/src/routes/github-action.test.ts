/**
 * What each GitHub action does when nothing goes wrong: which call it makes, for
 * whom, and which row of the PR catalog is read again after it. Recorded. What
 * the same actions answer when they are refused is in github-refusals.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Chat, Project } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string;
let app: FastifyInstance;
let store: Store;
let calls: string[];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-gh-action-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  app = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  const project = (id: string, more: Partial<Project> = {}): Project =>
    ({ id, name: id, repoPath: join(dir, id), worktreeRoot: "wt", subApps: [], createdAt: 1, ...more });
  for (const p of [
    project("p1"),
    project("trunk", { defaultBranch: "trunk" }),
    project("reviewed", { workflow: { profile: "review", pr: { reviewAgent: { enabled: true, identity: "dedicated" } } } as never }),
  ]) {
    await mkdir(join(dir, p.id));
    await store.saveProject(p);
  }
  const chat = (id: string, worktrees: string[]) => store.saveChat({
    id, projectId: "p1", title: id, modeId: "default", effort: "medium", harness: "claude", worktrees, prs: [], createdAt: 1,
  } as Chat);
  await chat("c1", [join(dir, "wt", "feat-x")]);
  await chat("bare", []);
  await chat("lost", [join(dir, "wt", "gone")]);
});

beforeEach(() => {
  calls = [];
  const { github, prRegistry, worktrees } = app.services;
  /** Write a call down, and answer it. */
  const note = (on: object, name: string, answer?: unknown) =>
    vi.spyOn(on as Record<string, () => unknown>, name).mockImplementation((...args: unknown[]) => {
      const said = JSON.stringify(args, (_k, v: unknown) => (v && typeof v === "object" && "repoPath" in v ? `<project ${(v as Project).id}>` : v));
      calls.push(`  ${name}${said.slice(1, -1).replaceAll(JSON.stringify(dir).slice(1, -1), "<dir>").replaceAll("\\\\", "/").replace(/^/, "(")})`);
      return Promise.resolve(answer);
    });
  vi.spyOn(github, "repoForProject").mockResolvedValue("acme/widgets");
  vi.spyOn(worktrees, "list").mockResolvedValue([{ path: join(dir, "wt", "feat-x"), branch: "feat/x" }] as never);
  const pr = { number: 9, url: "u9", branch: "feat/x", title: "T", state: "open", repo: "other/shape", labels: ["x"] };
  note(github, "ship", pr);
  for (const name of ["refreshPr", "merge", "hold", "setLabel", "rerunFailedChecks", "requestReview", "dispatch"]) note(github, name);
  note(github, "resolveThread", { dismissedReviews: 0 });
  note(prRegistry, "refresh", null);
  note(prRegistry, "track", null);
  note(prRegistry, "findByThread", { key: "acme/widgets#5" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await removeTemp(dir);
});

async function done(body: Record<string, unknown>): Promise<string> {
  calls = [];
  const res = await app.inject({ method: "POST", url: "/api/github/action", payload: body });
  return [`${res.statusCode} ${JSON.stringify(body)} | ${res.body.replace(/"requestId":"\w+"/, '"requestId":"<id>"')}`, ...calls].join("\n");
}

async function all(...bodies: Record<string, unknown>[]): Promise<string> {
  const out: string[] = [];
  for (const body of bodies) out.push(await done(body));
  return out.join("\n");
}

it("does each thing to the PR, then reads its row again", async () => {
  const on = { projectId: "p1", prNumber: 5 };
  expect(await all(
    { op: "refresh", ...on },
    { op: "merge", ...on, chatId: "c1" },
    { op: "hold", ...on },
    { op: "unhold", ...on },
    { op: "label", ...on, label: "x" },
    { op: "unlabel", ...on, label: "x" },
    { op: "rerun", ...on },
    { op: "review", ...on },
    // The project of the chat, when only a chat is named.
    { op: "merge", chatId: "c1", prNumber: 5 },
  )).toMatchInlineSnapshot(`
    "202 {"op":"refresh","projectId":"p1","prNumber":5} | {"ok":true}
      refreshPr("acme/widgets",5,{"projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"merge","projectId":"p1","prNumber":5,"chatId":"c1"} | {"ok":true}
      merge("acme/widgets",5,"squash",{"chatId":"c1","projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"hold","projectId":"p1","prNumber":5} | {"ok":true}
      hold("acme/widgets",5,true,{"projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"unhold","projectId":"p1","prNumber":5} | {"ok":true}
      hold("acme/widgets",5,false,{"projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"label","projectId":"p1","prNumber":5,"label":"x"} | {"ok":true}
      setLabel("acme/widgets",5,"x",true,{"projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"unlabel","projectId":"p1","prNumber":5,"label":"x"} | {"ok":true}
      setLabel("acme/widgets",5,"x",false,{"projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"rerun","projectId":"p1","prNumber":5} | {"ok":true}
      rerunFailedChecks("acme/widgets",5,{"projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"review","projectId":"p1","prNumber":5} | {"ok":true}
      requestReview("acme/widgets",5,"copilot-pull-request-reviewer[bot]",{"projectId":"p1"})
      refresh("acme/widgets#5")
    202 {"op":"merge","chatId":"c1","prNumber":5} | {"ok":true}
      merge("acme/widgets",5,"squash",{"chatId":"c1","projectId":"p1"})
      refresh("acme/widgets#5")"
  `);
});

it("finds a resolved thread's PR by the thread, and names the project's own reviewer", async () => {
  vi.spyOn(store, "getReviewer").mockResolvedValue({ login: "review-bot", token: "t", addedAt: 1 });
  expect(await all(
    { op: "resolve-thread", projectId: "p1", threadId: "T1" },
    { op: "resolve-thread", projectId: "reviewed", threadId: "T1", chatId: "c1" },
  )).toMatchInlineSnapshot(`
    "202 {"op":"resolve-thread","projectId":"p1","threadId":"T1"} | {"ok":true}
      resolveThread("T1",{"projectId":"p1"})
      findByThread("T1")
      refresh("acme/widgets#5")
    202 {"op":"resolve-thread","projectId":"reviewed","threadId":"T1","chatId":"c1"} | {"ok":true}
      resolveThread("T1",{"chatId":"c1","projectId":"reviewed","reviewAgentLogin":"review-bot"})
      findByThread("T1")
      refresh("acme/widgets#5")"
  `);
  vi.spyOn(app.services.prRegistry, "findByThread").mockResolvedValue(null as never);
  expect(await done({ op: "resolve-thread", projectId: "p1", threadId: "T2" })).toMatchInlineSnapshot(`
    "202 {"op":"resolve-thread","projectId":"p1","threadId":"T2"} | {"ok":true}
      resolveThread("T2",{"projectId":"p1"})"
  `);
});

it("starts a workflow on the branch that was named, or the project's own", async () => {
  expect(await all(
    { op: "dispatch", projectId: "p1", workflow: "ci.yml" },
    { op: "dispatch", projectId: "trunk", workflow: "ci.yml" },
    { op: "dispatch", projectId: "trunk", workflow: "ci.yml", ref: "feat/x", inputs: { a: "1" } },
  )).toMatchInlineSnapshot(`
    "202 {"op":"dispatch","projectId":"p1","workflow":"ci.yml"} | {"ok":true}
      dispatch("acme/widgets","ci.yml","main",{},{"projectId":"p1"})
    202 {"op":"dispatch","projectId":"trunk","workflow":"ci.yml"} | {"ok":true}
      dispatch("acme/widgets","ci.yml","trunk",{},{"projectId":"trunk"})
    202 {"op":"dispatch","projectId":"trunk","workflow":"ci.yml","ref":"feat/x","inputs":{"a":"1"}} | {"ok":true}
      dispatch("acme/widgets","ci.yml","feat/x",{"a":"1"},{"projectId":"trunk"})"
  `);
});

it("ships a chat's branch, and tracks the PR that comes of it", async () => {
  expect(await all(
    { op: "ship", chatId: "c1" },
    { op: "ship", chatId: "bare" },
    { op: "ship", chatId: "lost" },
  )).toMatchInlineSnapshot(`
    "202 {"op":"ship","chatId":"c1"} | {"ok":true}
      ship("<project p1>","feat/x",{"cwd":"<dir>/wt/feat-x","chatId":"c1"})
      track({"number":9,"url":"u9","branch":"feat/x","repo":"acme/widgets","title":"T","state":"open"},{"chatId":"c1","projectId":"p1"})
      refresh("acme/widgets#9")
    400 {"op":"ship","chatId":"bare"} | {"error":"ship requires a chat with a worktree branch","requestId":"<id>"}
    400 {"op":"ship","chatId":"lost"} | {"error":"ship requires a chat with a worktree branch","requestId":"<id>"}"
  `);
  vi.spyOn(app.services.github, "ship").mockResolvedValue(null);
  expect(await done({ op: "ship", chatId: "c1" })).toMatchInlineSnapshot(`"202 {"op":"ship","chatId":"c1"} | {"ok":true}"`);
});

it("calls the action done when only the catalog could not be read", async () => {
  const fault = new Error("EBUSY");
  vi.spyOn(app.services.prRegistry, "refresh").mockRejectedValue(fault);
  vi.spyOn(app.services.prRegistry, "track").mockRejectedValue(fault);
  vi.spyOn(app.services.prRegistry, "findByThread").mockRejectedValue(fault);
  expect(await all(
    { op: "merge", projectId: "p1", prNumber: 5 },
    { op: "ship", chatId: "c1" },
    { op: "resolve-thread", projectId: "p1", threadId: "T1" },
  )).toMatchInlineSnapshot(`
    "202 {"op":"merge","projectId":"p1","prNumber":5} | {"ok":true}
      merge("acme/widgets",5,"squash",{"projectId":"p1"})
    202 {"op":"ship","chatId":"c1"} | {"ok":true}
      ship("<project p1>","feat/x",{"cwd":"<dir>/wt/feat-x","chatId":"c1"})
    202 {"op":"resolve-thread","projectId":"p1","threadId":"T1"} | {"ok":true}
      resolveThread("T1",{"projectId":"p1"})"
  `);
});
