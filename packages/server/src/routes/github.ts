/**
 * REST for the GitHub control plane. Read endpoints resolve owner/repo from a
 * projectId; the single action endpoint reuses the exact `gh-action` dispatcher
 * the WS layer uses (ship/merge/hold/label/rerun/resolve-thread/review/dispatch/
 * refresh), so REST and WS never drift.
 *   GET  /api/github/prs?projectId=&state=      → PRInfo[]
 *   GET  /api/github/project-prs?projectId=     → PRInfo[] (all open, global view)
 *   GET  /api/github/pr/:number?projectId=      → PRInfo (enriched) | 404
 *   GET  /api/github/pr/:number/detail?projectId= → PRInfo (rich detail) | 404
 *   GET  /api/github/workflows?projectId=       → WorkflowDef[]
 *   GET  /api/github/workflows/status?projectId= → WorkflowWithLastRun[]
 *   GET  /api/github/workflows/inputs?projectId=&workflow= → WorkflowInput[]
 *   GET  /api/github/runs?projectId=&workflow=&branch= → WorkflowRun[]
 *   POST /api/github/action { GhAction body }   → 202 (events stream over WS)
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { GhActionSchema, HttpError, type PRInfo } from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";
import { optionalText, parseBody, parseParams, parseQuery, queryNumber, requiredText } from "../http/validate.js";
import { runGhAction } from "../services/gh-actions.js";

const PR_STATES = ["open", "closed", "merged", "all"] as const;
const limit = queryNumber({ min: 1, int: true });

const RepoQuery = z.object({ projectId: requiredText });
const PrsQuery = RepoQuery.extend({
  // Empty reads as absent here, as it does everywhere else a query is read.
  state: optionalText.pipe(z.enum(PR_STATES).default("open")),
  base: optionalText,
  limit,
});
const InputsQuery = RepoQuery.extend({ workflow: requiredText });
const RunsQuery = RepoQuery.extend({ workflow: optionalText, branch: optionalText, limit });
const PrParams = z.object({
  number: z.coerce.number({ error: "must be a PR number" })
    .int({ error: "must be a PR number" })
    .positive({ error: "must be a PR number" }),
});
const ActionBody = GhActionSchema.omit({ type: true });

const found = (pr: PRInfo | null): PRInfo => {
  if (!pr) throw new HttpError(404, "PR not found");
  return pr;
};

export function registerGithubRoutes(app: FastifyInstance): void {
  const { github, workflowRunWatcher } = app.services;
  const repoOf = async ({ projectId }: { projectId: string }): Promise<string> =>
    github.repoForProject(await projectOr404(app.cm.store, projectId));

  app.get("/api/github/prs", async (req) => {
    const { state, base, limit, ...of } = parseQuery(req, PrsQuery);
    return github.prList(await repoOf(of), { state, base, limit });
  });

  // ALL open PRs for the project — the global (not per-chat) PR view.
  app.get("/api/github/project-prs", async (req) =>
    github.projectOpenPrs(await repoOf(parseQuery(req, RepoQuery))));

  app.get("/api/github/pr/:number", async (req) => {
    const { number } = parseParams(req, PrParams);
    const of = parseQuery(req, RepoQuery);
    return found(await github.refreshPr(await repoOf(of), number, of));
  });

  // Rich detail for one PR (checks rollup + review decision + threads + counts).
  app.get("/api/github/pr/:number/detail", async (req) => {
    const { number } = parseParams(req, PrParams);
    return found(await github.prDetail(await repoOf(parseQuery(req, RepoQuery)), number));
  });

  app.get("/api/github/workflows", async (req) =>
    github.listWorkflows(await repoOf(parseQuery(req, RepoQuery))));

  // Each workflow + its latest run — the default Actions view.
  app.get("/api/github/workflows/status", async (req) => {
    const of = parseQuery(req, RepoQuery);
    const repo = await repoOf(of);
    const workflows = await github.workflowsWithLastRun(repo);
    workflowRunWatcher.seen(of.projectId, repo, workflows.flatMap((w) => w.lastRun ?? []));
    return workflows;
  });

  // The workflow_dispatch input schema for a workflow (for the Run form).
  app.get("/api/github/workflows/inputs", async (req) => {
    const { workflow, ...of } = parseQuery(req, InputsQuery);
    return github.workflowInputs(await repoOf(of), workflow);
  });

  app.get("/api/github/runs", async (req) => {
    const { workflow, branch, limit, ...of } = parseQuery(req, RunsQuery);
    const repo = await repoOf(of);
    const runs = await github.listRuns(repo, workflow, { branch, limit });
    workflowRunWatcher.seen(of.projectId, repo, runs);
    return runs;
  });

  app.post("/api/github/action", async (req, reply) => {
    await runGhAction(app.services, { type: "gh-action", ...parseBody(req, ActionBody) });
    return reply.code(202).send({ ok: true });
  });
}
