/**
 * Typed REST client for the @dispatch/server API (everything under /api). Thin
 * wrappers over fetch that speak the @dispatch/shared domain types. The shell feeds
 * stores from mock data today; 2b swaps these in for the live backend without
 * changing call sites.
 */
import type {
  AuthoredItem,
  AuthoredKind,
  AuthoredScope,
  CommitMessageAvailability,
  Persona,
  ScheduleInput,
  SchedulesResponse,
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
  PluginSource,
  PluginUninstallPreview,
  PluginUninstallResult,
  PluginUpdateCheck,
  PluginUpdateResult,
  ReviewRoundsPolicy,
  GhCliStatus,
  RuntimeSetupStatus,
  SetupStatus,
  Project,
  Chat,
  ChatMediaItem,
  ArtifactContent,
  ArtifactHead,
  ArtifactMeta,
  ArtifactStorage,
  ArtifactStoragePatch,
  ChatMessage,
  AgentConfig,
  AgentConfigInput,
  ModeConfig,
  AttentionFilter,
  AttentionItem,
  NotificationPrefs,
  PermissionRequest,
  RunnerInstance,
  RunnerLogLine,
  RegistryQuery,
  TerminalInfo,
  WorktreeInfo,
  BranchInfo,
  ReapPlan,
  ReapResult,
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
  ImageRef,
  Checkpoint,
  ProjectMemory,
  SlashCommandCatalog,
  MemoryType,
  HouseRules,
  HouseRulesFile,
  HouseRulesScope,
  AgentContextSettings,
  ProjectAgentContext,
  ProjectRetention,
  ClaudeMemoryFile,
  ClaudeMemoryListing,
  McpCatalog,
  McpEnablementScope,
  GitStatus,
  GitBranch,
  GitCommit,
  GitCommitFile,
  GitStash,
  GitResetSummary,
  ProjectConfigResult,
  ProjectConfigLocation,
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
  ContextUsage,
  ModelOption,
  WorkflowConfig,
  WorkflowExemption,
  LaunchAgentTaskInput,
  MessagePart,
  HarnessKind,
  Effort,
  ShellTranscriptFilter,
  SendMode,
  FsEntry,
  FsListing,
  FsDetails,
  FsRoot,
  FsPlatform,
  FsSelectKind,
  FsMutation,
  FsMutationResult,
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
  ChatSearchFrame,
  GrowthProgress,
  GrowthReport,
  RetentionSettings,
  TerminalBackendInfo,
  TerminalPortForward,
} from "@dispatch/shared";
import {
  providerIds,
  registerProvider,
  unregisterProvider,
  type HarnessDefaults,
  type ProviderDescriptor,
  type Subscription,
  type SubscriptionStatus,
  type AccountLoginFlow,
} from "@dispatch/shared";
import type { BrowserPreviewStatus } from "@dispatch/shared";
import { sessionFetch } from "../stores/auth.js";
import type {
  SshKeyCreate,
  SshKeyGrant,
  SshKeyPluginGrant,
  SshKeyPluginOption,
  SshKeysListing,
  SshKeySummary,
} from "@dispatch/shared";
import type {
  WebhookDelivery,
  WebhookSubscription,
  WebhookSubscriptionInput,
  WebhookSubscriptionPublic,
} from "@dispatch/shared";

/** The pins on a chat that `null` un-sets — see `api.chats.update`. */
export type ChatTriState =
  | "shellFilter"
  | "showInjectedContext"
  | "effort"
  | "model"
  | "modeId"
  | "terminalBackend";
export type ChatPatch = Omit<Partial<Chat>, ChatTriState> & {
  [K in ChatTriState]?: Chat[K] | null;
};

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

/**
 * Global app settings — mirrors the server `AppSettingsSchema`
 * (packages/server/src/store/index.ts). The client never imports the server
 * package, so the shape is declared here and the server Zod schema validates it
 * on write.
 */
