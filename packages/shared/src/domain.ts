/**
 * Domain / config / persisted entities. These are the JSON records the Store
 * reads and writes (projects, subApps, agents, modes, chats) plus the runtime
 * views (worktrees, runners, PRs, workflow runs). Zod = source of truth.
 */
import * as z from "zod";
import {
  EffortSchema,
  HarnessKindSchema,
  McpLocationSchema,
  McpServerConfigSchema,
  PermissionModeSchema,
  ChatStatusSchema,
  ShellTranscriptFilterSchema,
  ProjectConfigLocationSchema,
} from "./common.js";
import { HouseRulesModeSchema } from "./agent-context.js";
import { ResumePlanSchema } from "./limits.js";
import { PeerSenderSchema, ChannelSenderSchema } from "./messages.js";
import { TokenFiguresSchema } from "./metrics-tokens.js";
import { WorkflowConfigSchema } from "./workflow.js";
import { ChatWorktreeRecordSchema } from "./worktree-history.js";
import {
  TerminalBackendRefSchema,
  TerminalExitReasonSchema,
  TerminalLocationSchema,
} from "./terminal-backend.js";

/* ------------------------------------------------------------------ subApps */

/** A runnable app inside a project repo (game, metrics-server, studio-director…). */
export const SubAppSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Path relative to the repo root (or worktree root). */
  path: z.string(),
  install: z.string().optional(),
  dev: z.string().optional(),
  build: z.string().optional(),
  test: z.string().optional(),
  /** Ports the app binds; used for per-worktree offset allocation. */
  ports: z.array(z.number().int()).optional(),
  /**
   * Extra env for the dev process, with `{port}` / `{portN}` placeholders
   * substituted from the allocated ports (`{port}` = primary, `{port2}` =
   * second, …). This is how a tool that ignores the injected `PORT` gets its
   * port — e.g. Vite reads `CLIENT_PORT`, so `env: { CLIENT_PORT: "{port}" }`.
   * The `dev`/`build`/`test` command strings accept the same placeholders.
   */
  env: z.record(z.string(), z.string()).optional(),
  /** One-click URL template, e.g. "http://localhost:{port}". */
  url: z.string().optional(),
  /** Path to a docker-compose file to `docker compose up` instead of a process. */
  dockerCompose: z.string().optional(),
});
export type SubApp = z.infer<typeof SubAppSchema>;

/* ----------------------------------------------------------------- projects */

/** A project = one git repo with many subApps. */
export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Absolute path to the repo working copy. */
  repoPath: z.string(),
  /** Directory under which per-task worktrees are created. */
  worktreeRoot: z.string(),
  /** Custom worktree command (Hivebreak → "pnpm worktree"). */
  worktreeCmd: z.string().optional(),
  /** Custom ship command (Hivebreak → "pnpm ship"). */
  shipCmd: z.string().optional(),
  /**
   * How change ships in this repo (see {@link WorkflowConfigSchema}). Absent →
   * inferred from `shipCmd` for back-compat; resolve it with `resolveWorkflow`
   * rather than reading this field directly.
   */
  workflow: WorkflowConfigSchema.optional(),
  /** Transcript-shell categories shown for this project; unset inherits the app. */
  shellFilter: ShellTranscriptFilterSchema.optional(),
  /** MCP servers passed through to every session in this project. */
  mcpServers: z.record(z.string(), McpServerConfigSchema).optional(),
  // `harness` used to live here. It moved to the manifest as `defaults.harness`
  // (see `ManifestDefaultsSchema`) and is read from the loaded project config
  // only. Deliberately NOT kept as an optional key: an old row still parses —
  // `z.object` strips keys it doesn't declare — while a reader of
  // `project.harness` fails to compile instead of silently reading a value that
  // no longer means anything.
  subApps: z.array(SubAppSchema).default([]),
  /** Default branch for diff-vs-base / PR base (default "main"). */
  defaultBranch: z.string().optional(),
  /**
   * Where THIS project's config dir lives, overriding both the repo's own
   * evidence and the app-wide default (see {@link ProjectConfigLocationSchema}
   * and `resolveConfigDir`).
   *
   * Optional, and the absence is load-bearing twice over: an untouched project
   * record round-trips byte-identical, and "unset" is what lets a repo with a
   * committed `.dispatch/` keep it without anyone having to write that down.
   * Setting it is the ONLY way to move a project off a config dir it already
   * has — in either direction.
   */
  configLocation: ProjectConfigLocationSchema.optional(),
  createdAt: z.number().int(),
});
export type Project = z.infer<typeof ProjectSchema>;

/* ------------------------------------------------------------ agents & modes */

/**
 * Config scope: global (all projects), a single project, or — for modes only —
 * an installed plugin's `contributes.modes`. A `plugin` mode is listed and
 * resolvable but never written: `POST/PUT /api/modes` and `mode_write` only
 * ever produce `global`/`project` rows, so the Settings dialog's scope picker
 * keeps offering just those two.
 */
export const ConfigScopeSchema = z.enum(["global", "project", "plugin"]);
export type ConfigScope = z.infer<typeof ConfigScopeSchema>;

/** A custom agent: instructions + permission profile + tool gating. */
export const AgentConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** System-prompt append / agent prompt. */
  instructions: z.string(),
  permissionMode: PermissionModeSchema,
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  model: z.string().optional(),
  /**
   * Reasoning effort this agent pins for itself. Unset ⇒ it inherits the chat's
   * effort, exactly like `model`. Passed straight through as
   * `AgentDefinition.effort`, so it applies whether the agent runs as the main
   * thread or is spawned as a subagent.
   *
   * Accepts `null` as "inherit" so a PUT can CLEAR a pinned level — an omitted
   * key means "unchanged" once the route merges over the stored record, which
   * would otherwise make the pin a one-way door.
   */
  effort: EffortSchema.nullish().transform((v) => v ?? undefined),
  scope: ConfigScopeSchema.default("global"),
  /** Set when scope === "project". */
  projectId: z.string().optional(),
  /**
   * Source filename within the agents dir, when this agent was loaded from a
   * repo's `.dispatch/`. The id is a slug of the frontmatter NAME, which need
   * not match the filename — so anything opening or deleting the file has to be
   * told which file it was, not derive it.
   */
  file: z.string().optional(),
  createdAt: z.number().int().optional(),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
/**
 * What a CLIENT may send for an agent (pre-parse). Differs from
 * {@link AgentConfig} on `effort`, where `null` is the wire form of "inherit" —
 * the only way to clear a pinned level through a merging PUT.
 */
export type AgentConfigInput = z.input<typeof AgentConfigSchema>;

/** A mode = a named permission posture + optional instruction overlay. */
export const ModeConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** One line on when to pick this mode — shown in listings, never injected. */
  description: z.string().optional(),
  permissionMode: PermissionModeSchema,
  /**
   * Tool gating, on the same terms as {@link AgentConfigSchema} — an allowlist
   * (absent = every tool) and a denylist applied over it.
   *
   * `ConfigModeSchema` has carried these since `.dispatch/modes/` existed,
   * with a comment promising "later phases map permissionMode/tools onto the
   * SDK options when a chat selects it". This is that phase: the fields are on
   * the store type too, so a mode is one shape wherever it came from, and the
   * broker enforces them for every mode rather than only for authored ones.
   */
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  /**
   * Tools that skip the permission PROMPT while this mode is selected — added
   * to `AppSettings.autoAllowTools`, never instead of it. Not a restriction:
   * that is `allowedTools`, which the SDK's own option of the same name does
   * NOT mean. See shared `auto-allow.ts`.
   */
  autoAllowTools: z.array(z.string()).optional(),
  instructions: z.string().optional(),
  scope: ConfigScopeSchema.default("global"),
  projectId: z.string().optional(),
  /** Set when scope === "plugin": the contributing plugin's id. */
  pluginId: z.string().optional(),
});
export type ModeConfig = z.infer<typeof ModeConfigSchema>;

