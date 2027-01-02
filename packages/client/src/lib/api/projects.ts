/** Projects, their config directory, and the chats a project starts by itself. */
import type {
  ScheduleInput,
  SchedulesResponse,
  Project,
  Chat,
  WorktreeInfo,
  ProjectRetention,
  ProjectActivity,
  ProjectConfigResult,
  ProjectPulse,
  HomeWindow,
  ProjectConfigLocation,
  WorkflowConfig,
  LaunchAgentTaskInput,
  MessagePart,
  HarnessKind,
  Effort,
  ShellTranscriptFilter,
  SidebarLayout,
  IssueConfig,
} from "@dispatch/shared";
import {
  ProjectActivitySchema,
  ProjectConfigResultSchema,
  ProjectPulseSchema,
  ProjectSchema,
  SchedulesResponseSchema,
  WorktreeInfoSchema,
} from "@dispatch/shared";
import { BASE, get, post, put, del, route } from "./http.js";

/**
 * The project layer of every layered setting, as ONE patch to the manifest:
 * absent = untouched, `null` = remove the key (inherit from the app), a value
 * = pin it for the repo. Mirrors `ProjectDefaultsPatchSchema` server-side.
 */
export interface ProjectDefaultsPatch {
  defaults?: {
    harness?: HarnessKind | null;
    mode?: string | null;
    effort?: Effort | null;
    model?: string | null;
    showInjectedContext?: boolean | null;
    shellFilter?: ShellTranscriptFilter | null;
    terminalBackend?: string | null;
    terminalLocations?: string[] | null;
  };
  spawnChat?: { autoApprove?: boolean | null };
}

/* projects */
export const projects = {
  list: () => get<Project[]>("/api/projects", ProjectSchema.array()),
  get: (id: string) => get<Project>(route`/api/projects/${id}`, ProjectSchema),
  /** The last month of its trunk, for its Home page. Slow the first time after a start: git diffs every commit. */
  pulse: (id: string) => get<ProjectPulse>(route`/api/projects/${id}/pulse`, ProjectPulseSchema),
  /** Which of its chats were active when. A GET, so that a viewer's Home page has it too. */
  activity: (id: string, window: HomeWindow) =>
    get<ProjectActivity>(route`/api/projects/${id}/activity?window=${window}`, ProjectActivitySchema),
  /**
   * Create a project. `initRepo` additionally creates the directory and
   * `git init`s it — for the case where the human is STARTING a project
   * rather than adopting one. Ignored when the path already exists.
   */
  create: (body: Partial<Project> & { initRepo?: boolean }) =>
    post<Project>("/api/projects", body, ProjectSchema),
  update: (id: string, body: Partial<Project>) =>
    put<Project>(route`/api/projects/${id}`, body, ProjectSchema),
  remove: (id: string) => del<void>(`/api/projects/${id}`),
  worktrees: (id: string) =>
    get<WorktreeInfo[]>(route`/api/projects/${id}/worktrees`, WorktreeInfoSchema.array()),
};

