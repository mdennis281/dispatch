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
import type { FastifyInstance, FastifyReply } from "fastify";
import { GhActionSchema } from "@dispatch/shared";
import { runGhAction } from "./dispatch.js";

async function repoFor(
  app: FastifyInstance,
  projectId: string | undefined,
): Promise<string | null> {
  if (!projectId) return null;
  const project = await app.cm.store.getProject(projectId);
  if (!project) return null;
  return app.services.github.repoForProject(project);
}

/** A `gh` failure is GitHub's (or the CLI's) problem, not the request's. */
function sendGhFailure(reply: FastifyReply, err: unknown): FastifyReply {
  return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
}

/**
 * The frame every read endpoint shares: no resolvable repo is the caller's 400,
 * anything `gh` throws is a 502. Eight routes each spelled this out by hand.
 */
async function withRepo(
  app: FastifyInstance,
  projectId: string | undefined,
  reply: FastifyReply,
  read: (repo: string) => Promise<unknown>,
): Promise<unknown> {
  const repo = await repoFor(app, projectId);
  if (!repo) return reply.code(400).send({ error: "valid projectId required" });
  try {
    return await read(repo);
  } catch (err) {
    return sendGhFailure(reply, err);
  }
}

export function registerGithubRoutes(app: FastifyInstance): void {
  const { github } = app.services;

  app.get<{
    Querystring: { projectId?: string; state?: string; base?: string; limit?: string };
  }>("/api/github/prs", (req, reply) =>
    withRepo(app, req.query.projectId, reply, (repo) =>
      github.prList(repo, {
        state: (req.query.state as never) ?? "open",
        base: req.query.base,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      }),
    ),
  );

  // ALL open PRs for the project — the global (not per-chat) PR view.
  app.get<{ Querystring: { projectId?: string } }>("/api/github/project-prs", (req, reply) =>
    withRepo(app, req.query.projectId, reply, (repo) => github.projectOpenPrs(repo)),
  );

  app.get<{
    Params: { number: string };
    Querystring: { projectId?: string };
  }>("/api/github/pr/:number", (req, reply) =>
    withRepo(app, req.query.projectId, reply, async (repo) => {
      const pr = await github.refreshPr(repo, Number(req.params.number));
      return pr ?? reply.code(404).send({ error: "PR not found" });
    }),
  );

  // Rich detail for one PR (checks rollup + review decision + threads + counts).
  app.get<{
    Params: { number: string };
    Querystring: { projectId?: string };
  }>("/api/github/pr/:number/detail", (req, reply) =>
    withRepo(app, req.query.projectId, reply, async (repo) => {
      const pr = await github.prDetail(repo, Number(req.params.number));
      return pr ?? reply.code(404).send({ error: "PR not found" });
    }),
  );

  app.get<{ Querystring: { projectId?: string } }>("/api/github/workflows", (req, reply) =>
    withRepo(app, req.query.projectId, reply, (repo) => github.listWorkflows(repo)),
  );

  // Each workflow + its latest run — the default Actions view.
  app.get<{ Querystring: { projectId?: string } }>("/api/github/workflows/status", (req, reply) =>
    withRepo(app, req.query.projectId, reply, (repo) => github.workflowsWithLastRun(repo)),
  );

  // The workflow_dispatch input schema for a workflow (for the Run form).
  app.get<{ Querystring: { projectId?: string; workflow?: string } }>(
    "/api/github/workflows/inputs",
    (req, reply) =>
      withRepo(app, req.query.projectId, reply, async (repo) => {
        const { workflow } = req.query;
        if (!workflow) return reply.code(400).send({ error: "workflow required" });
        return github.workflowInputs(repo, workflow);
      }),
  );

  app.get<{
    Querystring: { projectId?: string; workflow?: string; branch?: string; limit?: string };
  }>("/api/github/runs", (req, reply) =>
    withRepo(app, req.query.projectId, reply, (repo) =>
      github.listRuns(repo, req.query.workflow, {
        branch: req.query.branch,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      }),
    ),
  );

  app.post("/api/github/action", async (req, reply) => {
    const parsed = GhActionSchema.safeParse({ type: "gh-action", ...(req.body ?? {}) });
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.message });
    }
    try {
      await runGhAction(app.services, parsed.data);
      return reply.code(202).send({ ok: true });
    } catch (err) {
      return sendGhFailure(reply, err);
    }
  });
}
