/**
 * Store — the persistence layer. Two roots, two very different storage models,
 * split along how often each is written.
 *
 * CONFIG root (`configDir`) — low-write, shared between instances, JSON FILES:
 *   config.json                  — global app settings
 *   projects/<id>.json           — Project
 *   projects/<id>/memory/        — project agent-memory (+ memory-stats.json)
 *   agents/<id>.json             — AgentConfig
 *   modes/<id>.json              — ModeConfig
 *
 * These stay files deliberately. They are ~41 KB in total and rewritten by hand
 * about as often as they are by the app; project memory is git-committed
 * markdown whose diffability is the point. A database would buy nothing and cost
 * the ability to fix one with an editor.
 *
 * STATE root (`dataDir`) — high-write, per-instance, SQLITE (`state.db`):
 *   runner, runner_line, mcp_port_lease, worktree, terminal, terminal_line, pr, checkpoint
 *
 * …plus what is still on the filesystem there, on purpose:
 *   chats/<id>/chat.json         — Chat
 *   chats/<id>/messages.jsonl    — ChatMessage rows
 *   chats/<id>/assets/           — pasted/received images, video, audio, files
 *   auth-sessions.json           — refresh families (owned by AuthService)
 *
 * Assets are FILES and stay files. `ImageRefSchema.path` is already "path under
 * the chat's assets/ dir", the media is 582 MB of PNG/JPG/video against a 214 MB
 * transcript corpus, and only 158 of 2730 are duplicates — so there is no dedup
 * win to chase, and putting hundreds of megabytes of opaque blobs into the same
 * file as the rows would make every backup, every VACUUM and every range request
 * worse. `writeChatAsset` / `readChatAsset` / `openChatAsset` (and the traversal
 * guard in `safeAssetPath`) are unchanged.
 *
 * WHY THE STATE ROOT MOVED. Every one of those tables used to be a whole-file
 * read-modify-write JSON map guarded by an in-process {@link KeyedMutex}:
 * `saveCheckpoint` rewrote all 2.4 MB of `checkpoints.json` to add one entry,
 * once per turn, and it only ever grew. The mutex also meant two PROCESSES
 * sharing a state root would silently drop each other's writes, which is the
 * reason the dev and stable instances were given separate `data/` dirs.
 *
 * SQLite + WAL retires that hazard: concurrent writers serialize properly and a
 * reader gets a consistent snapshot rather than whatever a half-finished rewrite
 * left behind. Keeping the two state roots apart is now a POLICY choice (a dev
 * crash shouldn't cost the stable instance its rollback points), not a
 * correctness requirement — and the one place that always crossed the line,
 * InspectService opening the installed instance's store from dev (see
 * `makeStore` in services/container.ts), now reads a snapshot instead of JSON
 * files caught mid-rename.
 *
 * Everything is still zod-validated on the way in AND out, so corrupt or legacy
 * data surfaces loudly rather than propagating. The exception is deliberate and
 * documented where it lives: `services/inspect.ts` duck-types transcript rows
 * because it reads months of older schema versions.
 *
 * The database is opened LAZILY and must be {@link Store.close}d — on Windows an
 * open SQLite handle blocks `rm -r` of the directory containing it.
 */
