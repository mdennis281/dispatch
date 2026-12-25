/**
 * Worktrees and branches: what Dispatch records about a worktree, and that
 * record merged with git's live view.
 */
import * as z from "zod";

/**
 * How a worktree came to exist — the field that makes attribution auditable.
 *
 * `ui` and `tool` are the tracked paths: the record is written in the same call
 * that runs `git worktree add`, so the owning chat is KNOWN rather than guessed.
 * `harness` is the SDK's own `EnterWorktree` (which Dispatch can't intercept)
 * and `external` is a tree that simply appeared in `git worktree list` — both
 * are back-filled by the detector, and a `harness`/`external` row with no
 * `chatId` is precisely the "whose worktree is this?" case that used to be
 * invisible.
 */
export const WorktreeOriginSchema = z.enum(["ui", "tool", "harness", "external"]);
export type WorktreeOrigin = z.infer<typeof WorktreeOriginSchema>;

/**
 * The persisted half of a worktree: who owns it and where it came from.
 *
 * Existence stays git's to answer (`git worktree list` is ground truth and can
 * change under us — someone deletes a directory, another instance removes a
 * tree). This record only holds what git cannot tell us, keyed by the worktree's
 * canonical path.
 */
export const WorktreeRecordSchema = z.object({
  /** Canonical absolute path — the primary key. */
  path: z.string(),
  projectId: z.string(),
  branch: z.string(),
  /** Owning chat, when one is known. Absent = unattributed, and shown as such. */
  chatId: z.string().optional(),
  origin: WorktreeOriginSchema,
  /** Base ref the branch was cut from. */
  base: z.string().optional(),
  /** Optional human label, for a worktree cut for a named piece of work. */
  label: z.string().optional(),
  createdAt: z.number().int(),
  /**
   * Last time this path was seen in `git worktree list`. A row outlives neither
   * the tree nor a reconcile pass, so this is a freshness stamp, not a tombstone.
   */
  lastSeenAt: z.number().int(),
});
export type WorktreeRecord = z.infer<typeof WorktreeRecordSchema>;

/**
 * Result of `git worktree` inspection + diff-vs-base stats. A worktree as
 * rendered: git's live view merged with its {@link WorktreeRecordSchema}.
 */
export const WorktreeInfoSchema = z.object({
  path: z.string(),
  branch: z.string(),
  /** HEAD commit sha. */
  head: z.string().optional(),
  /** Base branch this was cut from (default "main"). */
  base: z.string().optional(),
  isDirty: z.boolean().optional(),
  ahead: z.number().int().optional(),
  behind: z.number().int().optional(),
  locked: z.boolean().optional(),
  projectId: z.string().optional(),
  chatId: z.string().optional(),
  createdAt: z.number().int().optional(),
  /** From the record; absent for a tree seen before the registry knew of it. */
  origin: WorktreeOriginSchema.optional(),
  label: z.string().optional(),
  lastSeenAt: z.number().int().optional(),
  /** True for the project's primary checkout (never a disposable worktree). */
  isPrimary: z.boolean().optional(),
  /**
   * Whether this branch's work has landed on the trunk. UNDEFINED means nobody
   * could tell — no resolvable trunk ref, or no store to read PRs from — which
   * is a third answer, not a `false`.
   *
   * Two sources, OR'd, because neither alone is enough (see
   * `WorktreeService.mergedBranches`): git's own ancestry, and the merged PRs
   * Dispatch recorded. A squash merge rewrites history, so a landed branch is
   * NOT an ancestor of the trunk and git will call it unmerged forever — which
   * on a squash-merging repo would be almost every branch here.
   */
  merged: z.boolean().optional(),
});
export type WorktreeInfo = z.infer<typeof WorktreeInfoSchema>;

/** A local git branch, for the launch branch/worktree picker. */
export const BranchInfoSchema = z.object({
  name: z.string(),
  /** Last commit (committer) date, epoch ms — drives the recency sort. */
  lastCommitAt: z.number().int().optional(),
  /** True for the branch checked out in the primary repo (project.repoPath). */
  isCurrent: z.boolean().optional(),
  /** Absolute path of the worktree on this branch, if one exists. */
  worktreePath: z.string().optional(),
});
export type BranchInfo = z.infer<typeof BranchInfoSchema>;
