/**
 * REST for the project's Home page.
 *
 *   GET /api/projects/:id/pulse → ProjectPulse
 *
 * What only git and the PR registry know: see `services/project-pulse.ts` for the cost,
 * and `shared/project-pulse.ts` for why the rest of the page is not in it.
 */
import type { FastifyInstance } from "fastify";
import { HttpError, isGlobalProject } from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";

export function registerProjectPulseRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { projectPulse } = app.services;

  app.get<{ Params: { id: string } }>("/api/projects/:id/pulse", async (req) => {
    const project = await projectOr404(store, req.params.id);
    // Its path is the data dir: there is no repository to read.
    if (isGlobalProject(project.id)) throw new HttpError(400, "the global project has no repository");
    return projectPulse.read(project);
  });
}