/* ------------------------------------------------------------ PRs & workflows */

/** Lightweight PR reference persisted on a chat. */
export const PRRefSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  branch: z.string(),
  /** "owner/repo" if known. */
  repo: z.string().optional(),
  title: z.string().optional(),
  state: z.enum(["open", "closed", "merged"]).optional(),
  /**
   * When this PR was observed to reach `merged`/`closed`, epoch ms. Persisted so
   * the "PR done" dot survives a server restart or a page reload — it used to
   * live only on the in-memory session and was lost by both.
   */
  settledAt: z.number().int().optional(),
});
export type PRRef = z.infer<typeof PRRefSchema>;

/** A single CI check / status on a PR — one JOB, not one workflow. */
export const CheckRunSchema = z.object({
  name: z.string(),
  /**
   * The workflow this job belongs to, when GitHub reports one. Present so a CI
   * breakdown can GROUP jobs the way the Actions tab does — "3 jobs of `ci.yml`"
   * is a sentence a human can act on; three unrelated-looking names is not.
   */
  workflowName: z.string().optional(),
  /** ISO timestamps, when known — a job's duration is what tells you it hung. */
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  status: z.enum(["queued", "in_progress", "completed"]),
  conclusion: z
    .enum([
      "success",
      "failure",
      "neutral",
      "cancelled",
      "skipped",
      "timed_out",
      "action_required",
      "stale",
    ])
    .nullable()
    .optional(),
  url: z.string().optional(),
});
export type CheckRun = z.infer<typeof CheckRunSchema>;

/** A PR's aggregate review decision (GitHub `reviewDecision`). */
export const ReviewDecisionSchema = z.enum([
  "approved",
  "changes_requested",
  "review_required",
]);
export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>;

/** A GitHub review thread (for resolve tracking). */
export const ReviewThreadSchema = z.object({
  id: z.string(),
  isResolved: z.boolean(),
  isOutdated: z.boolean().optional(),
  path: z.string().optional(),
  line: z.number().int().nullable().optional(),
  author: z.string().optional(),
  body: z.string().optional(),
  /** Deep link to the first comment, so a row in the PR catalog is clickable. */
  url: z.string().optional(),
  /** ISO timestamp of the first comment — drives "newest comment" ordering. */
  createdAt: z.string().optional(),
});
export type ReviewThread = z.infer<typeof ReviewThreadSchema>;

/** Rich runtime PR view produced by GitHubService. */
export const PRInfoSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  title: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  branch: z.string(),
  baseBranch: z.string(),
  isDraft: z.boolean(),
  repo: z.string().optional(),
  author: z.string().optional(),
  body: z.string().optional(),
  mergeable: z.boolean().nullable().optional(),
  mergeStateStatus: z.string().optional(),
  /** Aggregate review decision (null = none yet). */
  reviewDecision: ReviewDecisionSchema.nullable().optional(),
  labels: z.array(z.string()).optional(),
  checks: z.array(CheckRunSchema).default([]),
  reviewThreads: z.array(ReviewThreadSchema).optional(),
  /** Count of issue-comments on the PR (from a list/detail fetch). */
  commentCount: z.number().int().optional(),
  additions: z.number().int().optional(),
  deletions: z.number().int().optional(),
  updatedAt: z.string().optional(),
  createdAt: z.string().optional(),
});
export type PRInfo = z.infer<typeof PRInfoSchema>;

/* ------------------------------------------------------------- PR registry */

/**
 * What ONE reviewer is actually doing right now.
 *
 * The terminal three (`approved` / `changes_requested` / `commented`) were the
 * only states this app could see, because they're the only ones REST exposes —
 * and they cannot answer the question that matters while you wait: has the
 * reviewer STARTED? `in_progress` is that answer. GitHub represents a review
 * that has been begun but not submitted as a `PENDING` PullRequestReview, and
 * the GraphQL API returns another author's PENDING review where
 * `GET /pulls/{n}/reviews` omits it entirely. That PENDING row is precisely the
 * "Copilot is reviewing…" spinner on the PR page.
 *
 * `requested` is the weaker claim: on the hook, nothing begun that we can see.
 */
export const PrReviewerStateSchema = z.enum([
  "requested",
  "in_progress",
  "approved",
  "changes_requested",
  "commented",
  "dismissed",
]);
export type PrReviewerState = z.infer<typeof PrReviewerStateSchema>;

/** What KIND of account a reviewer is — bots are reviewers here, not an edge case. */
export const PrReviewerKindSchema = z.enum(["user", "bot", "team", "mannequin"]);
export type PrReviewerKind = z.infer<typeof PrReviewerKindSchema>;

/** One reviewer on a PR, and where they've got to. */
export const PrReviewerSchema = z.object({
  login: z.string(),
  kind: PrReviewerKindSchema.default("user"),
  state: PrReviewerStateSchema,
  /** ISO timestamp of their latest SUBMITTED review, when they have one. */
  submittedAt: z.string().optional(),
  /**
   * They reviewed a commit that is no longer this PR's head — so their verdict
   * is about code you have since replaced. Distinct from having no review at
   * all, and the difference decides whether re-requesting them is warranted.
   */
  stale: z.boolean().optional(),
});
export type PrReviewer = z.infer<typeof PrReviewerSchema>;

/**
 * A tracked pull request — the third catalog, beside worktrees and terminals.
 *
 * Keyed `owner/repo#number` rather than by number alone: PR numbers restart at 1
 * per repository, and a store keyed on the bare number let one project's PR #7
 * overwrite another's (the exact hazard `ProjectPRsView` documents as its reason
 * for refusing to fold `pr-update` in at all).
 *
 * This holds LIVE STATE, continuously tracked, which is what separates it from
 * everything that came before: `Chat.prs` records only that a chat owns a PR,
 * and the old project overlay re-fetched from `gh` on every open and kept
 * nothing. `Chat.prs` remains the ownership pointer — `chatId` here is copied
 * FROM it — so the settled-PR green dot keeps reading the record it always has.
 */
