/**
 * The worktree routes' failures. Every one of these used to be caught and sent
 * as a flat 502 (or, for a file, a flat 400), so a bug in the service, a tree
 * that already exists and git refusing were one status and none was logged.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { loadConfig } from "../config.js";
import { UNEXPECTED_ERROR_MESSAGE } from "../http/error-path.js";
import { captureLogs, resetLoggingForTest } from "../log.js";
import { Store } from "../store/index.js";
import { WorktreeService, type ExecFn } from "../services/worktree.js";

let app: FastifyInstance;
let dir: string;
let projectId: string;
let gitAnswers: ExecFn;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-wt-routes-"));
  const store = new Store(join(dir, "data"));
  await store.init();
  const bus = new EventBus();
  const exec: ExecFn = (file, args, opts) => gitAnswers(file, args, opts);
  app = await buildApp({
    config: { ...loadConfig(), dataDir: join(dir, "data") }, store, bus, clientDist: dir,
    serviceOverrides: { worktrees: new WorktreeService({ bus, store, exec }) },
  });
  projectId = "p1";
  await store.saveProject({ id: projectId, name: "P", repoPath: dir, worktreeRoot: "wt", subApps: [], createdAt: 1 });
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const refused: ExecFn = async () => ({ stdout: "", stderr: "fatal: invalid reference: nope", exitCode: 128 });
const query = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params).toString()}`;

describe("worktree routes", () => {
  it("names what is missing, and refuses what it cannot read", async () => {
    const said = async (opts: { method: "GET" | "POST" | "PUT" | "DELETE"; url: string; payload?: Record<string, unknown> }) => {
      const res = await app.inject(opts);
      return [res.statusCode, res.json().error];
    };
    expect(await said({ method: "POST", url: "/api/worktrees", payload: {} })).toEqual([400, "projectId and branch required"]);
    expect(await said({ method: "POST", url: "/api/worktrees", payload: { projectId, branch: 7 } })).toEqual([400, "branch must be text"]);
    expect(await said({ method: "DELETE", url: "/api/worktrees" })).toEqual([400, "worktreePath required"]);
    expect(await said({ method: "POST", url: "/api/worktrees/cleanup", payload: { paths: [] } })).toEqual([400, "paths required"]);
    expect(await said({ method: "GET", url: query("/api/worktrees/cleanup", { probe: "maybe" }) })).toEqual([400, "probe must be true or false"]);
    expect(await said({ method: "GET", url: query("/api/branches", { projectId: "ghost" }) })).toEqual([404, "project not found"]);
    expect(await said({ method: "GET", url: "/api/worktrees?scope=nope" })).toEqual([400, expect.stringContaining("invalid query: scope")]);
  });

  it("answers git's refusal as a 502 in git's words, and a tree that exists as a 409", async () => {
    gitAnswers = refused;
    const create = (branch: string) =>
      app.inject({ method: "POST", url: "/api/worktrees", payload: { projectId, branch, base: "nope" } });
    const git = await create("feat/x");
    expect(git.statusCode).toBe(502);
    expect(git.json().error).toContain("fatal: invalid reference: nope");
    await mkdir(join(dir, "wt", "feat-taken"), { recursive: true });
    const taken = await create("feat/taken");
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toMatch(/worktree already exists/);
  });

  it("says which folder it could not create, and why", async () => {
    await writeFile(join(dir, "taken"), "");
    await app.cm.store.saveProject({ id: "p2", name: "P", repoPath: dir, worktreeRoot: "taken", subApps: [], createdAt: 1 });
    const res = await app.inject({ method: "POST", url: "/api/worktrees", payload: { projectId: "p2", branch: "feat/x" } });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe(`Could not create ${join(dir, "taken")}: a file with that name is in the way`);
  });

  it("answers a bug as a logged 500 without its message, not as git having failed", async () => {
    resetLoggingForTest({});
    const logs = captureLogs({ level: "error" });
    vi.spyOn(app.services.worktrees, "listBranches").mockRejectedValue(new TypeError("undefined is not iterable"));
    const res = await app.inject({ method: "GET", url: query("/api/branches", { projectId }) });
    logs.restore();
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe(UNEXPECTED_ERROR_MESSAGE);
    expect(logs.records.find((r) => r.reqId === res.json().requestId)?.err).toMatchObject({ name: "TypeError" });
  });

  it("saves a file, and says why when it will not", async () => {
    const put = (payload: Record<string, unknown>) =>
      app.inject({ method: "PUT", url: "/api/worktrees/file", payload: { worktreePath: dir, ...payload } });
    expect((await put({ relPath: "notes/a.md", content: "" })).json()).toEqual({ path: "notes/a.md", size: 0 });
    expect((await put({ relPath: "notes/a.md" })).json().error).toBe("content required");
    const outside = await put({ relPath: "../a.md", content: "x" });
    expect(outside.statusCode).toBe(400);
    const big = await put({ relPath: "big.txt", content: "x".repeat(3 * 1024 * 1024) });
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toMatch(/file too large/);
    const folder = await app.inject({ method: "GET", url: query("/api/worktrees/file", { worktreePath: dir, relPath: "notes" }) });
    expect([folder.statusCode, folder.json().error]).toEqual([400, "notes is a folder"]);
  });
});
