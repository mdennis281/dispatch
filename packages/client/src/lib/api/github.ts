/** GitHub: pull requests, Actions, issues, and the account that reviews. */
import type {
  CheckRun,
  RegistryQuery,
  PRInfo,
  PrRecord,
  PrRosterRow,
  WorkflowDef,
  WorkflowRun,
  WorkflowWithLastRun,
  WorkflowInput,
  CiArtifact,
  CiDispatchInfo,
  CiJob,
  CiJobLog,
  CiRun,
  CiRunFilter,
  CiRunPage,
  CiSummary,
  CiWorkflow,
  ReviewerStatus,
  Issue,
  IssueConfig,
  IssueSource,
  IssueWatch,
  IssueClaim,
  ResolvedIssuePolicy,
  ReviewerVerify,
} from "@dispatch/shared";
import {
  CheckRunSchema,
  CiArtifactSchema,
  CiDispatchInfoSchema,
  CiJobLogSchema,
  CiJobSchema,
  CiRunPageSchema,
  CiRunSchema,
  CiSummarySchema,
  CiWorkflowSchema,
  PRInfoSchema,
  PrRecordSchema,
  ReviewerStatusSchema,
  ReviewerVerifySchema,
  WorkflowDefSchema,
  WorkflowInputSchema,
  WorkflowRunSchema,
  WorkflowWithLastRunSchema,
} from "@dispatch/shared";
import { get, post, put, del, qs, route } from "./http.js";

/* the tracked-PR catalog — the Workspace view's third registry */
export const prs = {
  /**
   * The catalog. A pure read of the server's roster: no `gh` call, so it
   * answers immediately. Thousands of rows without a query, so no connect asks for
   * it: see {@link prs.listed}.
   */
  list: (query: Partial<RegistryQuery> = {}) =>
    // Unchecked for its cost: see check.ts.
    get<PrRosterRow[]>(`/api/prs${qs({ ...query })}`),
  /** The rows that go with `chats.list` asked the same way: those chats' PRs, every open one, and those with no chat. */
  listed: (query: { projectId?: string; all?: boolean } = {}) =>
    get<PrRosterRow[]>(`/api/prs/listed${qs(query)}`),
  /** Rows by key, at most `PR_ROWS_MAX`. One the catalog does not have is not in the answer. */
  rows: (keys: string[]) => get<PrRosterRow[]>(`/api/prs/rows${qs({ keys: keys.join() })}`),
  /** The checks of a settled PR, which `list` leaves out. Read from the catalog, not from GitHub. */
  checks: (key: string) => get<CheckRun[]>(`/api/prs/checks${qs({ key })}`, CheckRunSchema.array()),
  /** Poll one PR now, rather than waiting out its adaptive cadence. */
  refresh: (key: string) => post<PrRecord>("/api/prs/refresh", { key }, PrRecordSchema),
};

/* github control plane */
export const github = {
  prs: (projectId: string, opts?: { state?: string; base?: string; limit?: number }) =>
    get<PRInfo[]>(
      `/api/github/prs${qs({ projectId, state: opts?.state, base: opts?.base, limit: opts?.limit })}`,
      PRInfoSchema.array(),
    ),
  /** ALL open PRs for the project — the global (not per-chat) roster. */
  projectPrs: (projectId: string) =>
    get<PRInfo[]>(`/api/github/project-prs${qs({ projectId })}`, PRInfoSchema.array()),
  pr: (projectId: string, number: number) =>
    get<PRInfo>(route`/api/github/pr/${number}${qs({ projectId })}`, PRInfoSchema),
  /** Rich single-PR detail: check rollup + review decision + threads + counts. */
  prDetail: (projectId: string, number: number) =>
    get<PRInfo>(route`/api/github/pr/${number}/detail${qs({ projectId })}`, PRInfoSchema),
  workflows: (projectId: string) =>
    get<WorkflowDef[]>(`/api/github/workflows${qs({ projectId })}`, WorkflowDefSchema.array()),
  /** Each workflow paired with its latest run — the default Actions view. */
  workflowsStatus: (projectId: string) =>
    get<WorkflowWithLastRun[]>(`/api/github/workflows/status${qs({ projectId })}`, WorkflowWithLastRunSchema.array()),
  /** The `workflow_dispatch` input schema for a workflow (for the Run form). */
  workflowInputs: (projectId: string, workflow: string) =>
    get<WorkflowInput[]>(`/api/github/workflows/inputs${qs({ projectId, workflow })}`, WorkflowInputSchema.array()),
  runs: (projectId: string, opts?: { workflow?: string; branch?: string; limit?: number }) =>
    get<WorkflowRun[]>(
      `/api/github/runs${qs({ projectId, workflow: opts?.workflow, branch: opts?.branch, limit: opts?.limit })}`,
      WorkflowRunSchema.array(),
    ),
  action: (body: Record<string, unknown>) =>
    post<{ ok: boolean }>("/api/github/action", body),
};