export const PrSnapshotSchema = z.object({
  /** `owner/repo#number` — the primary key. */
  key: z.string(),
  repo: z.string(),
  number: z.number().int(),
  url: z.string(),
  title: z.string().default(""),
  branch: z.string().default(""),
  baseBranch: z.string().default(""),
  state: z.enum(["open", "closed", "merged"]).default("open"),
  isDraft: z.boolean().default(false),
  author: z.string().optional(),
  labels: z.array(z.string()).default([]),
  /** Parked by a hold label (see `isHeldByLabel`) — precomputed for the roster. */
  hold: z.boolean().default(false),
  /**
   * false = MERGE CONFLICTS. null = GitHub hasn't computed it yet, which it
   * reports as `UNKNOWN` on a PR it has only just been asked about — treating
   * that as "conflicted" would flag half the PRs opened in the last minute.
   */
  mergeable: z.boolean().nullable().default(null),
  mergeStateStatus: z.string().optional(),
  reviewDecision: ReviewDecisionSchema.nullable().default(null),
  reviewers: z.array(PrReviewerSchema).default([]),
  threads: z.array(ReviewThreadSchema).default([]),
  checks: z.array(CheckRunSchema).default([]),
  /** Issue-comment count (review threads are counted separately, in `threads`). */
  commentCount: z.number().int().optional(),
  /** Head sha, so a reviewer's verdict can be dated against the current code. */
  headRefOid: z.string().optional(),
  /** Diff size. What "how big is this change" means without opening GitHub. */
  additions: z.number().int().optional(),
  deletions: z.number().int().optional(),
  changedFiles: z.number().int().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  mergedAt: z.string().optional(),
  closedAt: z.string().optional(),

});
export type PrSnapshot = z.infer<typeof PrSnapshotSchema>;

/**
 * What Dispatch's own reviewer has been asked for on a PR, and what it has done.
 *
 * This is the "review requested" fact, held HERE rather than read live off
 * GitHub, because it has two sources that must look identical downstream: a
 * configured machine account appearing in GitHub's own reviewer queue, and a
 * local request recorded when no such account exists (see
 * `WorkflowReviewAgentConfigSchema`). The trigger reads one field either way.
 *
 * `reviewedSha` is the dedup, and it is a SHA rather than a flag on purpose: a
 * review is only spent on the code it read, so a push re-arms it while a
 * re-request on unchanged code does not. `rounds` is the backstop for the case
 * that defeats — an author who keeps pushing and re-requesting forever.
 */
export const PrReviewAgentStateSchema = z.object({
  /** Head sha a review was requested at and not yet served. */
  requestedSha: z.string().optional(),
  requestedAt: z.number().int().optional(),
  /** Who asked — a chat id, or the login found in GitHub's queue. */
  requestedBy: z.string().optional(),
  /** Head sha the last spawned review actually covered. */
  reviewedSha: z.string().optional(),
  /**
   * When the round was CLAIMED — not when a review landed. The lease is taken
   * before the reviewer chat exists (see `PrRegistry.claimReviewAgent`), so this
   * moves the instant the sweep decides to review and says nothing about whether
   * anything came of it. {@link postedAt} is the completion signal.
   */
  reviewedAt: z.number().int().optional(),
  /** The chat doing (or last to do) the review, so the row can link to it. */
  chatId: z.string().optional(),
  /** Reviews spawned for this PR — capped by `workflow.pr.reviewAgent.maxRounds`. */
  rounds: z.number().int().default(0),
  /**
   * When the reviewer actually POSTED its review, set from `post_review`
   * succeeding and cleared by the next claim.
   *
   * Added because there was no honest way to tell a review that is still running
   * from one that finished: `reviewedAt` is claim time, so a row carrying it is
   * equally a reviewer three minutes into reading the diff and one that filed
   * its findings an hour ago. The gap between `reviewedAt` and this is exactly
   * the in-flight window, and it is the only state in which "nothing has
   * appeared on the PR yet" is expected rather than a failure.
   */
  postedAt: z.number().int().optional(),
  /** Inline findings the last posted review left, so a round can say what it cost. */
  findings: z.number().int().optional(),
  /**
   * The verdict GitHub actually accepted for the last posted review.
   *
   * Worth keeping separately from the PR's own `reviewDecision` because in
   * self-review mode GitHub refuses a verdict on your own pull request and
   * downgrades it to a plain comment — so `reviewDecision` stays null however
   * blocking the findings were, and this is the only record that the reviewer
   * tried to block.
   */
  postedEvent: z.enum(["COMMENT", "REQUEST_CHANGES", "APPROVE"]).optional(),
  /**
   * The round cap in force, mirrored onto the row.
   *
   * `workflow.pr.reviewAgent.maxRounds` is per-project config the PR catalog
   * never sees, and a bare `rounds: 3` is indistinguishable from three of three
   * (the reviewer is done, permanently) and three of eight (another is coming).
   * Without this the cap is a silent stop.
   */
  maxRounds: z.number().int().optional(),
  /**
   * Rounds granted on THIS PR beyond the project's cap, by `request_review`'s
   * `extraRounds` override. The effective cap is `maxRounds + extraRounds`.
   *
   * A separate field rather than a bigger {@link maxRounds}, because
   * `maxRounds` is not the row's to keep: `notePolicy` rewrites it from
   * `workflow.pr.reviewAgent.maxRounds` on EVERY sweep pass, and
   * `claimReviewAgent` is handed the same config value by the sweep. A raise
   * written into `maxRounds` was therefore erased within ~90 seconds and could
   * never permit a claim — the override bought nothing and left the row worse
   * than a refusal would have, with a request armed at a head no claim would
   * ever serve. Held apart, the policy and the per-PR grant stop overwriting
   * each other.
   */
  extraRounds: z.number().int().optional(),
  /**
   * Why Dispatch's reviewer will not run for this PR at all.
   *
   * From `resolveReviewer`'s `problem`: a project that asks to review as a
   * dedicated account with no credential configured gets a DISABLED reviewer,
   * not one downgraded to self-review. That used to surface as a single
   * transient bus notice — miss the toast and the reviewer is simply, silently
   * not running. Held on the row it survives a reload and sits on the PRs it is
   * costing, which is where somebody wonders about it.
   */
  problem: z.string().optional(),
  /**
   * GitHub's own refusal, the last time Dispatch tried to put the reviewer into
   * THIS PR's review queue.
   *
   * Separate from {@link problem} because the two have different owners and
   * different lifetimes. `problem` is the project's identity failing to resolve,
   * and the sweep rewrites it from `resolveReviewer` on every pass — so a
   * per-PR fact parked there would be erased within 90 seconds. This is written
   * once, at the moment a request is refused, and cleared when the reviewer is
   * next seen in the queue.
   *
   * The refusal it was built for: a `dedicated` reviewer that is not a
   * collaborator on the repository gets
   * *"422 Reviews may only be requested from collaborators"*. In dedicated mode
   * that queue entry is the ONLY trigger for a review — nothing records a local
   * request, deliberately, so that one account cannot fire two triggers — which
   * makes the refusal permanent and total: no review will ever start on that PR.
   * It was reported once, as a warning line in a `create_pr` result, and then
   * lost the moment the transcript scrolled. Every PR that reviewer never looked
   * at afterwards was indistinguishable from a project with no reviewer at all.
   */
  requestError: z.string().optional(),
  /**
   * What each EARLIER round posted, keyed by its reviewer chat — newest last,
   * capped at {@link PR_REVIEW_PAST_ROUNDS_CAP}.
   *
   * {@link postedAt}/{@link findings}/{@link postedEvent} describe the current
   * round only, and the next claim clears them. Before this, the sidebar row for
   * every reviewer but the newest fell back to its run status — a PR reviewed
   * five times showed "1 comment" on one row and "Idle" on four that had each
   * filed findings. Archived at claim time, so a round that never posted leaves
   * nothing here rather than a fabricated "no comments".
   *
   * Optional: rows written before this field existed parse unchanged, and their
   * earlier rounds simply keep falling back to status — that history was already
   * overwritten and cannot be recovered.
   */
  pastRounds: z
    .array(
      z.object({
        chatId: z.string(),
        postedAt: z.number().int(),
        findings: z.number().int().optional(),
        postedEvent: z.enum(["COMMENT", "REQUEST_CHANGES", "APPROVE"]).optional(),
      }),
    )
    .optional(),
});
export type PrReviewAgentState = z.infer<typeof PrReviewAgentStateSchema>;
/** How many archived rounds a PR row keeps — well past any sane `maxRounds`. */
export const PR_REVIEW_PAST_ROUNDS_CAP = 20;

