/** Git on this machine: worktrees, their diffs and files, and Source Control. */
import type {
  CommitMessageAvailability,
  RegistryQuery,
  WorktreeInfo,
  BranchInfo,
  ReapPlan,
  ReapResult,
  GitStatus,
  GitBranch,
  GitCommit,
  GitCommitFile,
  GitStash,
  GitResetSummary,
} from "@dispatch/shared";
import {
  BranchInfoSchema,
  GitBranchSchema,
  GitCommitFileSchema,
  GitCommitSchema,
  GitStashSchema,
  GitStatusSchema,
  ReapPlanSchema,
  ReapResultSchema,
  WorktreeInfoSchema,
} from "@dispatch/shared";
import { sessionFetch } from "../../stores/auth.js";
import { failureOf } from "../apiError.js";
import { BASE, get, post, put, del, qs } from "./http.js";

/** One file's structured change vs a base ref (mirrors the server FileDiff). */
export interface ServerFileDiff {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
  patch: string;
}

/** Full worktree-vs-base diff (mirrors the server WorktreeDiff). */
export interface ServerWorktreeDiff {
  base: string;
  additions: number;
  deletions: number;
  files: ServerFileDiff[];
}

/** A single file's content for the Monaco viewer/diff (mirrors WorktreeFile). */
export interface WorktreeFileContent {
  path: string;
  ref?: string;
  content: string;
  encoding: "utf8" | "base64";
  binary: boolean;
  size: number;
  exists: boolean;
  truncated: boolean;
}

export interface WorktreeImageContent {
  blob: Blob;
  size: number;
  limit: number;
  truncated: boolean;
}

/** Raw bytes for an image at a git snapshot, fetched with the active session. */
export function gitFileRawUrl(repoPath: string, relPath: string, rev: string): string {
  return `${BASE}/api/git/file/raw${qs({ repoPath, relPath, rev })}`;
}