/* CI/CD — one call per page section, so each loads (and fails) on its own */
export const ci = {
  summary: (projectId: string) => get<CiSummary>(route`/api/projects/${projectId}/ci`, CiSummarySchema),
  workflows: (projectId: string) =>
    get<CiWorkflow[]>(route`/api/projects/${projectId}/ci/workflows`, CiWorkflowSchema.array()),
  runs: (projectId: string, filter: CiRunFilter = {}) =>
    get<CiRunPage>(
      route`/api/projects/${projectId}/ci/runs${qs({
        workflowId: filter.workflowId,
        branch: filter.branch,
        event: filter.event,
        status: filter.status,
        page: filter.page,
        perPage: filter.perPage,
      })}`,
      CiRunPageSchema,
    ),
  run: (projectId: string, runId: number) =>
    get<CiRun>(route`/api/projects/${projectId}/ci/runs/${runId}`, CiRunSchema),
  jobs: (projectId: string, runId: number) =>
    get<CiJob[]>(route`/api/projects/${projectId}/ci/runs/${runId}/jobs`, CiJobSchema.array()),
  artifacts: (projectId: string, runId: number) =>
    get<CiArtifact[]>(route`/api/projects/${projectId}/ci/runs/${runId}/artifacts`, CiArtifactSchema.array()),
  jobLog: (projectId: string, jobId: number) =>
    get<CiJobLog>(route`/api/projects/${projectId}/ci/jobs/${jobId}/logs`, CiJobLogSchema),
  dispatchInfo: (projectId: string, workflowId: number) =>
    get<CiDispatchInfo>(route`/api/projects/${projectId}/ci/workflows/${workflowId}/dispatch`, CiDispatchInfoSchema),
  dispatch: (
    projectId: string,
    workflowId: number,
    body: { ref: string; inputs?: Record<string, string> },
  ) => post<{ ok: boolean }>(`/api/projects/${projectId}/ci/workflows/${workflowId}/dispatch`, body),
  rerun: (projectId: string, runId: number, opts: { failedOnly?: boolean } = {}) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/ci/runs/${runId}/rerun`, opts),
  rerunJob: (projectId: string, jobId: number) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/ci/jobs/${jobId}/rerun`, {}),
  cancel: (projectId: string, runId: number) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/ci/runs/${runId}/cancel`, {}),
};

/** Issue-triggered chats (see routes/issues.ts). */
export const issues = {
  /** What origin implies vs what the manifest authored — the pane's autofill. */
  source: (projectId: string) =>
    get<{
      configured: IssueSource | null;
      detected: IssueSource | null;
      remote: string | null;
      effective: { source: IssueSource; from: "config" | "origin" } | null;
    }>(`/api/projects/${projectId}/issues/source`),
  status: (projectId: string) =>
    get<{
      config: IssueConfig | null;
      policy: ResolvedIssuePolicy;
      globalEnabled: boolean;
      active: boolean;
      watch: IssueWatch | null;
      claims: IssueClaim[];
    }>(`/api/projects/${projectId}/issues/status`),
  /** Poll now, ignoring the interval. */
  poll: (projectId: string) =>
    post<{
      skipped?: string;
      seen: Array<{ number: number; title: string; url: string; taken: boolean; reason?: string }>;
      taken: number[];
      chatId?: string;
      error?: string;
    }>(`/api/projects/${projectId}/issues/poll`),
  /** The tracker's open issues NOW, each with what a poll would do about it. */
  open: (projectId: string) =>
    get<{
      issues: Array<{
        issue: Issue;
        claim?: Pick<IssueClaim, "state" | "chatId" | "note">;
        reason?: string;
      }>;
    }>(`/api/projects/${projectId}/issues/open`),
  /** Hand chosen issues to one chat — the human's pick, past every filter. */
  take: (projectId: string, numbers: number[]) =>
    post<{
      taken: number[];
      refused: Array<{ number: number; reason: string }>;
      chatId?: string;
      error?: string;
    }>(`/api/projects/${projectId}/issues/take`, { numbers }),
};

/**
 * The PR reviewer's machine account (see routes/reviewer.ts).
 *
 * App-wide, not per-project: one account reviews every repo you own, and its
 * token is a secret that must never reach `.dispatch/project.yaml` — which is
 * committed. The token is WRITE-ONLY across this boundary; nothing here ever
 * returns it, so a session that didn't set it can't read it back.
 */
export const reviewer = {
  get: () => get<ReviewerStatus>("/api/reviewer", ReviewerStatusSchema),
  /** Verified before it is stored — a rejected token is a 400, not a saved one. */
  save: (body: { token: string; projectId?: string }) =>
    put<ReviewerStatus & { verify: ReviewerVerify }>("/api/reviewer", body),
  remove: () => del<void>("/api/reviewer"),
  /** Re-check what's stored, or try a candidate token before committing to it. */
  verify: (body: { token?: string; projectId?: string } = {}) =>
    post<ReviewerVerify>("/api/reviewer/verify", body, ReviewerVerifySchema),
};