/**
 * A tracked PR's registry row: everything {@link PrSnapshotSchema} shows, plus
 * the bookkeeping that keeps it current.
 *
 * The split exists because the snapshot travels somewhere the row does not — a
 * PR tool FREEZES one into its result so the transcript stays a record of what
 * happened, rather than silently re-reading as today's state when you scroll
 * back to it a week later. Cadence counters have no business in that copy.
 */
export const PrRecordSchema = PrSnapshotSchema.extend({
  /* --- registry scope (RegistryScoped) --- */
  projectId: z.string().optional(),
  /**
   * The chat that owns this PR, from its `Chat.prs`. Absent = nobody in Dispatch
   * opened it — a human's PR, a bot's. Shown as "unattributed", exactly like a
   * worktree that appeared from outside: a visible, fixable state rather than an
   * invisible one.
   */
  chatId: z.string().optional(),

  /* --- tracking bookkeeping --- */
  firstSeenAt: z.number().int(),
  /** Last completed poll, epoch ms. 0 = created from a ref, never polled yet. */
  lastPolledAt: z.number().int().default(0),
  /** Last poll at which any tracked field actually CHANGED — the recency stamp. */
  lastChangedAt: z.number().int(),
  /** Earliest epoch ms the sweep should poll this row again (adaptive cadence). */
  nextPollAt: z.number().int().default(0),
  /** Consecutive polls that changed nothing — drives the backoff ladder. */
  quietPolls: z.number().int().default(0),
  /**
   * An agent is ACTIVELY watching this PR until this epoch-ms instant.
   *
   * `watch_pr` bumps it on every poll. While it holds, the sweep drops to its
   * fastest cadence: an agent blocked on a PR is the one moment where a minute
   * of staleness is a minute of a human's chat sitting idle, and it is also the
   * moment the poll is cheapest to justify — somebody is waiting on the answer.
   */
  watchedUntil: z.number().int().default(0),
  /**
   * Why the last poll failed. Kept ON the row rather than dropping it: a stale
   * row that says why it's stale is honest; one that silently keeps showing
   * five-minute-old state as current is not.
   */
  pollError: z.string().optional(),
  /**
   * Dispatch's own reviewer, on this PR: what it was asked for, what it has
   * done, and what is stopping it. Absent = nobody asked and nothing is in the
   * way. On the RECORD rather than the snapshot because it is bookkeeping: a
   * tool result frozen into a transcript should say what the PR looked like,
   * not carry a counter that keeps moving.
   */
  reviewAgent: PrReviewAgentStateSchema.optional(),
});
export type PrRecord = z.infer<typeof PrRecordSchema>;

/** Compose the registry key. The one place the `repo#number` shape is spelled. */
export function prRecordKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

/**
 * Read a registry key back apart — the inverse of {@link prRecordKey}, and here
 * so the shape stays spelled in exactly one place.
 *
 * `lastIndexOf` because a repository name can't contain `#` but a future scoped
 * one might; the number is always the tail. Returns null rather than a partial
 * result, so a caller can't half-trust it.
 */
export function parsePrRecordKey(key: string): { repo: string; number: number } | null {
  const at = key.lastIndexOf("#");
  if (at <= 0) return null;
  const number = Number(key.slice(at + 1));
  return Number.isInteger(number) && number > 0 ? { repo: key.slice(0, at), number } : null;
}

/** A GitHub Actions workflow definition. */
export const WorkflowDefSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  path: z.string(),
  state: z.string().optional(),
});
export type WorkflowDef = z.infer<typeof WorkflowDefSchema>;

/** A GitHub Actions run (dispatched or observed). */
export const WorkflowRunSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  workflowName: z.string().optional(),
  status: z.enum([
    "queued",
    "in_progress",
    "completed",
    "requested",
    "waiting",
    "pending",
  ]),
  conclusion: z
    .enum([
      "success",
      "failure",
      "neutral",
      "cancelled",
      "skipped",
      "timed_out",
      "action_required",
      "stale",
    ])
    .nullable()
    .optional(),
  event: z.string().optional(),
  headBranch: z.string().optional(),
  url: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

/** A workflow paired with its most-recent run (the default Actions view). */
export const WorkflowWithLastRunSchema = z.object({
  workflow: WorkflowDefSchema,
  /** The latest run of this workflow, or null when it has never run. */
  lastRun: WorkflowRunSchema.nullable(),
});
export type WorkflowWithLastRun = z.infer<typeof WorkflowWithLastRunSchema>;

/** One `workflow_dispatch` input, parsed from the workflow YAML (for a Run form). */
export const WorkflowInputSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  type: z.enum(["string", "boolean", "choice", "number", "environment"]).optional(),
  required: z.boolean().optional(),
  /** Stringified default (booleans/numbers coerced to text for form binding). */
  default: z.string().optional(),
  /** Allowed values when `type === "choice"`. */
  options: z.array(z.string()).optional(),
});
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

/* -------------------------------------------------------------------- chats */

/**
 * Why a chat was created, when something in the app spawned it to do a specific
 * job rather than a human opening a blank one.
 *
 * The point is recognition: a sidebar of a dozen chats all called "New chat"
 * hides the one that's off writing your agent config. `kind` is a stable slug
 * the UI maps to an icon + tint (unknown kinds fall back to the default dot, so
 * a new spawner never has to ship a UI change to be safe), and `label` is the
 * human sentence — the specific job, not the category.
 *
 * Convention for `kind`: `<feature>:<section>`, e.g. `config:agents`. Kept a
 * free string rather than an enum precisely so features can add purposes without
 * a schema migration; anything persisted is display metadata only and never
 * changes how the session runs.
 */
export const ChatPurposeSchema = z.object({
  kind: z.string(),
  label: z.string().optional(),
});
export type ChatPurpose = z.infer<typeof ChatPurposeSchema>;

/**
 * The `purpose.label` written for a chat another chat spawned, and its inverse.
 *
 * The pair lives together, in shared, because the SERVER writes that sentence
 * and the CLIENT reads a parent id back out of it — and the reading is what
 * decides whether the row nests. Split across two packages they are two prose
 * literals that agree by luck; the day they stop agreeing, `detached` silently
 * stops working and nothing fails except the layout.
 *
 * The parse is a LEGACY path. It exists for the chats spawned before
 * {@link ChatSchema}'s `parentChatId` did, whose only trace of a parent is this
 * sentence, and a chat written today always carries the field instead.
 *
 * A DETACHED chat is why the label has two forms. It arrives with no
 * `parentChatId` — that is how it says it wants no parent — which is exactly
 * what a pre-field chat looks like, so writing it the plain sentence would let
 * the legacy parse put back the edge the flag just removed. It still names its
 * parent, because losing that trace helps nobody; it just says so in a shape
 * {@link parseSpawnedParent} refuses.
 */