import { join, resolve, relative, isAbsolute, basename } from "node:path";
import { integrationTokensPath } from "@dispatch/cli/core";
import {
  readdir,
  mkdir,
  rm,
  stat,
  copyFile,
  readFile as fsReadFile,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { existsSync, createReadStream, type Dirent } from "node:fs";
import type { Readable } from "node:stream";
import * as z from "zod";
import {
  ProjectSchema,
  type Project,
  ChatSchema,
  type Chat,
  AgentConfigSchema,
  type AgentConfig,
  ModeConfigSchema,
  type ModeConfig,
  ChatMessageSchema,
  type ChatMessage,
  RunnerInstanceSchema,
  type RunnerInstance,
  RunnerLogLineSchema,
  type RunnerLogLine,
  CheckpointSchema,
  type Checkpoint,
  WorktreeRecordSchema,
  type WorktreeRecord,
  TerminalRecordSchema,
  type TerminalRecord,
  TerminalLineSchema,
  type TerminalLineRecord,
  PrRecordSchema,
  type PrRecord,
  IssueClaimSchema,
  type IssueClaim,
  IssueWatchSchema,
  type IssueWatch,
  ScheduleStateSchema,
  type ScheduleState,
  type PluginApprovalDecision,
  McpPortLeaseSchema,
  type McpPortLease,
  WebhookSubscriptionSchema,
  type WebhookSubscription,
  WebhookDeliverySchema,
  type WebhookDelivery,
  ShellTranscriptFilterSchema,
  TerminalLocationsSchema,
  McpEnabledMapSchema,
  ProjectConfigLocationSchema,
  SendModeSchema,
  PluginCatalogSettingsSchema,
  PluginSettingsEntrySchema,
  GLOBAL_PROJECT_ID,
  globalProject,
  isGlobalProject,
  LEGACY_HARNESS,
} from "@dispatch/shared";
import {
  AgentContextSettingsSchema,
  AppReviewAgentDefaultsSchema,
  RetentionSettingsSchema,
  AttentionFilterSchema,
  HarnessSettingsSchema,
  SubscriptionListSchema,
  ReviewerCredentialSchema,
  UpdateChannelSchema,
  type ReviewerCredential,
} from "@dispatch/shared";
import {
  KeyedMutex,
  readJson,
  writeJsonAtomic,
  appendJsonl,
  readJsonlLines,
  readJsonlTail,
  isMissing,
} from "./fsq.js";
import { StateDb, assertStateMigrated } from "./db.js";
import { logger } from "../log.js";

/** Global app settings (config.json). Kept permissive by design. */
export const AppSettingsSchema = z.object({
  /** `system` defers to the browser's `prefers-color-scheme`; the client
   *  resolves it and caches the result in localStorage so the first paint has
   *  an answer before this endpoint can respond (see client stores/theme.ts). */
  theme: z.enum(["dark", "dim", "light", "system"]).default("dark"),
  defaultModeId: z.string().optional(),
  /** The global chat's "project default" mode. Unset = the built-in `global`
   *  (spawn and observe only). See `projectPostureLayer` in shared. */
  globalChatModeId: z.string().optional(),
  /**
   * Tools that run without a permission prompt, in every chat, project and mode
   * (a mode can add to it, never subtract). Unset means the shared
   * `DEFAULT_AUTO_ALLOW_TOOLS`; the permission card's "Always allow" appends.
   * Owned by PUT /api/settings/auto-allow — the settings PUT preserves it, because
   * an "Always allow" clicked while Settings was open must survive that draft's save.
   */
  autoAllowTools: z.array(z.string()).optional(),
  /** App-wide runtime selection, per-runtime defaults, and context budgets. */
  harness: HarnessSettingsSchema.optional(),
  /**
   * Named login accounts, several per provider (see shared `subscriptions.ts`).
   * Unset = one implicit account per provider at its default config dir, which
   * is exactly how every install before this field ran. Owned by
   * PUT /api/subscriptions; the settings PUT preserves it.
   */
  subscriptions: SubscriptionListSchema.optional(),
  /**
   * How many chats may hold an execution slot at once — running, waiting on a
   * tool, or awaiting input (idle chats are free). Over the cap a new turn parks
   * in a visible `queued` state and drains FIFO; see SessionBroker.
   *
   * It lives here rather than only in the env because it is a thing you retune
   * while working — a review round is two chats per PR (the reviewer Dispatch
   * spawns, and the author chat parked in `watch_pr` holding its slot), so a few
   * PRs in flight is the whole default cap, and "why is everything queued" was
   * answerable only by editing an env var and restarting the server.
   *
   * Optional rather than `.default(...)`: unset does NOT mean "no cap", it means
   * fall back to `DISPATCH_MAX_ACTIVE_SESSIONS` and then to the shared default.
   * The env var still starts the process, so it stays the floor of the chain
   * instead of being silently overwritten by an untouched field.
   */
  maxActiveSessions: z.number().int().positive().optional(),
  /**
   * When on, a PR reviewer chat (one with `Chat.reviewOf`) never counts against
   * `maxActiveSessions` and is never queued behind it.
   *
   * A review round is two chats for one piece of work — the author parked in
   * `watch_pr` and the reviewer Dispatch spawned — and the PR cannot land until
   * the reviewer runs. The lent-slot machinery gets the reviewer in eventually;
   * this switch makes it unconditional for installs that would rather spend the
   * extra parallelism than wait. Off (unset) by default so the cap stays a hard
   * bound unless somebody chooses otherwise.
   */
  reviewersSkipCap: z.boolean().optional(),
  /**
   * Minutes a chat may sit idle before its runtime subprocess (and every MCP
   * server under it) is retired. `0` switches the sweep off.
   *
   * Safe to be automatic in a way eviction generally is not, because nothing is
   * lost: `SessionBroker.stop()` re-arms `resumeSessionId`, so the next message
   * resumes the SDK session with its context. The cost is that message's
   * spin-up. Background shells are NOT touched — a chat parked for someone to
   * test against a dev server it started still has the dev server.
   *
   * `nonnegative`, not `positive`, precisely so `0` can mean "never purge";
   * optional so a cleared field falls back to `DISPATCH_IDLE_SESSION_MINUTES`
   * and then to the shared default, the same chain as `maxActiveSessions`.
   */
  idleSessionMinutes: z.number().int().nonnegative().optional(),
  /**
   * What Dispatch puts in front of an agent before the task: the house-rules cap
   * and how much durable memory surfaces per turn (see
   * {@link AgentContextSettingsSchema}). The app layer — a project may override
   * any of it in its `project.yaml`.
   *
   * Optional, and every field inside it optional too, so an untouched install
   * gets the shipped defaults rather than having whatever they were on the day
   * the field was introduced frozen into its config.json.
   */
  agentContext: AgentContextSettingsSchema.optional(),
  webhook: z
    .object({
      kind: z.enum(["ntfy", "pushover"]).optional(),
      url: z.string().optional(),
      enabled: z.boolean().default(false),
    })
    .optional(),
  /**
   * Native SDK auto-compaction: when the context window fills, the session
   * summarizes itself and continues (rather than erroring). Enabled by default;
   * `window` optionally overrides the SDK's compaction reserve (tokens). Applied
   * per session via `Options.settings` (see SessionBroker.buildOptions).
   */
  autoCompact: z
    .object({
      enabled: z.boolean().default(true),
      window: z.number().int().positive().optional(),
      /**
       * Per-model compaction thresholds (tokens), keyed by the picker id the
       * chat was started with ("opus[1m]", "gpt-6-astra"). Unset for a model
       * means "compact at its own maximum" — i.e. leave the runtime's native
       * trigger alone. A set value overrides `harness.contextLimits.perChatTokens`
       * for that model, and reaches both providers: Codex as
       * `model_auto_compact_token_limit` on the thread, and every provider via
       * the broker's own turn-end check.
       */
      perModel: z.record(z.string(), z.number().int().positive()).optional(),
      /**
       * Standing focus for every compaction Dispatch itself triggers (the
       * meter button and `compact_context` when no focus is given, and the
       * threshold check above). Also appended to a Claude session's system
       * prompt as a "Compact Instructions" section, which is how Claude Code's
       * NATIVE auto-compaction reads it — the SDK offers no other hook for it.
       */
      instructions: z.string().trim().max(2000).optional(),
    })
    .optional(),
  /**
   * App-wide default for showing the context Dispatch attaches on your behalf
   * (surfaced memories, repo snapshots) in a transcript. The bottom of a
   * three-level fallback — chat, then project manifest, then this, then off.
   * Off by default: most turns carry some injected context, and a disclosure
   * row on every one of them is noise until you go looking for it.
   *
   * Optional rather than `.default(false)` so every existing AppSettings
   * literal (tests, DEFAULT_SETTINGS) stays valid — and because "unset" and
   * "false" mean the same thing at the bottom of a fallback chain.
   */
  showInjectedContext: z.boolean().optional(),
  /** App-wide transcript-shell defaults. Unset resolves to every category on. */
  shellFilter: ShellTranscriptFilterSchema.optional(),
  /**
   * Terminal locations the agent may pick PER TERMINAL (`local` and/or plugin
   * backend ids) — the bottom layer under project.yaml `defaults.terminalLocations`.
   * Unset (or `[]`) means no choice: every shell goes where the chat → project →
   * local rule sends it, which is how an install that never touches this keeps
   * behaving exactly as before.
   */
  terminalLocations: TerminalLocationsSchema.optional(),
  /**
   * Per-server MCP on/off pins for THIS install, across every project — the
   * layer under a project's own `mcpEnabled` (see `mcp-enablement.ts`).
   *
   * It lives here rather than in `.dispatch/` precisely because it is NOT
   * committed: "don't run chrome-devtools on this machine" is a fact about the
   * machine, and putting it in the repo would impose one person's setup on
   * everyone who checks it out.
   *
   * Optional rather than `.default({})` so every existing AppSettings literal
   * (tests, DEFAULT_SETTINGS) stays valid; unset and `{}` both mean "nothing
   * pinned", which is not the same as "everything off".
   */
  mcpEnabled: McpEnabledMapSchema.optional(),
  /**
   * The same pins, narrowed to a RUNTIME — keyed by `"goose"` for every chat on
   * a provider, or `"goose/qwen3-coder:30b"` for one model.
   *
   * Flat keys rather than a nested record because the provider-wide pin and the
   * model pin are the same kind of statement; nesting would make the common
   * case ("none of goose") the awkward one to write.
   *
   * Never committed, for the reason `mcpEnabled` isn't: "this model can't carry
   * the browser tools" is a fact about the box and the weights, not the repo.
   *
   * Optional for the same reason as `mcpEnabled` — unset and `{}` both mean
   * nothing pinned.
   */
  mcpEnabledFor: z.record(z.string(), McpEnabledMapSchema).optional(),
  /**
   * Which release stream this install follows. Lives here rather than in the
   * payload because `config/` is the one directory install and upgrade never
   * touch — a subscription that reset on every update would be no subscription.
   *
   * Optional rather than `.default("stable")` so every existing AppSettings
   * literal (tests, DEFAULT_SETTINGS) stays valid; unset reads as `stable`,
   * which is also what every install predating channels was on.
   */
  updateChannel: UpdateChannelSchema.optional(),
  /**
   * Where a NEW project's config dir goes when the project itself hasn't said
   * and its repo carries no committed one — `external` (the default) keeps
   * Dispatch's files out of the working tree entirely; `repo` restores the
   * older behaviour of scaffolding a committable `.dispatch/` into every repo.
   *
   * It belongs here rather than in a manifest for the obvious reason: it decides
   * WHERE the manifest is read from, so a manifest could never carry it.
   *
   * Optional rather than `.default("external")` so every existing AppSettings
   * literal (tests, DEFAULT_SETTINGS) stays valid — and note that changing it
   * moves nothing. It is consulted only when a config dir is being placed for
   * the first time; a project that already has one keeps it either way.
   */
  projectConfigLocation: ProjectConfigLocationSchema.optional(),
  /**
   * What the composer's Send does to a turn that is already running — the
   * app-wide default behind Ctrl/⌘↵ and the button, overridden per-send by the
   * dropup beside it. Unset reads as `DEFAULT_SEND_MODE` ("steer").
   *
   * Owned by `PUT /api/settings/send-mode` and PRESERVED by the full-replace
   * `PUT /api/settings`, because the Settings modal does not carry the field: the
   * dropup is the only UI for it, so a modal save would otherwise reset it every
   * time someone changed their theme.
   */
  defaultSendMode: SendModeSchema.optional(),
  /**
   * Policy for `mcp__dispatch-chat__spawn_chat` — an agent starting ANOTHER chat.
   * `autoApprove` off (the default, and the reason this is opt-in rather than
   * opt-out) means every spawn stops for a permission prompt the human answers;
   * the tool itself takes no bypass argument, so this setting is the ONLY way
   * past the gate. A project's manifest may override it for that project.
   */
  spawnChat: z
    .object({
      autoApprove: z.boolean().default(false),
    })
    .optional(),
  /**
   * How much history this install LOADS, and how long it KEEPS — see
   * `@dispatch/shared/retention.ts`, which owns the chain and spells out why the
   * load cap and the deletion windows are different fields.
   *
   * Optional, and every field inside it optional too, so an untouched install
   * gets the shipped defaults rather than having whatever they were on the day
   * the field was introduced frozen into its config.json. In particular
   * `chatDeleteDays` is OFF unless someone sets it: upgrading into a release is
   * not consent to start deleting transcripts.
   */
  retention: RetentionSettingsSchema.optional(),
  /**
   * Automatic worktree cleanup (see WorktreeReaper).
   *
   * ON by default, unlike `spawnChat` above — and the asymmetry is the point.
   * A spawn does something new and unbounded on your behalf; the reaper only
   * removes a directory whose branch has already merged, is clean, is fully
   * pushed, and which nothing is standing in. Left off by default it would keep
   * the problem it exists to fix: 91 worktrees nobody remembered to remove.
   *
   * `deleteBranch` is the second half — `git worktree remove` leaves the local
   * branch behind, so without it a drained backlog leaves one dead ref per tree.
   *
   * Optional rather than `.default(...)` so every existing AppSettings literal
   * (tests, DEFAULT_SETTINGS) stays valid; unset reads as fully enabled.
   */
  worktreeCleanup: z
    .object({
      enabled: z.boolean().default(true),
      /** Also delete the local branch when the tree's work has landed. */
      deleteBranch: z.boolean().default(true),
      /** Minutes a tree must sit untouched before the unattended sweep takes it. */
      graceMinutes: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * Issue-triggered chats (see IssueWatcher) — the master switch.
   *
   * ON by default, because enrolment is per project: nothing polls until a
   * project authors `issues.enabled: true`, so this switch only ever turns OFF
   * something a human already asked for. It exists so one flip stops every
   * project at once — an agent spawning on somebody's issue text is the kind of
   * thing you want a single, findable off switch for.
   */
  issueWatcher: z
    .object({
      enabled: z.boolean().default(true),
    })
    .optional(),
  /**
   * App-wide defaults for Dispatch's own reviewer — currently just how many
   * rounds a PR gets, and whether that number is fixed or sized to the diff.
   *
   * The bottom of a two-level chain: a project's `workflow.pr.reviewAgent`
   * overrides any field it authors, and anything neither names falls through to
   * the shipped default (see `applyReviewAgentDefaults`). Here rather than in a
   * manifest because "how much of my quota may a review loop spend" is a fact
   * about this install, not about the repository — and a committed answer would
   * be spending somebody else's.
   *
   * Optional rather than `.default({})` so every existing AppSettings literal
   * (tests, DEFAULT_SETTINGS) stays valid; unset means every project keeps the
   * behaviour it had before this existed.
   */
  reviewAgent: AppReviewAgentDefaultsSchema.optional(),
  /**
   * Which attention kinds are allowed into the Attention Queue — the inbox's own
   * filter, separate from the per-device notification filter.
   *
   * It is app-wide (and so lives here) rather than per-device because the queue
   * is one list the server owns and every surface reads: the popover, the
   * sidebar's "Needs input" marker, the app badge. A device-local answer would
   * have the phone and the desktop disagreeing about how many chats are waiting.
   *
   * Muting is a DISPLAY decision, deliberately: the server keeps every item, so
   * turning a kind back on shows what arrived while it was off instead of a gap.
   *
   * Optional, and unset reads as nothing muted — a kind added in a later version
   * must not arrive invisible on an install whose config.json predates it.
   */
  attentionQueue: AttentionFilterSchema.optional(),
  /**
   * First-run setup wizard state.
   *
   * Three states, and the third is the one that needs the nesting: ABSENT means
   * "nobody has decided yet", which is what every config.json written before the
   * wizard existed says. `ensureSetupState` resolves that exactly once at boot,
   * off `Store.isFreshInstall()`, and writes a concrete answer — so an UPGRADE
   * is marked complete without ever seeing the wizard, and a genuinely new
   * install is marked pending and keeps showing it until it is finished.
   *
   * Resolving it at boot rather than deriving it per request is what makes the
   * wizard survive a restart. `isFreshInstall()` is a snapshot taken before
   * seeding, so it flips to false the moment the seeded modes hit disk; a wizard
   * gated on it directly would vanish if you restarted the server halfway
   * through setup, leaving an install with no project and no way back to the
   * screen that makes one.
   */
  setup: z
    .object({
      completed: z.boolean().default(false),
      completedAt: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * Authentication is deliberately optional. Existing config.json files have no
   * auth key, and that absence MUST keep an upgraded installation open.
   */
  auth: z
    .object({
      enabled: z.boolean().default(false),
      firstRunDismissed: z.boolean().default(false),
      canonicalUrl: z.string().url().optional(),
      rpId: z.string().min(1).optional(),
      /**
       * Whether a session's PUBLIC ip may be sent to the geolocation provider
       * that fills in ISP and city on the Active sessions list. Opt-OUT: unset
       * reads as on, which keeps every existing config.json meaning what it did.
       * Private and loopback addresses are never looked up whatever this says.
       */
      ipLookup: z.boolean().optional(),
      /**
       * Which upstreams may set `X-Forwarded-For`, overriding
       * `DISPATCH_TRUST_PROXY`. Empty/unset falls back to that variable; `off`
       * is how you countermand it from here. See `trust-proxy.ts`.
       *
       * A plain string rather than an array because that is the shape Fastify,
       * the environment variable and the text box all already speak — parsing
       * it in one place keeps the three from disagreeing.
       */
      trustedProxies: z.string().optional(),
    })
    .optional(),
  /**
   * Per-plugin state, keyed by plugin id: the enable toggle (absent = on) and
   * the plugin's own settings as its JSON Schema describes them.
   *
   * Owned by `PUT /api/plugins/:id/enabled` and `PUT /api/plugins/:id/settings`,
   * which are targeted patches; the full-replace `PUT /api/settings` preserves
   * this key by hand, exactly as it does `auth` and `updateChannel`, because a
   * draft loaded before a toggle was flipped must not flip it back on save.
   * In `config/` rather than the state database because both instances load
   * the same plugin and should agree on whether it is on.
   */
  plugins: z.record(z.string(), PluginSettingsEntrySchema).optional(),
  /**
   * Plugin catalogs the owner added, and which (the built-in one included)
   * are switched off — see plugin-catalog.ts. Owned by `/api/plugin-catalogs/*`
   * and preserved by the full-replace `PUT /api/settings`, like `plugins`.
   */
  pluginCatalogs: PluginCatalogSettingsSchema.optional(),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

/** One settled plugin approval request — a row of the `approval_audit` table. */
export interface ApprovalAuditRow {
  requestId: string;
  pluginId: string;
  chatId: string;
  projectId?: string;
  title: string;
  command?: string;
  cwd?: string;
  machine?: string;
  decision: PluginApprovalDecision;
  /** The account that answered; absent for `timeout`/`cancelled` and on installs without sign-in. */
  by?: string;
  requestedAt: number;
  decidedAt: number;
}

const DEFAULT_SETTINGS: AppSettings = { theme: "dark" };

/**
 * Row id off a raw JSONL line WITHOUT parsing it. `id` is the first key of every
 * persisted row (MessageBase is spread first in every message schema, and
 * JSON.stringify preserves insertion order), so the anchored match hits on the
 * fast path; anything else falls back to a real parse rather than guessing.
 */
function rowIdOf(line: string): string | null {
  const fast = /^\{"id":"([^"\\]+)"/.exec(line);
  if (fast) return fast[1]!;
  try {
    const obj = JSON.parse(line) as { id?: unknown };
    return typeof obj.id === "string" ? obj.id : null;
  } catch {
    return null;
  }
}

/** Whether a raw JSONL line is the row with this id. */
function lineHasId(line: string, id: string): boolean {
  return rowIdOf(line) === id;
}

/**
 * Every id that is allowed to become a path segment.
 *
 * Deliberately an ALLOWLIST, not a traversal check. `resolve`-then-`relative`
 * containment (what {@link Store.safeAssetPath} does for asset names) stops the
 * escapes — `../`, an absolute path, a UNC root, a drive-relative `a:b` — but
 * it happily admits `a/b` (a nested path where a flat id was meant, invisible
 * to the `listDir` that enumerates the namespace), `chat.json:evil` (a Windows
 * alternate data stream), and names with trailing dots or spaces that Windows
 * silently rewrites. An id is a nanoid or a hand-written slug, so nothing
 * legitimate needs any of those: all 368 ids in a real store — chats, projects,
 * agents and modes — match this, the longest of them 21 characters.
 *
 * 64 is not arbitrary: `slugifyConfigName` (services/project-config.ts) already
 * mints config-sourced agent and mode ids as `[a-z0-9-]` capped at 64, so the
 * other id-minting path in this codebase independently landed on a strict
 * subset of this. Comfortably above anything we generate, comfortably below
 * anything that could push a path near MAX_PATH.
 */
const ENTITY_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `id` can be used as a path segment. Cheap; no filesystem access. */
export function isEntityId(id: unknown): id is string {
  return typeof id === "string" && ENTITY_ID.test(id);
}

/**
 * Raised when the reserved project id is not available on this install.
 *
 * Fatal on purpose. The alternative is a boot that leaves a real project's
 * chats resolving to the synthesized global project — a silent posture change
 * on somebody's live conversations — and a log line nobody reads.
 *
 * Carries the message VERBATIM rather than wrapping it in advice. It used to
 * append "fix the underlying error and start again", which was true of the
 * migration this replaced and is wrong of a refusal: the fix is a procedure
 * the caller spells out, and a trailing sentence of generic consolation
 * landed after the numbered steps telling the reader to do something else.
 */
export class ReservedProjectIdError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ReservedProjectIdError";
  }
}

/**
 * Raised when a write targets the reserved pseudo-project, which has no row on
 * disk and must not acquire one. A 400 rather than a 403: the id is simply not
 * a project anybody may create or remove.
 */
export class ReservedProjectError extends Error {
  readonly statusCode = 400;
  constructor() {
    super(`"${GLOBAL_PROJECT_ID}" is reserved and cannot be created, edited or deleted`);
    this.name = "ReservedProjectError";
  }
}

/**
 * Raised when an id that is about to become a path is not one. Carries no path,
 * so echoing it back to a client cannot confirm what does or doesn't exist on
 * disk.
 */
export class InvalidEntityIdError extends Error {
  readonly statusCode = 400;
  constructor(readonly kind: string) {
    super(`invalid ${kind} id`);
    this.name = "InvalidEntityIdError";
  }
}

/**
 * Return `id` if it may become a path segment, else throw.
 *
 * THIS IS THE CHOKEPOINT. Ids reach the filesystem from two directions, and
 * both were unguarded: `:id` route params, where a single-segment percent-
 * encoded traversal survives Fastify's router (`GET /api/chats/..%2f..%2fx`
 * arrives as `id === "../../x"`), and REQUEST BODIES — `POST /api/projects`,
 * `/api/agents` and `/api/modes` all took `body.id` verbatim, which made the
 * WRITE side attacker-controlled too. Guarding here rather than at each route
 * means a new route, service or MCP tool cannot reintroduce it by forgetting.
 */
function assertEntityId(kind: string, id: string): string {
  if (!isEntityId(id)) throw new InvalidEntityIdError(kind);
  // A NO-OP for anything the allowlist admits — there are no separators left to
  // strip. It is here for two reasons anyway.
  //
  // Structurally, it means the containment guarantee survives someone later
  // widening ENTITY_ID: whatever the regex comes to accept, what reaches the
  // path has no directory component.
  //
  // And practically, CodeQL's `js/path-injection` recognises `path.basename` as
  // a barrier but does NOT recognise a regex test as one. It tracked the taint
  // straight through `return id` and kept alert #27 open on `main` after the
  // real fix landed, with the flow running through this very function. A
  // standing false positive on a high-severity rule is not free: it red-gates
  // every future PR that touches these lines (which is how the original bug was
  // found), and it trains people to wave alerts through.
  return basename(id);
}

/** Parse + validate a window of raw JSONL lines, tolerating a torn last line. */
function parseMessageLines(lines: string[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      out.push(ChatMessageSchema.parse(JSON.parse(lines[i]!)));
    } catch (err) {
      // A malformed FINAL line can be a torn append (a write in flight); anything
      // earlier is real corruption and should surface.
      if (i === lines.length - 1) break;
      throw err;
    }
  }
  return out;
}

/**
 * Decode a row body LENIENTLY: `null` when it doesn't parse as JSON, and `null`
 * when it doesn't satisfy the schema.
 *
 * The two failures have to be treated alike. As one JSON document per file, a
 * malformed row could not exist — the whole file parsed or it didn't. Row by
 * row, a body this build can't even `JSON.parse` is exactly the case the
 * tolerant readers below exist for, and letting it throw would cost the entire
 * PR roster (or every session's port lease) for one corrupt record.
 */
function decodeRow<T>(schema: z.ZodType<T>, body: unknown): T | null {
  let raw: unknown;
  try {
    raw = JSON.parse(String(body));
  } catch {
    return null;
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Rebuild a WebhookDelivery from its columns; NULLs become absent fields. */
function toWebhookDelivery(row: Record<string, unknown>): WebhookDelivery {
  return WebhookDeliverySchema.parse({
    id: row.id,
    subscriptionId: row.subscription_id,
    eventType: row.event_type,
    chatId: row.chat_id ?? undefined,
    projectId: row.project_id ?? undefined,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_at ?? undefined,
    lastStatus: row.last_status ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    body: row.body,
  });
}

/** Rebuild a TerminalLineRecord from its three columns (see the schema). */
function toTerminalLine(row: Record<string, unknown>): TerminalLineRecord {
  return TerminalLineSchema.parse({ ts: row.ts, stream: row.stream, chunk: row.chunk });
}

export class Store {
  private readonly mutex = new KeyedMutex();
  /**
   * Parsed `chat.json` by chat id. Write-through; see {@link readChatRecord} for
   * why an in-memory copy is authoritative here and what still isn't cached.
   */
  private readonly chatCache = new Map<string, Chat>();
  private readonly configDir: string;
  private readonly db: StateDb;
  private freshInstall = true;

  /**
   * @param dataDir   STATE root (`state.db` + chats) — per-instance.
   * @param configDir CONFIG root (settings, projects, agents, modes) — shareable
   *                  between instances. Defaults to `dataDir` for a single-root
   *                  layout, which is what every existing caller and test uses.
   */
  constructor(
    private readonly dataDir: string,
    configDir?: string,
  ) {
    this.configDir = configDir ?? dataDir;
    this.db = new StateDb(dataDir, { optimizeOnClose: true });
  }

  /**
   * Release the state database. Idempotent, and safe to call on a store that
   * never opened one.
   *
   * NOT optional on Windows: SQLite opens its files without FILE_SHARE_DELETE,
   * so `rm -r` of the directory holding an open database fails EPERM. That is
   * every test's `afterEach` teardown, and the server's own `dispose()`.
   */
  close(): void {
    this.db.close();
  }

  /**
   * The state database handle.
   *
   * Every OTHER table in this file is reached through a typed method on this
   * class, and that stays the rule for anything storing an entity. The exception
   * this exists for is the metrics ledger (services/metrics.ts): it stores no
   * entity, and its entire read surface is aggregation SQL — bucketed series,
   * faceted totals, dynamic group-by. Three hundred lines of that on `Store`
   * would say nothing about the store and would bury the entity methods that do.
   *
   * It is exposed rather than duplicated because the alternative is a SECOND
   * database file, which means a second connection, a second migration list, and
   * a second thing to close before Windows will let you delete the data dir.
   */
  get stateDb(): StateDb {
    return this.db;
  }

  /**
   * `all()` typed as the loose row shape `node:sqlite` actually returns. Every
   * caller here immediately narrows a known column, so a shared cast beats
   * repeating it at three dozen call sites.
   */
  private rows(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>> {
    return this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  }

  /* ------------------------------------------------------------ paths */

  private projectsDir() {
    return join(this.configDir, "projects");
  }
  /**
   * Absolute path to a project's agent-memory dir — one markdown file per memory
   * plus a generated `MEMORY.md` index. Lives beside the `projects/<id>.json`
   * entity (a `<id>` DIRECTORY next to the `<id>.json` FILE; no collision, and
   * `listProjects` only reads `.json` files). Owned by the MemoryService, which
   * creates it on demand.
   */
  projectMemoryDir(projectId: string) {
    return join(this.projectsDir(), assertEntityId("project", projectId), "memory");
  }
  /**
   * Absolute path to a project's EXTERNAL config dir — the `.dispatch/` for a
   * project that keeps its config out of the repo (see
   * {@link ProjectConfigLocationSchema}). Holds the same tree a committed
   * `.dispatch/` would: `project.yaml`, `instructions/`, `skills/`, `memory/`.
   *
   * Deliberately the project's own entity dir and NOT a `dispatch/` child of it,
   * so `<dir>/memory` is exactly {@link projectMemoryDir} — the dir memories have
   * always lived in for projects without a config dir. Adopting external config
   * therefore moves no memory files and needs no migration; the loader simply
   * starts resolving `memoryDir` onto the pile that was already there.
   *
   * It follows that this is the CONFIG root, not the state root: shared between
   * the stable install and a `pnpm dev` instance, which is what keeps one set of
   * house rules and one set of memories rather than two that quietly diverge.
   */
  projectConfigDir(projectId: string) {
    return join(this.projectsDir(), assertEntityId("project", projectId));
  }
  /**
   * Sidecar ACCESS-telemetry file for a project's memories (how often each is
   * recalled/surfaced). Deliberately in the manager's own store — NEVER the
   * committable `.dispatch/memory/` dir — so it's runtime signal that can't
   * churn the repo. Owned by {@link MemoryStatsStore}; created on demand.
   */
  projectMemoryStatsFile(projectId: string) {
    return join(
      this.projectsDir(),
      assertEntityId("project", projectId),
      "memory-stats.json",
    );
  }
  private agentsDir() {
    return join(this.configDir, "agents");
  }
  private modesDir() {
    return join(this.configDir, "modes");
  }
  private chatsDir() {
    return join(this.dataDir, "chats");
  }
  /**
   * Guarding HERE covers the whole chat namespace: `chatFile`, `messagesFile`,
   * `chatTranscriptPath` and `chatAssetsDir` are all built from this one.
   */
  private chatDir(chatId: string) {
    return join(this.chatsDir(), assertEntityId("chat", chatId));
  }
  private chatFile(chatId: string) {
    return join(this.chatDir(chatId), "chat.json");
  }
  private messagesFile(chatId: string) {
    return join(this.chatDir(chatId), "messages.jsonl");
  }
  /**
   * Absolute path to a chat's TRANSCRIPT file, for readers that must stream it
   * rather than take it whole. `readMessages` slurps the file to window it —
   * correct for one chat, ruinous for the InspectService's sweep across every
   * transcript in the store, which streams line-by-line under a byte budget.
   */
  chatTranscriptPath(chatId: string) {
    return this.messagesFile(chatId);
  }
  /** Absolute path to a chat's asset dir (images). Created on demand. */
  chatAssetsDir(chatId: string) {
    return join(this.chatDir(chatId), "assets");
  }
  /**
   * Absolute path to a chat's artifacts dir. A SIBLING of `assets/`, never
   * inside it: the asset route serves anything under `assets/` by name, and an
   * artifact's HTML must only ever reach a browser through the sandboxed viewer.
   */
  chatArtifactsDir(chatId: string) {
    return join(this.chatDir(chatId), "artifacts");
  }
  /**
   * A chat's artifact asset bytes, one file per content hash, shared by every
   * artifact and version in the chat. Its own sibling rather than inside
   * `artifacts/`, where every directory name is read as an artifact id.
   */
  chatArtifactBlobsDir(chatId: string) {
    return join(this.chatDir(chatId), "artifact-blobs");
  }
  private settingsFile() {
    return join(this.configDir, "config.json");
  }
  /** `<configDir>/config.json` — for a watcher that must see the OTHER instance's writes. */
  settingsFilePath(): string {
    return this.settingsFile();
  }
  /**
   * Root for the operator's OWN global skills + instructions — the guidance that
   * applies to every project on this machine.
   *
   * In the CONFIG root for the two reasons that dir exists: it is shared between
   * the stable and dev instances (author a skill once, both get it), and
   * install/upgrade never replace it — which is precisely the lifetime this
   * scope is for. Dispatch's OWN shipped guidance lives in the payload instead
   * and IS replaced by an upgrade; see `authored-config.ts`.
   */
  globalConfigDir() {
    return join(this.configDir, "global");
  }
  /** Stable auth identities and their provider credentials share the config root. */
  authFile() {
    return join(this.configDir, "auth.json");
  }
  /**
   * The PR reviewer's machine account and its token.
   *
   * In the CONFIG root, beside `auth.json`, for the two reasons that dir exists:
   * it is shared between the stable and dev instances (one account, set up once),
   * and install/upgrade never replace it. Emphatically NOT in the repo — the
   * project manifest is committed, so a token authored there is a published one.
   */
  reviewerFile() {
    return join(this.configDir, "reviewer.json");
  }
  /** Refresh families are high-write and must never be shared by two processes. */
  authSessionsFile() {
    return join(this.dataDir, "auth-sessions.json");
  }
  /**
   * Integration tokens — beside the sessions, per instance, so turning auth off
   * revokes them under the rule sessions already follow. Written by the server
   * AND by `dispatch token`; see `services/integration-tokens.ts` for the lock.
   */
  integrationTokensFile() {
    return integrationTokensPath(this.dataDir);
  }
  /** The global pause, if one is in force. Per-instance — see services/pause.ts. */
  pauseFile() {
    return join(this.dataDir, "pause.json");
  }
  /** Live-process marker used to make offline owner recovery fail closed. */
  authRecoveryLockFile() {
    return join(this.dataDir, "auth-recovery.lock");
  }

  /**
   * Create both roots' trees and open the state database. Idempotent; call once
   * at boot.
   *
   * Opening here rather than on first use is deliberate: a state root written by
   * a newer schema, or a Node without FTS5, should stop the server at boot with
   * a message — not surface as one failing request an hour in.
   */
  async init(): Promise<void> {
    // BEFORE the database is opened. Opening it creates `state.db`, and an empty
    // one sitting next to un-migrated JSON is indistinguishable from a migrated
    // store — the check would never fire again.
    assertStateMigrated(this.dataDir);
    // Capture this before seedDefaultsIfEmpty creates the standard project and
    // modes. Auth uses it to show first-run setup only to genuinely new data,
    // never as a surprise blocker after upgrading an existing installation.
    const existing = async (dir: string): Promise<boolean> => {
      try { return (await readdir(dir)).length > 0; } catch { return false; }
    };
    // Any legacy file at either exact root proves this is an upgrade. Looking
    // only in today's entity directories misclassified old roots containing
    // just runners.json/checkpoints.json and showed them a first-run overlay.
    const dataHadContent = await existing(this.dataDir);
    const sameRoot = resolve(this.dataDir) === resolve(this.configDir);
    const configHadContent = sameRoot ? dataHadContent : await existing(this.configDir);
    this.freshInstall = !dataHadContent && !configHadContent;
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(this.configDir, { recursive: true });
    await Promise.all([
      mkdir(this.projectsDir(), { recursive: true }),
      mkdir(this.agentsDir(), { recursive: true }),
      mkdir(this.modesDir(), { recursive: true }),
      mkdir(this.chatsDir(), { recursive: true }),
      mkdir(this.globalProjectDir(), { recursive: true }),
    ]);
    // Before `freeReservedProjectId`, which lists (and so caches) every chat:
    // run after it, the cache kept serving the rows this pass rewrote.
    await this.backfillLegacyHarness();
    await this.freeReservedProjectId();
    this.db.open();
  }

  /**
   * Write `"claude"` onto every row that predates provider selection and so
   * names no provider — once.
   *
   * An absent `chat.harness`, and an absent `settings.harness.defaultHarness`,
   * meant Claude: it was the only provider when those rows were written. That
   * rule used to be re-applied at a dozen read sites (`chat.harness ??
   * DEFAULT_HARNESS`), and every one of them doubled as a silent fallback for a
   * chat that genuinely had no provider. Making the legacy meaning explicit on
   * disk is what let those fallbacks be deleted (#426): after this runs, absent
   * means none, and a chat with none shows that rather than running on Claude.
   *
   * ONCE, by marker, not "whenever the field is absent". The settings field is
   * optional now and the human may clear it on purpose; a backfill that ran on
   * every boot would put Claude back each time. Two markers because the two
   * live in different roots: chats are per-instance (`dataDir`), settings are
   * shared between instances (`configDir`) — each instance backfills its own
   * chats, and whichever boots first backfills the shared settings.
   *
   * A fresh install has nothing legacy, so it only writes the markers. A chat
   * that fails to read or write leaves its marker unwritten, so the next boot
   * retries rather than silently stranding that chat with no provider.
   */
  private async backfillLegacyHarness(): Promise<void> {
    const chatsMarker = join(this.dataDir, ".legacy-harness-chats");
    const settingsMarker = join(this.configDir, ".legacy-harness-settings");
    const note = `Rows written before provider selection were given "${LEGACY_HARNESS}" once. Do not delete.\n`;

    if (!existsSync(chatsMarker)) {
      let failed = 0;
      if (!this.freshInstall) {
        const entries = await readdir(this.chatsDir(), { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isDirectory() || !isEntityId(entry.name)) continue;
          const file = join(this.chatsDir(), entry.name, "chat.json");
          try {
            const raw = (await readJson(file)) as Record<string, unknown> | undefined;
            if (!raw || typeof raw !== "object" || raw.harness) continue;
            // Raw JSON, not `saveChat`: the row is rewritten exactly as it was
            // plus one field, so a key this build's schema does not know (a
            // newer build's, sharing nothing but the file) survives the pass.
            await writeJsonAtomic(file, { ...raw, harness: LEGACY_HARNESS });
            this.chatCache.delete(entry.name);
          } catch (err) {
            failed += 1;
            logger("store").warn("provider backfill skipped a chat", { chatId: entry.name, err });
          }
        }
      }
      if (!failed) await fsWriteFile(chatsMarker, note, "utf8");
    }

    if (!existsSync(settingsMarker)) {
      if (!this.freshInstall) {
        const raw = (await readJson(this.settingsFile())) as Record<string, unknown> | undefined;
        const harness = raw?.harness as Record<string, unknown> | undefined;
        if (raw && !harness?.defaultHarness) {
          await this.mutex.run("settings", () =>
            writeJsonAtomic(this.settingsFile(), {
              ...raw,
              harness: { ...harness, defaultHarness: LEGACY_HARNESS },
            }),
          );
        }
      }
      await fsWriteFile(settingsMarker, note, "utf8");
    }
  }

  /** Snapshot taken before boot-time seeding; stable for this process lifetime. */
  isFreshInstall(): boolean {
    return this.freshInstall;
  }

  /* -------------------------------------------------- generic helpers */

  private async listDir(dir: string): Promise<string[]> {
    if (!existsSync(dir)) return [];
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => e.name.slice(0, -".json".length))
      // A file on disk whose name isn't a legal id can't be one of our entities,
      // and must not be handed back: `getX` would throw on it and take the whole
      // listing down with it.
      .filter(isEntityId);
  }

  /**
   * `<dir>/<id>.json` for one of the flat entity namespaces, id checked.
   * The kind in the error comes off the directory, de-pluralised so it reads the
   * same as the chat one: `projects` → "invalid project id".
   */
  private entityFile(dir: string, id: string): string {
    return join(dir, `${assertEntityId(basename(dir).replace(/s$/, ""), id)}.json`);
  }

  private async readEntity<T>(
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T | null> {
    const raw = await readJson(path);
    if (raw === undefined) return null;
    return schema.parse(raw);
  }

  private async writeEntity<T>(
    key: string,
    path: string,
    schema: z.ZodType<T>,
    value: T,
  ): Promise<T> {
    const validated = schema.parse(value);
    await this.mutex.run(key, () => writeJsonAtomic(path, validated));
    return validated;
  }

  /*
   * WHY EVERY ID-TAKING ACCESSOR BELOW IS `async`, even the ones whose body is a
   * single `return <promise>`: `assertEntityId` THROWS, and a Promise-returning
   * method that throws synchronously breaks every `store.getX(id).catch(…)`
   * caller — the catch never runs and the throw escapes into the caller's frame
   * instead. `session-broker.ts` resolving an agent id is exactly that shape.
   * `async` turns the throw into the rejection those callers already handle.
   */

  /* ---------------------------------------------------------- projects */

  /**
   * Refuse to boot on an install that already used the now-reserved id.
   *
   * `__global__` passes the entity-id allowlist and `POST /api/projects`
   * accepts a caller-supplied id, so an install made before this landed COULD
   * hold `projects/__global__.json`. Left alone the upgrade is silent and
   * nasty: `getProject` answers with the synthesized record instead of the
   * user's project, and every chat filed under it is reinterpreted as a
   * global chat — a real repo's conversations quietly acquiring the
   * cross-project posture.
   *
   * THIS USED TO MIGRATE instead: rename the row, remap the chats, move the
   * entity directory, coordinate the chosen id between instances through a
   * shared record. ~140 lines, and review found two data-loss bugs in them —
   * a project-comparison that ignored nested fields and so overwrote an
   * unrelated row, and an entity directory left behind so the migrated
   * project lost its memories to the global chat. The asymmetry decided it: a
   * third bug of that shape destroys a real project's data silently, while
   * refusing costs an install that cannot plausibly exist one rename.
   *
   * Cannot plausibly exist, specifically: nothing DERIVES this id. Seeding
   * creates no projects, the new-project form never sends an `id`, and every
   * other `saveProject` caller updates a row that already exists. It takes a
   * hand-written `POST`/`PUT` naming the literal, before the literal meant
   * anything.
   *
   * THE ROW IS NOT THE ONLY EVIDENCE. Deleting a project removes its row and
   * leaves its chats (`routes/projects.ts`), so an install that once created
   * `__global__`, chatted in it and deleted it has orphaned chats under the
   * reserved id and no file to notice them by. Both are checked.
   *
   * Which needs a way to tell a legacy orphan from a LEGITIMATE global chat,
   * because once this ships they look identical. Hence the marker: written
   * the first time a boot finds the id clean, and its absence is what says
   * "anything under this id predates the reservation". Per-instance, under
   * `dataDir`, because it is a statement about chats and chats are
   * per-instance — and with nothing to move there is nothing to coordinate
   * between instances, which is the whole reason this is now short.
   *
   * Costs one `existsSync` per boot once established.
   */
  private async freeReservedProjectId(): Promise<void> {
    const legacy = this.entityFile(this.projectsDir(), GLOBAL_PROJECT_ID);

    // The ROW is checked on EVERY boot, ahead of the marker, because the two
    // live in different stores: the marker is per-instance under `dataDir`,
    // the row is in the SHARED `configDir`. A sibling instance on an older
    // build — one that still lets `POST /api/projects` take the id — can
    // write that row after this instance has already marked the id reserved,
    // and a marker-first fast path would then return before noticing it
    // forever: `getProject` would answer with the synthesized record and hide
    // a real project, and `listProjects` would return the id twice.
    //
    // Unconditional because there is no longer any such thing as a legitimate
    // row here — the store and `POST /api/projects` both refuse to write one.
    // Its presence is always somebody else's mistake, so always say so.
    if (existsSync(legacy)) {
      // Chats are NOT offered for remapping once the marker exists: they are
      // genuine global chats by then, and telling the operator to refile them
      // would be telling them to break the global chat to fix the row.
      const reserved = existsSync(this.globalReservationMarker());
      // Chats are passed ONLY when this instance has not reserved the id yet.
      // Once it has, chats under that id are the global chat's own and nothing
      // is wrong with them — listing them as part of the conflict would point
      // the reader at the one thing they must not touch.
      throw this.reservedIdRefusal(legacy, true, reserved ? [] : await this.scanReservedChats());
    }

    // Already reserved HERE: anything else under the id is the global chat's.
    if (existsSync(this.globalReservationMarker())) return;

    // NOT `.catch(() => [])`. `listChats` throws on EACCES/IO rather than
    // reporting an empty store precisely so a caller cannot mistake "cannot
    // see" for "nothing there" — and here that mistake writes the marker and
    // classifies every unseen legacy chat as a genuine global chat
    // PERMANENTLY, since the marker is what the next boot trusts.
    const chats = await this.scanReservedChats();

    const hasRow = existsSync(legacy);
    // Reached only without the marker (the fast path above returns), so the
    // directory here is never the global chat's.
    if (hasRow || chats.length) throw this.reservedIdRefusal(legacy, hasRow, chats);

    await this.markGlobalIdReserved();
  }

  /**
   * Chats filed under the reserved id.
   *
   * NOT `.catch(() => [])`. `listChats` throws on EACCES/IO rather than
   * reporting an empty store precisely so a caller cannot mistake "cannot
   * see" for "nothing there" — and here that mistake writes the marker and
   * classifies every unseen legacy chat as a genuine global chat
   * PERMANENTLY, since the marker is what the next boot trusts.
   */
  private async scanReservedChats(): Promise<Chat[]> {
    try {
      return await this.listChats(GLOBAL_PROJECT_ID);
    } catch (err) {
      throw new ReservedProjectIdError(
        `Dispatch could not scan for chats under the reserved project id ` +
          `"${GLOBAL_PROJECT_ID}", so it cannot tell whether this install used that id ` +
          `before it was reserved. Refusing to start rather than guess: guessing wrong ` +
          `files a real project's conversations under the global chat permanently. ` +
          `Fix the underlying error (permissions, or a full disk) and start again.`,
        { cause: err },
      );
    }
  }

  /**
   * The refusal: what is there, that nothing was touched, and the paths.
   *
   * NOT a procedure, deliberately, and this is the second decision on that
   * point rather than the first. It WAS a numbered runbook — rename the row,
   * move the entity directory, rewrite each chat's `projectId`, with a
   * suggested free id — and three consecutive review rounds found a defect in
   * it: a step that moved the global chat's own memories onto an unrelated
   * project, an instruction to "create a project in the app" when `init()`
   * had already aborted, and an alternative numbered as a step so the list
   * read as "set projectId, then delete the chats".
   *
   * Every clause was a new way to be wrong, and the states multiplied the
   * clauses. The proportionality that deleted the migration applies to its
   * replacement too: reaching this state takes a hand-written
   * `POST /api/projects` naming the reserved literal, so a runbook for it is
   * polish on an unreachable case — and anyone who does hit it will ask,
   * bringing history no message could have anticipated.
   *
   * So: name the conflict, say Dispatch changed nothing, list the absolute
   * paths (the two store roots can be anywhere), stop. The CALLER decides
   * which facts to pass — chats are omitted once the id is reserved, because
   * by then they are the global chat's own and nothing is wrong with them.
   */
  private reservedIdRefusal(
    legacy: string,
    hasRow: boolean,
    chats: Chat[],
  ): ReservedProjectIdError {
    // Bounded: an operator with 200 orphans needs the shape, not 200 paths.
    const SHOWN = 5;
    const found: string[] = [];
    if (hasRow) found.push(`  project record    ${legacy}`);
    const dir = this.projectConfigDir(GLOBAL_PROJECT_ID);
    if (existsSync(dir)) found.push(`  directory         ${dir}`);
    for (const c of chats.slice(0, SHOWN)) {
      found.push(`  chat              ${this.chatFile(c.id)}`);
    }
    if (chats.length > SHOWN) {
      found.push(`                    …and ${chats.length - SHOWN} more`);
    }

    return new ReservedProjectIdError(
      `"${GLOBAL_PROJECT_ID}" is reserved for the global chat, and this install ` +
        `already has something at that id.\n` +
        `Dispatch has changed nothing and refuses to start, rather than silently ` +
        `treat one as the other.\n\n` +
        `${found.join("\n")}\n\n` +
        `Move or remove whatever should not be there, then start Dispatch again. ` +
        `If it is not obvious which is which, ask before changing anything — these ` +
        `are project records and conversations, and the right answer depends on ` +
        `history this message cannot see.\n`,
    );
  }

  /**
   * The flag that says the reserved id belongs to the global chat on this
   * install, so chats filed under it are global chats rather than a deleted
   * project's orphans. See `freeReservedProjectId`.
   */
  private globalReservationMarker(): string {
    return join(this.globalProjectDir(), ".reserved");
  }

  private async markGlobalIdReserved(): Promise<void> {
    await mkdir(this.globalProjectDir(), { recursive: true });
    await fsWriteFile(
      this.globalReservationMarker(),
      "The global chat owns the reserved project id. Do not delete: without this, " +
        "chats under that id are taken for a pre-reservation project's and refused.\n",
      "utf8",
    );
  }

  /**
   * The global chat's working directory — a real directory that is NOT a git
   * repo. See `globalProject` in shared for why both halves of that matter.
   */
  globalProjectDir(): string {
    return join(this.dataDir, "global");
  }

  /**
   * Every project, with the reserved pseudo-project appended.
   *
   * It is in the list rather than bolted on by the HTTP route because every
   * reader of this method — the broker, the MCP spawner, `GET /api/projects` —
   * needs the record to exist for a global chat to resolve at all. The places
   * that want REAL repos filter with `realProjects`; it is last in the list so
   * nothing that takes `[0]` lands on it.
   */
  async listProjects(): Promise<Project[]> {
    const ids = await this.listDir(this.projectsDir());
    const all = await Promise.all(ids.map((id) => this.getProject(id)));
    return [...all.filter((p): p is Project => p !== null), this.globalProjectRecord()];
  }
  async getProject(id: string): Promise<Project | null> {
    if (isGlobalProject(id)) return this.globalProjectRecord();
    return this.readEntity(this.entityFile(this.projectsDir(), id), ProjectSchema);
  }
  /** Synthesized, never read from disk — nothing persists the pseudo-project. */
  private globalProjectRecord(): Project {
    return globalProject(this.globalProjectDir());
  }
  async saveProject(project: Project): Promise<Project> {
    // The pseudo-project grants a chat its cross-project posture. A row on disk
    // would be editable into a record pointing at a real checkout, which is a
    // project-less chat holding a repo — so there is no row, and the write that
    // would create one fails loudly rather than being silently dropped.
    if (isGlobalProject(project.id)) {
      throw new ReservedProjectError();
    }
    return this.writeEntity(
      `project:${project.id}`,
      this.entityFile(this.projectsDir(), project.id),
      ProjectSchema,
      project,
    );
  }
  async deleteProject(id: string): Promise<void> {
    if (isGlobalProject(id)) throw new ReservedProjectError();
    // Resolve (and so VALIDATE) before taking the lock: `mutex.run` interns its
    // key forever, so validating inside the task would let a caller mint an
    // unbounded number of dead map entries with ids that were never legal.
    const path = this.entityFile(this.projectsDir(), id);
    await this.mutex.run(`project:${id}`, () => rm(path, { force: true }));
  }

  /* ------------------------------------------------------------ agents */

  async listAgents(): Promise<AgentConfig[]> {
    const ids = await this.listDir(this.agentsDir());
    const all = await Promise.all(ids.map((id) => this.getAgent(id)));
    return all.filter((a): a is AgentConfig => a !== null);
  }
  async getAgent(id: string): Promise<AgentConfig | null> {
    return this.readEntity(this.entityFile(this.agentsDir(), id), AgentConfigSchema);
  }
  async saveAgent(agent: AgentConfig): Promise<AgentConfig> {
    return this.writeEntity(
      `agent:${agent.id}`,
      this.entityFile(this.agentsDir(), agent.id),
      AgentConfigSchema,
      agent,
    );
  }
  async deleteAgent(id: string): Promise<void> {
    // Resolve (and so VALIDATE) before taking the lock: `mutex.run` interns its
    // key forever, so validating inside the task would let a caller mint an
    // unbounded number of dead map entries with ids that were never legal.
    const path = this.entityFile(this.agentsDir(), id);
    await this.mutex.run(`agent:${id}`, () => rm(path, { force: true }));
  }

  /* ------------------------------------------------------------- modes */

  async listModes(): Promise<ModeConfig[]> {
    const ids = await this.listDir(this.modesDir());
    const all = await Promise.all(ids.map((id) => this.getMode(id)));
    return all.filter((m): m is ModeConfig => m !== null);
  }
  async getMode(id: string): Promise<ModeConfig | null> {
    return this.readEntity(this.entityFile(this.modesDir(), id), ModeConfigSchema);
  }
  async saveMode(mode: ModeConfig): Promise<ModeConfig> {
    return this.writeEntity(
      `mode:${mode.id}`,
      this.entityFile(this.modesDir(), mode.id),
      ModeConfigSchema,
      mode,
    );
  }
  async deleteMode(id: string): Promise<void> {
    // Resolve (and so VALIDATE) before taking the lock: `mutex.run` interns its
    // key forever, so validating inside the task would let a caller mint an
    // unbounded number of dead map entries with ids that were never legal.
    const path = this.entityFile(this.modesDir(), id);
    await this.mutex.run(`mode:${id}`, () => rm(path, { force: true }));
  }

  /* ------------------------------------------------------------- chats */

  /**
   * Every chat, newest-activity `updatedAt` stamped on, optionally one project's.
   *
   * The `projectId` filter is applied AFTER the read on purpose: chats are keyed
   * by id on disk with no per-project index, so there is nothing to narrow the
   * scan to. That makes this O(all chats) for every caller, and the callers are
   * not who you would hope — WorktreeDetector runs one `listChats(project.id)`
   * per active project on a 4s timer, so a store of 353 chats re-read 353
   * `chat.json` files two or three times every four seconds, at ~110ms a pass
   * with most of it holding the event loop.
   *
   * The RECORDS are therefore cached in memory (see {@link readChatRecord}) and
   * the disk read skipped when a cached copy exists. `lastActivityAt` still
   * stats the transcript every call — see there for why that one stays honest.
   */
  async listChats(projectId?: string): Promise<Chat[]> {
    // `readdir` is the only unconditional disk hit (~0.4ms for 353 entries), and
    // it is what keeps the cache fresh in the direction that matters: a chat
    // dir added or removed underneath us is seen on the very next call.
    let entries: Dirent[];
    try {
      entries = await readdir(this.chatsDir(), { withFileTypes: true });
    } catch (err) {
      // ONLY "the directory isn't there" means "no chats" — that is the state a
      // fresh install is in. An EACCES or an IO error means we cannot see the
      // chats, which is not the same claim at all: swallowing it would report an
      // empty store to the sidebar and, worse, let the WorktreeDetector conclude
      // no chat owns any worktree.
      if (!isMissing(err)) throw err;
      return [];
    }
    // `isEntityId` filters, rather than `getChat` throwing: a directory whose
    // name can't be an id is not a chat, and one stray entry (an editor's temp
    // dir, a half-finished restore) must not take the whole listing down.
    const ids = entries
      .filter((e) => e.isDirectory() && isEntityId(e.name))
      .map((e) => e.name);
    // Evict records whose directory is gone. Unconditional rather than gated on
    // a size comparison: one chat removed and another added between two calls
    // leaves the count unchanged, and the stale record would then survive to be
    // handed out by `getChat` — which reads the cache directly and has no
    // `readdir` of its own to correct it.
    const live = new Set(ids);
    for (const id of this.chatCache.keys()) {
      if (!live.has(id)) this.chatCache.delete(id);
    }
    const all = await Promise.all(ids.map((id) => this.getChat(id)));
    const chats = all.filter((c): c is Chat => c !== null);
    return projectId ? chats.filter((c) => c.projectId === projectId) : chats;
  }

  async getChat(id: string): Promise<Chat | null> {
    const chat = await this.readChatRecord(id);
    return chat && { ...chat, updatedAt: await this.lastActivityAt(chat) };
  }

  /**
   * The persisted chat record, served from {@link chatCache} when it's there.
   *
   * Safe to cache because this process is the ONLY writer of `dataDir`. That is
   * the invariant the entire state root rests on — `runners.json` and
   * `checkpoints.json` are whole-file read-modify-write maps guarded by an
   * IN-PROCESS mutex, which is precisely why stable and dev share `config/` but
   * never `data/` (see RUNNING.md). So every mutation of a chat record goes
   * through `saveChat` / `patchChat` / `deleteChat` below, and each writes
   * through to this map.
   *
   * The one tool that writes `dataDir` from outside is `tools/app/backsync.mjs`,
   * and it stays correct here: it ADDS chat directories (seen by the `readdir`
   * in `listChats`) and EXTENDS transcripts (seen by `lastActivityAt`, which is
   * deliberately not cached). It never rewrites an existing `chat.json`.
   */
  private async readChatRecord(id: string): Promise<Chat | null> {
    const hit = this.chatCache.get(id);
    if (hit) return hit;
    const chat = await this.readEntity(this.chatFile(id), ChatSchema);
    if (chat) this.cacheChat(chat);
    return chat;
  }

  /**
   * Take a private copy into the cache.
   *
   * The clone matters because the object a writer hands us is the same one it
   * goes on to publish on the bus (`saveChat`'s return value IS the
   * `chat-update` payload). Nothing mutates a Chat in place today, but a cached
   * record is now process-lifetime state, so an in-place edit anywhere would
   * stop being a transient bug and start being a wrong answer that outlives the
   * request. One structuredClone per MUTATION is far too cheap to argue about;
   * cloning per read would hand the whole saving back.
   */
  private cacheChat(chat: Chat): void {
    this.chatCache.set(chat.id, structuredClone(chat));
  }

  /**
   * When this chat was last ACTIVE, which is what "updatedAt" has to mean for a
   * recency-sorted sidebar.
   *
   * `chat.json` is only rewritten when the chat RECORD changes (title, mode,
   * model, a new session id) — appending a transcript row doesn't touch it. So a
   * chat that talked for an hour inside one session kept the `updatedAt` it was
   * given at session start, and after a reload the sidebar sorted a whole
   * history by near-creation timestamps. The transcript's own mtime is the
   * truthful clock, costs one stat, and repairs existing chats with no
   * migration. Live events still advance the client's order between reloads.
   *
   * Deliberately NOT covered by {@link chatCache}: the transcript is appended to
   * constantly, and `backsync.mjs` extends it from outside this process, so a
   * cached stamp would freeze the sidebar's ordering. One stat per chat is cheap
   * and — unlike the `existsSync` guards this used to sit behind — asynchronous,
   * so it does not hold the event loop.
   */
  private async lastActivityAt(chat: Chat): Promise<number> {
    try {
      const { mtimeMs } = await stat(this.messagesFile(chat.id));
      return Math.max(chat.updatedAt ?? 0, Math.round(mtimeMs));
    } catch {
      return chat.updatedAt ?? chat.createdAt; // no transcript yet
    }
  }
  async saveChat(chat: Chat): Promise<Chat> {
    const validated = ChatSchema.parse(chat);
    await mkdir(this.chatDir(chat.id), { recursive: true });
    await this.mutex.run(`chat:${chat.id}`, () =>
      writeJsonAtomic(this.chatFile(chat.id), validated),
    );
    // Write through AFTER the write lands, never before: a rejected write must
    // not leave the cache asserting a state that isn't on disk.
    this.cacheChat(validated);
    return validated;
  }

  /**
   * Merge a partial record while holding the chat file's lock. Status changes
   * race with title/session metadata during a live turn; a get-then-save pair
   * outside this lock can let either whole-file rewrite erase the other.
   */
  async patchChat(id: string, patch: Partial<Chat>): Promise<Chat | null> {
    assertEntityId("chat", id); // before the lock — see deleteProject
    return this.mutex.run(`chat:${id}`, async () => {
      const current = await this.readChatRecord(id);
      if (!current) return null;
      const validated = ChatSchema.parse({ ...current, ...patch, id });
      await writeJsonAtomic(this.chatFile(id), validated);
      this.cacheChat(validated);
      return validated;
    });
  }
  /**
   * Merge keys into `chat.ext` while holding the chat file's lock: `null`
   * deletes a key, anything else replaces it. The merge has to happen HERE
   * and not in the route, for the reason `patchChat` gives: two plugins
   * reacting to the same `chat-update` (or two tabs) both read the same
   * cached row, and the second get-then-save erased the first with a 200.
   */
  async patchChatExt(id: string, patch: Record<string, unknown>): Promise<Chat | null> {
    assertEntityId("chat", id); // before the lock — see deleteProject
    return this.mutex.run(`chat:${id}`, async () => {
      const current = await this.readChatRecord(id);
      if (!current) return null;
      const ext: Record<string, unknown> = { ...(current.ext ?? {}) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete ext[key];
        else ext[key] = value;
      }
      const validated = ChatSchema.parse({
        ...current,
        ext: Object.keys(ext).length ? ext : undefined,
        id,
        updatedAt: Date.now(),
      });
      await writeJsonAtomic(this.chatFile(id), validated);
      this.cacheChat(validated);
      return validated;
    });
  }

  async deleteChat(id: string): Promise<void> {
    const dir = this.chatDir(id); // validates before the lock — see deleteProject
    await this.mutex.run(`chat:${id}`, () =>
      rm(dir, { recursive: true, force: true }),
    );
    this.chatCache.delete(id);
    await this.deleteCheckpoints(id);
  }

  /* -------------------------------------------------- chat messages (JSONL) */

  async appendMessage(msg: ChatMessage): Promise<ChatMessage> {
    const validated = ChatMessageSchema.parse(msg);
    await mkdir(this.chatDir(validated.chatId), { recursive: true });
    await this.mutex.run(`messages:${validated.chatId}`, () =>
      appendJsonl(this.messagesFile(validated.chatId), validated),
    );
    return validated;
  }

  /**
   * Read a WINDOW of a chat's transcript, newest-biased.
   *
   * The window is sliced over RAW lines and only the surviving page is
   * JSON.parse'd + zod-validated: a long transcript is multi-megabyte with
   * thousands of rows, and validating all of them just to return the newest 200
   * was the dominant cost of opening a big chat. Row ids are matched with a cheap
   * scan over the raw line (see {@link lineHasId}) so cursor resolution doesn't
   * force a full parse either.
   *
   *   limit    — keep at most N rows (the NEWEST N of whatever the cursors left).
   *   afterId  — only rows strictly after this id (forward tail read).
   *   beforeId — only rows strictly before this id (backward paging: pass the
   *              oldest row you already hold to get the page above it).
   *
   * A CURSORLESS `limit` never touches the older bytes at all: it reads backwards
   * from EOF (see {@link readJsonlTail}). That is the shape opening a chat asks
   * for, and the one the session broker and the titler ask for, and slurping the
   * whole file to serve it cost 38ms of the 40ms it took to answer with the
   * newest 200 rows of a 17.8MB transcript — all of it on the main thread, with
   * every other request stalled behind it. Cursor paging still reads whole,
   * because resolving a cursor means finding a row that could be anywhere.
   */
  async readMessages(
    chatId: string,
    opts: { limit?: number; afterId?: string; beforeId?: string } = {},
  ): Promise<ChatMessage[]> {
    if (
      opts.limit !== undefined &&
      opts.limit >= 0 &&
      opts.afterId === undefined &&
      opts.beforeId === undefined
    ) {
      return parseMessageLines(
        await readJsonlTail(this.messagesFile(chatId), opts.limit),
      );
    }
    let lines = await readJsonlLines(this.messagesFile(chatId));
    if (opts.afterId) {
      const idx = lines.findIndex((l) => lineHasId(l, opts.afterId!));
      if (idx >= 0) lines = lines.slice(idx + 1);
    }
    if (opts.beforeId) {
      const idx = lines.findIndex((l) => lineHasId(l, opts.beforeId!));
      if (idx >= 0) lines = lines.slice(0, idx);
    }
    if (opts.limit !== undefined && opts.limit >= 0) {
      lines = lines.slice(Math.max(0, lines.length - opts.limit));
    }
    return parseMessageLines(lines);
  }

  /**
   * Walk a transcript's rows WITHOUT validating them.
   *
   * For scanners that read a couple of fields off each row and defend
   * themselves anyway — the WorktreeDetector rebuilding which chat cut which
   * branch is the whole reason this exists. It used `readMessages(chatId)` with
   * no limit, and zod is 77% of that: on a real 17.8MB / 8,235-row transcript,
   * `JSON.parse` of every row is 103ms and `ChatMessageSchema.parse` of the
   * results is another 343ms. Across one project's 157 chats and 105,314 rows
   * that was a 3.3-SECOND main-thread stall on the detector's first pass after a
   * restart, to answer questions that never needed a validated union.
   *
   * Rows arrive as plain parsed JSON, so callers must narrow what they touch. A
   * row that doesn't parse is SKIPPED rather than thrown on: this is a
   * best-effort scan over history, and one torn line must not cost the caller
   * every row after it.
   */
  /**
   * A transcript's raw lines, unparsed. For a sweep that can reject nearly every
   * row on a substring test: parsing an 8,000-row transcript to find the dozen
   * rows that mention an asset is the cost `scanMessages` already exists to cut.
   */
  async readMessageLines(chatId: string): Promise<string[]> {
    return readJsonlLines(this.messagesFile(chatId));
  }

  async scanMessages(
    chatId: string,
    visit: (row: Record<string, unknown>) => void,
  ): Promise<void> {
    for (const line of await readJsonlLines(this.messagesFile(chatId))) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row && typeof row === "object") visit(row as Record<string, unknown>);
    }
  }

  /**
   * Read specific rows by id (order follows the file, not the `ids` argument).
   * Backs hydrate-on-expand: the transcript ships lean rows, and expanding a card
   * pulls back the real `tool_use.input` / `tool_result.content` for just it.
   */
  async readMessagesByIds(chatId: string, ids: string[]): Promise<ChatMessage[]> {
    if (ids.length === 0) return [];
    const wanted = new Set(ids);
    const lines = await readJsonlLines(this.messagesFile(chatId));
    const hits = lines.filter((l) => {
      for (const id of wanted) if (lineHasId(l, id)) return true;
      return false;
    });
    return parseMessageLines(hits);
  }

  /* ------------------------------------------------ chat assets (images) */

  /**
   * Resolve `<chat assets>/<name>` guarding against traversal. `basename()`
   * strips any path components, so `../` / absolute names can never escape the
   * chat's own assets dir. Returns null for an empty / dot name.
   */
  private safeAssetPath(chatId: string, name: string): string | null {
    const base = basename(String(name));
    if (!base || base === "." || base === "..") return null;
    const dir = this.chatAssetsDir(chatId);
    const abs = resolve(dir, base);
    const rel = relative(dir, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return abs;
  }

  /** Persist a chat asset (image) under assets/. Returns the relative path. */
  async writeChatAsset(chatId: string, name: string, data: Buffer): Promise<string> {
    const abs = this.safeAssetPath(chatId, name);
    if (!abs) throw new Error(`invalid asset name: ${name}`);
    await mkdir(this.chatAssetsDir(chatId), { recursive: true });
    await this.mutex.run(`asset:${chatId}:${basename(name)}`, () =>
      fsWriteFile(abs, data),
    );
    return `assets/${basename(name)}`;
  }

  /** Read a chat asset by basename. Null when absent or the name escapes. */
  async readChatAsset(chatId: string, name: string): Promise<Buffer | null> {
    const abs = this.safeAssetPath(chatId, name);
    if (!abs || !existsSync(abs)) return null;
    return fsReadFile(abs);
  }

  /**
   * Copy a file on disk into the chat's assets. Returns the relative path.
   *
   * `copyFile` rather than read-then-write: a referenced asset can be hundreds
   * of megabytes, and buffering one into a Buffer purely to hand it back to the
   * filesystem is an allocation nobody needs (and on some platforms this can be
   * a copy-on-write clone that moves no bytes at all).
   */
  async copyChatAsset(chatId: string, name: string, srcPath: string): Promise<string> {
    const abs = this.safeAssetPath(chatId, name);
    if (!abs) throw new Error(`invalid asset name: ${name}`);
    await mkdir(this.chatAssetsDir(chatId), { recursive: true });
    await this.mutex.run(`asset:${chatId}:${basename(name)}`, () => copyFile(srcPath, abs));
    return `assets/${basename(name)}`;
  }

  /** Size of a chat asset without reading it. Null when absent or escaping. */
  async statChatAsset(chatId: string, name: string): Promise<{ size: number } | null> {
    const abs = this.safeAssetPath(chatId, name);
    if (!abs) return null;
    try {
      const s = await stat(abs);
      return s.isFile() ? { size: s.size } : null;
    } catch {
      return null;
    }
  }

  /**
   * Stream a chat asset, optionally just `[start, end]`.
   *
   * Assets are no longer only thumbnails — a referenced video can be hundreds
   * of megabytes, and answering a seek by loading the whole file into a Buffer
   * to slice four bytes out of it would spike memory per request and undo the
   * point of range support.
   */
  openChatAsset(
    chatId: string,
    name: string,
    range?: { start: number; end: number },
  ): Readable | null {
    const abs = this.safeAssetPath(chatId, name);
    if (!abs || !existsSync(abs)) return null;
    return createReadStream(abs, range ? { start: range.start, end: range.end } : undefined);
  }

  /**
   * Where a chat records the assets retention deleted: `{ <name>: expiredAtMs }`.
   *
   * Beside `assets/` rather than inside it, so the asset route can never serve
   * it, and inside the chat dir rather than in `state.db`, so it goes when the
   * chat does and travels with the chat when `backsync` copies one across.
   *
   * It exists so a deleted screenshot can answer "expired" instead of "not
   * found". The transcript still names the file and can never be rewritten —
   * once Claude Code's own session cleanup runs it is the only copy — so without
   * this record the UI could only show a broken image and guess why.
   */
  private expiredAssetsFile(chatId: string) {
    return join(this.chatDir(chatId), "assets-expired.json");
  }

  /** Files in a chat's assets dir, with sizes. `[]` when the chat has none. */
  async listChatAssets(chatId: string): Promise<Array<{ name: string; size: number }>> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.chatAssetsDir(chatId), { withFileTypes: true });
    } catch {
      return [];
    }
    const out: Array<{ name: string; size: number }> = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const s = await stat(join(this.chatAssetsDir(chatId), e.name)).catch(() => null);
      if (s) out.push({ name: e.name, size: s.size });
    }
    return out;
  }

  /**
   * Delete assets and record each one as expired. Returns the names actually
   * deleted — a file Windows won't let go of (a read stream still open on it) is
   * left for the next pass and NOT recorded, so the record never claims an
   * expiry that didn't happen.
   */
  async expireChatAssets(chatId: string, names: string[], at = Date.now()): Promise<string[]> {
    if (!names.length) return [];
    return this.mutex.run(`assets-expired:${chatId}`, async () => {
      // A chat deleted mid-sweep: recording into it would `writeJsonAtomic` a
      // lone tombstone file into a directory `deleteChat` just removed.
      if (!existsSync(this.chatDir(chatId))) return [];
      const deleted: string[] = [];
      for (const name of names) {
        const abs = this.safeAssetPath(chatId, name);
        if (!abs) continue;
        try {
          await this.mutex.run(`asset:${chatId}:${basename(name)}`, () => rm(abs));
          deleted.push(basename(name));
        } catch (err) {
          // Already gone counts as expired; anything else is retried next pass.
          if (isMissing(err)) deleted.push(basename(name));
        }
      }
      if (!deleted.length) return [];
      const record = await this.readExpiredAssets(chatId);
      for (const name of deleted) record[name] ??= at;
      await writeJsonAtomic(this.expiredAssetsFile(chatId), record);
      return deleted;
    });
  }

  /** When retention deleted this asset, or null if it never did. */
  async chatAssetExpiredAt(chatId: string, name: string): Promise<number | null> {
    const base = basename(String(name));
    const at = (await this.readExpiredAssets(chatId))[base];
    return typeof at === "number" ? at : null;
  }

  private async readExpiredAssets(chatId: string): Promise<Record<string, number>> {
    const raw = await readJson(this.expiredAssetsFile(chatId)).catch(() => undefined);
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, number>)
      : {};
  }

  /* ----------------------------------------------------------- runners */

  async listRunners(): Promise<RunnerInstance[]> {
    return this.rows("SELECT body FROM runner ORDER BY seq").map((r) =>
      RunnerInstanceSchema.parse(JSON.parse(r.body as string)),
    );
  }
  async getRunner(id: string): Promise<RunnerInstance | null> {
    const row = this.db.prepare("SELECT body FROM runner WHERE id = ?").get(id);
    return row ? RunnerInstanceSchema.parse(JSON.parse(row.body as string)) : null;
  }
  async saveRunner(runner: RunnerInstance): Promise<RunnerInstance> {
    const validated = RunnerInstanceSchema.parse(runner);
    // ON CONFLICT leaves `seq` alone, so re-saving a runner doesn't move it to
    // the end of the roster the way a rewritten JSON array would.
    this.db
      .prepare(
        "INSERT INTO runner (id, body) VALUES (?, ?)" +
          " ON CONFLICT(id) DO UPDATE SET body = excluded.body",
      )
      .run(validated.id, JSON.stringify(validated));
    return validated;
  }
  async appendRunnerLog(
    runnerId: string,
    line: RunnerLogLine,
    maxLines = 2000,
  ): Promise<void> {
    const validated = RunnerLogLineSchema.parse(line);
    this.db.tx(() => {
      this.db
        .prepare("INSERT INTO runner_line (runner_id, ts, stream, line) VALUES (?, ?, ?, ?)")
        .run(runnerId, validated.ts, validated.stream, validated.line);
      // Bound each transcript in the database just like the old memory ring.
      // The OFFSET row is the first one we must discard; a run below the cap
      // makes the subquery empty and the DELETE a no-op.
      this.db
        .prepare(
          "DELETE FROM runner_line WHERE runner_id = ? AND seq <= (" +
            "SELECT seq FROM runner_line WHERE runner_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?" +
            ")",
        )
        .run(runnerId, runnerId, maxLines);
    });
  }
  async listRunnerLogs(runnerId: string): Promise<RunnerLogLine[]> {
    return this.rows(
      "SELECT ts, stream, line FROM runner_line WHERE runner_id = ? ORDER BY seq",
      runnerId,
    ).map((row) => RunnerLogLineSchema.parse(row));
  }
  async deleteRunner(id: string): Promise<void> {
    this.db.tx(() => {
      this.db.prepare("DELETE FROM runner_line WHERE runner_id = ?").run(id);
      this.db.prepare("DELETE FROM runner WHERE id = ?").run(id);
    });
  }

  /* ------------------------------------------------- outbound webhooks */

  async listWebhookSubscriptions(): Promise<WebhookSubscription[]> {
    // A row that fails to parse costs one subscription, not the whole list —
    // the Settings pane and the service both read this on every change.
    return this.rows("SELECT body FROM webhook_subscription ORDER BY seq").flatMap((r) => {
      const sub = decodeRow(WebhookSubscriptionSchema, r.body);
      return sub ? [sub] : [];
    });
  }
  async getWebhookSubscription(id: string): Promise<WebhookSubscription | null> {
    const row = this.db.prepare("SELECT body FROM webhook_subscription WHERE id = ?").get(id);
    return row ? decodeRow(WebhookSubscriptionSchema, row.body) : null;
  }
  async saveWebhookSubscription(sub: WebhookSubscription): Promise<WebhookSubscription> {
    const validated = WebhookSubscriptionSchema.parse(sub);
    // ON CONFLICT leaves `seq` alone: a toggle must not move the row to the
    // bottom of the Settings list.
    this.db
      .prepare(
        "INSERT INTO webhook_subscription (id, body) VALUES (?, ?)" +
          " ON CONFLICT(id) DO UPDATE SET body = excluded.body",
      )
      .run(validated.id, JSON.stringify(validated));
    return validated;
  }
  /** Drops the subscription AND its delivery log in one transaction. */
  async deleteWebhookSubscription(id: string): Promise<boolean> {
    return this.db.tx(() => {
      this.db.prepare("DELETE FROM webhook_delivery WHERE subscription_id = ?").run(id);
      const res = this.db.prepare("DELETE FROM webhook_subscription WHERE id = ?").run(id);
      return Number(res.changes) > 0;
    });
  }

  /**
   * Insert or overwrite a delivery row by id.
   *
   * Bounded per subscription the way `runner_line` is bounded per runner, but
   * only over SETTLED rows: a pending delivery past the cap is still owed to the
   * receiver, and the seven-day sweep is what retires it once it settles.
   */
  async saveWebhookDelivery(d: WebhookDelivery, maxSettledRows = 1000): Promise<WebhookDelivery> {
    const v = WebhookDeliverySchema.parse(d);
    this.db.tx(() => {
      this.db
        .prepare(
          "INSERT INTO webhook_delivery (id, subscription_id, event_type, chat_id, project_id, status," +
            " attempts, next_at, last_status, last_error, created_at, updated_at, body)" +
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)" +
            " ON CONFLICT(id) DO UPDATE SET status = excluded.status, attempts = excluded.attempts," +
            " next_at = excluded.next_at, last_status = excluded.last_status," +
            " last_error = excluded.last_error, updated_at = excluded.updated_at",
        )
        .run(
          v.id,
          v.subscriptionId,
          v.eventType,
          v.chatId ?? null,
          v.projectId ?? null,
          v.status,
          v.attempts,
          v.nextAttemptAt ?? null,
          v.lastStatus ?? null,
          v.lastError ?? null,
          v.createdAt,
          v.updatedAt,
          v.body,
        );
      this.db
        .prepare(
          "DELETE FROM webhook_delivery WHERE subscription_id = ? AND status != 'pending' AND seq <= (" +
            "SELECT seq FROM webhook_delivery WHERE subscription_id = ? AND status != 'pending'" +
            " ORDER BY seq DESC LIMIT 1 OFFSET ?)",
        )
        .run(v.subscriptionId, v.subscriptionId, maxSettledRows);
    });
    return v;
  }
  async getWebhookDelivery(id: string): Promise<WebhookDelivery | null> {
    const row = this.db.prepare("SELECT * FROM webhook_delivery WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toWebhookDelivery(row) : null;
  }
  /** Newest first — the Settings log reads top-down from "what just happened". */
  async listWebhookDeliveries(subscriptionId: string, limit = 100): Promise<WebhookDelivery[]> {
    return this.rows(
      "SELECT * FROM webhook_delivery WHERE subscription_id = ? ORDER BY seq DESC LIMIT ?",
      subscriptionId,
      limit,
    ).map(toWebhookDelivery);
  }
  /** Every delivery still owed — what a boot picks back up. */
  async listPendingWebhookDeliveries(): Promise<WebhookDelivery[]> {
    return this.rows("SELECT * FROM webhook_delivery WHERE status = 'pending' ORDER BY next_at").map(
      toWebhookDelivery,
    );
  }
  /**
   * Retire settled rows created before `cutoff`. Pending rows are never swept:
   * a delivery nobody has given up on is not a log entry yet.
   */
  async sweepWebhookDeliveries(cutoff: number): Promise<number> {
    const res = this.db
      .prepare("DELETE FROM webhook_delivery WHERE status != 'pending' AND created_at < ?")
      .run(cutoff);
    return Number(res.changes);
  }

  /* ---------------------------------------------------- MCP port leases */

  async listMcpPortLeases(): Promise<McpPortLease[]> {
    // Tolerate a partially-corrupt store: a bad row costs one lease (re-leased on
    // next use), where a throw would cost every session in every project.
    return this.rows("SELECT body FROM mcp_port_lease ORDER BY seq").flatMap((r) => {
      const lease = decodeRow(McpPortLeaseSchema, r.body);
      return lease ? [lease] : [];
    });
  }

  /**
   * Replace the whole lease list under one lock. Allocation must see a
   * consistent view — two concurrent sessions each picking "the lowest free
   * port" from a stale read would pick the SAME one.
   *
   * Still a whole-list replace rather than a row diff, because that is genuinely
   * the shape of the operation: `fn` is handed every lease and returns the set
   * that should exist afterwards. The rows are tiny and there are a handful of
   * them; inventing a per-row key the allocator doesn't have would buy nothing.
   *
   * The MUTEX survives here where every other map dropped it, because `fn` is
   * allowed to be async (the allocator probes sockets) and a synchronous
   * transaction cannot be held across an await. So the transaction covers only
   * the replace, and the mutex covers the read/compute/write triple.
   */
  async updateMcpPortLeases<T>(
    fn: (leases: McpPortLease[]) => { leases: McpPortLease[]; result: T } | Promise<{ leases: McpPortLease[]; result: T }>,
  ): Promise<T> {
    return this.mutex.run("mcp-ports", async () => {
      const current = await this.listMcpPortLeases();
      const { leases, result } = await fn(current);
      const validated = leases.map((l) => McpPortLeaseSchema.parse(l));
      this.db.tx(() => {
        this.db.prepare("DELETE FROM mcp_port_lease").run();
        const ins = this.db.prepare("INSERT INTO mcp_port_lease (body) VALUES (?)");
        for (const lease of validated) ins.run(JSON.stringify(lease));
      });
      return result;
    });
  }

  /* --------------------------------------------------------- worktrees */

  /**
   * How stale a worktree's `lastSeenAt` may get before a sighting rewrites it.
   *
   * Because of this, `lastSeenAt` is never much older than the last `list()`,
   * so it can't tell you how long a tree has sat idle. WorktreeReaper's grace
   * gate once read it that way and blocked every tree, forever.
   */
  private static readonly LAST_SEEN_REFRESH_MS = 5 * 60_000;

  /** Upsert by path, preserving `seq` (and therefore roster order). */
  private putWorktreeRow(rec: WorktreeRecord): void {
    this.db
      .prepare(
        "INSERT INTO worktree (path, project_id, body) VALUES (?, ?, ?)" +
          " ON CONFLICT(path) DO UPDATE SET project_id = excluded.project_id, body = excluded.body",
      )
      .run(rec.path, rec.projectId, JSON.stringify(rec));
  }

  private worktreeRows(): WorktreeRecord[] {
    return this.rows("SELECT body FROM worktree ORDER BY seq").map((r) =>
      WorktreeRecordSchema.parse(JSON.parse(r.body as string)),
    );
  }

  /**
   * Worktree ATTRIBUTION records, keyed by canonical path.
   *
   * Deliberately not a cache of `git worktree list` — existence is git's
   * answer, re-read on every list. What lives here is what git can't tell us:
   * which chat cut the tree, how (ui/tool/harness/external), and when. Callers
   * canonicalize the path before it gets here; the store treats it as opaque.
   */
  async listWorktreeRecords(): Promise<WorktreeRecord[]> {
    return this.worktreeRows();
  }
  async getWorktreeRecord(path: string): Promise<WorktreeRecord | null> {
    const row = this.db.prepare("SELECT body FROM worktree WHERE path = ?").get(path);
    return row ? WorktreeRecordSchema.parse(JSON.parse(row.body as string)) : null;
  }
  async saveWorktreeRecord(rec: WorktreeRecord): Promise<WorktreeRecord> {
    const validated = WorktreeRecordSchema.parse(rec);
    this.putWorktreeRow(validated);
    return validated;
  }
  async deleteWorktreeRecord(path: string): Promise<void> {
    this.db.prepare("DELETE FROM worktree WHERE path = ?").run(path);
  }

  /**
   * Reconcile one project's rows against what git currently reports.
   *
   * The plan is computed from a READ and only then applied, so a sync that
   * changes nothing takes no write lock at all — `list()` runs on every panel
   * refresh, branch lookup and subApp launch, and grabbing the database's write
   * lock dozens of times a minute to change nothing would contend with the other
   * instance for no reason. Nothing awaits between the read and the apply, so no
   * other in-process caller can interleave with it.
   *
   * A path git has never reported before is back-filled as `external`
   * (unattributed, but VISIBLE — the whole point). A row for this project that
   * git no longer reports is DELETED: git is the authority on existence, and a
   * tombstone would only accumulate and then collide with a path that gets
   * reused. `live` is always the parse of a SUCCESSFUL `git worktree list`, so
   * a repo we merely failed to read never reaches this method.
   */
  async syncWorktreeRecords(
    projectId: string,
    live: Array<{ path: string; branch: string }>,
    opts: { now?: number; key?: (p: string) => string } = {},
  ): Promise<WorktreeRecord[]> {
    const now = opts.now ?? Date.now();
    const key = opts.key ?? ((p: string) => p);
    // Every project's rows, not just this one's: the match below is by
    // NORMALIZED path across the whole roster, so a tree already attributed to
    // another project is found and updated in place rather than duplicated.
    const existing = this.worktreeRows();
    const byKey = new Map(existing.map((r) => [key(r.path), r] as const));
    const liveKeys = new Set(live.map((w) => key(w.path)));

    const upserts: WorktreeRecord[] = [];
    for (const w of live) {
      const prev = byKey.get(key(w.path));
      if (!prev) {
        const rec = WorktreeRecordSchema.parse({
          path: w.path,
          projectId,
          branch: w.branch,
          origin: "external",
          createdAt: now,
          lastSeenAt: now,
        });
        upserts.push(rec);
        byKey.set(key(w.path), rec);
        continue;
      }
      // Bumping `lastSeenAt` on every sighting would make every list() a write.
      // Refresh it only when the row is stale or has changed branch (a worktree
      // can be re-pointed with `git switch`).
      const stale = now - prev.lastSeenAt > Store.LAST_SEEN_REFRESH_MS;
      if (prev.branch !== w.branch || stale) {
        const next = WorktreeRecordSchema.parse({ ...prev, branch: w.branch, lastSeenAt: now });
        upserts.push(next);
        byKey.set(key(w.path), next);
      }
    }
    const gone = existing
      .filter((r) => r.projectId === projectId && !liveKeys.has(key(r.path)))
      .map((r) => r.path);

    if (upserts.length === 0 && gone.length === 0) return existing;
    this.db.tx(() => {
      for (const rec of upserts) this.putWorktreeRow(rec);
      const del = this.db.prepare("DELETE FROM worktree WHERE path = ?");
      for (const path of gone) del.run(path);
    });
    return this.worktreeRows();
  }

  /**
   * Upsert by path: `create` fields apply ONLY when the row is new, `update`
   * always.
   *
   * The split is what stops the detector's sweep from downgrading a row it
   * didn't write — a tree created through the tool is `origin: "tool"` with a
   * known chat, and a later reconcile pass that merely re-saw it in
   * `git worktree list` must not restate it as `external` and orphan it.
   *
   * The read and the write are ONE synchronous transaction; the read-then-save
   * shape a caller would otherwise hand-roll interleaves with that same sweep
   * and loses whichever attribution lost the race.
   */
  async upsertWorktreeRecord(
    path: string,
    create: Omit<WorktreeRecord, "path" | "createdAt" | "lastSeenAt">,
    update: Partial<Omit<WorktreeRecord, "path">> = {},
  ): Promise<WorktreeRecord> {
    return this.db.tx(() => {
      const row = this.db.prepare("SELECT body FROM worktree WHERE path = ?").get(path);
      const prev = row ? WorktreeRecordSchema.parse(JSON.parse(row.body as string)) : undefined;
      const now = Date.now();
      const result = WorktreeRecordSchema.parse({
        ...(prev ?? { ...create, createdAt: now }),
        lastSeenAt: now,
        ...update,
        path,
      });
      this.putWorktreeRow(result);
      return result;
    });
  }

  /* --------------------------------------------------------- terminals */

  /**
   * Terminal ROWS. The output lines live in their own table (see
   * {@link appendTerminalLines}) rather than inside the row, because output is
   * high-volume and the row is small and changes rarely.
   */
  async listTerminalRecords(): Promise<TerminalRecord[]> {
    return this.rows("SELECT body FROM terminal ORDER BY seq").map((r) =>
      TerminalRecordSchema.parse(JSON.parse(r.body as string)),
    );
  }
  async saveTerminalRecord(rec: TerminalRecord): Promise<TerminalRecord> {
    const validated = TerminalRecordSchema.parse(rec);
    this.db
      .prepare(
        "INSERT INTO terminal (id, log_id, body) VALUES (?, ?, ?)" +
          " ON CONFLICT(id) DO UPDATE SET log_id = excluded.log_id, body = excluded.body",
      )
      .run(validated.id, validated.logId, JSON.stringify(validated));
    return validated;
  }
  /**
   * Drop a row AND its transcript. Returns the row that was removed, if any.
   *
   * Both in ONE transaction. As two file operations this was a whole-file
   * rewrite and an unlink with a crash window between them, and a crash there
   * left a `terminals/<logId>.jsonl` no roster row referenced — an orphan
   * nothing would ever read, list or clean up.
   */
  async deleteTerminalRecord(id: string): Promise<TerminalRecord | null> {
    return this.db.tx(() => {
      const row = this.db.prepare("SELECT body FROM terminal WHERE id = ?").get(id);
      if (!row) return null;
      const removed = TerminalRecordSchema.parse(JSON.parse(row.body as string));
      this.db.prepare("DELETE FROM terminal WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM terminal_line WHERE log_id = ?").run(removed.logId);
      return removed;
    });
  }

  /** Append output lines to a terminal's transcript. */
  async appendTerminalLines(logId: string, lines: TerminalLineRecord[]): Promise<void> {
    if (lines.length === 0) return;
    // ONE transaction for the whole batch. A write-behind flush of a dev
    // server's output is routinely hundreds of lines, and a commit each would
    // make the batching pointless — the same reason this used to be one
    // appendFile rather than a loop of them.
    this.db.tx(() => {
      const ins = this.db.prepare(
        "INSERT INTO terminal_line (log_id, ts, stream, chunk) VALUES (?, ?, ?, ?)",
      );
      for (const line of lines) {
        const v = TerminalLineSchema.parse(line);
        ins.run(logId, v.ts, v.stream, v.chunk);
      }
    });
  }

  /**
   * Read a transcript back, filtered.
   *
   * The filters are here rather than in the caller because this is also the
   * programmatic read — `terminal_output({ grep, since })` and the Workspace
   * view's search both land on it, and a `tail` that windows AFTER filtering is
   * the only one that means "the last 50 lines that matched".
   *
   * `since` and `stream` go into the WHERE clause, but `q` does NOT: SQLite's
   * `lower()` folds ASCII only, and pushing the substring test down would
   * quietly stop matching the non-ASCII output `String.toLowerCase()` handles
   * today. A `q` scan has to read the candidate rows anyway. Without `q` the
   * tail becomes `ORDER BY seq DESC LIMIT n` — which is the whole point, since
   * "the last 50 lines" no longer means reading a 40 MB log to get to them.
   */
  async readTerminalLines(
    logId: string,
    opts: {
      tail?: number;
      since?: number;
      q?: string;
      stream?: TerminalLineRecord["stream"];
    } = {},
  ): Promise<TerminalLineRecord[]> {
    const where = ["log_id = ?"];
    const params: Array<string | number> = [logId];
    if (opts.since !== undefined) {
      where.push("ts >= ?");
      params.push(opts.since);
    }
    if (opts.stream) {
      where.push("stream = ?");
      params.push(opts.stream);
    }
    const select = `SELECT ts, stream, chunk FROM terminal_line WHERE ${where.join(" AND ")}`;
    const tail = opts.tail && opts.tail > 0 ? opts.tail : undefined;

    if (!opts.q && tail !== undefined) {
      const rows = this.rows(`${select} ORDER BY seq DESC LIMIT ?`, ...params, tail);
      return rows.reverse().map((r) => toTerminalLine(r));
    }
    let lines = this.rows(`${select} ORDER BY seq`, ...params).map((r) => toTerminalLine(r));
    if (opts.q) {
      const needle = opts.q.toLowerCase();
      lines = lines.filter((l) => l.chunk.toLowerCase().includes(needle));
    }
    return tail !== undefined ? lines.slice(-tail) : lines;
  }

  /**
   * Drop transcript lines older than `cutoff`, returning what's left.
   *
   * `bytes` is SQLite's `length()`, which counts CHARACTERS where the old
   * `chunk.length` counted UTF-16 units — they differ only on astral-plane
   * codepoints, and this number exists to drive a retention sweep, not to
   * reconcile against anything.
   */
  async pruneTerminalLog(
    logId: string,
    cutoff: number,
  ): Promise<{ lines: number; bytes: number }> {
    return this.db.tx(() => {
      this.db.prepare("DELETE FROM terminal_line WHERE log_id = ? AND ts < ?").run(logId, cutoff);
      const row = this.db
        .prepare(
          "SELECT COUNT(*) AS lines, COALESCE(SUM(LENGTH(chunk)), 0) AS bytes" +
            " FROM terminal_line WHERE log_id = ?",
        )
        .get(logId)!;
      return { lines: Number(row.lines), bytes: Number(row.bytes) };
    });
  }

  async deleteTerminalLog(logId: string): Promise<void> {
    this.db.prepare("DELETE FROM terminal_line WHERE log_id = ?").run(logId);
  }

  /* --------------------------------------------------------------- PRs */

  /**
   * Tracked PULL REQUESTS, keyed `owner/repo#number`.
   *
   * Unlike worktrees — where git's `worktree list` is ground truth and the row
   * only carries what git can't say — this row IS the state. Nothing else in the
   * app remembers what a PR's CI, reviewers or threads looked like: `Chat.prs`
   * holds a pointer, and every other read went straight to `gh` and kept
   * nothing. So a row here outlives its PR deliberately, and a settled PR keeps
   * its final state rather than being deleted.
   *
   * A malformed row is DROPPED rather than throwing, matching the MCP port
   * leases: one bad row costs one PR from the roster until its next poll, where
   * a throw would cost the entire catalog.
   */
  async listPrRecords(): Promise<PrRecord[]> {
    return this.rows("SELECT body FROM pr ORDER BY seq").flatMap((r) => {
      const pr = decodeRow(PrRecordSchema, r.body);
      return pr ? [pr] : [];
    });
  }
  async getPrRecord(key: string): Promise<PrRecord | null> {
    const row = this.db.prepare("SELECT body FROM pr WHERE key = ?").get(key);
    return row ? decodeRow(PrRecordSchema, row.body) : null;
  }

  /**
   * Upsert by key: `create` fields apply ONLY when the row is new, `update`
   * always — the same split {@link upsertWorktreeRecord} uses, and here for the
   * same hazard. The discovery sweep sees every open PR in a project including
   * ones a chat opened; without the split it would restate an attributed row
   * with no `chatId` and orphan it from the chat that owns it.
   *
   * The read and the write are one synchronous transaction: the discovery sweep
   * and a `create_pr` land on this concurrently, and a hand-rolled
   * get-then-save pair loses whichever attribution loses the race.
   */
  async upsertPrRecord(
    key: string,
    create: Omit<PrRecord, "key">,
    update: Partial<Omit<PrRecord, "key">> = {},
  ): Promise<PrRecord> {
    return this.db.tx(() => {
      const row = this.db.prepare("SELECT body FROM pr WHERE key = ?").get(key);
      // Lenient, matching listPrRecords: a row this build can no longer read is
      // replaced by the poll that's writing right now, rather than throwing and
      // wedging that PR out of the roster for good.
      const prev = row ? decodeRow(PrRecordSchema, row.body) : null;
      const result = PrRecordSchema.parse({ ...(prev ?? create), ...update, key });
      this.db
        .prepare(
          "INSERT INTO pr (key, body) VALUES (?, ?)" +
            " ON CONFLICT(key) DO UPDATE SET body = excluded.body",
        )
        .run(key, JSON.stringify(result));
      return result;
    });
  }

  async deletePrRecord(key: string): Promise<void> {
    this.db.prepare("DELETE FROM pr WHERE key = ?").run(key);
  }

  /* ------------------------------------------------------------ issues */

  async listIssueClaims(projectId?: string): Promise<IssueClaim[]> {
    const rows = projectId
      ? this.rows("SELECT body FROM issue WHERE project_id = ? ORDER BY seq", projectId)
      : this.rows("SELECT body FROM issue ORDER BY seq");
    return rows.flatMap((r) => {
      const c = decodeRow(IssueClaimSchema, r.body);
      return c ? [c] : [];
    });
  }

  async getIssueClaim(key: string): Promise<IssueClaim | null> {
    const row = this.db.prepare("SELECT body FROM issue WHERE key = ?").get(key);
    return row ? decodeRow(IssueClaimSchema, row.body) : null;
  }

  /**
   * Take the issues that are not already on file, in ONE transaction, and say
   * which ones were actually taken. Two polls landing together — a forced
   * "poll now" during a scheduled pass — each get a disjoint set instead of
   * both spawning a chat for the same issue.
   */
  async claimIssues(claims: IssueClaim[]): Promise<IssueClaim[]> {
    return this.db.tx(() => {
      const taken: IssueClaim[] = [];
      const exists = this.db.prepare("SELECT 1 FROM issue WHERE key = ?");
      const insert = this.db.prepare("INSERT INTO issue (key, project_id, body) VALUES (?, ?, ?)");
      for (const claim of claims) {
        if (exists.get(claim.key)) continue;
        const parsed = IssueClaimSchema.parse(claim);
        insert.run(parsed.key, parsed.projectId, JSON.stringify(parsed));
        taken.push(parsed);
      }
      return taken;
    });
  }

  async updateIssueClaim(key: string, update: Partial<Omit<IssueClaim, "key">>): Promise<IssueClaim | null> {
    return this.db.tx(() => {
      const row = this.db.prepare("SELECT body FROM issue WHERE key = ?").get(key);
      const prev = row ? decodeRow(IssueClaimSchema, row.body) : null;
      if (!prev) return null;
      const result = IssueClaimSchema.parse({ ...prev, ...update, key });
      this.db.prepare("UPDATE issue SET body = ? WHERE key = ?").run(JSON.stringify(result), key);
      return result;
    });
  }

  async deleteIssueClaim(key: string): Promise<void> {
    this.db.prepare("DELETE FROM issue WHERE key = ?").run(key);
  }

  async getIssueWatch(projectId: string): Promise<IssueWatch | null> {
    const row = this.db.prepare("SELECT body FROM issue_watch WHERE project_id = ?").get(projectId);
    return row ? decodeRow(IssueWatchSchema, row.body) : null;
  }

  async saveIssueWatch(watch: IssueWatch): Promise<IssueWatch> {
    const parsed = IssueWatchSchema.parse(watch);
    this.db
      .prepare(
        "INSERT INTO issue_watch (project_id, body) VALUES (?, ?)" +
          " ON CONFLICT(project_id) DO UPDATE SET body = excluded.body",
      )
      .run(parsed.projectId, JSON.stringify(parsed));
    return parsed;
  }

  async deleteIssueWatch(projectId: string): Promise<void> {
    this.db.prepare("DELETE FROM issue_watch WHERE project_id = ?").run(projectId);
  }

  /* ---------------------------------------------------- schedule state */

  async listScheduleStates(projectId: string): Promise<ScheduleState[]> {
    return this.rows("SELECT body FROM schedule_state WHERE project_id = ?", projectId)
      .map((r) => decodeRow(ScheduleStateSchema, r.body))
      .filter((s): s is ScheduleState => s !== null);
  }

  async getScheduleState(projectId: string, scheduleId: string): Promise<ScheduleState | null> {
    const row = this.db
      .prepare("SELECT body FROM schedule_state WHERE project_id = ? AND schedule_id = ?")
      .get(projectId, scheduleId);
    return row ? decodeRow(ScheduleStateSchema, row.body) : null;
  }

  async saveScheduleState(state: ScheduleState): Promise<ScheduleState> {
    const parsed = ScheduleStateSchema.parse(state);
    this.db
      .prepare(
        "INSERT INTO schedule_state (project_id, schedule_id, body) VALUES (?, ?, ?)" +
          " ON CONFLICT(project_id, schedule_id) DO UPDATE SET body = excluded.body",
      )
      .run(parsed.projectId, parsed.scheduleId, JSON.stringify(parsed));
    return parsed;
  }

  async deleteScheduleState(projectId: string, scheduleId: string): Promise<void> {
    this.db
      .prepare("DELETE FROM schedule_state WHERE project_id = ? AND schedule_id = ?")
      .run(projectId, scheduleId);
  }

  /* ---------------------------------------------------- approval audit */

  /** Record how one plugin approval request ended. A second write for the same request is ignored. */
  async appendApprovalAudit(row: ApprovalAuditRow): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO approval_audit (request_id, plugin, chat_id, project_id, title, command, cwd, machine," +
          " decision, by, requested_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)" +
          " ON CONFLICT(request_id) DO NOTHING",
      )
      .run(
        row.requestId,
        row.pluginId,
        row.chatId,
        row.projectId ?? null,
        row.title,
        row.command ?? null,
        row.cwd ?? null,
        row.machine ?? null,
        row.decision,
        row.by ?? null,
        row.requestedAt,
        row.decidedAt,
      );
  }

  /** The audit trail, newest first. */
  async listApprovalAudit(q: { pluginId?: string; chatId?: string; limit?: number } = {}): Promise<ApprovalAuditRow[]> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (q.pluginId) {
      where.push("plugin = ?");
      params.push(q.pluginId);
    }
    if (q.chatId) {
      where.push("chat_id = ?");
      params.push(q.chatId);
    }
    params.push(Math.max(1, Math.min(q.limit ?? 200, 1000)));
    return this.rows(
      `SELECT * FROM approval_audit${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`,
      ...params,
    ).map((r) => ({
      requestId: r.request_id as string,
      pluginId: r.plugin as string,
      chatId: r.chat_id as string,
      ...(r.project_id != null ? { projectId: r.project_id as string } : {}),
      title: r.title as string,
      ...(r.command != null ? { command: r.command as string } : {}),
      ...(r.cwd != null ? { cwd: r.cwd as string } : {}),
      ...(r.machine != null ? { machine: r.machine as string } : {}),
      decision: r.decision as PluginApprovalDecision,
      ...(r.by != null ? { by: r.by as string } : {}),
      requestedAt: Number(r.requested_at),
      decidedAt: Number(r.decided_at),
    }));
  }

  /* ------------------------------------------------------- checkpoints */

  async getCheckpoints(chatId: string): Promise<Checkpoint[]> {
    return this.rows(
      "SELECT body FROM checkpoint WHERE chat_id = ? ORDER BY seq",
      chatId,
    ).map((r) => CheckpointSchema.parse(JSON.parse(r.body as string)));
  }
  async getCheckpoint(chatId: string, messageId: string): Promise<Checkpoint | null> {
    const row = this.db
      .prepare("SELECT body FROM checkpoint WHERE chat_id = ? AND message_id = ?")
      .get(chatId, messageId);
    return row ? CheckpointSchema.parse(JSON.parse(row.body as string)) : null;
  }
  /**
   * One row, one INSERT. This is the write that motivated the whole move: it
   * used to read all 2.4 MB of `checkpoints.json`, splice one entry in and write
   * every byte back — once per turn, against a map that only ever grew.
   */
  async saveCheckpoint(cp: Checkpoint): Promise<Checkpoint> {
    const validated = CheckpointSchema.parse(cp);
    this.db
      .prepare(
        "INSERT INTO checkpoint (chat_id, message_id, body) VALUES (?, ?, ?)" +
          " ON CONFLICT(chat_id, message_id) DO UPDATE SET body = excluded.body",
      )
      .run(validated.chatId, validated.messageId, JSON.stringify(validated));
    return validated;
  }
  /**
   * Drop ONE rollback point.
   *
   * Exists for the per-chat cap in CheckpointService: retiring a checkpoint
   * means deleting its git ref, and leaving the row behind would put a rollback
   * button in the UI whose ref resolves to nothing.
   */
  async deleteCheckpoint(chatId: string, messageId: string): Promise<void> {
    this.db
      .prepare("DELETE FROM checkpoint WHERE chat_id = ? AND message_id = ?")
      .run(chatId, messageId);
  }
  async deleteCheckpoints(chatId: string): Promise<void> {
    this.db.prepare("DELETE FROM checkpoint WHERE chat_id = ?").run(chatId);
  }

  /**
   * Every (chat, worktree) pair the checkpoint rows name, with a row count.
   *
   * Grouped rather than listed because the retention sweep only needs to ask
   * "does this directory still exist?" once per directory — on stable that is a
   * few hundred questions, against 24k rows. Rows with no `worktreePath` are
   * left out: they can never be rolled back, and nothing here could say which
   * repository their ref lives in.
   */
  async listCheckpointWorktrees(): Promise<
    Array<{ chatId: string; worktreePath: string; count: number }>
  > {
    return this.rows(
      "SELECT chat_id, json_extract(body, '$.worktreePath') AS path, COUNT(*) AS n" +
        " FROM checkpoint WHERE path IS NOT NULL GROUP BY chat_id, path",
    ).map((r) => ({
      chatId: String(r.chat_id),
      worktreePath: String(r.path),
      count: Number(r.n),
    }));
  }
  /** One chat's checkpoints taken in one worktree, oldest first. */
  async getCheckpointsIn(chatId: string, worktreePath: string): Promise<Checkpoint[]> {
    return this.rows(
      "SELECT body FROM checkpoint WHERE chat_id = ? AND json_extract(body, '$.worktreePath') = ?" +
        " ORDER BY seq",
      chatId,
      worktreePath,
    ).map((r) => CheckpointSchema.parse(JSON.parse(r.body as string)));
  }
  /** Drop one chat's checkpoints taken in one worktree. Returns the rows removed. */
  async deleteCheckpointsIn(chatId: string, worktreePath: string): Promise<number> {
    const res = this.db
      .prepare(
        "DELETE FROM checkpoint WHERE chat_id = ? AND json_extract(body, '$.worktreePath') = ?",
      )
      .run(chatId, worktreePath);
    return Number(res.changes);
  }

  /* ---------------------------------------------------------- settings */

  async getSettings(): Promise<AppSettings> {
    const raw = await readJson(this.settingsFile());
    if (raw === undefined) return { ...DEFAULT_SETTINGS };
    return AppSettingsSchema.parse(raw);
  }
  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const validated = AppSettingsSchema.parse(settings);
    await this.mutex.run("settings", () =>
      writeJsonAtomic(this.settingsFile(), validated),
    );
    return validated;
  }

  /**
   * Read-modify-write under the settings lock.
   *
   * `getSettings` + `saveSettings` holds the lock only for the write, so two
   * writers that each read first both write what they read plus their own
   * change — and the second erases the first. Harmless for a human saving a
   * form; not for "Always allow", where clicking down a column of cards fires
   * several in the same second and every one but the last was lost.
   * `fn` returning `null` means "nothing to change" and skips the write.
   */
  async updateSettings(fn: (current: AppSettings) => AppSettings | null): Promise<AppSettings> {
    return this.mutex.run("settings", async () => {
      const raw = await readJson(this.settingsFile());
      const current = raw === undefined ? { ...DEFAULT_SETTINGS } : AppSettingsSchema.parse(raw);
      const next = fn(current);
      if (!next) return current;
      const validated = AppSettingsSchema.parse(next);
      await writeJsonAtomic(this.settingsFile(), validated);
      return validated;
    });
  }

  /* ---------------------------------------------------------- reviewer */

  /**
   * The reviewer's machine account, token included. **Server-side only** — every
   * route that answers with this must redact it through `reviewerStatus()`.
   *
   * A malformed file reads as "not configured" rather than throwing. The
   * alternative is an unparseable credential taking the whole config view down,
   * and the recovery from "not configured" is the same setup panel you would
   * need anyway.
   */
  async getReviewer(): Promise<ReviewerCredential | null> {
    const raw = await readJson(this.reviewerFile());
    if (raw === undefined) return null;
    const parsed = ReviewerCredentialSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async saveReviewer(cred: ReviewerCredential): Promise<ReviewerCredential> {
    const validated = ReviewerCredentialSchema.parse(cred);
    await this.mutex.run("reviewer", () =>
      writeJsonAtomic(this.reviewerFile(), validated),
    );
    return validated;
  }

  /** Forget the account. Removing the file, not blanking it — a file holding an
   *  empty token is indistinguishable from a corrupt one on the next read. */
  async clearReviewer(): Promise<void> {
    await this.mutex.run("reviewer", async () => {
      await rm(this.reviewerFile(), { force: true });
    });
  }
}
