/**
 * Reads what a project shows beside its chats: worktrees, PRs, Actions runs,
 * memories, diffs. Owns the timer that reads the panels again after a turn, and
 * which project's were read since the last connect.
 *
 * The right panel shows one project at a time, and reading its lists from git and
 * GitHub can take seconds. So a load that writes worktrees, PRs or runs looks at
 * which project is open first: PRs are matched by number, and numbers repeat
 * across repos, so a late answer replaced a PR of the project the human had moved
 * on to. Memories and diffs are kept per project and per worktree, and need no
 * such check.
 */
import type { WorktreeInfo, PRInfo, WorkflowRun } from "@dispatch/shared";
import { api } from "../lib/api.js";
import { useProjects } from "./projects.js";
import { useChats } from "./chats.js";
import { usePanels } from "./panels.js";
import { useMemory } from "./memory.js";

const onScreen = (projectId: string) => useProjects.getState().activeProjectId === projectId;

/** One PR's live detail: check rollup, review decision, threads, comment count. */
export async function refreshPr(projectId: string, prNumber: number): Promise<void> {
  const detail = await api.github.prDetail(projectId, prNumber);
  if (detail && onScreen(projectId)) usePanels.getState().upsertPr(detail);
}

/** The latest Actions runs, folded into the ones already listed. */
export async function refreshRuns(projectId: string): Promise<void> {
  const runs = await api.github.runs(projectId, { limit: 20 });
  if (!onScreen(projectId)) return;
  // Newest first, and a new row goes on top: oldest first keeps them in order.
  for (const run of [...runs].reverse()) usePanels.getState().upsertRun(run);
}

// Coalesced turn-end refresh of the ACTIVE project's panels (worktrees/diffs/PRs).
// Multiple chats finishing close together collapse into one refetch.
let turnEndRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let turnEndRefreshProject: string | null = null;

/** Refresh the active project's panels shortly after one of its chats' turns ends. */
export function scheduleTurnEndRefresh(chatId: string): void {
  const projectId = useChats.getState().byId[chatId]?.projectId ?? null;
  // Only refresh what the user is actually looking at; a switch re-hydrates the rest.
  if (!projectId || projectId !== useProjects.getState().activeProjectId) return;
  turnEndRefreshProject = projectId;
  if (turnEndRefreshTimer) return;
  turnEndRefreshTimer = setTimeout(() => {
    turnEndRefreshTimer = null;
    const pid = turnEndRefreshProject;
    turnEndRefreshProject = null;
    if (pid) void loadProjectPanels(pid);
  }, 400);
}

let readSinceConnect: string | null = null;

/** The next `ensureProjectPanels` reads again. For a connect, after which every row may be behind. */
export function forgetLoadedPanels(): void {
  readSinceConnect = null;
}

/**
 * What a connect calls. Where it also changed the open project, as the first one
 * does, the subscription in liveData.ts has started this read by now, and a
 * second one is git and two `gh` calls more for the same rows.
 */
export async function ensureProjectPanels(projectId: string): Promise<void> {
  if (readSinceConnect !== projectId) await loadProjectPanels(projectId);
}

/** Load the right-panel views (worktrees, PRs, Actions) for a project. */
export async function loadProjectPanels(projectId: string): Promise<void> {
  readSinceConnect = projectId;
  // These reads can take seconds, so the human may be in another project by the
  // time one answers. Its rows would replace that project's.
  const left = () => useProjects.getState().activeProjectId !== projectId;
  const worktrees: WorktreeInfo[] = await api.worktrees.list(projectId).catch(() => []);
  if (left()) return;
  const prs: PRInfo[] = await api.github.prs(projectId, { state: "all", limit: 40 }).catch(() => []);
  if (left()) return;
  const workflowRuns: WorkflowRun[] = await api.github.runs(projectId, { limit: 20 }).catch(() => []);
  if (left()) return;
  usePanels.getState().hydrate({
    worktrees,
    diffs: usePanels.getState().diffs,
    prs,
    workflowRuns,
  });
  void loadProjectMemory(projectId);
}

/** Fetch a project's durable agent memory into the store (Memory panel spine). */
export async function loadProjectMemory(projectId: string): Promise<void> {
  try {
    const memories = await api.memory.list(projectId);
    useMemory.getState().setForProject(projectId, memories);
  } catch {
    /* a failed fetch just leaves the panel empty until the next attempt */
  }
}

/** Fetch + cache a worktree's diff-vs-base summary (stat line for the panel). */
export async function loadWorktreeDiff(
  worktreePath: string,
  base = "main",
): Promise<void> {
  try {
    const d = await api.worktrees.diff(worktreePath, base);
    usePanels.getState().setDiff(worktreePath, {
      additions: d.additions,
      deletions: d.deletions,
      files: d.files.map((f) => ({
        path: f.path,
        add: f.additions,
        del: f.deletions,
      })),
    });
  } catch {
    /* a git failure just means no diff summary for this worktree */
  }
}