export function spawnedPurposeLabel(parentChatId: string, detached = false): string {
  return detached
    ? `Spawned by chat ${parentChatId} (detached)`
    : `Spawned by chat ${parentChatId}`;
}

/** The parent id in a {@link spawnedPurposeLabel}, or null if it names none. */
export function parseSpawnedParent(label: string | undefined): string | null {
  // Anchored at BOTH ends on purpose: the detached form is the nesting form plus
  // a suffix, so an open-ended pattern matches it and re-nests every chat that
  // asked not to be. That is the whole mechanism, not a formatting preference.
  const m = /^Spawned by chat (\S+)$/.exec(label ?? "");
  return m?.[1] ?? null;
}

/**
 * A reviewer chat's `purpose.label` — the sidebar sentence naming the pull
 * request it was spawned to read.
 *
 * Here, beside the spawned pair above, for the reason that pair documents: the
 * chats already on disk when `Chat.reviewOf` shipped carry their target ONLY in
 * this sentence, so a writer and a reader in different packages have to agree
 * about it forever. Three copies of the pattern (the task label, the sidebar,
 * the nesting walk) would agree by luck and drift in silence.
 */
export function reviewingPurposeLabel(repo: string, number: number): string {
  return `Reviewing PR #${number} in ${repo}`;
}

/**
 * The {@link PrRecordSchema} key in a {@link reviewingPurposeLabel}, or null.
 *
 * Null for the label a review with no PR context gets ("Reviewing a pull
 * request") — a reviewer that cannot name its target is still a reviewer, and
 * saying so is the honest answer rather than a guess.
 */
export function parseReviewingTarget(label: string | undefined): string | null {
  const m = /^Reviewing PR #(\d+) in (\S+)$/.exec(label ?? "");
  return m ? prRecordKey(m[2]!, Number(m[1])) : null;
}

/*
 * The two edges a chat files under its parent by. Here, beside the label
 * parsers they fall back on, because the sidebar (client `buildChatTree`) and
 * the spawn-depth check (server `chatNestingDepth`) must read the SAME edge:
 * each side used to carry its own copy "mirroring" the other, and a reviewer
 * the server counted a level shallower than the sidebar draws it could start a
 * row the sidebar has nowhere to put.
 */

/**
 * The pull request a reviewer chat was pointed at, as a `PrRecord` key.
 *
 * `reviewOf` is the record. The label parse behind it covers the reviewers
 * spawned BEFORE that field existed, whose only trace of their target is the
 * sentence `taskLabel` (server `agent-tasks.ts`) wrote for the sidebar. Dropping
 * it would strand every review already on disk at the top level — which is the
 * clutter the nesting exists to clear.
 */
export function reviewTargetKey(chat: Chat): string | null {
  if (chat.reviewOf) return chat.reviewOf;
  if (chat.purpose?.kind !== "pr:review") return null;
  return parseReviewingTarget(chat.purpose.label);
}

/**
 * The chat that spawned this one, when another chat did (`spawn_chat`).
 *
 * `parentChatId` is the record; the label parse behind it covers the chats
 * spawned before that field existed. Null for a chat a human opened, and for
 * one spawned with `detached: true` — which also arrives with no
 * `parentChatId`, so {@link parseSpawnedParent} is the one thing that could put
 * back what the flag took away. It declines to, because
 * {@link spawnedPurposeLabel} writes a detached chat a label it refuses.
 */
export function spawnParentId(chat: Chat): string | null {
  if (chat.parentChatId) return chat.parentChatId;
  if (chat.purpose?.kind !== "spawned") return null;
  return parseSpawnedParent(chat.purpose.label);
}

/**
 * A live turn cut short by a DELIBERATE server stop — an update, `app:stop`, or
 * Settings → Stop.
 *
 * Written by the broker during `dispose()`, and that is the whole trick:
 * `dispose()` runs ONLY on a graceful teardown, so the mere existence of this
 * record proves the outage was one Dispatch performed on itself. A crash, an OOM
 * or a `taskkill` runs no shutdown handler and therefore leaves no record —
 * which is exactly the discrimination auto-resume needs, bought without any
 * crash detection or heuristic that could misfire. The absent record is the
 * signal.
 *
 * Consumed once at boot and then stamped `settledAt`, so a later restart never
 * replays a continuation that already happened.
 */
export const ChatInterruptionSchema = z.object({
  /** Epoch ms of the shutdown that cut the turn short. */
  at: z.number().int(),
  /** What the chat was doing at that moment (`stop()` then overwrites it with `done`). */
  status: z.enum(["running", "waiting", "awaiting-input", "queued"]),
  /**
   * Build sha the interrupted server was running, when it had one.
   *
   * This is how "was it an update?" gets answered WITHOUT the shutdown path
   * needing to know why it was asked to stop. Boot compares this against the
   * running payload's own sha: a different one means the code changed under the
   * chat, i.e. an update — whoever performed it. So it covers `pnpm app:upgrade`,
   * which never tells the server anything, exactly as well as the in-app
   * installer that does. Absent on a source checkout (no release manifest);
   * those report as a plain restart.
   */
  sha: z.string().optional(),
  /**
   * Messages that were accepted but never reached the runtime. `stop()` clears
   * the outbox unconditionally, so without capturing them here they are simply
   * lost. Replayed as the continuation when present — a message somebody
   * already sent is a better continuation than anything we could compose.
   *
   * Objects, not bare strings, because WHO sent it changes what replaying it
   * means. A peer message re-sent without its {@link PeerSenderSchema} lands in
   * the human's own speech bubble and reaches the model without the
   * `<system-reminder>` naming the sending chat — and for a `chat_ask` it also
   * drops the `askId`, leaving the resumed agent no way to answer.
   */
  pending: z
    .array(
      z.object({
        text: z.string(),
        /** The sending CHAT, when this came from `chat_send` / `chat_ask`. */
        peer: PeerSenderSchema.optional(),
        /** The sending INTEGRATION, when it came through a token or a plugin. */
        channel: ChannelSenderSchema.optional(),
      }),
    )
    .default([]),
  /** Set once the boot pass has acted on this record. */
  settledAt: z.number().int().optional(),
  /** How the boot pass acted: continued it, or handed it back to the human. */
  settledAs: z.enum(["resumed", "needs-input", "skipped", "failed"]).optional(),
});
export type ChatInterruption = z.infer<typeof ChatInterruptionSchema>;