export interface AppSettings {
  /** Kept in the same shape as `ThemePref` in stores/theme.ts. */
  theme: "dark" | "dim" | "light" | "system";
  defaultModeId?: string;
  /** The global chat's default mode; unset = the built-in `global`. */
  globalChatModeId?: string;
  /** Prompt-free tools; unset = the shared defaults. Saved by `setAutoAllowTools`. */
  autoAllowTools?: string[];
  webhook?: {
    kind?: "ntfy" | "pushover";
    url?: string;
    enabled?: boolean;
  };
  /** Native SDK auto-compaction: summarize + continue when the window fills. */
  autoCompact?: {
    enabled?: boolean;
    /** Optional compaction reserve window (tokens); omit = SDK default. */
    window?: number;
    /** Per-model compaction threshold (tokens) by picker id; unset = the model's max. */
    perModel?: Record<string, number>;
    /** Standing focus for compactions Dispatch triggers (what the summary must keep). */
    instructions?: string;
  };
  /**
   * App-wide default for showing the context Dispatch attaches on your behalf
   * (surfaced memories, repo snapshots) in a transcript. A project manifest or
   * an individual chat can override it; unset everywhere means off.
   */
  showInjectedContext?: boolean;
  /** App-wide defaults for which tool families appear in transcript shells. */
  shellFilter?: ShellTranscriptFilter;
  /**
   * Terminal locations the agent may pick per terminal (`local` and/or backend
   * ids). Unset or `[]` = no choice. A project's `defaults.terminalLocations`
   * overrides it whole.
   */
  terminalLocations?: string[];
  /**
   * Where a NEW project's config dir goes when neither the project nor its repo
   * has said — `external` (unset reads as this) keeps everything Dispatch writes
   * out of the working tree; `repo` scaffolds a committable `.dispatch/`.
   *
   * Consulted only when a config dir is PLACED for the first time. A project
   * that already has one keeps it either way, so changing this moves nothing.
   */
  projectConfigLocation?: ProjectConfigLocation;
  /**
   * Per-server MCP on/off pins for this install, under a project's own
   * `mcpEnabled`. Written through `api.mcp.setEnabled`, NOT through a settings
   * PUT — that endpoint is a full replace and the MCP view holds one toggle,
   * not a complete settings draft.
   */
  mcpEnabled?: Record<string, boolean>;
  /**
   * The same pins scoped to one provider (`"goose"`) or one model
   * (`"goose/qwen3-coder:30b"`), keyed by that scope. Written through the same MCP route
   * as `mcpEnabled`, and preserved by the settings PUT for the same reason.
   */
  mcpEnabledFor?: Record<string, Record<string, boolean>>;
  /**
   * Whether an agent calling `spawn_chat` may start a chat WITHOUT asking. Off
   * by default: a spawn stops for an approval prompt, and this is the only thing
   * that lifts it (a project's manifest may override it per repo).
   */
  spawnChat?: {
    autoApprove?: boolean;
  };
  /**
   * What the composer's Send does to a turn already running — the app default
   * behind Ctrl/⌘↵ and the button. Unset = `DEFAULT_SEND_MODE` ("steer").
   *
   * Written through `api.settings.setSendMode`, NOT through a settings PUT: that
   * endpoint is a full replace and the dropup holds one value, not a complete
   * settings draft (same arrangement as `mcpEnabled` above).
   */
  defaultSendMode?: SendMode;
  /**
   * Automatic worktree cleanup. ON when unset, unlike `spawnChat` above: the
   * reaper only removes a tree whose branch has merged, which is clean, fully
   * pushed and which nothing is running in — and left off by default it would
   * preserve the problem it exists to solve.
   */
  worktreeCleanup?: {
    enabled?: boolean;
    /** Also delete the local branch — `git worktree remove` leaves it behind. */
    deleteBranch?: boolean;
    graceMinutes?: number;
  };
  /** Issue-triggered chats — the app-wide switch. ON when unset; enrolment is per project. */
  issueWatcher?: { enabled?: boolean };
  /**
   * How much history LOADS, and how long it is KEPT — the shared
   * `RetentionSettings`, reused rather than restated so the pane cannot drift
   * from the schema that validates its save.
   *
   * Every field unset means "the shipped default", and `chatDeleteDays` unset or
   * `0` means chats are never deleted for being old.
   */
  retention?: RetentionSettings;
  /**
   * App-wide defaults for Dispatch's own reviewer: how many rounds a PR gets,
   * and whether that number is fixed or sized to the diff. A project's
   * `workflow.pr.reviewAgent` overrides any field it authors; what neither
   * names falls through to the shipped values (`DEFAULT_REVIEW_ROUNDS`).
   */
  reviewAgent?: {
    maxRounds?: number;
    rounds?: ReviewRoundsPolicy;
  };
  /**
   * Which attention kinds reach the Attention Queue — the inbox's own filter,
   * app-wide so the phone and the desktop agree on how many chats are waiting
   * (the per-device notification filter in lib/webPush.ts is a separate, and
   * stricter, question). Unset = nothing muted.
   *
   * Muting only HIDES: the server keeps every item, so turning a kind back on
   * shows what arrived while it was off.
   */
  attentionQueue?: AttentionFilter;
  /**
   * What Dispatch puts in front of an agent before the task — the house-rules
   * cap and how much durable memory surfaces per turn. Every field optional:
   * absent = the shipped default (see shared `agent-context.ts`), and a project
   * may override any of it in its `project.yaml`.
   */
  agentContext?: AgentContextSettings;
  auth?: {
    enabled?: boolean;
    firstRunDismissed?: boolean;
    canonicalUrl?: string;
    rpId?: string;
  };
  /** How many chats may hold an execution slot at once. Unset = the server's
   *  own default (`DISPATCH_MAX_ACTIVE_SESSIONS`, else DEFAULT_MAX_ACTIVE_SESSIONS). */
  maxActiveSessions?: number;
  /** PR reviewer chats never count against `maxActiveSessions`. Unset = off. */
  reviewersSkipCap?: boolean;
  /**
   * Minutes a chat may sit idle before its runtime subprocess and MCP servers
   * are retired. `0` = never. Unset = the server's own default
   * (`DISPATCH_IDLE_SESSION_MINUTES`, else DEFAULT_IDLE_SESSION_MINUTES).
   *
   * Background shells are never swept by this — only the session tree.
   */
  idleSessionMinutes?: number;
  /**
   * Per-plugin state keyed by plugin id — the enable toggle and the plugin's
   * own settings. Written through `api.plugins.*`, NOT through a settings PUT
   * (same arrangement as `mcpEnabled`); carried raw through `normalize()` so a
   * full-replace save of anything else does not delete it.
   */
  plugins?: Record<string, { enabled?: boolean; settings?: Record<string, unknown>; source?: PluginSource }>;
  harness?: {
    defaultHarness?: HarnessKind;
    defaults?: Partial<Record<HarnessKind, HarnessDefaults>>;
    contextLimits?: {
      perChatTokens?: number;
      overallTokens?: number;
    };
  };
}

/**
 * Server-side defaults a settings field has to NAME rather than store.
 *
 * Separate from {@link AppSettings} on purpose: these are facts about how the
 * server was started (env vars), and mixing them into the settings body would
 * put them in the full-replace PUT as though the client owned them.
 */