/* self-contained project config (the repo's `.dispatch/`, or the external one) */
export const projectConfig = {
  /** The loaded config + errors (cached load, or a fresh one). */
  get: (projectId: string) =>
    get<ProjectConfigResult>(route`/api/projects/${projectId}/config`, ProjectConfigResultSchema),
  /** Re-read the config dir from disk (sync store + broadcast). */
  reload: (projectId: string) =>
    post<ProjectConfigResult>(route`/api/projects/${projectId}/config/reload`, undefined, ProjectConfigResultSchema),
  /**
   * Save the workflow block. The server routes it to `project.yaml` when the
   * repo has one (else the `.data` record) and reports which, so the UI can
   * say where the change landed instead of guessing.
   */
  saveWorkflow: (projectId: string, workflow: WorkflowConfig) =>
    put<{ target: "manifest" | "store"; project: Project; manifestPath?: string }>(
      `/api/projects/${projectId}/config/workflow`,
      workflow,
    ),
  saveShellFilter: (projectId: string, shellFilter: ShellTranscriptFilter | undefined) =>
    put<{ target: "manifest" | "store"; project: Project; manifestPath?: string }>(
      `/api/projects/${projectId}/config/shell-filter`,
      { shellFilter: shellFilter ?? null },
    ),
  /**
   * Patch the manifest's `defaults` / `spawnChat.autoApprove` — the project
   * layer. Manifest-only: a project with no config dir is refused, and the
   * pane says so, rather than the write landing somewhere a reload ignores.
   */
  saveDefaults: (projectId: string, patch: ProjectDefaultsPatch) =>
    put<{ target: "manifest"; project: Project; manifestPath?: string }>(
      `/api/projects/${projectId}/config/defaults`,
      patch,
    ),
  /**
   * Replace (or with `null`, remove) the manifest's `retention:` block — the
   * load cap and this project's share of each browser's artifact cache.
   */
  saveRetention: (projectId: string, block: ProjectRetention | null) =>
    put<{ target: "manifest"; project: Project; manifestPath?: string }>(
      `/api/projects/${projectId}/config/retention`,
      block,
    ),
  /** Replace the project's sidebar layout, or with `null` go back to the app's. */
  saveSidebar: (projectId: string, layout: SidebarLayout | null) =>
    put<{ target: "manifest" | "store"; project: Project; manifestPath?: string }>(
      `/api/projects/${projectId}/config/sidebar`,
      layout,
    ),
  /**
   * Replace (or with `null`, remove) the manifest's `issues:` block. Manifest-
   * only, like `saveDefaults`.
   */
  saveIssues: (projectId: string, block: IssueConfig | null) =>
    put<{ target: "manifest"; project: Project; manifestPath?: string }>(
      `/api/projects/${projectId}/config/issues`,
      block,
    ),
  /** Derive a config dir from the project's `.data` record. */
  scaffold: (projectId: string, force?: boolean) =>
    post<{ created: boolean; sourceDir: string; files: string[]; result: ProjectConfigResult }>(
      `/api/projects/${projectId}/config/scaffold`,
      { force },
    ),
  /** Delete one config file/dir (path relative to the config dir), then reload. */
  deleteItem: (projectId: string, rel: string) =>
    del<ProjectConfigResult>(
      route`/api/projects/${projectId}/config/item?rel=${encodeURIComponent(rel)}`,
      undefined,
      ProjectConfigResultSchema,
    ),
  /**
   * Move the config dir between the repo and the install's own config root,
   * copying the tree across. The source is left on disk — going repo →
   * external the files are also tracked in git, and removing tracked files is
   * a commit the human writes, not one the app makes behind their back.
   */
  setLocation: (projectId: string, location: ProjectConfigLocation) =>
    post<{
      moved: boolean;
      from: string;
      sourceDir: string;
      files: string[];
      result: ProjectConfigResult;
    }>(`/api/projects/${projectId}/config/location`, { location }),
  /** A GET URL that downloads the project's `.dispatch` archive. */
  exportUrl: (projectId: string) => `${BASE}/api/projects/${projectId}/config/export`,
  /** Import an archive (base64) into the project's config dir, then reload. */
  import: (projectId: string, data: string) =>
    post<{ sourceDir: string; files: string[]; result: ProjectConfigResult }>(
      `/api/projects/${projectId}/config/import`,
      { data },
    ),
};

/** Scheduled chats (see routes/schedules.ts). Every write returns the fresh list. */
export const schedules = {
  list: (projectId: string) =>
    get<SchedulesResponse>(route`/api/projects/${encodeURIComponent(projectId)}/schedules`, SchedulesResponseSchema),
  /** Create or overwrite `.dispatch/schedules/<id>.md`. The id comes from the path, not the body. */
  save: (projectId: string, input: ScheduleInput) =>
    put<SchedulesResponse>(
      route`/api/projects/${encodeURIComponent(projectId)}/schedules/${encodeURIComponent(input.id)}`,
      input,
      SchedulesResponseSchema,
    ),
  remove: (projectId: string, scheduleId: string) =>
    del<SchedulesResponse>(
      route`/api/projects/${encodeURIComponent(projectId)}/schedules/${encodeURIComponent(scheduleId)}`,
      undefined,
      SchedulesResponseSchema,
    ),
  /** Start a run now, regardless of cadence or which instance this is. */
  run: (projectId: string, scheduleId: string) =>
    post<{ chatId: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/schedules/${encodeURIComponent(scheduleId)}/run`,
    ),
};

/* agent tasks — "describe it, an agent does it" (config authoring, commit sweep) */
export const tasks = {
  /**
   * Launch a task: spawns a chat, sends it the composed briefing, and returns
   * it (with the prompt's authorship breakdown) so the caller can focus it.
   * One call for every task — the id selects the server-side briefing.
   */
  launch: (projectId: string, input: LaunchAgentTaskInput) =>
    post<{ chat: Chat; prompt: string; parts: MessagePart[] }>(
      `/api/projects/${projectId}/tasks`,
      input,
    ),
};