/** A chat: the crown-jewel session. May own many worktrees/PRs over its life. */
export const ChatSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  /**
   * The runtime this chat runs on, captured from the project at creation and
   * never changed afterwards.
   *
   * Pinned rather than read live because `sessionId` below is only meaningful
   * to the runtime that issued it — re-pointing a project's harness must not
   * silently make every existing chat unresumable. Absent means the chat
   * predates harness selection, i.e. Claude.
   */
  harness: HarnessKindSchema.optional(),
  /**
   * Last runtime migration. A migrated chat starts a fresh native session and
   * receives a bounded neutral transcript handoff; native session ids are never
   * reused across providers.
   */
  harnessHandoff: z
    .object({
      from: HarnessKindSchema,
      to: HarnessKindSchema,
      at: z.number().int(),
      /**
       * Set when the move was between two ACCOUNTS of one provider whose native
       * session could not be carried across — the handoff then reads as an
       * account switch rather than "moved from claude to claude".
       */
      fromSubscription: z.string().optional(),
      toSubscription: z.string().optional(),
    })
    .optional(),
  /**
   * The login account (see `subscriptions.ts`) this chat runs under. Absent, or
   * naming one that no longer exists, means the provider's default — resolve it
   * with `subscriptionFor`, never by reading this directly.
   */
  subscriptionId: z.string().optional(),
  /** Runtime session id captured from the init event (for resume/fork). */
  sessionId: z.string().optional(),
  /**
   * The provider's session-cumulative `total_cost_usd` as of this chat's last
   * result — the baseline each turn's own cost is measured against.
   *
   * Persisted next to {@link sessionId} because it has the same lifetime and the
   * same failure without it: a broker restarted mid-chat has no baseline in
   * memory, and if the provider carries its total across the resume, the first
   * turn back is booked the whole chat's spend. Bookkeeping — never rendered.
   */
  costBaselineUsd: z.number().optional(),
  /**
   * The same baseline for Claude's per-model `modelUsage`, which is cumulative
   * across the session exactly like its cost — and restored across a resume,
   * so a broker restart without this would book the whole chat's tokens to the
   * first turn back. Same lifetime as {@link costBaselineUsd}; never rendered.
   */
  tokenBaseline: z.record(z.string(), TokenFiguresSchema).optional(),
  agentId: z.string().optional(),
  /** Unset means off; independent of the provider and custom agent. */
  personaId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  /**
   * Mode, effort and model are tri-state PINS: set means "this chat chose",
   * absent means inherit live — project manifest `defaults`, then the app's
   * per-provider defaults, then the built-in floor — resolved by
   * `resolveChatPosture` at the moment the value is needed. They used to be
   * required and snapshotted at creation, which froze whatever the app default
   * was that day into every chat and made Settings → Chat → Effort a setting
   * that only ever reached chats not yet created.
   */
  modeId: z.string().optional(),
  effort: EffortSchema.optional(),
  /** SDK model id pinned on the session; unset inherits (see `modeId`). */
  model: z.string().optional(),
  /**
   * Worktree paths this chat currently owns — rewritten to the LIVE set by the
   * detector on every reconcile. For what this chat has EVER cut (the record
   * that outlives the reaper) read {@link Chat.worktreeHistory}.
   */
  worktrees: z.array(z.string()).default([]),
  /**
   * Every worktree this chat has owned, live or reaped, with the branch git
   * gave it. Append-only; a reaped tree is stamped `removedAt`, never dropped.
   *
   * Optional rather than `.default([])` — unlike its neighbours — because
   * ABSENT is a real and different state here: a chat written before the record
   * existed has no history and no way to get one, since the directories it
   * would describe are gone. An empty array would claim it cut nothing.
   */
  worktreeHistory: z.array(ChatWorktreeRecordSchema).optional(),
  prs: z.array(PRRefSchema).default([]),
  /**
   * The pull request this chat was spawned to REVIEW, as the catalog key
   * `owner/repo#number` (see {@link prRecordKey}).
   *
   * Deliberately NOT a {@link PRRef} in {@link prs}: that array means the PRs a
   * chat OPENED, and it is what the workspace roster attributes a row by. A
   * reviewer owns nothing — it is a second chat pointed at somebody else's pull
   * request — so recording it there would credit it with authoring the change it
   * was asked to criticise.
   *
   * `PrRecord.reviewAgent.chatId` is the reverse edge and cannot serve here: it
   * holds only the LATEST round. On a PR reviewed four times, three of the four
   * reviewer chats had no way back to the PR or to the chat that opened it, so
   * they sat at the sidebar's top level as four unrelated rows.
   */
  reviewOf: z.string().optional(),
  /**
   * The schedule that launched this chat (its id within the chat's project).
   * The durable edge "previous runs" is computed from — `purpose.label` names
   * the schedule too, but that is display text and changes on a rename, while
   * the id is the file stem and does not.
   */
  scheduleId: z.string().optional(),
  /**
   * The chat that spawned this one, when an agent created it via
   * `mcp__dispatch-chat__spawn_chat`.
   *
   * The GENERAL parent edge, where {@link reviewOf} is the PR-shaped special
   * case. A reviewer is joined to its parent THROUGH the pull request
   * (`reviewOf` → `PrRecord.chatId`) because that is the only edge that
   * survives a chat being spawned by the registry rather than by another chat.
   * A spawned chat has no PR to route through, so it needs the direct id — and
   * without it the sidebar had nowhere to file one, which is why five chats
   * spawned from one parent sat at the top level as five unrelated rows.
   *
   * Absent means top-level, which covers both a human's own chat and a spawn
   * the agent explicitly asked to detach (`spawn_chat({ detached: true })`).
   * Display-only: nothing about how a session RUNS reads this, so a stale or
   * dangling id costs a row its indentation and nothing else.
   */
  parentChatId: z.string().optional(),
  /**
   * The chat to message every time this one finishes a run — set by
   * `spawn_chat` for its caller unless it passed `notifyWhenComplete: false`.
   *
   * NOT {@link parentChatId}: that is the sidebar's display edge and a detached
   * spawn deliberately has none, yet still asked to hear back. Persisted rather
   * than held in memory because the notice is per RUN, not per spawn — a parent
   * that hands its child more work with `chat_send` after a restart must still
   * be told when that work is done, and an in-process map is empty by then.
   */
  notifyChatId: z.string().optional(),
  /** Last-known live status (authoritative source is the SessionBroker). */
  status: ChatStatusSchema.optional(),
  /** Why this chat exists, when the app spawned it for a job. Display-only. */
  purpose: ChatPurposeSchema.optional(),
  /**
   * The integration token that started this chat, when one did (see
   * `ChannelChatService`). NOT display metadata like `purpose`: it is what lets
   * that integration — and only it — archive the chat. Keyed by token ID,
   * because token NAMES are not unique: every OAuth client that registered
   * without a name is "Unnamed connector".
   */
  startedBy: z.object({ tokenId: z.string(), name: z.string() }).optional(),
  /**
   * Whether THIS chat's transcript shows the context Dispatch attached on your
   * behalf — surfaced memories, a working-tree snapshot, anything the model was
   * given that you never typed and never saw.
   *
   * Three-level setting: unset means inherit (project manifest `defaults`, then
   * app settings, then off). Only ever affects rendering — the model receives
   * the same context either way, so toggling it can't change how a chat runs.
   */
  showInjectedContext: z.boolean().optional(),
  /**
   * Which terminal backend this chat's managed shells run on, pinned for this
   * chat (`local`, or a plugin backend's id). Unset inherits the project's
   * `defaults.terminalBackend`, then local — see `resolveTerminalBackend`.
   * Read when a shell is OPENED, so changing it moves the next new shell, not
   * one already running. Read loosely, like every persisted backend id: a pin
   * in a newer format must not make this chat unreadable (see
   * `TERMINAL_BACKEND_REF_PATTERN`).
   */
  terminalBackend: TerminalBackendRefSchema.optional(),
  /**
   * Where this chat's MCP servers run, by server name — beats the server's own
   * `location` and `browser.location` (see `McpLocationSchema`). Read when a
   * session is BUILT, like every `mcpServers` setting: a change applies to the
   * chat's next session.
   */
  mcpLocations: z.record(z.string(), McpLocationSchema).optional(),
  /** Transcript-shell categories shown for this chat; unset inherits the project. */
  shellFilter: ShellTranscriptFilterSchema.optional(),
  /**
   * Per-chat state owned by PLUGINS, keyed by plugin id. The host never reads
   * a value in here; it only stores them, merges `PUT /api/chats/:id` writes
   * per key (`null` clears one), and carries the row on `chat-update` so every
   * tab's client half sees the same thing. One bag rather than a column per
   * plugin, because the schema cannot know which plugins exist — and a plugin
   * writing a top-level field would collide with the next host field by name.
   */
  ext: z.record(z.string(), z.unknown()).optional(),
  archived: z.boolean().optional(),
  /**
   * A pending (or just-settled) auto-resume after a usage limit. Persisted so a
   * server restart re-arms the timer instead of silently dropping the chat.
   */
  resume: ResumePlanSchema.optional(),
  /**
   * The turn a deliberate server stop cut short, and how boot settled it.
   * Absent means this chat has never been interrupted, or its record was
   * consumed and pruned. See {@link ChatInterruptionSchema}.
   */
  interruption: ChatInterruptionSchema.optional(),
  /**
   * When the user last sent a message, epoch ms. Distinct from `updatedAt`,
   * which any bookkeeping write bumps — this one moves ONLY on real user input,
   * which is what {@link isPrSettledIdle} needs to tell "the PR landed and
   * nobody has said anything since" from "the PR landed and we kept working".
   */
  lastUserMessageAt: z.number().int().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int().optional(),
});
export type Chat = z.infer<typeof ChatSchema>;

