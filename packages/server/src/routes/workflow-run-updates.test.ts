/**
 * That each request which reads or starts a GitHub Actions run has it followed,
 * through the real app. What following one does is in workflow-run-watcher.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Project, WorkflowRun } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";

const REPO = "acme/widgets";
const live: WorkflowRun = { id: 2, name: "CI", workflowId: 7, status: "in_progress", conclusion: null };

let dir: string;
let app: FastifyInstance;
let said: string[];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-run-updates-"));
  const store = new Store(join(dir, "data"), join(dir, "config"));
  const bus = new EventBus();
  app = await buildApp({ store, bus, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  await store.saveProject({ id: "p1", name: "p1", repoPath: dir, worktreeRoot: "wt", subApps: [], createdAt: 1 } as Project);
  bus.on("workflow-update", (e) => said.push(`${e.projectId} #${e.run.id} ${e.run.status}`));
});

beforeEach(() => {
  said = [];
  const { github, ci, prRegistry, workflowRunWatcher } = app.services;
  vi.spyOn(github, "repoForProject").mockResolvedValue(REPO);
  vi.spyOn(github, "listRuns").mockResolvedValue([live]);
  vi.spyOn(github, "listWorkflows").mockResolvedValue([{ id: 7, name: "CI", path: ".github/workflows/ci.yml" }]);
  vi.spyOn(github, "dispatch").mockResolvedValue();
  vi.spyOn(github, "rerunFailedChecks").mockResolvedValue([4, 5]);
  vi.spyOn(prRegistry, "refresh").mockResolvedValue(null);
  vi.spyOn(ci, "repo").mockResolvedValue(REPO);
  vi.spyOn(ci, "runOfJob").mockImplementation(async (_project, jobId) => jobId * 10);
  for (const name of ["dispatch", "rerun", "rerunJob", "cancel"] as const) vi.spyOn(ci, name).mockResolvedValue();
  workflowRunWatcher.start();
});

afterEach(() => {
  app.services.workflowRunWatcher.dispose();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await removeTemp(dir);
});

it.each(["/api/github/runs?projectId=p1", "/api/github/workflows/status?projectId=p1"])(
  "announces a run that is going: GET %s", async (url) => {
    expect((await app.inject({ url })).statusCode).toBe(200);
    expect(said).toEqual(["p1 #2 in_progress"]);
  });

it.each<[string, Record<string, unknown>, number[]?]>([
  ["/api/github/action", { op: "dispatch", projectId: "p1", workflow: "ci.yml" }, []],
  ["/api/github/action", { op: "rerun", projectId: "p1", prNumber: 9 }, [4, 5]],
  ["/api/projects/p1/ci/workflows/7/dispatch", { ref: "main" }, []],
  ["/api/projects/p1/ci/runs/2/rerun", {}, [2]],
  ["/api/projects/p1/ci/runs/2/cancel", {}, [2]],
  ["/api/projects/p1/ci/jobs/3/rerun", {}, [30]],
])("looks for what it started: POST %s %j", async (url, payload, runs = []) => {
  const expected = vi.spyOn(app.services.workflowRunWatcher, "expect");
  expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(202);
  await vi.waitFor(() => expect(expected).toHaveBeenCalled());
  const [projectId, repo, runIds = []] = expected.mock.calls[0]!;
  expect([projectId, repo, runIds]).toEqual(["p1", REPO, runs]);
});
