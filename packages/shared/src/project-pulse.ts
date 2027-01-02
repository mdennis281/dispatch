/**
 * What has been happening in one project's code: the payload behind the charts on the
 * project's Home page.
 *
 * Only what git and the PR registry know. Chats, the state of open pull requests and
 * uncommitted files are on the page too, but the client already holds those and follows them live,
 * so sending them again would be a second, older answer.
 *
 * It always covers the widest window the page offers. The page narrows it itself, so
 * changing the window costs no request and the git history is walked once.
 */
import * as z from "zod";
import { HomeWindowSchema } from "./home.js";
import { MetricSeriesResponseSchema } from "./metrics.js";

/** One commit on the trunk, a merge counting as the one change it landed. */
export const PulseCommitSchema = z.object({
  sha: z.string(),
  /** When it landed on the trunk (committer time), epoch ms. */
  ts: z.number(),
  subject: z.string(),
  author: z.string(),
  /** Lines, without lockfiles and build output. */
  additions: z.number().int(),
  deletions: z.number().int(),
  files: z.number().int(),
});
export type PulseCommit = z.infer<typeof PulseCommitSchema>;

/** A pull request that merged inside the window, or is open. */
export const PulsePrSchema = z.object({
  key: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  /** Epoch ms. */
  openedAt: z.number(),
  /** Absent while it is open. */
  mergedAt: z.number().optional(),
  chatId: z.string().optional(),
});
export type PulsePr = z.infer<typeof PulsePrSchema>;

/** A part of the tree, and how much of the window's work landed in it. */
export const PulseAreaSchema = z.object({
  /** A directory, or "" for the top of the repo. */
  path: z.string(),
  /**
   * Some of this directory's own subdirectories are areas of their own, so this is the
   * remainder. Of the top: whether directories too small for an area are in it, and not
   * only the files there.
   */
  rest: z.boolean(),
  additions: z.number().int(),
  deletions: z.number().int(),
  commits: z.number().int(),
  /** The newest commit that touched it, epoch ms. */
  lastTs: z.number(),
  /** When its lines landed on average, epoch ms. In a busy repo every area was touched today, so the newest tells none apart. */
  meanTs: z.number(),
});
export type PulseArea = z.infer<typeof PulseAreaSchema>;

export const ProjectPulseSchema = z.object({
  projectId: z.string(),
  /** The branch this is the history of, or null where there is no commit yet. */
  ref: z.string().nullable(),
  /** Newest first. */
  commits: z.array(PulseCommitSchema),
  /** In the order they merged, and then the open ones. The client's own rows do not say when one was opened. */
  prs: z.array(PulsePrSchema),
  /** Largest first. */
  areas: z.record(HomeWindowSchema, z.array(PulseAreaSchema)),
  computedAt: z.number(),
});
export type ProjectPulse = z.infer<typeof ProjectPulseSchema>;

/** Which of the project's chats were active when: recorded steps per chat and hour. */
export const ProjectActivitySchema = z.object({
  from: z.number(),
  to: z.number(),
  series: MetricSeriesResponseSchema,
});
export type ProjectActivity = z.infer<typeof ProjectActivitySchema>;
