/**
 * REST for the project-level CI/CD page. One endpoint per section of the page,
 * so the client can load them independently and a failure in one (a run whose
 * artifacts 500, a log that isn't ready) never blanks the others.
 *
 *   GET  /api/projects/:projectId/ci                          → CiSummary
 *   GET  /api/projects/:projectId/ci/workflows                → CiWorkflow[]
 *   GET  /api/projects/:projectId/ci/workflows/:workflowId/dispatch → CiDispatchInfo
 *   POST /api/projects/:projectId/ci/workflows/:workflowId/dispatch { ref, inputs? } → 202
 *   GET  /api/projects/:projectId/ci/runs?workflowId&branch&event&status&page&perPage → CiRunPage
 *   GET  /api/projects/:projectId/ci/runs/:runId              → CiRun
 *   GET  /api/projects/:projectId/ci/runs/:runId/jobs         → CiJob[]
 *   GET  /api/projects/:projectId/ci/runs/:runId/artifacts    → CiArtifact[]
 *   POST /api/projects/:projectId/ci/runs/:runId/rerun        { failedOnly? } → 202
 *   POST /api/projects/:projectId/ci/runs/:runId/cancel       → 202
 *   GET  /api/projects/:projectId/ci/jobs/:jobId/logs         → CiJobLog
 *   POST /api/projects/:projectId/ci/jobs/:jobId/rerun        → 202
 *
 * Status codes carry the distinction the page renders differently: 404 the
 * project or the thing is gone, 409 the project has no CI to speak of (no
 * GitHub remote — an empty state, not an error), 502 the provider failed.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import type { Project } from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";
import { logger } from "../log.js";
import { optionalText, parseBody, parseParams, parseQuery, queryNumber, requiredText, trimmedText } from "../http/validate.js";

const pathId = z.coerce.number({ error: "must be a number above 0" })
  .int({ error: "must be a whole number above 0" })
  .positive({ error: "must be a number above 0" });
const ProjectParams = z.object({ projectId: requiredText });
const WorkflowParams = ProjectParams.extend({ workflowId: pathId });
const RunParams = ProjectParams.extend({ runId: pathId });
const JobParams = ProjectParams.extend({ jobId: pathId });

const DispatchBody = z.object({ ref: trimmedText, inputs: z.record(z.string(), z.string()).optional() });
const RerunBody = z.object({ failedOnly: z.boolean().optional() });

const position = queryNumber({ min: 1, int: true });
const RunsQuery = z.object({
  workflowId: position,
  branch: optionalText,
  event: optionalText,
  status: optionalText,
  page: position,
  perPage: position,
});

/** The provider took it. What it does next shows in the run list. */
const ACCEPTED = { ok: true };

export function registerCiRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { ci, workflowRunWatcher } = app.services;
  const projectOf = ({ projectId }: { projectId: string }): Promise<Project> => projectOr404(store, projectId);
  /** The provider took a change to a run: have it followed, so every open window sees what comes of it. */
  const follow = (project: Project, runId?: number | Promise<number | undefined>): void =>
    void Promise.all([ci.repo(project), runId]).then(
      ([repo, run]) => workflowRunWatcher.expect(project.id, repo, run === undefined ? [] : [run]),
      logger("ci").swallow("workflow runs not followed", { projectId: project.id }),
    );

  app.get("/api/projects/:projectId/ci", async (req) =>
    ci.summary(await projectOf(parseParams(req, ProjectParams))));

  app.get("/api/projects/:projectId/ci/workflows", async (req) =>
    ci.workflows(await projectOf(parseParams(req, ProjectParams))));

  app.get("/api/projects/:projectId/ci/workflows/:workflowId/dispatch", async (req) => {
    const params = parseParams(req, WorkflowParams);
    return ci.dispatchInfo(await projectOf(params), params.workflowId);
  });

  app.post("/api/projects/:projectId/ci/workflows/:workflowId/dispatch", async (req, reply) => {
    const params = parseParams(req, WorkflowParams);
    const { ref, inputs } = parseBody(req, DispatchBody);
    const project = await projectOf(params);
    await ci.dispatch(project, params.workflowId, ref, inputs);
    follow(project);
    return reply.code(202).send(ACCEPTED);
  });

  app.get("/api/projects/:projectId/ci/runs", async (req) => {
    const params = parseParams(req, ProjectParams);
    const filter = parseQuery(req, RunsQuery);
    return ci.runs(await projectOf(params), filter);
  });

  app.get("/api/projects/:projectId/ci/runs/:runId", async (req) => {
    const params = parseParams(req, RunParams);
    return ci.run(await projectOf(params), params.runId);
  });

  app.get("/api/projects/:projectId/ci/runs/:runId/jobs", async (req) => {
    const params = parseParams(req, RunParams);
    return ci.jobs(await projectOf(params), params.runId);
  });

  app.get("/api/projects/:projectId/ci/runs/:runId/artifacts", async (req) => {
    const params = parseParams(req, RunParams);
    return ci.artifacts(await projectOf(params), params.runId);
  });

  app.post("/api/projects/:projectId/ci/runs/:runId/rerun", async (req, reply) => {
    const params = parseParams(req, RunParams);
    const { failedOnly } = parseBody(req, RerunBody);
    const project = await projectOf(params);
    await ci.rerun(project, params.runId, { failedOnly });
    follow(project, params.runId);
    return reply.code(202).send(ACCEPTED);
  });

  app.post("/api/projects/:projectId/ci/runs/:runId/cancel", async (req, reply) => {
    const params = parseParams(req, RunParams);
    const project = await projectOf(params);
    await ci.cancel(project, params.runId);
    follow(project, params.runId);
    return reply.code(202).send(ACCEPTED);
  });

  app.get("/api/projects/:projectId/ci/jobs/:jobId/logs", async (req) => {
    const params = parseParams(req, JobParams);
    return ci.jobLog(await projectOf(params), params.jobId);
  });

  app.post("/api/projects/:projectId/ci/jobs/:jobId/rerun", async (req, reply) => {
    const params = parseParams(req, JobParams);
    const project = await projectOf(params);
    await ci.rerunJob(project, params.jobId);
    // Without the answer a recent run is still found in the list.
    follow(project, ci.runOfJob(project, params.jobId)
      .catch(logger("ci").fallback(undefined, "run of a job not read", { projectId: project.id })));
    return reply.code(202).send(ACCEPTED);
  });
}
