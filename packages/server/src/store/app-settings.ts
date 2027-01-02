/**
 * What `config.json` may hold. Reading and writing it is in settings.ts; this is
 * only the shape, and the settings a new install starts from.
 *
 * Every field is optional or has a default, so a file written by an older build
 * still reads. A field with an owner route of its own is preserved by hand in the
 * full-replace `PUT /api/settings`; its comment below says so.
 */
import * as z from "zod";
import {
  AgentContextSettingsSchema, AppReviewAgentDefaultsSchema, AttentionFilterSchema, HarnessSettingsSchema,
  McpEnabledMapSchema, PluginCatalogSettingsSchema, PluginSettingsEntrySchema, ProjectConfigLocationSchema,
  RetentionSettingsSchema, SendModeSchema, ShellTranscriptFilterSchema, SidebarLayoutSchema, SubscriptionListSchema,
  TerminalLocationsSchema, UpdateChannelSchema,
} from "@dispatch/shared";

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
   * Ids of projects whose chats never count against `maxActiveSessions` and are
   * never queued behind it.
   *
   * The cap bounds load on this machine, and some projects put almost none on
   * it: a chat-only project has no builds or test runs, yet it waited behind
   * the ones that do. An app setting rather than a field of `project.yaml`
   * because how much load a machine can take is not the repo's to decide.
   */
  uncappedProjects: z.array(z.string()).optional(),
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
  /** How the sidebar is arranged, for every project without a `sidebar:` of its own. Unset is the built-in layout. */
  sidebar: SidebarLayoutSchema.optional(),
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

export const DEFAULT_SETTINGS: AppSettings = { theme: "dark" };
