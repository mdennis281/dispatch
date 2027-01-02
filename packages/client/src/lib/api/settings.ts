/** App settings and first-run setup. */
import type {
  PluginSource,
  ReviewRoundsPolicy,
  GhCliStatus,
  RuntimeSetupStatus,
  SetupStatus,
  AttentionFilter,
  AgentContextSettings,
  ProjectConfigLocation,
  HarnessKind,
  ShellTranscriptFilter,
  SidebarLayout,
  SendMode,
  RetentionSettings,
  HarnessDefaults,
} from "@dispatch/shared";
import { get, post, put } from "./http.js";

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
  /** The sidebar in every project without a layout of its own. Unset = the built-in one. */
  sidebar?: SidebarLayout;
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
  /** Projects whose chats don't count against `maxActiveSessions` and never queue. */
  uncappedProjects?: string[];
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

/**
 * First-run setup (see routes/setup.ts). `github` is a LIVE probe on every
 * call — the Re-check button exists precisely so that installing gh in another
 * window and pressing it gives a different answer.
 */
export const setup = {
  status: () => get<SetupStatus>("/api/setup"),
  github: () => get<GhCliStatus>("/api/setup/github"),
  runtimes: () => get<RuntimeSetupStatus[]>("/api/setup/runtimes"),
  complete: () => post<SetupStatus>("/api/setup/complete", {}),
};

/* settings */
export const settings = {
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
};