/* worktrees */
export const worktrees = {
  /**
   * The catalog. A bare `projectId` keeps its original meaning (that project's
   * trees); a full query widens to the chat or the whole app, through the same
   * predicate the server applies to the `worktree` MCP tool's `list`.
   */
  list: (query: string | Partial<RegistryQuery>) =>
    get<WorktreeInfo[]>(
      `/api/worktrees${qs(typeof query === "string" ? { projectId: query } : { ...query })}`,
      WorktreeInfoSchema.array(),
    ),
  /** Local branches (recency-sorted) for the launch picker. */
  branches: (projectId: string) =>
    get<BranchInfo[]>(`/api/branches${qs({ projectId })}`, BranchInfoSchema.array()),
  create: (body: { projectId: string; branch: string; chatId?: string; base?: string }) =>
    post<WorktreeInfo>("/api/worktrees", body, WorktreeInfoSchema),
  remove: (body: { worktreePath: string; chatId?: string; force?: boolean }) =>
    del<void>("/api/worktrees", body),
  diff: (worktreePath: string, base = "main") =>
    get<ServerWorktreeDiff>(`/api/worktrees/diff${qs({ worktreePath, base })}`),
  /**
   * Read one file (working tree, or at `ref` for the diff editor's base side).
   * `mergeBase` reads it at the fork point with `ref` instead of at its tip —
   * the same history point `diff` uses, so the viewer and the changed-file
   * list can't disagree about what this branch changed.
   */
  file: (worktreePath: string, relPath: string, ref?: string, mergeBase?: boolean) =>
    get<WorktreeFileContent>(
      `/api/worktrees/file${qs({ worktreePath, relPath, ref, mergeBase: mergeBase ? "1" : undefined })}`,
    ),
  /**
   * Fetch a worktree image as a Blob. Keeping it out of the JSON file reader
   * avoids base64's extra copy; the caller must revoke its Blob URL on close.
   */
  image: async (
    worktreePath: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<WorktreeImageContent> => {
    const res = await sessionFetch(
      `${BASE}/api/worktrees/image${qs({ worktreePath, relPath })}`,
      { signal },
    );
    if (!res.ok) throw await failureOf(res, { message: `Image preview request failed (HTTP ${res.status}).` });
    return {
      blob: await res.blob(),
      size: Number(res.headers.get("x-dispatch-file-size") ?? 0),
      limit: Number(res.headers.get("x-dispatch-preview-limit") ?? 0),
      truncated: res.headers.get("x-dispatch-truncated") === "1",
    };
  },
  /** Save edited working-tree file content (editable Monaco). */
  writeFile: (worktreePath: string, relPath: string, content: string) =>
    put<{ path: string; size: number }>("/api/worktrees/file", {
      worktreePath,
      relPath,
      content,
    }),
  /**
   * What the cleanup panel opens with. TWO calls on purpose, not one.
   *
   * `probe: false` answers every gate but "is the working tree dirty" from
   * batched git and in-memory state — instant, even for ninety trees. The
   * probe pass then enters each surviving tree, which costs ~35s PER TREE on
   * this repo, so it runs behind a progress indicator instead of holding the
   * first paint hostage.
   */
  cleanupPlan: (opts: { projectId?: string; probe?: boolean } = {}) =>
    get<ReapPlan>(
      `/api/worktrees/cleanup${qs({
        projectId: opts.projectId,
        probe: opts.probe ? "1" : undefined,
      })}`,
      ReapPlanSchema,
    ),
  /** Remove the approved trees. Each is re-judged server-side first. */
  cleanup: (paths: string[], deleteBranch: boolean) =>
    post<ReapResult>("/api/worktrees/cleanup", { paths, deleteBranch }, ReapResultSchema),
};

/**
 * Working-copy git for the Source Control view. Every call is scoped to ONE
 * repo directory (`repoPath`) — the project checkout or any of its worktrees.
 * Mutations return the FRESH status so the UI never has to guess what a stage
 * or commit did; a couple also return the list they changed (branches/stashes).
 */
export const git = {
  status: (repoPath: string) => get<GitStatus>(`/api/git/status${qs({ repoPath })}`, GitStatusSchema),
  branches: (repoPath: string) =>
    get<GitBranch[]>(`/api/git/branches${qs({ repoPath })}`, GitBranchSchema.array()),
  log: (repoPath: string, opts?: { limit?: number; ref?: string }) =>
    get<GitCommit[]>(
      `/api/git/log${qs({ repoPath, limit: opts?.limit, ref: opts?.ref })}`,
      GitCommitSchema.array(),
    ),
  commitFiles: (repoPath: string, rev: string) =>
    get<GitCommitFile[]>(`/api/git/commit-files${qs({ repoPath, rev })}`, GitCommitFileSchema.array()),
  stashes: (repoPath: string) => get<GitStash[]>(`/api/git/stashes${qs({ repoPath })}`, GitStashSchema.array()),
  /** One file at a snapshot: `WORKTREE`, `INDEX`, or any git rev. */
  file: (repoPath: string, relPath: string, rev?: string) =>
    get<WorktreeFileContent>(`/api/git/file${qs({ repoPath, relPath, rev })}`),

  stage: (repoPath: string, paths: string[]) =>
    post<GitStatus>("/api/git/stage", { repoPath, paths }, GitStatusSchema),
  stageAll: (repoPath: string) => post<GitStatus>("/api/git/stage", { repoPath, all: true }, GitStatusSchema),
  unstage: (repoPath: string, paths: string[]) =>
    post<GitStatus>("/api/git/unstage", { repoPath, paths }, GitStatusSchema),
  unstageAll: (repoPath: string) =>
    post<GitStatus>("/api/git/unstage", { repoPath, all: true }, GitStatusSchema),
  /** DESTRUCTIVE — deletes untracked files, reverts tracked ones. Confirm first. */
  discard: (repoPath: string, paths: string[]) =>
    post<GitStatus>("/api/git/discard", { repoPath, paths }, GitStatusSchema),
  /** DESTRUCTIVE — every unstaged change and untracked file at once. */
  discardAll: (repoPath: string) =>
    post<GitStatus>("/api/git/discard", { repoPath, all: true }, GitStatusSchema),

  commit: (repoPath: string, message: string, opts?: { amend?: boolean }) =>
    post<{ commit: GitCommit; status: GitStatus }>("/api/git/commit", {
      repoPath,
      message,
      amend: opts?.amend,
    }),
  /** One-shot AI draft from the staged diff (throws when nothing is staged). */
  commitMessage: (repoPath: string, hint?: string) =>
    post<{ message: string }>("/api/git/commit-message", { repoPath, hint }),
  /** Whether a draft can be made at all — and on which provider, or why not. */
  commitMessageAvailability: () => get<CommitMessageAvailability>("/api/git/commit-message"),

  checkout: (repoPath: string, branch: string, opts?: { create?: boolean; from?: string }) =>
    post<GitStatus>("/api/git/checkout", {
      repoPath,
      branch,
      create: opts?.create,
      from: opts?.from,
    }, GitStatusSchema),
  deleteBranch: (repoPath: string, branch: string, force?: boolean) =>
    del<GitBranch[]>("/api/git/branch", { repoPath, branch, force }, GitBranchSchema.array()),

  stash: (repoPath: string, opts?: { message?: string; includeUntracked?: boolean }) =>
    post<{ message: string; stashes: GitStash[]; status: GitStatus }>("/api/git/stash", {
      repoPath,
      message: opts?.message,
      includeUntracked: opts?.includeUntracked,
    }),
  stashApply: (repoPath: string, index: number, pop?: boolean) =>
    post<{ message: string; stashes: GitStash[]; status: GitStatus }>(
      "/api/git/stash/apply",
      { repoPath, index, pop },
    ),
  stashDrop: (repoPath: string, index: number) =>
    del<{ message: string; stashes: GitStash[] }>("/api/git/stash", { repoPath, index }),

  sync: (
    repoPath: string,
    op: "fetch" | "pull" | "push",
    opts?: { setUpstream?: boolean; branch?: string },
  ) =>
    post<{ message: string; status: GitStatus }>("/api/git/sync", {
      repoPath,
      op,
      setUpstream: opts?.setUpstream,
      branch: opts?.branch,
    }),
  /**
   * DESTRUCTIVE — fetch, throw away every uncommitted change, switch to
   * `branch` and bring it level with origin. Local-only commits are replayed
   * unless `dropLocalCommits`, in which case they go too.
   */
  resetToOrigin: (repoPath: string, branch: string, opts?: { dropLocalCommits?: boolean }) =>
    post<{ summary: GitResetSummary; status: GitStatus }>("/api/git/reset-to-origin", {
      repoPath,
      branch,
      dropLocalCommits: opts?.dropLocalCommits,
    }),
};
