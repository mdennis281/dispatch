/**
 * REST CRUD for projects. A project = one repo with many subApps.
 *   GET    /api/projects            → Project[]
 *   POST   /api/projects            → create (id/createdAt/subApps defaulted)
 *   GET    /api/projects/:id        → Project | 404
 *   PUT    /api/projects/:id        → replace/merge
 *   DELETE /api/projects/:id        → 204
 *   GET    /api/projects/:id/worktrees → WorktreeInfo[] (live `git worktree list`)
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { ProjectSchema } from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";
import { parseBody } from "../http/validate.js";
import { createProject } from "../services/project-create.js";

/** Any object: which fields are right depends on what the project has already, or on defaults. */
const AnyFields = z.record(z.string(), z.unknown());

type ProjectParams = { Params: { id: string } };

export function registerProjectRoutes(app: FastifyInstance): void {
  const { store, bus } = app.cm;
  const { worktrees, projectConfigArchive } = app.services;

  app.get("/api/projects", async () => store.listProjects());

  // The create itself is `createProject` — shared with the `project_create`
  // manager tool so an agent creating a project gets exactly what Add project does.
  app.post("/api/projects", async (req, reply) => {
    const saved = await createProject(
      { store, bus, git: app.services.git, projectConfigArchive },
      parseBody(req, AnyFields),
    );
    return reply.code(201).send(saved);
  });

  app.get<ProjectParams>("/api/projects/:id", async (req) => projectOr404(store, req.params.id));

  app.put<ProjectParams>("/api/projects/:id", async (req) => {
    const fields = parseBody(req, AnyFields);
    const existing = await store.getProject(req.params.id);
    // Checked once merged: the body alone is a patch, and may leave out what
    // the stored record already has.
    const merged = parseBody({ body: {
      subApps: [],
      createdAt: existing?.createdAt ?? Date.now(),
      ...existing,
      ...fields,
      id: req.params.id,
    } }, ProjectSchema);
    const saved = await store.saveProject(merged);
    bus.publish({ type: "project-update", project: saved });
    return saved;
  });

  app.delete<ProjectParams>("/api/projects/:id", async (req, reply) => {
    await store.deleteProject(req.params.id);
    return reply.code(204).send();
  });

  app.get<ProjectParams>("/api/projects/:id/worktrees", async (req) =>
    worktrees.list(await projectOr404(store, req.params.id)));
}
