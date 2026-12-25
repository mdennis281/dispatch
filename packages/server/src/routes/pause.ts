/**
 * REST for the global pause.
 *   GET  /api/scheduler       → SchedulerSnapshot (running, queued, pause state)
 *   POST /api/pause           → interrupt every live turn and hold the queue
 *   POST /api/pause/kill      → kill every chat's processes (paused only)
 *   POST /api/pause/resume    → note each interrupted chat, then re-open the queue
 *   POST /api/pause/projects/:projectId        → pause one project's chats
 *   POST /api/pause/projects/:projectId/resume → lift that project's pause
 *   POST /api/pause/chats/:chatId              → pause one chat
 *   POST /api/pause/chats/:chatId/resume       → lift that chat's pause
 *   POST /api/pause/scoped/resume-all          → lift every project and chat pause
 *   POST /api/scheduler/run/:chatId → admit one queued chat now, past the cap
 *
 * The snapshot is also pushed as a `scheduler` bus event on every change, so
 * this GET is only the initial load.
 */
import type { FastifyInstance } from "fastify";
import { HttpError } from "@dispatch/shared";
import { chatOr404, projectOr404 } from "../http/lookups.js";

type OfChat = { Params: { chatId: string } };
type OfProject = { Params: { projectId: string } };

export function registerPauseRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { pause } = app.services;

  app.get("/api/scheduler", async () => pause.snapshot());

  app.post("/api/pause", async () => ({ paused: await pause.pause() }));

  app.post("/api/pause/kill", async () => pause.killProcesses());

  app.post("/api/pause/resume", async () => pause.resume());

  app.post("/api/pause/scoped/resume-all", async () => pause.resumeAllScoped());

  app.post<OfChat>("/api/pause/chats/:chatId", async (req) => {
    const chat = await chatOr404(store, req.params.chatId);
    return { paused: await pause.pauseChat(chat.id) };
  });

  app.post<OfChat>("/api/pause/chats/:chatId/resume", async (req) => pause.resumeChat(req.params.chatId));

  app.post<OfProject>("/api/pause/projects/:projectId", async (req) => {
    const project = await projectOr404(store, req.params.projectId);
    return { paused: await pause.pauseProject(project.id) };
  });

  app.post<OfProject>("/api/pause/projects/:projectId/resume", async (req) => pause.resumeProject(req.params.projectId));

  app.post<OfChat>("/api/scheduler/run/:chatId", async (req) => {
    if (pause.runNow(req.params.chatId)) return { ok: true };
    // Not queued (it already started, or never was) or the app is paused.
    throw new HttpError(409, "That chat is not waiting in the queue — or everything is paused.");
  });
}
