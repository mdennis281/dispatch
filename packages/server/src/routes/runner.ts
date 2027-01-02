/**
 * REST for subApp runners (per-worktree process/docker manager).
 *   GET    /api/runners                      → RunnerRow[]
 *   POST   /api/runners {worktreePath,subAppId,projectId?,chatId?} → start
 *   DELETE /api/runners/:id                  → stop (tree-kill)
 *   GET    /api/runners/:id/logs             → RunnerLogLine[]
 *
 * Plus the OS-level process inspector (what's actually holding a project's ports):
 *   GET    /api/projects/:id/processes       → ProjectProcess[]
 *   POST   /api/projects/:id/processes/kill {pids:number[]} → KillResult[]
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HttpError, runnerRow } from "@dispatch/shared";
import { chatOr404, projectOr404 } from "../http/lookups.js";
import { optionalText, parseBody, requiredText, ValidationError } from "../http/validate.js";
import { mergeById } from "../services/project-config.js";

const KillBody = z.object({ pids: z.array(z.int().positive()).min(1) });

const StartBody = z.object({
  subAppId: requiredText,
  worktreePath: optionalText,
  branch: optionalText,
  projectId: optionalText,
  chatId: optionalText,
});

export function registerRunnerRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { runner, processes, chatProcesses, projectConfig, worktrees } = app.services;

  app.get("/api/runners", async () => (await runner.list()).map(runnerRow));

  // OS-level process view for a project: what's LISTENING on its ports, with
  // tracked (live runner) vs orphan flags.
  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/processes",
    async (req) => processes.listForProject(req.params.id),
  );

  // Bulk kill by pid (tree-kill). Reaps orphans the runner records lost.
  app.post("/api/projects/:id/processes/kill", async (req) => {
    const { pids } = parseBody(req, KillBody);
    return chatProcesses.onPurpose(pids, () => processes.killPids(pids));
  });

  app.post("/api/runners", async (req, reply) => {
    const { subAppId, worktreePath, branch, projectId, chatId } = parseBody(req, StartBody);
    if (!worktreePath && !branch) throw new ValidationError("worktreePath or branch required");
    if (!projectId && !chatId) throw new ValidationError("projectId or chatId required");
    // The project by id, or the one the owning chat is in.
    const project = await projectOr404(store, projectId ?? (await chatOr404(store, chatId!)).projectId);
    // Resolve against the effective sub-app set a session sees: the repo's
    // `.dispatch/` config-sourced sub-apps layered over the `.data` record
    // (config wins on id; a `.data`-only sub-app survives). The config carries
    // the dev/ports/docker the runner spawns.
    const subApps = mergeById(projectConfig.getSubApps(project.id), project.subApps);
    const subApp = subApps.find((s) => s.id === subAppId);
    if (!subApp) throw new HttpError(404, "subApp not found");
    const path = worktreePath ?? (await worktrees.resolveLaunchPath(project, branch!));
    return reply.code(201).send(await runner.start(path, subApp, { projectId: project.id, chatId, branch }));
  });

  app.delete<{ Params: { id: string } }>("/api/runners/:id", async (req, reply) => {
    await runner.stop(req.params.id);
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>(
    "/api/runners/:id/logs",
    async (req) => runner.logs(req.params.id),
  );
}
