/**
 * The typed REST client for the @dispatch/server API (everything under /api),
 * speaking the @dispatch/shared domain types. This file only composes it: the
 * calls live in `lib/api/`, one module per domain, because every feature used to
 * add its own here and parallel branches kept colliding in one 2,000-line file.
 *
 * To add a call, put it in its domain's module. A new group also goes in `api`
 * below, and a new exported type in the re-exports, so the rest of the client
 * keeps importing from `lib/api` alone (tests mock that one path).
 */
import type {
  PluginInfo,
  PluginInstance,
  PluginCatalog,
  PluginCatalogsStatus,
  PluginInspectResult,
  PluginInspection,
  PluginAutoUpdate,
  PluginUpdateStatus,
  PluginInstallResult,
  PluginOAuthConnectResult,
  PluginUninstallPreview,
  PluginUninstallResult,
  PluginUpdateCheck,
  PluginUpdateResult,
  AttentionItem,
  NotificationPrefs,
  PermissionRequest,
  RunnerInstance,
  RunnerLogLine,
  RegistryQuery,
  TerminalInfo,
  PRInfo,
  PrRecord,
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
  McpCatalog,
  McpEnablementScope,
  UsageSnapshot,
  UsageOverview,
  ResetSpendResult,
  ChatRuntimeResponse,
  MetricDimension,
  MetricEvent,
  MetricFacetsResponse,
  MetricFilter,
  MetricQueryInput,
  TokenQueryInput,
  TokenReport,
  LimitQueryInput,
  LimitReport,
  MetricSeriesResponse,
  MetricSpan,
  MetricSpanDimension,
  MetricSpanFacetsResponse,
  MetricSpanFilter,
  MetricSpanQueryInput,
  MetricSpanSeriesResponse,
  MetricSpanSummary,
  MetricSpanTotalsResponse,
  MetricTotalsResponse,
  HomeOverview,
  HomeWindow,
  UpdateStatus,
  RestartResumeStatus,
  SchedulerSnapshot,
  PauseState,
  UpdateChannel,
  HarnessKind,
  ReviewerStatus,
  SecretDelete,
  SecretPut,
  SecretRefreshReport,
  SecretSummary,
  Issue,
  IssueConfig,
  IssueSource,
  IssueWatch,
  IssueClaim,
  ResolvedIssuePolicy,
  ReviewerVerify,
  ResourceSnapshot,
  SystemResources,
  ChatProcessDetail,
  GrowthFrame,
  GrowthProgress,
  GrowthReport,
  TerminalBackendInfo,
  TerminalPortForward,
  SshKeyCreate,
  SshKeyGrant,
  SshKeyPluginGrant,
  SshKeyPluginOption,
  SshKeysListing,
  SshKeySummary,
  WebhookDelivery,
  WebhookSubscription,
  WebhookSubscriptionInput,
  WebhookSubscriptionPublic,
} from "@dispatch/shared";
import { chats, commands } from "./api/chats.js";
import { projects, projectConfig, schedules, tasks } from "./api/projects.js";
import { personas, agents, modes, models, harnesses, subscriptions } from "./api/agents.js";
import { memory, authored, houseRules, claudeMemory } from "./api/knowledge.js";
import { setup, settings } from "./api/settings.js";
import { files, fs } from "./api/files.js";
import { worktrees, git } from "./api/git.js";
import { get, stream, post, put, patch, del, qs } from "./api/http.js";

export { ApiError } from "./apiError.js";
export { request } from "./api/http.js";
export type { ChatTriState, ChatPatch, UploadAssetBody } from "./api/chats.js";
export { assetUrl, fsAssetUrl } from "./api/chats.js";
export type { ProjectDefaultsPatch } from "./api/projects.js";
export type { HarnessInfo } from "./api/agents.js";
export type { AuthoredBody } from "./api/knowledge.js";
export type { AppSettings, AppSettingsDefaults } from "./api/settings.js";
export type { IndexedFile, FileSearchResult, PathProbe } from "./api/files.js";
export type {
  ServerFileDiff,
  ServerWorktreeDiff,
  WorktreeFileContent,
  WorktreeImageContent,
} from "./api/git.js";
export { gitFileRawUrl } from "./api/git.js";

