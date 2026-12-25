/** What is running on this machine: app runners, terminals, ports, and what it all costs. */
import type {
  RunnerInstance,
  RunnerRow,
  RunnerLogLine,
  RegistryQuery,
  TerminalInfo,
  ResourceSnapshot,
  SystemResources,
  ChatProcessDetail,
  TerminalBackendInfo,
  TerminalPortForward,
} from "@dispatch/shared";
import { RunnerInstanceSchema, RunnerLogLineSchema, TerminalInfoSchema } from "@dispatch/shared";
import { get, post, del, qs, route } from "./http.js";

/** An OS process LISTENING on a project's port (mirrors server ProjectProcess). */
export interface ProjectProcess {
  port: number;
  pid: number;
  name?: string;
  /** True when a runner OR a chat's shell accounts for this listener. */
  tracked: boolean;
  runnerId?: string;
  subAppId?: string;
  branch?: string;
  worktreePath?: string;
  /** How Dispatch knows about it: an app runner, a chat's shell, or not at all. */
  source: "runner" | "terminal" | "orphan";
  /** A runner's non-project owner — `plugin:<id>` for a plugin-managed process. */
  owner?: string;
  /** Chat whose shell started it (`source: "terminal"`). */
  chatId?: string;
  chatTitle?: string;
  terminalName?: string;
  /** `${chatId}::${name}` — joins a row to its shell card in the Terminals tab. */
  terminalId?: string;
}

/** Per-pid outcome of a bulk kill (mirrors server KillResult). */
export interface KillResult {
  pid: number;
  ok: boolean;
  error?: string;
}

/* runners */
export const runners = {
  // Unchecked for its cost: see check.ts.
  list: () => get<RunnerRow[]>("/api/runners"),
  start: (body: {
    subAppId: string;
    worktreePath?: string;
    branch?: string;
    projectId?: string;
    chatId?: string;
  }) => post<RunnerInstance>("/api/runners", body, RunnerInstanceSchema),
  stop: (id: string) => del<void>(`/api/runners/${id}`),
  logs: (id: string) => get<RunnerLogLine[]>(route`/api/runners/${id}/logs`, RunnerLogLineSchema.array()),
};

/* OS-level process inspector — what's actually holding a project's ports */
export const processes = {
  list: (projectId: string) =>
    get<ProjectProcess[]>(`/api/projects/${projectId}/processes`),
  kill: (projectId: string, pids: number[]) =>
    post<KillResult[]>(`/api/projects/${projectId}/processes/kill`, { pids }),
};

/* persistent named shells — opened by the agent (mcp__dispatch-workspace__terminal) OR
   by a human from the Terminals panel; both land on the same shells. */
export const terminals = {
  /**
   * The catalog. Passing nothing sweeps app-wide; the scope/q filters are the
   * same predicate the server applies to `mcp__dispatch-workspace__terminal_output`'s
   * list, so what the Workspace view shows and what an agent sees agree.
   */
  list: (query: Partial<RegistryQuery> = {}) =>
    // Unchecked for its cost: see check.ts.
    get<TerminalInfo[]>(`/api/terminals${qs({ ...query })}`),
  output: (
    id: string,
    opts: { tail?: number; since?: number; q?: string; stream?: string } = {},
  ) =>
    get<{ stream: "command" | "stdout" | "stderr"; chunk: string; ts: number }[]>(
      `/api/terminals/${encodeURIComponent(id)}/output${qs(opts)}`,
    ),
  /** Open an empty shell (cwd = the chat's worktree, else the project checkout). */
  create: (chatId: string, name: string) =>
    post<TerminalInfo>("/api/terminals", { chatId, name }, TerminalInfoSchema),
  /**
   * Run one command. The promise settles when the command does — which for a
   * build is minutes — so callers drive their spinner off the terminal's own
   * `busy` flag (pushed over the WS the instant the shell starts) rather than
   * off this fetch.
   */
  run: (chatId: string, name: string, command: string, background = false) =>
    post<{
      output: string;
      exitCode: number | null;
      cwd: string;
      error?: string;
      backgrounded?: boolean;
    }>("/api/terminals/run", { chatId, name, command, background }),
  /** Close the shell. Its transcript stays readable until retention takes it. */
  kill: (id: string) => del<{ ok: true }>(`/api/terminals/${encodeURIComponent(id)}`),
  /** Close it AND forget what it printed. */
  purge: (id: string) =>
    del<{ ok: true }>(`/api/terminals/${encodeURIComponent(id)}?purge=1`),
  /**
   * Close every LIVE shell the query selects — the same query the catalog was
   * read with, so this kills exactly the rows on screen. Transcripts survive;
   * this reclaims ports, it doesn't forget output.
   */
  killAll: (query: Partial<RegistryQuery> = {}) =>
    post<{ killed: number; ids: string[] }>("/api/terminals/kill-all", query),
  /**
   * Terminal backends plugins registered, and the remote ports they forward.
   * Both empty on an install with no backend plugin — which is what keeps the
   * picker and the location badges off the screen entirely.
   */
  backends: () =>
    get<{ backends: TerminalBackendInfo[]; ports: TerminalPortForward[] }>("/api/terminals/backends"),
};

/**
 * What Dispatch is costing this machine.
 *
 * THREE ENDPOINTS BECAUSE THEY COST DIFFERENT AMOUNTS. `system` is ~0.2 ms of
 * in-process `os` reads and is safe to poll on a human cadence; `snapshot`
 * needs the process table (~800 ms of `powershell.exe`, shared and cached
 * server-side) and should only run while the Resources page is open;
 * `chatDetail` is per-row and only when a row is expanded. Folding the cheap
 * one into the expensive one would make the header widget pay the scan.
 */
export const resources = {
  system: () => get<SystemResources>("/api/resources/system"),
  /** `fresh` forces a new process-table scan — for an explicit Reload only. */
  snapshot: (fresh = false) =>
    get<ResourceSnapshot>(`/api/resources${fresh ? "?fresh=1" : ""}`),
  chatDetail: (chatId: string) => get<ChatProcessDetail>(`/api/resources/chat/${chatId}`),
};
