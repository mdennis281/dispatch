/**
 * The live updates for the right panel: a pull request, an Actions run, a worktree.
 *
 * Every window hears every project's events, and the panel shows one project. So
 * each of these has to say whose row it is, or it lands in the wrong panel.
 */
import * as z from "zod";
import { PRInfoSchema, WorkflowRunSchema, WorktreeInfoSchema } from "./domain.js";

/** A PR's rich status changed. */
export const PrUpdateEventSchema = z.object({
  type: z.literal("pr-update"),
  chatId: z.string().optional(),
  /** Whose repo the PR is in: numbers repeat across repos. Absent when an agent acted on another repo. */
  projectId: z.string().optional(),
  pr: PRInfoSchema,
});

/** A GitHub Actions run started, moved or finished. Sent by the server's WorkflowRunWatcher. */
export const WorkflowUpdateEventSchema = z.object({
  type: z.literal("workflow-update"),
  chatId: z.string().optional(),
  /** As on `pr-update`. */
  projectId: z.string().optional(),
  run: WorkflowRunSchema,
});

/** A worktree was created / its diff-vs-base stats changed. */
export const WorktreeUpdateEventSchema = z.object({
  type: z.literal("worktree-update"),
  chatId: z.string().optional(),
  worktree: WorktreeInfoSchema,
});