export interface AppSettingsDefaults {
  /** Effective cap when `AppSettings.maxActiveSessions` is unset — env, else 6. */
  maxActiveSessions: number;
  /** Effective idle window when `AppSettings.idleSessionMinutes` is unset. */
  idleSessionMinutes: number;
}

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

export interface HarnessInfo {
  kind: HarnessKind;
  descriptor: ProviderDescriptor;
  runtime: { path?: string; version?: string; source: string; available: boolean };
  /**
   * The default account's last login probe, cached server-side. Absent until
   * one has run; only `checked && !loggedIn` reads as "not logged in" (#428).
   */
  login?: { checked: boolean; loggedIn: boolean; notRequired?: boolean };
  capabilities: {
    efforts: Effort[];
    compaction: boolean;
    fork: boolean;
    questions: boolean;
    liveModelSwitch: boolean;
    livePermissionSwitch: boolean;
    [key: string]: unknown;
  };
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

/** One candidate from the file-path picker (mirrors the server IndexedFile). */
export interface IndexedFile {
  /** Repo-relative, forward-slashed — what the picker SHOWS. */
  rel: string;
  /** Absolute, server-native separators — what gets inserted. */
  abs: string;
}

/** Response of the file-path search (mirrors the server /api/files payload). */
export interface FileSearchResult {
  /** The chat's working directory the paths are rooted at. */
  root: string;
  files: IndexedFile[];
}

/**
 * What's at a filesystem path right now (mirrors the server /api/fs/probe
 * payload). The new-project form asks before it lets you create anything: an
 * existing checkout, an empty directory and a path that doesn't exist yet are
 * three different setups, and only the server can tell them apart.
 */
export interface PathProbe {
  /** The path as resolved by the server (absolute, forward-slashed). */
  path: string;
  /** The text sent was already absolute; a relative one resolves against the server. */
  absolute: boolean;
  exists: boolean;
  isDirectory: boolean;
  /** Inside a git repo — resolved by walking up, so a nested path counts. */
  isGit: boolean;
  /** The enclosing repo's top level, when `isGit`. */
  repoRoot: string | null;
  /** No code here yet: empty, or holding only `.git`/`.dispatch`. */
  empty: boolean;
  /** The immediate parent exists — i.e. only this directory has to be created. */
  parentExists: boolean;
  /** Nearest existing ancestor — null when even the drive/root is missing. */
  existingParent: string | null;
  /** The repo's already-committed `.dispatch/project.yaml`, verbatim, if it has one. */
  dispatchConfig: string | null;
  /** That manifest's `name:` / `worktreeRoot:` — what the project will actually have. */
  dispatchName: string | null;
  dispatchWorktreeRoot: string | null;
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

/** Body accepted by POST /api/chats/:id/assets. */
export interface UploadAssetBody {
  /** Base64 or a `data:<mime>;base64,<…>` URL. */
  data: string;
  mimeType?: string;
  alt?: string;
  width?: number;
  height?: number;
  filename?: string;
}

/**
 * Resolve an ImageRef to its serve endpoint. `data:`/`http(s)`/`blob:` pass
 * through; a stored relative asset path maps to `/api/chats/:id/assets/:name`.
 *
 * NOT a `src=` you can hand to an `<img>`: that endpoint is behind the bearer
 * auth gate and a subresource request carries no token. Use `useAssetSrc` /
 * `AssetImage` (lib/assetSrc.ts), which fetch it through the session.
 */
export function assetUrl(chatId: string, image: { path: string }): string {
  const p = image.path;
  if (/^(https?:|data:|blob:)/i.test(p)) return p;
  const name = p.split(/[\\/]/).pop() ?? p;
  return `${BASE}/api/chats/${chatId}/assets/${encodeURIComponent(name)}`;
}

/**
 * The endpoint that serves a file from the PROJECT filesystem — what an agent's
 * `![chart](out/chart.png)` resolves to.
 *
 * Separate from `assetUrl` because the two answer different questions.
 * `assets/<name>` is content-addressed and immutable; a working-tree path is
 * live, relative to the chat's worktree, and confined server-side. Conflating
 * them would mean either caching a live file forever or re-fetching an
 * immutable one on every scroll.
 */
export function fsAssetUrl(chatId: string, path: string): string {
  return `${BASE}/api/chats/${chatId}/fs-asset?path=${encodeURIComponent(path)}`;
}

/** Raw bytes for an image at a git snapshot, fetched with the active session. */
export function gitFileRawUrl(repoPath: string, relPath: string, rev: string): string {
  return `${BASE}/api/git/file/raw${qs({ repoPath, relPath, rev })}`;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public detail?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Base for all requests. Same-origin in prod; Vite proxies /api in dev. */
const BASE = "";

/** One authored item's editable content. A skill's frontmatter is split out. */
export interface AuthoredBody {
  scope: AuthoredScope;
  path: string;
  description?: string;
  body: string;
}

export async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  /** `keepalive` lets a request outlive the page — see `artifactStoragePatch`.
   *  `signal` cancels it — see `lib/latestLoad.ts`. */
  init?: Pick<RequestInit, "keepalive" | "signal">,
): Promise<T> {
  const res = await sessionFetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    ...init,
  });
  if (!res.ok) {
    let detail: unknown;
    try {
      detail = await res.json();
    } catch {
      /* non-JSON error body */
    }
    const msg =
      (detail && typeof detail === "object" && "error" in detail
        ? String((detail as { error: unknown }).error)
        : res.statusText) || `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, detail);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

const get = <T>(path: string) => request<T>("GET", path);

/**
 * A GET whose body is newline-delimited JSON, read frame by frame as it
 * arrives. The one consumer is the growth walk, which reports progress for
 * the seconds-to-minutes a long history takes and would otherwise be a
 * spinner the whole way. A non-2xx status is still the ordinary `ApiError`,
 * because the server only starts streaming once it has agreed to the walk.
 */
async function stream<T>(
  path: string,
  onFrame: (frame: T) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await sessionFetch(`${BASE}${path}`, { method: "GET", signal });
  if (!res.ok) {
    let detail: unknown;
    try {
      detail = await res.json();
    } catch {
      /* non-JSON error body */
    }
    const msg =
      (detail && typeof detail === "object" && "error" in detail
        ? String((detail as { error: unknown }).error)
        : res.statusText) || `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, detail);
  }
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    carry += decoder.decode(value, { stream: true });
    // A chunk boundary can land mid-frame, so only whole lines are parsed and
    // the tail waits for the next read.
    let nl: number;
    while ((nl = carry.indexOf("\n")) >= 0) {
      const line = carry.slice(0, nl);
      carry = carry.slice(nl + 1);
      if (line.trim()) onFrame(JSON.parse(line) as T);
    }
  }
  if (carry.trim()) onFrame(JSON.parse(carry) as T);
}
const post = <T>(path: string, body?: unknown, signal?: AbortSignal) =>
  request<T>("POST", path, body, signal ? { signal } : undefined);