/**
 * Does this chat read as "PR done" — finished, its PR landed, nothing said
 * since? True when the chat is idle, one of its PRs reached a terminal state,
 * and no user message followed it.
 *
 * Derived from the persisted record rather than tracked as its own flag, so it
 * survives a server restart and a page reload alike. The broker's in-memory
 * `prWatchSettled` is the live echo of this; this is the durable truth.
 */
export function isPrSettledIdle(chat: Pick<Chat, "status" | "prs" | "updatedAt" | "lastUserMessageAt">): boolean {
  // Absent status means idle, matching what session creation assumes — a legacy
  // chat that never recorded one must not be locked out of the green dot.
  if ((chat.status ?? "idle") !== "idle") return false;
  let settledAt: number | undefined;
  for (const pr of chat.prs ?? []) {
    if (pr.state !== "merged" && pr.state !== "closed") continue;
    // A terminal PR with no `settledAt` predates that field. Its settle time is
    // unrecoverable, so fall back to the chat's last write — for a chat that
    // ended on a merge (the case this whole path exists for) that IS about when
    // it settled, and it lets already-landed chats read correctly instead of
    // staying gray forever.
    //
    // Only while the chat ALSO predates `lastUserMessageAt`, though: once we've
    // started recording user messages, an undated ref can't be compared against
    // them, and guessing "now" would pin the dot green through every later turn.
    const legacy = chat.lastUserMessageAt === undefined;
    const at = pr.settledAt ?? (legacy ? chat.updatedAt : undefined);
    if (at !== undefined && (settledAt === undefined || at > settledAt)) settledAt = at;
  }
  if (settledAt === undefined) return false;
  return (chat.lastUserMessageAt ?? 0) <= settledAt;
}

/* --------------------------------------------------------------- worktrees */

/** Result of `git worktree` inspection + diff-vs-base stats. */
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

/** A worktree as rendered: git's live view merged with its {@link WorktreeRecordSchema}. */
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

/* ----------------------------------------------------------------- runners */

export const RunnerStatusSchema = z.enum([
  "starting",
  "running",
  "stopping",
  "stopped",
  "crashed",
  "exited",
]);
export type RunnerStatus = z.infer<typeof RunnerStatusSchema>;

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

/* --------------------------------------------------------------- terminals */

/** Lifecycle of a persistent named shell managed by TerminalService. */
export const TerminalStatusSchema = z.enum(["live", "exited"]);
export type TerminalStatus = z.infer<typeof TerminalStatusSchema>;

/** Who opened a shell — an agent via `mcp__dispatch-workspace__terminal`, or a human. */
export const TerminalOriginSchema = z.enum(["agent", "ui"]);
export type TerminalOrigin = z.infer<typeof TerminalOriginSchema>;

/** One retained output line of a terminal transcript. */
export const TerminalLineSchema = z.object({
  /** `command` is the echoed input; the piped shell doesn't echo it itself. */
  stream: z.enum(["command", "stdout", "stderr"]),
  chunk: z.string(),
  ts: z.number().int(),
});
export type TerminalLineRecord = z.infer<typeof TerminalLineSchema>;

/**
 * A persistent, named shell whose cwd/env survive across commands — the agent's
 * `mcp__dispatch-workspace__terminal` sessions, visualized read-only in the UI. Keyed by
 * `${chatId}::${name}`.
 */
export const TerminalInfoSchema = z.object({
  id: z.string(),
  chatId: z.string(),
  /** Agent-chosen terminal name (e.g. "build", "server"). */
  name: z.string(),
  /** Live working directory (tracked after every command). */
  cwd: z.string(),
  status: TerminalStatusSchema,
  /** True while a command is executing in this shell. */
  busy: z.boolean().optional(),
  /** The most recent command run in this shell (header display). */
  lastCommand: z.string().optional(),
  /** Exit code of the most recent command (null = cmdlet / no native exit). */
  lastExitCode: z.number().int().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int().optional(),
  /**
   * Set while a BACKGROUND command holds this shell — a dev server, a watcher.
   * The distinction matters to a human reading the Terminals tab: a shell that
   * has been `busy` for two hours is either wedged or is deliberately hosting a
   * long-lived process, and only this field tells them which.
   */
  background: z
    .object({ command: z.string(), since: z.number().int() })
    .optional(),
  /** OS pid of the shell process (absent in tests / after exit). */
  pid: z.number().int().optional(),
  /**
   * Project the owning chat belongs to. A terminal has always BEEN in a project
   * — its cwd is a worktree of one — but it never said so, which made "every
   * shell in this project" a question the app could not answer.
   */
  projectId: z.string().optional(),
  /** Who opened it: an agent through the MCP tool, or a human in the UI. */
  origin: TerminalOriginSchema.optional(),
  /** Last time output or a command touched this shell (drives `since` filters). */
  lastActivityAt: z.number().int().optional(),
  /** Retained line count / byte size of this shell's transcript. */
  lines: z.number().int().optional(),
  bytes: z.number().int().optional(),
  /**
   * True when the shell is only a RECORD — its transcript survived, but the
   * process did not (a server restart, or a sweep that outlived the shell). You
   * can still read it; you cannot run in it.
   */
  archived: z.boolean().optional(),
  /**
   * Where this shell runs when a plugin terminal backend is involved — the
   * backend asked for, and whether it is up, connecting, or fell back to a
   * local shell (with the reason). Absent: a local shell chosen as local,
   * which is every terminal on an install with no backend plugin.
   */
  location: TerminalLocationSchema.optional(),
  /**
   * Why an exited shell ended, when its backend said: a lost connection reads
   * very differently from a shell that ran `exit`. Absent for a local shell.
   */
  exitReason: TerminalExitReasonSchema.optional(),
});
export type TerminalInfo = z.infer<typeof TerminalInfoSchema>;