/** Whose usage: an account, and/or the provider whose default account to read. */
export interface UsageTarget {
  harness: HarnessKind;
  subscriptionId?: string;
}

function usageQuery(target: UsageTarget): string {
  const q = new URLSearchParams({ harness: target.harness });
  if (target.subscriptionId) q.set("subscription", target.subscriptionId);
  return q.toString();
}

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

/** The typed REST surface, grouped by resource. */
export const api = {
  personas,
  schedules,
  projects,
  chats,
  agents,
  modes,
  models,
  harnesses,
  subscriptions,
  projectConfig,
  tasks,
  commands,
  memory,
  authored,
  houseRules,
  claudeMemory,

  /* MCP catalog — every tool endpoint (custom manager + external) per project */
  mcp: {
    catalog: (
      projectId: string,
      opts?: { fresh?: boolean; harness?: string; model?: string },
    ) =>
      get<McpCatalog>(
        `/api/projects/${projectId}/mcp${qs({
          fresh: opts?.fresh ? 1 : undefined,
          // Naming a runtime asks what THAT runtime would actually be handed —
          // the project view omits both and sees the surface with no runtime pin
          // applied.
          harness: opts?.harness,
          model: opts?.model,
        })}`,
      ),
    /**
     * Pin one server on/off at a scope, or `null` to clear the pin and inherit.
     * Returns the rebuilt catalog, so the switch settles on what the server
     * actually resolved rather than on what the click optimistically assumed.
     */
    setEnabled: (
      projectId: string,
      name: string,
      scope: McpEnablementScope,
      enabled: boolean | null,
      /** Required by the `harness` and `model` scopes; ignored by the others. */
      runtime?: { harness?: string; model?: string },
    ) =>
      put<McpCatalog>(`/api/projects/${projectId}/mcp/${encodeURIComponent(name)}/enabled`, {
        scope,
        enabled,
        ...(runtime?.harness ? { harness: runtime.harness } : {}),
        ...(runtime?.model ? { model: runtime.model } : {}),
      }),
  },

  /* attention queue snapshot */
  attention: {
    list: (chatId?: string) =>
      get<AttentionItem[]>(`/api/attention${qs({ chatId })}`),
    /**
     * Dismiss outstanding items. `kinds` omitted clears only the retrospective
     * ones (idle / done / review) — a permission or question is a blocked agent,
     * and it is what marks that chat "Needs input" in the sidebar.
     *
     * Server-side rather than a local hide: every device reads the same queue,
     * and a client-only drop comes straight back on the next reload.
     */
    clear: (opts: { chatId?: string; kinds?: Array<AttentionItem["kind"]> } = {}) =>
      // An EMPTY `kinds` means "clear nothing", and is answered without a
      // request: serialized it would vanish from the query string and arrive as
      // the omitted-kinds default, which is the broad clear — the exact opposite.
      opts.kinds && opts.kinds.length === 0
        ? Promise.resolve({ cleared: 0, ids: [] as string[] })
        : del<{ cleared: number; ids: string[] }>(
            `/api/attention${qs({ chatId: opts.chatId, kinds: opts.kinds?.join(",") })}`,
          ),
    /** Open permission/question requests to re-materialize inline cards on (re)connect. */
    pendingPermissions: () =>
      get<PermissionRequest[]>("/api/attention/permissions"),
  },

  /* web push — server-sent notifications (the only path an iOS app has) */
  /** Outbound webhook subscriptions — Settings → Integrations. See routes/webhooks.ts. */
  webhooks: {
    list: () => get<WebhookSubscriptionPublic[]>("/api/webhooks"),
    /** The one response that carries the secret: show it, then forget it. */
    create: (body: WebhookSubscriptionInput) => post<WebhookSubscription>("/api/webhooks", body),
    /** Partial. A `secret` in the body rotates it and comes back in the response. */
    update: (id: string, body: Partial<WebhookSubscriptionInput>) =>
      put<WebhookSubscriptionPublic & { secret?: string }>(`/api/webhooks/${encodeURIComponent(id)}`, body),
    remove: (id: string) => del<void>(`/api/webhooks/${encodeURIComponent(id)}`),
    /** Fires a synthetic delivery and returns it after the first attempt. */
    test: (id: string) => post<WebhookDelivery>(`/api/webhooks/${encodeURIComponent(id)}/test`),
    deliveries: (id: string, limit = 50) =>
      get<WebhookDelivery[]>(`/api/webhooks/${encodeURIComponent(id)}/deliveries?limit=${limit}`),
    redeliver: (id: string, deliveryId: string) =>
      post<WebhookDelivery>(
        `/api/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/redeliver`,
      ),
  },
  push: {
    /** The VAPID public key `pushManager.subscribe` needs. */
    key: () => get<{ publicKey: string }>("/api/push/key"),
    devices: () =>
      get<Array<{ id: string; label?: string; createdAt: number; updatedAt: number }>>(
        "/api/push/devices",
      ),
    /** Forget one device by its fingerprint — for a registration no device can name any more. */
    removeDevice: (id: string) => del<{ removed: boolean }>(`/api/push/devices/${encodeURIComponent(id)}`),
    subscribe: (body: {
      subscription: unknown;
      prefs?: NotificationPrefs;
      label?: string;
      deviceId?: string;
      replaces?: string;
    }) =>
      post<{ id: string; prefs: NotificationPrefs }>("/api/push/subscribe", body),
    /**
     * Retune one device's filters. Server-side because iOS revokes a
     * subscription whose push handler declines to show anything — a muted event
     * has to be one that is never sent. See lib/webPush.ts.
     */
    setPrefs: (endpoint: string, prefs: NotificationPrefs) =>
      put<{ ok: true }>("/api/push/prefs", { endpoint, prefs }),
    /** "The app is in front of me" — suppresses pushes to a screen already showing it. */
    presence: (endpoint: string, inFront: boolean) =>
      post<{ ok: true }>("/api/push/presence", { endpoint, inFront }),
    test: (endpoint: string) => post<{ ok: true }>("/api/push/test", { endpoint }),
    unsubscribe: (endpoint: string) =>
      post<{ removed: boolean }>("/api/push/unsubscribe", { endpoint }),
  },

  /* runners */
  runners: {
    list: () => get<RunnerInstance[]>("/api/runners"),
    start: (body: {
      subAppId: string;
      worktreePath?: string;
      branch?: string;
      projectId?: string;
      chatId?: string;
    }) => post<RunnerInstance>("/api/runners", body),
    stop: (id: string) => del<void>(`/api/runners/${id}`),
    logs: (id: string) => get<RunnerLogLine[]>(`/api/runners/${id}/logs`),
  },

  /* OS-level process inspector — what's actually holding a project's ports */
  processes: {
    list: (projectId: string) =>
      get<ProjectProcess[]>(`/api/projects/${projectId}/processes`),
    kill: (projectId: string, pids: number[]) =>
      post<KillResult[]>(`/api/projects/${projectId}/processes/kill`, { pids }),
  },

  /* persistent named shells — opened by the agent (mcp__dispatch-workspace__terminal) OR
     by a human from the Terminals panel; both land on the same shells. */
  terminals: {
    /**
     * The catalog. Passing nothing sweeps app-wide; the scope/q filters are the
     * same predicate the server applies to `mcp__dispatch-workspace__terminal_output`'s
     * list, so what the Workspace view shows and what an agent sees agree.
     */
    list: (query: Partial<RegistryQuery> = {}) =>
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
      post<TerminalInfo>("/api/terminals", { chatId, name }),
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
  },

  /* the tracked-PR catalog — the Workspace view's third registry */
  prs: {
    /**
     * The catalog. A pure read of the server's roster: no `gh` call, so it
     * answers immediately. Clients call this ONCE on connect and then follow
     * `pr-record-update` on the socket — which is why the PRs tab renders with
     * no fetch when you open it, unlike the overlay it replaces.
     */
    list: (query: Partial<RegistryQuery> = {}) =>
      get<PrRecord[]>(`/api/prs${qs({ ...query })}`),
    /** Poll one PR now, rather than waiting out its adaptive cadence. */
    refresh: (key: string) => post<PrRecord>("/api/prs/refresh", { key }),
  },
  files,
  fs,
  worktrees,
  git,

  /* github control plane */
  github: {
    prs: (projectId: string, opts?: { state?: string; base?: string; limit?: number }) =>
      get<PRInfo[]>(
        `/api/github/prs${qs({ projectId, state: opts?.state, base: opts?.base, limit: opts?.limit })}`,
      ),
    /** ALL open PRs for the project — the global (not per-chat) roster. */
    projectPrs: (projectId: string) =>
      get<PRInfo[]>(`/api/github/project-prs${qs({ projectId })}`),
    pr: (projectId: string, number: number) =>
      get<PRInfo>(`/api/github/pr/${number}${qs({ projectId })}`),
    /** Rich single-PR detail: check rollup + review decision + threads + counts. */
    prDetail: (projectId: string, number: number) =>
      get<PRInfo>(`/api/github/pr/${number}/detail${qs({ projectId })}`),
    workflows: (projectId: string) =>
      get<WorkflowDef[]>(`/api/github/workflows${qs({ projectId })}`),
    /** Each workflow paired with its latest run — the default Actions view. */
    workflowsStatus: (projectId: string) =>
      get<WorkflowWithLastRun[]>(`/api/github/workflows/status${qs({ projectId })}`),
    /** The `workflow_dispatch` input schema for a workflow (for the Run form). */
    workflowInputs: (projectId: string, workflow: string) =>
      get<WorkflowInput[]>(`/api/github/workflows/inputs${qs({ projectId, workflow })}`),
    runs: (projectId: string, opts?: { workflow?: string; branch?: string; limit?: number }) =>
      get<WorkflowRun[]>(
        `/api/github/runs${qs({ projectId, workflow: opts?.workflow, branch: opts?.branch, limit: opts?.limit })}`,
      ),
    action: (body: Record<string, unknown>) =>
      post<{ ok: boolean }>("/api/github/action", body),
  },

  /* CI/CD — one call per page section, so each loads (and fails) on its own */
  ci: {
    summary: (projectId: string) => get<CiSummary>(`/api/projects/${projectId}/ci`),
    workflows: (projectId: string) =>
      get<CiWorkflow[]>(`/api/projects/${projectId}/ci/workflows`),
    runs: (projectId: string, filter: CiRunFilter = {}) =>
      get<CiRunPage>(
        `/api/projects/${projectId}/ci/runs${qs({
          workflowId: filter.workflowId,
          branch: filter.branch,
          event: filter.event,
          status: filter.status,
          page: filter.page,
          perPage: filter.perPage,
        })}`,
      ),
    run: (projectId: string, runId: number) =>
      get<CiRun>(`/api/projects/${projectId}/ci/runs/${runId}`),
    jobs: (projectId: string, runId: number) =>
      get<CiJob[]>(`/api/projects/${projectId}/ci/runs/${runId}/jobs`),
    artifacts: (projectId: string, runId: number) =>
      get<CiArtifact[]>(`/api/projects/${projectId}/ci/runs/${runId}/artifacts`),
    jobLog: (projectId: string, jobId: number) =>
      get<CiJobLog>(`/api/projects/${projectId}/ci/jobs/${jobId}/logs`),
    dispatchInfo: (projectId: string, workflowId: number) =>
      get<CiDispatchInfo>(`/api/projects/${projectId}/ci/workflows/${workflowId}/dispatch`),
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
  },
  setup,

  /* plugins — Settings → Plugins. Targeted patches; never a settings-draft write. */
  plugins: {
    list: () => get<PluginInfo[]>("/api/plugins"),
    /** Which instance this is, the one `ctx.instance` describes. */
    instance: () => get<PluginInstance>("/api/plugins/instance"),
    setEnabled: (id: string, enabled: boolean) =>
      put<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/enabled`, { enabled }),
    setSettings: (id: string, settings: Record<string, unknown>) =>
      put<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/settings`, { settings }),
    /**
     * Merge-patch: only these keys move; `null` (or `undefined`, which JSON
     * cannot carry, so it is sent as `null`) removes one. What the form saves
     * with, so a key the plugin wrote while the form was open survives.
     */
    patchSettings: (id: string, changes: Record<string, unknown>) =>
      patch<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/settings`, {
        patch: Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v === undefined ? null : v])),
      }),
    /** Open the plugin's directory in the file manager of the machine Dispatch runs on. */
    reveal: (id: string) => post<{ ok: boolean; dir: string }>(`/api/plugins/${encodeURIComponent(id)}/reveal`),
    retryCleanups: (id: string) => post<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/cleanups/retry`),
    discardCleanups: (id: string) => del<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/cleanups`),
    /** Start the host-run OAuth round trip for one of the plugin's declared clients; navigate to the URL. */
    oauthConnect: (id: string, name: string) =>
      post<PluginOAuthConnectResult>(`/api/plugins/${encodeURIComponent(id)}/oauth/${encodeURIComponent(name)}/connect`),
    /** Forget the stored tokens for one client. Returns the refreshed row. */
    oauthDisconnect: (id: string, name: string) =>
      del<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/oauth/${encodeURIComponent(name)}`),
    /** Read a plugin at a git URL — manifest, README, static scan — without running any of it. Owner only. */
    /** Or, when the URL holds several plugins, a collection report with one full report per plugin. */
    inspect: (url: string) => post<PluginInspectResult>("/api/plugins/inspect", { url }),
    /**
     * Install exactly the inspected `sha`. `replace` confirms overwriting an installed copy; `subdir`
     * picks one plugin of a collection (its report's `source.subdir`). `allowBreaking` is the owner's
     * typed confirmation that a replace may break the installed plugins its report's `breaks` names.
     * Owner only.
     */
    install: (url: string, sha: string, replace = false, subdir?: string, allowBreaking = false) =>
      post<PluginInstallResult & { plugin?: PluginInfo }>("/api/plugins/install", {
        url,
        sha,
        replace,
        ...(subdir !== undefined ? { subdir } : {}),
        ...(allowBreaking ? { allowBreaking: true } : {}),
      }),
    /** Resolve the recorded source against its remote; when newer, the target's report and its diff. Owner only. */
    checkUpdate: (id: string) => post<PluginUpdateCheck>(`/api/plugins/${encodeURIComponent(id)}/check-update`),
    /**
     * Install the target `checkUpdate` showed. Refused (409) if the ref moved since, or if it breaks
     * an installed plugin using it and `allowBreaking` (the typed confirmation) is not set. Owner only.
     */
    update: (id: string, sha: string, allowBreaking = false) =>
      post<PluginUpdateResult>(`/api/plugins/${encodeURIComponent(id)}/update`, { sha, ...(allowBreaking ? { allowBreaking: true } : {}) }),
    /** What the background update check does with this plugin: off, notify, or auto (safe updates only). Owner only. */
    setAutoUpdate: (id: string, policy: PluginAutoUpdate) =>
      put<PluginInfo>(`/api/plugins/${encodeURIComponent(id)}/auto-update`, { policy }),
    /** The background check's latest answers and what it auto-installed since boot. Owner only. */
    updates: () => get<PluginUpdateStatus>("/api/plugins/updates"),
    /** Exactly what Uninstall would remove — for the confirm dialog. Owner only. */
    uninstallPreview: (id: string) => get<PluginUninstallPreview>(`/api/plugins/${encodeURIComponent(id)}/uninstall`),
    /** Remove it; `purge` also deletes its settings, kv, secrets and OAuth tokens. Owner only. */
    uninstall: (id: string, purge: boolean) =>
      post<PluginUninstallResult>(`/api/plugins/${encodeURIComponent(id)}/uninstall`, { purge }),
  },

  /*
   * pluginCatalogs — repositories Settings → Plugins lists plugins from, the
   * built-in one included. Served from the server's cache; Refresh re-reads.
   * Owner only.
   */
  pluginCatalogs: {
    list: () => get<PluginCatalogsStatus>("/api/plugin-catalogs"),
    /** Refused unless the URL holds at least one plugin — the server reads it before saving. */
    add: (url: string, label?: string) =>
      post<PluginCatalog>("/api/plugin-catalogs", { url, ...(label ? { label } : {}) }),
    remove: (id: string) => del<{ ok: boolean }>(`/api/plugin-catalogs/${encodeURIComponent(id)}`),
    setEnabled: (id: string, enabled: boolean) =>
      put<PluginCatalog>(`/api/plugin-catalogs/${encodeURIComponent(id)}/enabled`, { enabled }),
    refresh: (id: string) => post<PluginCatalog>(`/api/plugin-catalogs/${encodeURIComponent(id)}/refresh`),
    refreshAll: () => post<PluginCatalogsStatus>("/api/plugin-catalogs/refresh"),
    /** One listed plugin's full report — what Install installs, with its installed state as of now. */
    plugin: (id: string, subdir: string) =>
      get<PluginInspection>(`/api/plugin-catalogs/${encodeURIComponent(id)}/plugin?subdir=${encodeURIComponent(subdir)}`),
  },
  settings,

  /**
   * The PR reviewer's machine account (see routes/reviewer.ts).
   *
   * App-wide, not per-project: one account reviews every repo you own, and its
   * token is a secret that must never reach `.dispatch/project.yaml` — which is
   * committed. The token is WRITE-ONLY across this boundary; nothing here ever
   * returns it, so a session that didn't set it can't read it back.
   */
  /** Issue-triggered chats (see routes/issues.ts). */
  issues: {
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
  },

  /**
   * The secret store (see routes/secrets.ts). Write-only: nothing here returns a
   * value, and there is deliberately no way to ask for one.
   */
  sshKeys: {
    list: () =>
      get<SshKeysListing & { chatTitles: Record<string, string>; plugins?: SshKeyPluginOption[] }>("/api/ssh-keys"),
    create: (body: SshKeyCreate) => post<{ key: SshKeySummary }>("/api/ssh-keys", body),
    rename: (id: string, name: string) => patch<{ key: SshKeySummary }>(`/api/ssh-keys/${encodeURIComponent(id)}`, { name }),
    remove: (id: string) => del<{ deleted: boolean }>(`/api/ssh-keys/${encodeURIComponent(id)}`),
    grantProject: (id: string, projectId: string) =>
      post<{ grant: SshKeyGrant }>(`/api/ssh-keys/${encodeURIComponent(id)}/grants`, { projectId }),
    grantPlugin: (id: string, pluginId: string) =>
      post<{ grant: SshKeyPluginGrant }>(`/api/ssh-keys/${encodeURIComponent(id)}/grants`, { pluginId }),
    revoke: (grantId: string) => del<{ revoked: boolean }>(`/api/ssh-keys/grants/${encodeURIComponent(grantId)}`),
  },
  secrets: {
    list: (projectId?: string) =>
      get<{
        secrets: Array<SecretSummary & { usedBy: string[] }>;
        missing: Array<{ name: string; usedBy: string[] }>;
      }>(`/api/secrets${qs({ projectId })}`),
    put: (body: SecretPut) =>
      put<{ secret: SecretSummary; refresh: SecretRefreshReport }>("/api/secrets", body),
    remove: (body: SecretDelete) =>
      del<{ deleted: boolean; refresh: SecretRefreshReport | null }>("/api/secrets", body),
  },
  reviewer: {
    get: () => get<ReviewerStatus>("/api/reviewer"),
    /** Verified before it is stored — a rejected token is a 400, not a saved one. */
    save: (body: { token: string; projectId?: string }) =>
      put<ReviewerStatus & { verify: ReviewerVerify }>("/api/reviewer", body),
    remove: () => del<void>("/api/reviewer"),
    /** Re-check what's stored, or try a candidate token before committing to it. */
    verify: (body: { token?: string; projectId?: string } = {}) =>
      post<ReviewerVerify>("/api/reviewer/verify", body),
  },

  /* stop the whole app (see routes/shutdown.ts) */
  shutdown: () => post<{ ok: boolean; error?: string }>("/api/shutdown"),
  /* stop and have the launcher start it again (see routes/shutdown.ts) */
  restart: {
    status: () => get<{ supported: boolean; error?: string }>("/api/restart"),
    request: (resumeAgents: boolean) =>
      post<{ ok: boolean; error?: string }>("/api/restart", { resumeAgents }),
  },

  /* in-app release updates (see routes/update.ts) */
  update: {
    get: () => get<UpdateStatus>("/api/update"),
    /** Force a fresh GitHub check now (the "Check now" link). */
    check: () => post<UpdateStatus>("/api/update/check"),
    /** Subscribe to a channel. Answers with the new channel's head already resolved. */
    setChannel: (channel: UpdateChannel) =>
      put<UpdateStatus>("/api/update/channel", { channel }),
    /**
     * Launch the installer. The server goes down moments after this answers.
     * `tag` names the channel head explicitly, which is the only way to ask for
     * a step-back — the server refuses any tag that is not that head. The
     * answer's `tag`/`version` are what is ACTUALLY being installed: the server
     * re-resolves the head on the way in, so they can be newer than what the
     * card that was clicked showed.
     */
    install: (tag?: string) =>
      post<{ ok: boolean; tag?: string; version?: string | null; error?: string }>(
        "/api/update/install",
        tag ? { tag } : undefined,
      ),
  },

  /* what the last (deliberate) restart did to chats that were mid-turn */
  /* the global pause — see server/src/services/pause.ts */
  scheduler: {
    get: () => get<SchedulerSnapshot>("/api/scheduler"),
    pause: () => post<{ paused: PauseState }>("/api/pause"),
    kill: () => post<{ chatIds: string[] }>("/api/pause/kill"),
    resume: () => post<{ notified: string[] }>("/api/pause/resume"),
    pauseProject: (projectId: string) =>
      post<{ paused: PauseState }>(`/api/pause/projects/${encodeURIComponent(projectId)}`),
    resumeProject: (projectId: string) =>
      post<{ notified: string[] }>(`/api/pause/projects/${encodeURIComponent(projectId)}/resume`),
    pauseChat: (chatId: string) =>
      post<{ paused: PauseState }>(`/api/pause/chats/${encodeURIComponent(chatId)}`),
    resumeChat: (chatId: string) =>
      post<{ notified: string[] }>(`/api/pause/chats/${encodeURIComponent(chatId)}/resume`),
    resumeAllScoped: () => post<{ notified: string[] }>("/api/pause/scoped/resume-all"),
    runNow: (chatId: string) => post<{ ok: boolean }>(`/api/scheduler/run/${encodeURIComponent(chatId)}`),
  },

  restartResume: {
    get: () => get<RestartResumeStatus | null>("/api/restart-resume"),
    /** The undo: interrupt every turn the server continued on its own. */
    stop: () => post<{ stopped: string[] }>("/api/restart-resume/stop"),
    dismiss: () => post<{ ok: boolean }>("/api/restart-resume/dismiss"),
  },

  /* interaction traces recorded by the viewport readout's tracer — see
   * lib/interactionTrace.ts. `body` is a TraceSnapshot; typed loosely here so
   * the API file doesn't import a debug module. */
  debugTrace: {
    save: (body: unknown) => post<{ name: string }>("/api/debug/trace", body),
    list: () => get<Array<{ name: string; size: number; savedAt: string }>>("/api/debug/trace"),
    get: (name: string) => get<unknown>(`/api/debug/trace/${encodeURIComponent(name)}`),
  },

  /* subscription usage (5h + weekly) for the header meter */
  /**
   * The homepage. ONE call for the whole page — see `server/services/home.ts`
   * for why, and for what is deliberately not in it.
   */
  home: {
    /** `force` bypasses the server's cache and waits for a fresh rollup. */
    overview: (window: HomeWindow, force = false) =>
      get<HomeOverview>(`/api/home?window=${window}${force ? "&force=1" : ""}`),
  },

  usage: {
    /** One ACCOUNT's windows; a bare provider means that provider's default account. */
    get: (target: UsageTarget) =>
      get<UsageSnapshot>(`/api/usage?${usageQuery(target)}`),
    /** Force a fresh fetch now (the "refresh" button). */
    refresh: (target: UsageTarget) =>
      post<UsageSnapshot>(`/api/usage/refresh?${usageQuery(target)}`),
    /** Every logged-in account's windows at once — the card's stacked list. */
    overview: (refresh = false) =>
      get<UsageOverview>(`/api/usage/subscriptions${refresh ? "?refresh=1" : ""}`),
    /** Spend one early reset on an account (Codex). Not refundable. */
    spendReset: (subscriptionId: string) =>
      post<ResetSpendResult>(`/api/usage/reset?subscription=${encodeURIComponent(subscriptionId)}`),
  },

  /* the usage ledger behind the Metrics view.
   *
   * POST for reads, matching the server: the query carries a filter map
   * (dimension → allowed values), which has no honest query-string form and
   * would hit the URL length limit the first time someone selects thirty tools.
   */
  metrics: {
    series: (query: MetricQueryInput, signal?: AbortSignal) =>
      post<MetricSeriesResponse>("/api/metrics/series", query, signal),
    totals: (query: MetricQueryInput & { groupBy: MetricDimension }, signal?: AbortSignal) =>
      post<MetricTotalsResponse>("/api/metrics/totals", query, signal),
    facets: (scope: { from?: number; to?: number; filter?: MetricFilter }, signal?: AbortSignal) =>
      post<MetricFacetsResponse>("/api/metrics/facets", scope, signal),
    recent: (
      scope: { from?: number; to?: number; filter?: MetricFilter; limit?: number },
      signal?: AbortSignal,
    ) => post<MetricEvent[]>("/api/metrics/recent", scope, signal),
    stats: () => get<{ rows: number; buffered: number; dropped: number }>("/api/metrics/stats"),
    /** Total runtime per chat, all time — one small object for every chat. */
    chatRuntime: () => get<ChatRuntimeResponse>("/api/metrics/chat-runtime"),
    prune: (before: number) => post<{ deleted: number }>("/api/metrics/prune", { before }),
    /** Tokens and cost by account × model — the Tokens tab, in one read. */
    tokens: (query: TokenQueryInput, signal?: AbortSignal) =>
      post<TokenReport>("/api/metrics/tokens", query, signal),
    /** Every account's limit windows over time, plus resets and anomalies. */
    limits: (query: LimitQueryInput, signal?: AbortSignal) =>
      post<LimitReport>("/api/metrics/limits", query, signal),

    /* The RUNTIME half — the same window, answered in milliseconds.
     *
     * Its own paths rather than a `measure` flag on the five above: a span has
     * a `state` where an event has a `category`, so one endpoint would have to
     * accept a filter it might reject and return a union the caller narrows
     * anyway. `summary` has no counterpart at all — it is the hero row, and
     * there is no honest single-number equivalent for a count ledger. */
    spans: {
      series: (query: MetricSpanQueryInput, signal?: AbortSignal) =>
        post<MetricSpanSeriesResponse>("/api/metrics/spans/series", query, signal),
      totals: (
        query: MetricSpanQueryInput & { groupBy: MetricSpanDimension },
        signal?: AbortSignal,
      ) => post<MetricSpanTotalsResponse>("/api/metrics/spans/totals", query, signal),
      summary: (
        scope: { from?: number; to?: number; filter?: MetricSpanFilter },
        signal?: AbortSignal,
      ) => post<MetricSpanSummary>("/api/metrics/spans/summary", scope, signal),
      facets: (
        scope: { from?: number; to?: number; filter?: MetricSpanFilter },
        signal?: AbortSignal,
      ) => post<MetricSpanFacetsResponse>("/api/metrics/spans/facets", scope, signal),
      recent: (
        scope: { from?: number; to?: number; filter?: MetricSpanFilter; limit?: number },
        signal?: AbortSignal,
      ) => post<MetricSpan[]>("/api/metrics/spans/recent", scope, signal),
    },
  },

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
  resources: {
    system: () => get<SystemResources>("/api/resources/system"),
    /** `fresh` forces a new process-table scan — for an explicit Reload only. */
    snapshot: (fresh = false) =>
      get<ResourceSnapshot>(`/api/resources${fresh ? "?fresh=1" : ""}`),
    chatDetail: (chatId: string) => get<ChatProcessDetail>(`/api/resources/chat/${chatId}`),
  },

  /**
   * Codebase growth — a walk of the project's git history, streamed. The
   * promise resolves with the report once the `result` frame lands; every
   * progress frame before it goes to `onProgress`. There is no cached form of
   * this call on purpose (see `shared/growth.ts`).
   */
  growth: {
    walk: async (
      projectId: string,
      onProgress: (p: GrowthProgress) => void,
      signal?: AbortSignal,
    ): Promise<GrowthReport> => {
      let report: GrowthReport | null = null;
      let failure: string | null = null;
      await stream<GrowthFrame>(
        `/api/metrics/growth${qs({ projectId })}`,
        (frame) => {
          if (frame.type === "progress") onProgress(frame.progress);
          else if (frame.type === "result") report = frame.report;
          else failure = frame.error;
        },
        signal,
      );
      if (failure) throw new Error(failure);
      if (!report) throw new Error("the growth walk ended without a result");
      return report;
    },
  },
};

export type Api = typeof api;
