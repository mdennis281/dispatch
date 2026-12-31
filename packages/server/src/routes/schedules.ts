/**
 * Scheduled chats — list, author, delete, and run now.
 *
 *   GET    /api/projects/:id/schedules            → SchedulesResponse
 *   PUT    /api/projects/:id/schedules/:sid       → write `.dispatch/schedules/<sid>.md`
 *   DELETE /api/projects/:id/schedules/:sid       → remove it (and this instance's run state)
 *   POST   /api/projects/:id/schedules/:sid/run   → start a run now → { chatId }
 *
 * What a write does is services/schedule-editor.ts, shared with the agents' tools.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { ScheduleInputSchema, SCHEDULE_ID_RE } from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";
import { parseBody, parseParams } from "../http/validate.js";
import { createScheduleEditor } from "../services/schedule-editor.js";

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
  const editor = () => {
    const { projectConfig, scheduleRunner } = app.services;
    return createScheduleEditor({ store, projectConfig, scheduleRunner });
  };

  app.get<InProject>("/api/projects/:id/schedules", async (req) => {
    const project = await projectOr404(store, req.params.id);
    return editor().list(project.id);
  });

  app.put<OfSchedule>("/api/projects/:id/schedules/:sid", async (req) => {
    const { id, sid } = parseParams(req, SchedulePath);
    return editor().write(id, { ...parseBody(req, ScheduleBody), id: sid });
  });

  app.delete<OfSchedule>("/api/projects/:id/schedules/:sid", async (req) => {
    const { id, sid } = parseParams(req, SchedulePath);
    return editor().remove(id, sid);
  });

  app.post<OfSchedule>("/api/projects/:id/schedules/:sid/run", async (req) => {
    const project = await projectOr404(store, req.params.id);
    return app.services.scheduleRunner.runNow(project.id, req.params.sid);
  });
}
