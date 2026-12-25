/** The running server itself: restart, update, pause, and the traces it keeps for debugging. */
import type {
  UpdateStatus,
  RestartResumeStatus,
  SchedulerSnapshot,
  PauseState,
  UpdateChannel,
} from "@dispatch/shared";
import {
  RestartResumeStatusSchema,
  SchedulerSnapshotSchema,
  UpdateStatusSchema,
} from "@dispatch/shared";
import { get, post, put } from "./http.js";

/* stop the whole app (see routes/shutdown.ts) */
export const shutdown = () => post<{ ok: boolean; error?: string }>("/api/shutdown");

/* stop and have the launcher start it again (see routes/shutdown.ts) */
export const restart = {
  status: () => get<{ supported: boolean; error?: string }>("/api/restart"),
  request: (resumeAgents: boolean) =>
    post<{ ok: boolean; error?: string }>("/api/restart", { resumeAgents }),
};

/* in-app release updates (see routes/update.ts) */
export const update = {
  get: () => get<UpdateStatus>("/api/update", UpdateStatusSchema),
  /** Force a fresh GitHub check now (the "Check now" link). */
  check: () => post<UpdateStatus>("/api/update/check", undefined, UpdateStatusSchema),
  /** Subscribe to a channel. Answers with the new channel's head already resolved. */
  setChannel: (channel: UpdateChannel) =>
    put<UpdateStatus>("/api/update/channel", { channel }, UpdateStatusSchema),
  /**
   * Launch the installer. The server goes down moments after this answers.
   * `tag` names the channel head explicitly, which is the only way to ask for
   * a step-back — the server refuses any tag that is not that head. The
   * answer's `tag`/`version` are what is ACTUALLY being installed: the server
   * re-resolves the head on the way in, so they can be newer than what the
   * card that was clicked showed.
   */
  install: (tag?: string) =>
    post<{ ok: boolean; tag?: string; version?: string | null; error?: string }>(
      "/api/update/install",
      tag ? { tag } : undefined,
    ),
};

/* the global pause — see server/src/services/pause.ts */
export const scheduler = {
  get: () => get<SchedulerSnapshot>("/api/scheduler", SchedulerSnapshotSchema),
  pause: () => post<{ paused: PauseState }>("/api/pause"),
  kill: () => post<{ chatIds: string[] }>("/api/pause/kill"),
  resume: () => post<{ notified: string[] }>("/api/pause/resume"),
  pauseProject: (projectId: string) =>
    post<{ paused: PauseState }>(`/api/pause/projects/${encodeURIComponent(projectId)}`),
  resumeProject: (projectId: string) =>
    post<{ notified: string[] }>(`/api/pause/projects/${encodeURIComponent(projectId)}/resume`),
  pauseChat: (chatId: string) =>
    post<{ paused: PauseState }>(`/api/pause/chats/${encodeURIComponent(chatId)}`),
  resumeChat: (chatId: string) =>
    post<{ notified: string[] }>(`/api/pause/chats/${encodeURIComponent(chatId)}/resume`),
  resumeAllScoped: () => post<{ notified: string[] }>("/api/pause/scoped/resume-all"),
  runNow: (chatId: string) => post<{ ok: boolean }>(`/api/scheduler/run/${encodeURIComponent(chatId)}`),
};

/* what the last (deliberate) restart did to chats that were mid-turn */
export const restartResume = {
  get: () => get<RestartResumeStatus | null>("/api/restart-resume", RestartResumeStatusSchema.nullable()),
  /** The undo: interrupt every turn the server continued on its own. */
  stop: () => post<{ stopped: string[] }>("/api/restart-resume/stop"),
  dismiss: () => post<{ ok: boolean }>("/api/restart-resume/dismiss"),
};

/* interaction traces recorded by the viewport readout's tracer — see
 * lib/interactionTrace.ts. `body` is a TraceSnapshot; typed loosely here so
 * the API file doesn't import a debug module. */
export const debugTrace = {
  save: (body: unknown) => post<{ name: string }>("/api/debug/trace", body),
  list: () => get<Array<{ name: string; size: number; savedAt: string }>>("/api/debug/trace"),
  get: (name: string) => get<unknown>(`/api/debug/trace/${encodeURIComponent(name)}`),
};
