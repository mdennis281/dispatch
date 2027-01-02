/**
 * REST for the project's Home page.
 *
 *   GET /api/projects/:id/pulse             → ProjectPulse
 *   GET /api/projects/:id/activity?window=  → ProjectActivity
 *
 * The second is one query `POST /api/metrics/series` could answer. It is a route of its
 * own because that one is a POST, which an account that may only look is refused
 * (viewer-policy.ts), and this page is where switching project takes them.
 *
 * What only git and the PR registry know: see `services/project-pulse.ts` for the cost,
 * and `shared/project-pulse.ts` for why the rest of the page is not in it.
 */
import type { FastifyInstance } from "fastify";
import { HOME_WINDOW_MS, HomeWindowSchema, HttpError, isGlobalProject, type Project, type ProjectActivity } from "@dispatch/shared";
import * as z from "zod";
import { projectOr404 } from "../http/lookups.js";
import { parseQuery } from "../http/validate.js";

const ActivityQuery = z.object({ window: HomeWindowSchema });

export function registerProjectPulseRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { projectPulse, metricsReader } = app.services;

  const withHome = async (id: string): Promise<Project> => {
    const project = await projectOr404(store, id);
    // Its path is the data dir: there is no repository to read.
    if (isGlobalProject(project.id)) throw new HttpError(400, "the global project has no repository");
    return project;
  };

  app.get<{ Params: { id: string } }>("/api/projects/:id/pulse", async (req) => projectPulse.read(await withHome(req.params.id)));

  app.get<{ Params: { id: string } }>("/api/projects/:id/activity", async (req): Promise<ProjectActivity> => {
    const { window } = parseQuery(req, ActivityQuery);
    const project = await withHome(req.params.id);
    const to = Date.now();
    const from = to - HOME_WINDOW_MS[window];
    const series = await metricsReader.call("series", {
      from,
      to,
      filter: { projectId: [project.id] },
      groupBy: "chatId",
      bucket: "hour",
      // More than are drawn: reviewers and spawned chats are added to the chat they belong to.
      limit: 50,
    });
    return { from, to, series };
  });
}
