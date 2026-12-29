/**
 * A running subApp process and the lines it printed.
 */
import * as z from "zod";

export const RunnerStatusSchema = z.enum([
  "starting",
  "running",
  "stopping",
  "stopped",
  "crashed",
  "exited",
]);
export type RunnerStatus = z.infer<typeof RunnerStatusSchema>;

const ACTIVE_RUNNER_STATUSES: ReadonlySet<RunnerStatus> = new Set(["starting", "running", "stopping"]);

/**
 * Is there still a process behind this runner? `stopping` counts: it holds its
 * port until it is gone. Nine files each spelled this set out, so a new status
 * would have been live in some panels and finished in others.
 */
export function isRunnerActive(r: { status: RunnerStatus }): boolean {
  return ACTIVE_RUNNER_STATUSES.has(r.status);
}

/** A live subApp process (or docker-compose stack) under RunnerService. */
export const RunnerInstanceSchema = z.object({
  id: z.string(),
  projectId: z.string().optional(),
  chatId: z.string().optional(),
  worktreePath: z.string(),
  /** Branch the worktree is on (for display + branch-scoped tracking). */
  branch: z.string().optional(),
  subAppId: z.string(),
  kind: z.enum(["process", "docker"]).default("process"),
  pid: z.number().int().optional(),
  /** Primary allocated port after offset. */
  port: z.number().int().optional(),
  /** All allocated ports (offset-mapped from subApp.ports). */
  ports: z.array(z.number().int()).optional(),
  /** Resolved one-click URL. */
  url: z.string().optional(),
  /** True when a docker-compose stack backs this runner (needs `down` to stop). */
  usedDocker: z.boolean().optional(),
  /** Directory to run `docker compose` from — persisted so a post-restart
   *  reconcile / stop can tear the detached stack down without the live map. */
  composeDir: z.string().optional(),
  /** Compose file basename passed to `docker compose -f`. */
  composeFile: z.string().optional(),
  status: RunnerStatusSchema,
  startedAt: z.number().int().optional(),
  /** When the run reached a terminal state (used for duration/history). */
  endedAt: z.number().int().optional(),
  exitCode: z.number().int().nullable().optional(),
  /** OS signal when the process ended without an exit code. */
  exitSignal: z.string().nullable().optional(),
  /**
   * Who this runner belongs to when it is NOT a project's sub-app: a plugin's
   * managed process is `plugin:<id>`. Absent for every sub-app runner, so the
   * project/chat panels keep filtering on `projectId`/`chatId` unchanged while
   * the process roster can group these under their plugin.
   */
  owner: z.string().optional(),
  /**
   * The record describes a process ANOTHER instance spawned and this one only
   * found listening on its declared port (a `singleton: true` plugin process —
   * stable and dev load the same plugin). There is no pid and no child handle,
   * so `stop()` marks it stopped without killing anything.
   */
  adopted: z.boolean().optional(),
});
export type RunnerInstance = z.infer<typeof RunnerInstanceSchema>;

/** One retained line from a subApp run's stdout/stderr transcript. */
export const RunnerLogLineSchema = z.object({
  stream: z.enum(["stdout", "stderr"]),
  line: z.string(),
  ts: z.number().int(),
});
export type RunnerLogLine = z.infer<typeof RunnerLogLineSchema>;