const put = <T>(path: string, body?: unknown) => request<T>("PUT", path, body);
const patch = <T>(path: string, body?: unknown) => request<T>("PATCH", path, body);
const del = <T>(path: string, body?: unknown) => request<T>("DELETE", path, body);

// `boolean` is in the union for the registry's facet flags: `false` is a real
// filter ("only the ones that aren't"), so it must serialize rather than be
// mistaken for "unset" — which is why the guard below tests `undefined`, not
// falsiness.
function qs(params: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** The typed REST surface, grouped by resource. */
export const api = {
  personas: {
    list: (projectId: string) => get<Persona[]>(`/api/projects/${encodeURIComponent(projectId)}/personas`),
    select: (chatId: string, personaId: string | null) => put<Chat>(`/api/chats/${encodeURIComponent(chatId)}/persona`, { personaId }),
  },
  /** Scheduled chats (see routes/schedules.ts). Every write returns the fresh list. */
  schedules: {
    list: (projectId: string) =>
      get<SchedulesResponse>(`/api/projects/${encodeURIComponent(projectId)}/schedules`),
    /** Create or overwrite `.dispatch/schedules/<id>.md`. The id comes from the path, not the body. */
    save: (projectId: string, input: ScheduleInput) =>
      put<SchedulesResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/schedules/${encodeURIComponent(input.id)}`,
        input,
      ),
    remove: (projectId: string, scheduleId: string) =>
      del<SchedulesResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/schedules/${encodeURIComponent(scheduleId)}`,
      ),
    /** Start a run now, regardless of cadence or which instance this is. */
    run: (projectId: string, scheduleId: string) =>
      post<{ chatId: string }>(
        `/api/projects/${encodeURIComponent(projectId)}/schedules/${encodeURIComponent(scheduleId)}/run`,
      ),
  },
  /* projects */
  projects: {
    list: () => get<Project[]>("/api/projects"),
    get: (id: string) => get<Project>(`/api/projects/${id}`),
    /**
     * Create a project. `initRepo` additionally creates the directory and
     * `git init`s it — for the case where the human is STARTING a project
     * rather than adopting one. Ignored when the path already exists.
     */
    create: (body: Partial<Project> & { initRepo?: boolean }) =>
      post<Project>("/api/projects", body),
    update: (id: string, body: Partial<Project>) =>
      put<Project>(`/api/projects/${id}`, body),
    remove: (id: string) => del<void>(`/api/projects/${id}`),
    worktrees: (id: string) =>
      get<WorktreeInfo[]>(`/api/projects/${id}/worktrees`),
  },

  /* chats + transcript */
  chats: {
    /**
     * Chats, newest activity first, CAPPED per project (see the server's
     * `services/chat-load-cap.ts`). `all` fetches past the cap — what the
     * sidebar's "show older" does — and is the only way to get the whole set.
     */
    list: (projectId?: string, opts?: { all?: boolean }) =>
      get<Chat[]>(`/api/chats${qs({ projectId, all: opts?.all ? 1 : undefined })}`),
    /**
     * How many chats each project HAS, against the cap that is loading them.
     * Both numbers, because a project sitting exactly at its cap is otherwise
     * indistinguishable from one that has nothing more to show.
     */
    totals: () =>
      get<{ totals: Record<string, number>; limit: number }>("/api/chats/totals"),
    /**
     * Search every chat's transcript, newest first, a day at a time — one frame
     * per page as the server's walk reaches it. Abort `signal` to stop it: the
     * server cancels its scan when the connection closes.
     */
    search: (q: string, onFrame: (frame: ChatSearchFrame) => void, signal?: AbortSignal) =>
      stream<ChatSearchFrame>(`/api/chats/search${qs({ q })}`, onFrame, signal),
    get: (id: string) => get<Chat>(`/api/chats/${id}`),
    create: (body: { projectId: string; title?: string; modeId?: string; agentId?: string }) =>
      post<Chat>("/api/chats", body),
    /**
     * Merge metadata onto a chat. Every tri-state field — the pins that inherit
     * project → app when absent — takes `null` to CLEAR the pin; JSON has no
     * `undefined`, so absence alone can only mean "leave it".
     */
    update: (id: string, body: ChatPatch) => put<Chat>(`/api/chats/${id}`, body),
    remove: (id: string) => del<void>(`/api/chats/${id}`),
    /**
     * Every image in the chat, in transcript order.
     *
     * Deliberately NOT derived from `messages` above: that is a 150-row window,
     * so a gallery built from it silently reports a total that measures how far
     * the human scrolled rather than how many pictures the chat holds.
     */
    media: async (id: string) =>
      (await get<{ items: ChatMediaItem[] }>(`/api/chats/${id}/media`)).items,
    /** The chat's artifacts, most recently edited first. */
    /**
     * The browser live preview probe — which bundled browser servers have a
     * browser up for this chat, and their pages. See shared/browser-preview.ts.
     */
    browser: (id: string) => get<BrowserPreviewStatus>(`/api/chats/${encodeURIComponent(id)}/browser`),
    artifacts: (id: string) => get<ArtifactMeta[]>(`/api/chats/${id}/artifacts`),
    /**
     * One version of an artifact (default: the newest). Content comes back as
     * JSON on purpose — it is rendered into a sandboxed `srcdoc`, never loaded
     * from a URL on this origin. A 410 means retention deleted it.
     */
    artifact: (id: string, artifactId: string, version?: number) =>
      get<ArtifactContent>(
        `/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}${qs({ version })}`,
      ),
    /**
     * Which version "latest" is right now, plus project and expiry — no
     * content. The browser cache asks this first and only downloads a version
     * it does not already hold. A 410 means retention deleted it.
     */
    artifactHead: (id: string, artifactId: string, version?: number) =>
      get<ArtifactHead>(`/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/head${qs({ version })}`),
    /** The artifact's persisted `localStorage` (per artifact, every version). */
    artifactStorage: (id: string, artifactId: string) =>
      get<ArtifactStorage>(`/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/storage`),
    /**
     * One batch of the page's writes: `clear` first, then `set` (null removes).
     * `keepalive` for the flush on `pagehide`, the one call that must outlive
     * the page it was made from.
     */
    artifactStoragePatch: (
      id: string,
      artifactId: string,
      body: ArtifactStoragePatch,
      opts?: { keepalive?: boolean },
    ) =>
      request<{ chars: number }>(
        "PATCH",
        `/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/storage`,
        body,
        opts?.keepalive ? { keepalive: true } : undefined,
      ),
    /**
     * One asset's bytes, by content hash, as a Blob of `type` — reporting bytes
     * as they arrive, since a 200 MB bundle is a long wait and a bar beats a
     * spinner for it. A Blob, not an ArrayBuffer: it crosses `postMessage` into
     * the frame by reference, where a buffer would be copied or, transferred,
     * gone for the next Reload. Immutable, so the browser cache serves a re-open.
     */
    artifactBlob: async (
      id: string,
      sha256: string,
      type: string,
      onBytes?: (n: number) => void,
      signal?: AbortSignal,
    ): Promise<Blob> => {
      const res = await sessionFetch(`${BASE}/api/chats/${id}/artifact-blobs/${sha256}`, { signal });
      if (!res.ok) throw new ApiError(res.status, `Asset download failed (HTTP ${res.status}).`);
      if (!res.body || !onBytes) return new Blob([await res.arrayBuffer()], { type });
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        onBytes(value.byteLength);
      }
      return new Blob(chunks as BlobPart[], { type });
    },
    /** Runtime errors the viewer caught, so `artifact_read` can tell the agent. */
    artifactErrors: (id: string, artifactId: string, version: number, errors: string[]) =>
      post<void>(`/api/chats/${id}/artifacts/${encodeURIComponent(artifactId)}/errors`, { version, errors }),
    /**
     * A WINDOW of a chat's transcript, newest-first-biased and LEAN: bulky tool
     * payloads the collapsed cards don't render arrive clipped + flagged (see
     * `messagesFull` for hydrate-on-expand). Page backwards with `beforeId`.
     */
    messages: (
      id: string,
      opts?: { limit?: number; afterId?: string; beforeId?: string },
    ) =>
      get<ChatMessage[]>(
        `/api/chats/${id}/messages${qs({
          limit: opts?.limit,
          afterId: opts?.afterId,
          beforeId: opts?.beforeId,
        })}`,
      ),
    /** Verbatim rows by id — the full payload behind a clipped (lean) row. */
    messagesFull: (id: string, ids: string[]) =>
      get<ChatMessage[]>(
        `/api/chats/${id}/messages/full${qs({ ids: ids.join(",") })}`,
      ),
    /**
     * OS processes held per chat — its runtime subprocess, every MCP server
     * under it, and its background shells. One answer for every chat, because
     * the sidebar labels every row from one poll.
     */
    processes: () =>
      get<{ byChat: Record<string, { session: number; shells: number }>; at: number }>(
        "/api/chats/processes",
      ),
    /**
     * Reap those processes for a BRANCH — a chat plus the reviewer chats folded
     * under it, which is what the row's number counts. The session records
     * survive; each chat simply starts a fresh subprocess on its next message.
     */
    killProcesses: (chatIds: string[]) =>
      post<{ chatIds: string[]; freed: number }>("/api/chats/processes/kill", { chatIds }),
    checkpoints: (id: string) => get<Checkpoint[]>(`/api/chats/${id}/checkpoints`),
    /**
     * Human-approved guard lifts live on this chat's session. Live-session
     * state, so a chat that isn't running answers `[]` — there is nowhere for an
     * exemption to persist, by design.
     */
    exemptions: (id: string) => get<WorkflowExemption[]>(`/api/chats/${id}/exemptions`),
    /** Revoke one (the header chip's action). 404 when it's already gone. */
    revokeExemption: (id: string, exemptionId: string) =>
      del<void>(`/api/chats/${id}/exemptions/${exemptionId}`),
    /** Cancel the auto-resume scheduled after a usage limit (409 if none). */
    cancelResume: (id: string) => post<Chat>(`/api/chats/${id}/resume/cancel`),
    /** Newest session start that recorded its sent context (lean), or null. */
    sentContext: (id: string) =>
      get<{ row: ChatMessage | null }>(`/api/chats/${id}/sent-context`),
    /** Live context-window breakdown (null when the subprocess isn't live). */
    contextUsage: (id: string) =>
      get<{ usage: ContextUsage | null }>(`/api/chats/${id}/context-usage`),
    /** Upload a pasted/dropped image; returns an ImageRef usable in send-message. */
    uploadAsset: (id: string, body: UploadAssetBody) =>
      post<ImageRef>(`/api/chats/${id}/assets`, body),
  },

  /* agents + modes */
  agents: {
    list: () => get<AgentConfig[]>("/api/agents"),
    create: (body: Partial<AgentConfigInput>) => post<AgentConfig>("/api/agents", body),
    update: (id: string, body: Partial<AgentConfigInput>) =>
      put<AgentConfig>(`/api/agents/${id}`, body),
    remove: (id: string) => del<void>(`/api/agents/${id}`),
  },
  modes: {
    list: () => get<ModeConfig[]>("/api/modes"),
    create: (body: Partial<ModeConfig>) => post<ModeConfig>("/api/modes", body),
    update: (id: string, body: Partial<ModeConfig>) =>
      put<ModeConfig>(`/api/modes/${id}`, body),
    remove: (id: string) => del<void>(`/api/modes/${id}`),
  },

  /* a provider's session models (live from its runtime, or its static seed) */
  models: {
    /** Required: there is no default provider whose list an absent one means. */
    list: (harness: HarnessKind) =>
      get<ModelOption[]>(`/api/models?harness=${encodeURIComponent(harness)}`),
    /** Each model's context window as the runtime reports it; absent = unknown. */
    contextWindows: (harness: HarnessKind) =>
      get<Record<string, number>>(
        `/api/models/context-windows?harness=${encodeURIComponent(harness)}`,
      ),
  },
  harnesses: {
    /**
     * Every runtime the server drives. Registers each descriptor as it lands,
     * so `providerFor` can name a provider this bundle was not compiled with —
     * every caller of this route refreshes the catalogue, none has to remember.
     */
    list: async () => {
      const list = await get<HarnessInfo[]>("/api/harnesses");
      for (const h of list) registerProvider(h.descriptor);
      // And FORGET what the server stopped listing. Registering alone meant a
      // provider whose plugin was switched off stayed in every picker for the
      // life of the tab, and the built-in Claude descriptor compiled into this
      // bundle was offered on a server that had no Claude at all (#426).
      const listed = new Set(list.map((h) => h.kind));
      for (const id of providerIds()) if (!listed.has(id)) unregisterProvider(id);
      return list;
    },
  },

  /* login accounts, several per provider — see shared subscriptions.ts */
  subscriptions: {
    /** Every account in effect, implicit ones included, with login presence. */
    list: () => get<SubscriptionStatus[]>("/api/subscriptions"),
    /** Replace the stored list; answers with the new statuses. */
    save: (subscriptions: Subscription[]) =>
      put<SubscriptionStatus[]>("/api/subscriptions", { subscriptions }),
    /** Start the provider's own sign-in for this account (restarts a running one). */
    startLogin: (id: string) =>
      post<AccountLoginFlow>(`/api/subscriptions/${encodeURIComponent(id)}/login`),
    /** That sign-in's progress; `flow` is null when none ran recently. */
    login: (id: string) =>
      get<{ flow: AccountLoginFlow | null }>(`/api/subscriptions/${encodeURIComponent(id)}/login`),
    /** Relay a code pasted from the sign-in page to the CLI. */
    submitLoginCode: (id: string, code: string) =>
      post<AccountLoginFlow>(`/api/subscriptions/${encodeURIComponent(id)}/login/code`, { code }),
    cancelLogin: (id: string) => del<{ ok: true }>(`/api/subscriptions/${encodeURIComponent(id)}/login`),
  },

  /* self-contained project config (the repo's `.dispatch/`, or the external one) */
  projectConfig: {
    /** The loaded config + errors (cached load, or a fresh one). */
    get: (projectId: string) =>
      get<ProjectConfigResult>(`/api/projects/${projectId}/config`),
    /** Re-read the config dir from disk (sync store + broadcast). */
    reload: (projectId: string) =>
      post<ProjectConfigResult>(`/api/projects/${projectId}/config/reload`),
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
        `/api/projects/${projectId}/config/item?rel=${encodeURIComponent(rel)}`,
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
  },

  /* agent tasks — "describe it, an agent does it" (config authoring, commit sweep) */
  tasks: {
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
  },

  /**
   * The composer's `/` menu for one chat: every skill it can run plus the
   * runtime's built-ins. Per-chat because it depends on the chat's working
   * directory — see `routes/commands.ts`.
   */
  commands: (chatId: string) =>
    get<SlashCommandCatalog>(`/api/chats/${chatId}/commands`),

  /* per-project agent memory (durable, cross-chat facts) */
  memory: {
    list: (projectId: string) =>
      get<ProjectMemory[]>(`/api/projects/${projectId}/memory`),
    get: (projectId: string, name: string) =>
      get<ProjectMemory>(
        `/api/projects/${projectId}/memory/${encodeURIComponent(name)}`,
      ),
    create: (
      projectId: string,
      body: { name: string; description: string; type: MemoryType; body: string },
    ) => post<ProjectMemory>(`/api/projects/${projectId}/memory`, body),
    update: (
      projectId: string,
      name: string,
      body: { description: string; type: MemoryType; body: string },
    ) =>
      put<ProjectMemory>(
        `/api/projects/${projectId}/memory/${encodeURIComponent(name)}`,
        body,
      ),
    remove: (projectId: string, name: string) =>
      del<void>(`/api/projects/${projectId}/memory/${encodeURIComponent(name)}`),
  },

  /**
   * App-level skills, personas and instructions (routes/authored.ts). Lists
   * every scope above `project`; only `global` is writable.
   */
  authored: {
    list: (kind: AuthoredKind) => get<AuthoredItem[]>(`/api/authored/${kind}`),
    read: (kind: AuthoredKind, scope: AuthoredScope, name: string) =>
      get<AuthoredBody>(`/api/authored/${kind}/${scope}/${encodeURIComponent(name)}`),
    save: (kind: AuthoredKind, name: string, body: { body: string; description?: string }) =>
      put<AuthoredItem>(`/api/authored/${kind}/${encodeURIComponent(name)}`, body),
    /** Copy a shipped/plugin item (whole directory, for a skill) into global. 409 if one exists. */
    customize: (kind: AuthoredKind, name: string, from: { scope: AuthoredScope; plugin?: string }) =>
      post<AuthoredItem>(`/api/authored/${kind}/${encodeURIComponent(name)}/customize`, {
        from: from.scope,
        plugin: from.plugin,
      }),
    remove: (kind: AuthoredKind, name: string) =>
      del<void>(`/api/authored/${kind}/${encodeURIComponent(name)}`),
  },

  /* house rules — the human-owned, size-capped block every session gets */
  houseRules: {
    get: (projectId?: string) =>
      get<HouseRules>(
        `/api/house-rules${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
      ),
    save: (scope: HouseRulesScope, text: string, projectId?: string) =>
      put<HouseRulesFile>(`/api/house-rules/${scope}`, { text, projectId }),
    /**
     * This repo's `agentContext:` block, written whole. `null` removes it, so
     * the project goes back to inheriting every app-level value.
     *
     * Not part of the settings PUT: that endpoint is the APP's settings, and
     * this lands in the project's `project.yaml` where it can be committed.
     */
    saveProjectContext: (projectId: string, block: ProjectAgentContext | null) =>
      put<{ manifestPath?: string }>(`/api/projects/${projectId}/config/agent-context`, block),
  },

  /* Claude Code's own auto-memory dir for a project's repo */
  claudeMemory: {
    list: (projectId: string) =>
      get<ClaudeMemoryListing>(`/api/projects/${projectId}/claude-memory`),
    update: (projectId: string, file: string, content: string) =>
      put<ClaudeMemoryFile>(
        `/api/projects/${projectId}/claude-memory/${encodeURIComponent(file)}`,
        { content },
      ),
    remove: (projectId: string, file: string) =>
      del<void>(`/api/projects/${projectId}/claude-memory/${encodeURIComponent(file)}`),
  },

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

  /* file-path picker (the browser can't see the filesystem; the server can) */
  files: {
    /**
     * Files in the chat's working directory matching `q`, ranked. `root` is that
     * directory, echoed back so a caller can tell repo-relative from absolute.
     */
    search: (chatId: string, q = "", limit?: number) =>
      get<FileSearchResult>(`/api/files${qs({ chatId, q, limit })}`),
    /**
     * The same search rooted at a PROJECT's checkout, for the command palette —
     * which is reachable with no chat open, and is the first thing you touch
     * after switching projects.
     */
    searchProject: (projectId: string, q = "", limit?: number) =>
      get<FileSearchResult>(`/api/files${qs({ projectId, q, limit })}`),
  },

  /* the filesystem itself — listings, stats, drives, and writes */
  fs: {
    /**
     * Where to start. `home`/`projectsRoot`/`sep` are what the new-project form
     * has always read; `platform` and `roots` are what the explorer needs.
     *
     * `platform` is the SERVER's, and the client must use it for every path
     * computation — the browser's own platform is irrelevant to a disk it
     * cannot see, and a Windows browser pointed at a Linux Dispatch would
     * otherwise compute `C:`-shaped breadcrumbs for `/home/me`.
     */
    roots: () =>
      get<{
        home: string;
        projectsRoot: string;
        sep: string;
        platform: FsPlatform;
        roots: FsRoot[];
      }>("/api/fs/roots"),
    /** What's at a path right now: exists / directory / git repo / has code. */
    probe: (path: string) => get<PathProbe>(`/api/fs/probe${qs({ path })}`),
    /** One directory's contents, with the stats every row shows. */
    list: (path: string, limit?: number) =>
      get<FsListing>(`/api/fs/list${qs({ path, limit })}`),
    /** The expensive facts for ONE path — ownership, mode, git authorship. */
    details: (path: string) => get<FsDetails>(`/api/fs/details${qs({ path })}`),
    /**
     * Walk `root` for names matching `q`. Bounded (results, visits, depth and
     * wall-clock) and never follows symlinks — see the service for why each
     * bound exists.
     */
    search: (
      root: string,
      q = "",
      opts: {
        limit?: number;
        select?: FsSelectKind;
        /** Dot-less, e.g. `["png","jpg"]`. */
        ext?: string[];
        showHidden?: boolean;
        includeIgnored?: boolean;
      } = {},
    ) =>
      get<{ root: string; results: FsEntry[] }>(
        `/api/fs/search${qs({
          root,
          q,
          limit: opts.limit,
          select: opts.select,
          ext: opts.ext?.join(","),
          showHidden: opts.showHidden ? "true" : undefined,
          includeIgnored: opts.includeIgnored ? "true" : undefined,
        })}`,
      ),
    /**
     * Every write, behind one call. Resolves even when the mutation failed —
     * the result carries per-path errors, because "two of five files were
     * locked" is information a thrown error would destroy.
     */
    mutate: (m: FsMutation) => post<FsMutationResult>("/api/fs/mutate", m),
  },

  /* worktrees */
  worktrees: {
    /**
     * The catalog. A bare `projectId` keeps its original meaning (that project's
     * trees); a full query widens to the chat or the whole app, through the same
     * predicate the server applies to the `worktree` MCP tool's `list`.
     */
    list: (query: string | Partial<RegistryQuery>) =>
      get<WorktreeInfo[]>(
        `/api/worktrees${qs(typeof query === "string" ? { projectId: query } : { ...query })}`,
      ),
    /** Local branches (recency-sorted) for the launch picker. */
    branches: (projectId: string) =>
      get<BranchInfo[]>(`/api/branches${qs({ projectId })}`),
    create: (body: { projectId: string; branch: string; chatId?: string; base?: string }) =>
      post<WorktreeInfo>("/api/worktrees", body),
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
      if (!res.ok) {
        const detail = await res.json().catch(() => undefined) as
          | { error?: unknown }
          | undefined;
        throw new ApiError(
          res.status,
          `Image preview request failed (HTTP ${res.status}).`,
          detail,
        );
      }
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
      ),
    /** Remove the approved trees. Each is re-judged server-side first. */
    cleanup: (paths: string[], deleteBranch: boolean) =>
      post<ReapResult>("/api/worktrees/cleanup", { paths, deleteBranch }),
  },

  /**
   * Working-copy git for the Source Control view. Every call is scoped to ONE
   * repo directory (`repoPath`) — the project checkout or any of its worktrees.
   * Mutations return the FRESH status so the UI never has to guess what a stage
   * or commit did; a couple also return the list they changed (branches/stashes).
   */
  git: {
    status: (repoPath: string) => get<GitStatus>(`/api/git/status${qs({ repoPath })}`),
    branches: (repoPath: string) =>
      get<GitBranch[]>(`/api/git/branches${qs({ repoPath })}`),
    log: (repoPath: string, opts?: { limit?: number; ref?: string }) =>
      get<GitCommit[]>(
        `/api/git/log${qs({ repoPath, limit: opts?.limit, ref: opts?.ref })}`,
      ),
    commitFiles: (repoPath: string, rev: string) =>
      get<GitCommitFile[]>(`/api/git/commit-files${qs({ repoPath, rev })}`),
    stashes: (repoPath: string) => get<GitStash[]>(`/api/git/stashes${qs({ repoPath })}`),
    /** One file at a snapshot: `WORKTREE`, `INDEX`, or any git rev. */
    file: (repoPath: string, relPath: string, rev?: string) =>
      get<WorktreeFileContent>(`/api/git/file${qs({ repoPath, relPath, rev })}`),

    stage: (repoPath: string, paths: string[]) =>
      post<GitStatus>("/api/git/stage", { repoPath, paths }),
    stageAll: (repoPath: string) => post<GitStatus>("/api/git/stage", { repoPath, all: true }),
    unstage: (repoPath: string, paths: string[]) =>
      post<GitStatus>("/api/git/unstage", { repoPath, paths }),
    unstageAll: (repoPath: string) =>
      post<GitStatus>("/api/git/unstage", { repoPath, all: true }),
    /** DESTRUCTIVE — deletes untracked files, reverts tracked ones. Confirm first. */
    discard: (repoPath: string, paths: string[]) =>
      post<GitStatus>("/api/git/discard", { repoPath, paths }),
    /** DESTRUCTIVE — every unstaged change and untracked file at once. */
    discardAll: (repoPath: string) =>
      post<GitStatus>("/api/git/discard", { repoPath, all: true }),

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
      }),
    deleteBranch: (repoPath: string, branch: string, force?: boolean) =>
      del<GitBranch[]>("/api/git/branch", { repoPath, branch, force }),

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
  },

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

  /* settings */
  /**
   * First-run setup (see routes/setup.ts). `github` is a LIVE probe on every
   * call — the Re-check button exists precisely so that installing gh in another
   * window and pressing it gives a different answer.
   */
  setup: {
    status: () => get<SetupStatus>("/api/setup"),
    github: () => get<GhCliStatus>("/api/setup/github"),
    runtimes: () => get<RuntimeSetupStatus[]>("/api/setup/runtimes"),
    complete: () => post<SetupStatus>("/api/setup/complete", {}),
  },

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

  settings: {
    get: () => get<AppSettings>("/api/settings"),
    update: (body: Partial<AppSettings>) => put<AppSettings>("/api/settings", body),
    /** What a CLEARED optional setting falls back to on THIS server. */
    defaults: () => get<AppSettingsDefaults>("/api/settings/defaults"),
    /**
     * Pin what Send does mid-turn; `null` clears back to "steer".
     *
     * Its own endpoint because the caller — the dropup beside Send — holds this
     * one value and nothing else. Routed through `update` above it would send a
     * one-field body to a full-replace PUT and wipe every other setting.
     */
    setSendMode: (mode: SendMode | null) =>
      put<AppSettings>("/api/settings/send-mode", { mode }),
    /**
     * Replace the prompt-free tool list; `null` resets to the shared defaults.
     * Its own endpoint because "Always allow" writes the same field from any
     * chat, so a whole-draft save could erase a click made since it loaded.
     */
    setAutoAllowTools: (tools: string[] | null) =>
      put<AppSettings>("/api/settings/auto-allow", { tools }),
  },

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
