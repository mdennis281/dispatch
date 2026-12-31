/**
 * Listing and changing a project's schedules: the one path under both the
 * settings pane's routes and the agents' `schedule_*` tools, so a schedule an
 * agent writes is checked the way a human's is.
 *
 * The file is the source of truth. Every write reloads the project's config
 * right away so the answer (and the runner's next tick) reflects it, rather
 * than waiting on the file watcher to notice.
 */
import type { ProjectPaths } from "@dispatch/cli/core";
import {
  checkCron,
  HttpError,
  serverTimeZone,
  type ScheduleInput,
  type SchedulesResponse,
} from "@dispatch/shared";
import { projectOr404 } from "../http/lookups.js";
import { ValidationError } from "../http/validate.js";
import { logger } from "../log.js";
import type { Store } from "../store/index.js";
import { configPathsFor } from "./config-location.js";
import type { ProjectConfigService } from "./project-config.js";
import { deleteScheduleFile, writeScheduleFile } from "./schedule-files.js";
import type { ScheduleRunner } from "./schedule-runner.js";

const log = logger("schedules");

export interface ScheduleEditorDeps {
  store: Store;
  projectConfig: ProjectConfigService;
  scheduleRunner: ScheduleRunner;
}

export interface ScheduleEditor {
  list(projectId: string): Promise<SchedulesResponse>;
  /** Write one schedule whole. Throws a 400 on a cron that can't run. */
  write(projectId: string, input: ScheduleInput): Promise<SchedulesResponse>;
  /** Throws a 404 when there is no such file. */
  remove(projectId: string, scheduleId: string): Promise<SchedulesResponse>;
}

export function createScheduleEditor({ store, projectConfig, scheduleRunner }: ScheduleEditorDeps): ScheduleEditor {
  const list = async (projectId: string): Promise<SchedulesResponse> => {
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

  return {
    list,
    async write(projectId, input) {
      // Checked here as well as at load, so a bad cron is refused on save rather
      // than a config error discovered after whoever wrote it has walked away.
      const cron = checkCron(input.cron, input.timezone);
      if (!cron.ok) throw new ValidationError(`cron "${input.cron}": ${cron.error}`);
      await writeScheduleFile(await pathsOf(projectId), input);
      await projectConfig.reload(projectId);
      return list(projectId);
    },
    async remove(projectId, scheduleId) {
      if (!(await deleteScheduleFile(await pathsOf(projectId), scheduleId))) throw new HttpError(404, "schedule not found");
      // Past runs are left alone: they are ordinary chats now, and deleting a
      // schedule is not asking to lose what it found.
      await store.deleteScheduleState(projectId, scheduleId)
        .catch(log.swallow("schedule state not deleted with its schedule", { projectId, scheduleId }));
      await projectConfig.reload(projectId);
      return list(projectId);
    },
  };
}
