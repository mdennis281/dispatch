/**
 * Scheduled chats — list, author, delete, and run now.
 *
 *   GET    /api/projects/:id/schedules            → SchedulesResponse
 *   PUT    /api/projects/:id/schedules/:sid       → write `.dispatch/schedules/<sid>.md`
 *   DELETE /api/projects/:id/schedules/:sid       → remove it (and this instance's run state)
 *   POST   /api/projects/:id/schedules/:sid/run   → start a run now → { chatId }
 *
 * The file is the source of truth. Every write reloads the project's config
 * right away so the response (and the runner's next tick) reflects it, rather
 * than waiting on the file watcher to notice.
 */
import type { FastifyInstance } from "fastify";
import type { ProjectPaths } from "@dispatch/cli/core";
import * as z from "zod";
import {
  checkCron,
  HttpError,
  ScheduleInputSchema,
  SCHEDULE_ID_RE,
  serverTimeZone,
  type SchedulesResponse,
} from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";
import { parseBody, parseParams, ValidationError } from "../http/validate.js";
import { configPathsFor } from "../services/config-location.js";
import { deleteScheduleFile, writeScheduleFile } from "../services/schedule-files.js";
import { logger } from "../log.js";

const log = logger("schedules");

type InProject = { Params: { id: string } };
type OfSchedule = { Params: { id: string; sid: string } };

/** The id names a file, so it is refused here in words before anything builds a path from it. */
const SchedulePath = z.object({
  id: z.string(),
  sid: z.string().regex(SCHEDULE_ID_RE, "Schedule id must be lowercase letters, digits and dashes."),
});
/** The id comes from the path. */
const ScheduleBody = ScheduleInputSchema.omit({ id: true });

export function registerScheduleRoutes(app: FastifyInstance): void {
  const { store } = app.cm;

  const list = async (projectId: string): Promise<SchedulesResponse> => {
    const { scheduleRunner, projectConfig } = app.services;
    const loaded = projectConfig.get(projectId) ?? (await projectConfig.reload(projectId).catch(() => null));
    return {
      schedules: await scheduleRunner.list(projectId),
      active: scheduleRunner.active,
      serverTimeZone: serverTimeZone(),
      errors: (loaded?.errors ?? [])
        .filter((e) => e.scope === "schedule")
        .map((e) => ({ ...(e.file ? { file: e.file } : {}), message: e.message })),
    };
  };

  /** Where the project's config is, or will be once something is written to it. */
  const pathsOf = async (projectId: string): Promise<ProjectPaths> => {
    const project = await projectOr404(store, projectId);
    const paths = configPathsFor(project, store.projectConfigDir(project.id));
    if (!paths) {
      throw new HttpError(400, "This project's repo path is not usable, so there is nowhere to write its config.");
    }
    return paths;
  };

  app.get<InProject>("/api/projects/:id/schedules", async (req) => {
    const project = await projectOr404(store, req.params.id);
    return list(project.id);
  });

  app.put<OfSchedule>("/api/projects/:id/schedules/:sid", async (req) => {
    const { id, sid } = parseParams(req, SchedulePath);
    const input = { ...parseBody(req, ScheduleBody), id: sid };
    // Checked here as well as at load, so a bad cron is a 400 on save rather
    // than a config error discovered after the human has walked away.
    const cron = checkCron(input.cron, input.timezone);
    if (!cron.ok) throw new ValidationError(`cron "${input.cron}": ${cron.error}`);

    await writeScheduleFile(await pathsOf(id), input);
    await app.services.projectConfig.reload(id);
    return list(id);
  });

  app.delete<OfSchedule>("/api/projects/:id/schedules/:sid", async (req) => {
    const { id, sid } = parseParams(req, SchedulePath);
    if (!(await deleteScheduleFile(await pathsOf(id), sid))) throw new HttpError(404, "schedule not found");
    // Past runs are left alone: they are ordinary chats now, and deleting a
    // schedule is not asking to lose what it found.
    await store.deleteScheduleState(id, sid)
      .catch(log.swallow("schedule state not deleted with its schedule", { projectId: id, scheduleId: sid }));
    await app.services.projectConfig.reload(id);
    return list(id);
  });

  app.post<OfSchedule>("/api/projects/:id/schedules/:sid/run", async (req) => {
    const project = await projectOr404(store, req.params.id);
    return app.services.scheduleRunner.runNow(project.id, req.params.sid);
  });
}