/**
 * The persisted half of a terminal.
 *
 * Terminals used to live entirely in a `Map` — a restart lost every shell AND
 * every transcript, so "what did that build actually print?" was answerable only
 * while the process that ran it was still up. This is the row that outlives it;
 * the output itself goes to `terminals/<logId>.jsonl`.
 */
export const TerminalRecordSchema = z.object({
  /** `${chatId}::${name}` — the same key the live map uses. */
  id: z.string(),
  /**
   * Filename-safe id for this terminal's JSONL transcript. Separate from `id`
   * because `id` embeds an agent-chosen name that may contain anything at all,
   * and `::` is not a legal Windows filename to begin with.
   */
  logId: z.string(),
  chatId: z.string(),
  projectId: z.string().optional(),
  name: z.string(),
  cwd: z.string(),
  origin: TerminalOriginSchema,
  lastCommand: z.string().optional(),
  lastExitCode: z.number().int().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  lastActivityAt: z.number().int(),
  lines: z.number().int().default(0),
  bytes: z.number().int().default(0),
});
export type TerminalRecord = z.infer<typeof TerminalRecordSchema>;

/* -------------------------------------------------- checkpoints / workflow */

/** Per-message git-shadow-ref checkpoint (rollback map value). */
export const CheckpointSchema = z.object({
  messageId: z.string(),
  chatId: z.string(),
  /** Hidden git ref holding the tree snapshot. */
  ref: z.string(),
  /** SDK message uuid to fork/resume the session at. */
  sessionMessageUuid: z.string().optional(),
  worktreePath: z.string().optional(),
  createdAt: z.number().int(),
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;

/* ------------------------------------------------------------- agent memory */

/**
 * Classification of a durable project memory. Mirrors the kinds the human's own
 * Claude Code memory uses (a durable user preference, a piece of feedback, a
 * project fact, or a pointer to reference material).
 */
export const MemoryTypeSchema = z.enum(["user", "feedback", "project", "reference"]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

/**
 * One durable, cross-chat fact scoped to a PROJECT. Persisted as a single
 * markdown file (frontmatter `{ name, description, type }` + a markdown body)
 * under `.data/projects/<projectId>/memory/<file>`, listed by a generated
 * `MEMORY.md` index. The index + descriptions are injected into every session at
 * start (read); agents append via `mcp__dispatch-memory__remember` (write); the Memory
 * panel curates them.
 */
export const ProjectMemorySchema = z.object({
  /** Owning project id. */
  projectId: z.string(),
  /** Kebab-case slug — the memory's stable identity within its project. */
  name: z.string(),
  /** One-line description shown in the index + injected into the prompt. */
  description: z.string(),
  type: MemoryTypeSchema,
  /** Full markdown body (the fact itself). */
  body: z.string(),
  /** Markdown filename within the project's memory dir (e.g. "my-fact.md"). */
  file: z.string(),
  /** Last write time (epoch ms). */
  updatedAt: z.number().int().optional(),
});
export type ProjectMemory = z.infer<typeof ProjectMemorySchema>;

export const HouseRulesScopeSchema = z.enum(["global", "project"]);
export type HouseRulesScope = z.infer<typeof HouseRulesScopeSchema>;

/** One house-rules file — machine-wide (`global`) or one project's. */
export const HouseRulesFileSchema = z.object({
  scope: HouseRulesScopeSchema,
  /** Current text ("" when the file doesn't exist yet). */
  text: z.string(),
  /** Absolute path the text is read from / written to. */
  path: z.string(),
  /**
   * Character cap for this file, as RESOLVED for this project — the app setting
   * unless the project overrode it. Sent per-file rather than assumed by the
   * client, because the two scopes can genuinely differ: a project may raise its
   * own cap without touching the machine-wide one.
   */
  limit: z.number().int(),
});
export type HouseRulesFile = z.infer<typeof HouseRulesFileSchema>;

export const HouseRulesSchema = z.object({
  global: HouseRulesFileSchema,
  /** Null when no project was asked about. */
  project: HouseRulesFileSchema.nullable(),
  /**
   * Whether the project's rules follow the global ones or stand in for them.
   * Always `append` when no project was asked about. Carried here so the editor
   * can warn that the global file it is showing is not actually being sent.
   */
  mode: HouseRulesModeSchema,
});
export type HouseRules = z.infer<typeof HouseRulesSchema>;

/**
 * One file from Claude Code's OWN auto-memory for a project
 * (`~/.claude/projects/<slug>/memory/`). Separate from {@link ProjectMemory}:
 * Dispatch doesn't write these, Claude Code does, and the frontmatter shape is
 * Claude Code's (`metadata.type`), so they're surfaced raw rather than coerced.
 */
export const ClaudeMemoryFileSchema = z.object({
  /** File name within the memory dir (e.g. "MEMORY.md", "my-fact.md"). */
  file: z.string(),
  /** Frontmatter `name`, else the file name without `.md`. */
  name: z.string(),
  description: z.string(),
  /** Frontmatter `type` / `metadata.type` when present. */
  type: z.string().optional(),
  /** The markdown body (frontmatter stripped). */
  body: z.string(),
  /** The whole file as it is on disk — what the editor edits. */
  content: z.string(),
  /** True for the `MEMORY.md` index Claude Code loads into every session. */
  isIndex: z.boolean(),
  updatedAt: z.number().optional(),
});
export type ClaudeMemoryFile = z.infer<typeof ClaudeMemoryFileSchema>;

export const ClaudeMemoryListingSchema = z.object({
  /** The directory Claude Code reads for this project's repo path. */
  dir: z.string(),
  exists: z.boolean(),
  /** Index first, then name-sorted. */
  files: z.array(ClaudeMemoryFileSchema),
});
export type ClaudeMemoryListing = z.infer<typeof ClaudeMemoryListingSchema>;

/** A tracked GitHub workflow-dispatch job initiated from the UI. */
export const WorkflowRunRequestSchema = z.object({
  id: z.string(),
  projectId: z.string().optional(),
  chatId: z.string().optional(),
  workflow: z.string(),
  ref: z.string(),
  inputs: z.record(z.string(), z.string()).optional(),
  runId: z.number().int().optional(),
  status: z.string().optional(),
  createdAt: z.number().int(),
});
export type WorkflowRunRequest = z.infer<typeof WorkflowRunRequestSchema>;

/**
 * Where a chat's agent actually runs: its worktree, else the project checkout.
 *
 * Shared rather than server-local because the CLIENT needs the same answer —
 * the composer's file picker opens here, so that the paths it inserts are the
 * paths the agent for THAT chat will resolve. Two copies of this one-liner is
 * two chances for the picker to browse a directory the agent isn't in.
 */
export function chatRoot(
  chat: Pick<Chat, "worktrees">,
  project: Pick<Project, "repoPath">,
): string {
  return chat.worktrees[0] ?? project.repoPath;
}
