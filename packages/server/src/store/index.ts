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
 * worse. The traversal guard on their names is `safeAssetPath` in chat-assets.ts.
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
 * WHERE THE CODE IS. `Store` is the only thing the rest of the server talks to,
 * and it holds no storage code of its own: each domain is a module beside this
 * one (chat-records.ts, transcripts.ts, settings.ts, runners.ts, ...), given only
 * what it needs and never the `Store`. Where a module calls another PUBLIC method
 * it goes back through a `facade` of functions, because a test that replaces
 * `store.getChat` has to change what the methods built on it see. All modules
 * share ONE {@link KeyedMutex}: with one each, two of them could rewrite the same
 * file at once and lose a write.
 *
 * The database is opened LAZILY and must be {@link Store.close}d — on Windows an
 * open SQLite handle blocks `rm -r` of the directory containing it.
 */
import type { Readable } from "node:stream";
import type {
  Project, Chat, AgentConfig, ModeConfig, ChatMessage, RunnerInstance, RunnerLogLine, Checkpoint,
  WorktreeRecord, TerminalRecord, TerminalLineRecord, PrRecord, IssueClaim, IssueWatch, ScheduleState,
  McpPortLease, WebhookSubscription, WebhookDelivery, ChatWake,
} from "@dispatch/shared";
import type { ReviewerCredential } from "@dispatch/shared";
import { KeyedMutex } from "./fsq.js";
import { StateDb } from "./db.js";
import { readFault } from "./read-fault.js";
import type { AppSettings } from "./app-settings.js";
import { ApprovalAuditTable, type ApprovalAuditRow } from "./approvals.js";
import { StoreBoot } from "./boot.js";
import { ChatAssets } from "./chat-assets.js";
import { ChatRecords, type ChatPatch } from "./chat-records.js";
import { ChatWakeTable } from "./chat-wakes.js";
import { CheckpointTable } from "./checkpoints.js";
import { ConfigEntities } from "./config-entities.js";
import { EntityFiles } from "./entity-files.js";
import { IssueTable } from "./issues.js";
import { McpPortTable } from "./mcp-ports.js";
import { StorePaths } from "./paths.js";
import { PrTable } from "./prs.js";
import { ReviewerFile } from "./reviewer.js";
import { RunnerTable } from "./runners.js";
import { ScheduleTable } from "./schedules.js";
import { SettingsFile } from "./settings.js";
import { TerminalTable } from "./terminals.js";
import { Transcripts } from "./transcripts.js";
import { WebhookTable } from "./webhooks.js";
import { WorktreeTable } from "./worktrees.js";

export { InvalidEntityIdError, isEntityId, ReservedProjectError, ReservedProjectIdError } from "./entity-id.js";
export { AppSettingsSchema, type AppSettings } from "./app-settings.js";
export type { ApprovalAuditRow } from "./approvals.js";

export class Store {
  private readonly mutex = new KeyedMutex();
  private readonly db: StateDb;
  /*
   * One module per domain. Each public method below that belongs to one only
   * passes the call on, and hands back the module's own promise. Those methods
   * are `async`, so a bad id REJECTS and never throws into the caller's frame.
   */
  private readonly paths: StorePaths;
  private readonly files = new EntityFiles(this.mutex);
  private readonly boot: StoreBoot;
  private readonly entities: ConfigEntities;
  private readonly chats: ChatRecords;
  private readonly transcripts: Transcripts;
  private readonly assets: ChatAssets;
  private readonly settings: SettingsFile;
  private readonly reviewer: ReviewerFile;
  private readonly runners: RunnerTable;
  private readonly webhooks: WebhookTable;
  private readonly mcpPorts: McpPortTable;
  private readonly worktrees: WorktreeTable;
  private readonly terminals: TerminalTable;
  private readonly prs: PrTable;
  private readonly issues: IssueTable;
  private readonly schedules: ScheduleTable;
  private readonly wakes: ChatWakeTable;
  private readonly approvals: ApprovalAuditTable;
  private readonly checkpoints: CheckpointTable;

  /**
   * @param dataDir   STATE root (`state.db` + chats) — per-instance.
   * @param configDir CONFIG root (settings, projects, agents, modes) — shareable
   *                  between instances. Defaults to `dataDir` for a single-root
   *                  layout, which is what every existing caller and test uses.
   */
  constructor(dataDir: string, configDir?: string) {
    this.paths = new StorePaths(dataDir, configDir ?? dataDir);
    this.entities = new ConfigEntities(this.paths, this.files, this.mutex, {
      getProject: (id) => this.getProject(id),
      getAgent: (id) => this.getAgent(id),
      getMode: (id) => this.getMode(id),
    });
    this.chats = new ChatRecords(this.paths, this.files, this.mutex, {
      getChat: (id) => this.getChat(id),
      chatOrNull: (id) => this.chatOrNull(id),
      deleteCheckpoints: (id) => this.deleteCheckpoints(id),
    });
    this.transcripts = new Transcripts(this.paths, this.mutex);
    this.assets = new ChatAssets(this.paths, this.mutex);
    this.settings = new SettingsFile(this.paths, this.mutex);
    this.reviewer = new ReviewerFile(this.paths, this.mutex);
    this.db = new StateDb(dataDir, { optimizeOnClose: true });
    this.boot = new StoreBoot(this.paths, this.files, this.mutex, this.db, {
      listChats: (projectId) => this.listChats(projectId),
      forgetChat: (id) => this.chats.forgetChat(id),
    });
    this.runners = new RunnerTable(this.db);
    this.webhooks = new WebhookTable(this.db);
    this.mcpPorts = new McpPortTable(this.db, this.mutex, { listMcpPortLeases: () => this.listMcpPortLeases() });
    this.worktrees = new WorktreeTable(this.db);
    this.terminals = new TerminalTable(this.db);
    this.prs = new PrTable(this.db);
    this.issues = new IssueTable(this.db);
    this.schedules = new ScheduleTable(this.db);
    this.wakes = new ChatWakeTable(this.db);
    this.approvals = new ApprovalAuditTable(this.db);
    this.checkpoints = new CheckpointTable(this.db);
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

  /* ------------------------------------------------------------ paths */

  /** A project's agent-memory folder. Owned by the MemoryService, which creates it on demand. */
  projectMemoryDir(projectId: string): string {
    return this.paths.projectMemoryDir(projectId);
  }
  /** The `.dispatch/` of a project that keeps its config out of its repo. */
  projectConfigDir(projectId: string): string {
    return this.paths.projectConfigDir(projectId);
  }
  /** How often each of a project's memories is recalled. Never inside the repo. */
  projectMemoryStatsFile(projectId: string): string {
    return this.paths.projectMemoryStatsFile(projectId);
  }
  /** A chat's transcript file, for a reader that streams it instead of taking it whole. */
  chatTranscriptPath(chatId: string): string {
    return this.paths.chatTranscriptPath(chatId);
  }
  /** Absolute path to a chat's asset dir (images). */
  chatAssetsDir(chatId: string): string {
    return this.paths.chatAssetsDir(chatId);
  }
  /** A chat's artifacts folder: a SIBLING of `assets/`, never inside it. */
  chatArtifactsDir(chatId: string): string {
    return this.paths.chatArtifactsDir(chatId);
  }
  /** A chat's artifact asset bytes, one file per content hash, shared by its artifacts. */
  chatArtifactBlobsDir(chatId: string): string {
    return this.paths.chatArtifactBlobsDir(chatId);
  }
  /** `<configDir>/config.json` — for a watcher that must see the OTHER instance's writes. */
  settingsFilePath(): string {
    return this.paths.settingsFilePath();
  }
  /** Root for the operator's OWN global skills and instructions, which apply to every project here. */
  globalConfigDir(): string {
    return this.paths.globalConfigDir();
  }
  /** Stable auth identities and their provider credentials share the config root. */
  authFile(): string {
    return this.paths.authFile();
  }
  /** The PR reviewer's machine account and its token. Never inside a repo. */
  reviewerFile(): string {
    return this.paths.reviewerFile();
  }
  /** Refresh families are high-write and must never be shared by two processes. */
  authSessionsFile(): string {
    return this.paths.authSessionsFile();
  }
  /** Integration tokens, beside the sessions and per instance. */
  integrationTokensFile(): string {
    return this.paths.integrationTokensFile();
  }
  /** The global pause, if one is in force. Per instance: see services/pause.ts. */
  pauseFile(): string {
    return this.paths.pauseFile();
  }
  /** Live-process marker used to make offline owner recovery fail closed. */
  authRecoveryLockFile(): string {
    return this.paths.authRecoveryLockFile();
  }

  /** Create both roots' folders, bring old rows up to date and open the database. Idempotent; call once at boot. */
  init(): Promise<void> {
    return this.boot.init();
  }

  /** Snapshot taken before boot-time seeding; stable for this process lifetime. */
  isFreshInstall(): boolean {
    return this.boot.isFreshInstall();
  }

  /* ---------------------------------------------------------- projects */

  /** The global chat's working directory — a real directory that is NOT a git repo. */
  globalProjectDir(): string {
    return this.paths.globalProjectDir();
  }

  /** Every project, with the reserved pseudo-project appended. */
  listProjects(): Promise<Project[]> {
    return this.entities.listProjects();
  }
  getProject(id: string): Promise<Project | null> {
    return this.entities.getProject(id);
  }
  /** {@link getProject}, with a read fault logged and answered `null`. Which to call: read-fault.ts. */
  projectOrNull(id: string): Promise<Project | null> {
    return this.getProject(id).catch(readFault("project", { projectId: id }));
  }
  saveProject(project: Project): Promise<Project> {
    return this.entities.saveProject(project);
  }
  deleteProject(id: string): Promise<void> {
    return this.entities.deleteProject(id);
  }

  /* ------------------------------------------------------------ agents */

  listAgents(): Promise<AgentConfig[]> {
    return this.entities.listAgents();
  }
  getAgent(id: string): Promise<AgentConfig | null> {
    return this.entities.getAgent(id);
  }
  saveAgent(agent: AgentConfig): Promise<AgentConfig> {
    return this.entities.saveAgent(agent);
  }
  deleteAgent(id: string): Promise<void> {
    return this.entities.deleteAgent(id);
  }

  /* ------------------------------------------------------------- modes */

  listModes(): Promise<ModeConfig[]> {
    return this.entities.listModes();
  }
  getMode(id: string): Promise<ModeConfig | null> {
    return this.entities.getMode(id);
  }
  saveMode(mode: ModeConfig): Promise<ModeConfig> {
    return this.entities.saveMode(mode);
  }
  deleteMode(id: string): Promise<void> {
    return this.entities.deleteMode(id);
  }

  /* ------------------------------------------------------------- chats */

  /** Every chat, optionally one project's. `updatedAt` is when its transcript was last written to. */
  listChats(projectId?: string): Promise<Chat[]> {
    return this.chats.listChats(projectId);
  }
  /**
   * Every chat that can be read, where `listChats` rejects over one that can't. For a pass that
   * only ACTS on what it finds, never for one that deletes what it doesn't.
   */
  listReadableChats(): Promise<Chat[]> {
    return this.chats.listReadableChats();
  }

  getChat(id: string): Promise<Chat | null> {
    return this.chats.getChat(id);
  }

  /** {@link getChat}, with a read fault logged and answered `null`. Which to call: read-fault.ts. */
  chatOrNull(id: string): Promise<Chat | null> {
    return this.getChat(id).catch(readFault("chat", { chatId: id }));
  }
  saveChat(chat: Chat): Promise<Chat> {
    return this.chats.saveChat(chat);
  }

  /** Merge a partial record while holding the chat file's lock. Null when there is no such chat. */
  patchChat(id: string, patch: ChatPatch): Promise<Chat | null> {
    return this.chats.patchChat(id, patch);
  }
  /**
   * Merge keys into `chat.ext` while holding the chat file's lock: `null` deletes a key, anything
   * else replaces it.
   */
  patchChatExt(id: string, patch: Record<string, unknown>): Promise<Chat | null> {
    return this.chats.patchChatExt(id, patch);
  }

  deleteChat(id: string): Promise<void> {
    return this.chats.deleteChat(id);
  }

  /* -------------------------------------------------- chat messages (JSONL) */

  appendMessage(msg: ChatMessage): Promise<ChatMessage> {
    return this.transcripts.appendMessage(msg);
  }

  /**
   * Read a WINDOW of a chat's transcript, newest-biased. A `limit` with no cursor reads only the
   * end of the file.
   */
  readMessages(chatId: string, opts?: { limit?: number; afterId?: string; beforeId?: string }): Promise<ChatMessage[]> {
    return this.transcripts.readMessages(chatId, opts);
  }

  /** A transcript's raw lines, unparsed. For a sweep that can reject nearly every row on a substring test. */
  readMessageLines(chatId: string): Promise<string[]> {
    return this.transcripts.readMessageLines(chatId);
  }

  /** Walk a transcript's rows WITHOUT validating them. A row that doesn't parse is skipped. */
  scanMessages(chatId: string, visit: (row: Record<string, unknown>) => void): Promise<void> {
    return this.transcripts.scanMessages(chatId, visit);
  }

  /** Read specific rows by id (order follows the file, not the `ids` argument). */
  readMessagesByIds(chatId: string, ids: string[]): Promise<ChatMessage[]> {
    return this.transcripts.readMessagesByIds(chatId, ids);
  }

  /* ------------------------------------------------ chat assets (images) */

  /** Persist a chat asset (image) under assets/. Returns the relative path. */
  writeChatAsset(chatId: string, name: string, data: Buffer): Promise<string> {
    return this.assets.writeChatAsset(chatId, name, data);
  }

  /** Read a chat asset by basename. Null when absent or the name escapes. */
  readChatAsset(chatId: string, name: string): Promise<Buffer | null> {
    return this.assets.readChatAsset(chatId, name);
  }

  /** Copy a file on disk into the chat's assets. */
  copyChatAsset(chatId: string, name: string, srcPath: string): Promise<string> {
    return this.assets.copyChatAsset(chatId, name, srcPath);
  }

  /** Size of a chat asset without reading it. Null when absent or escaping. */
  statChatAsset(chatId: string, name: string): Promise<{ size: number } | null> {
    return this.assets.statChatAsset(chatId, name);
  }

  /** Stream a chat asset, optionally just `[start, end]`. Null when absent or the name escapes. */
  openChatAsset(chatId: string, name: string, range?: { start: number; end: number }): Readable | null {
    return this.assets.openChatAsset(chatId, name, range);
  }

  /** Files in a chat's assets dir, with sizes. `[]` when the chat has none. */
  listChatAssets(chatId: string): Promise<Array<{ name: string; size: number }>> {
    return this.assets.listChatAssets(chatId);
  }

  /** Delete assets and record each one as expired. Returns the names actually deleted. */
  expireChatAssets(chatId: string, names: string[], at?: number): Promise<string[]> {
    return this.assets.expireChatAssets(chatId, names, at);
  }

  /** When retention deleted this asset, or null if it never did. */
  chatAssetExpiredAt(chatId: string, name: string): Promise<number | null> {
    return this.assets.chatAssetExpiredAt(chatId, name);
  }

  /* ----------------------------------------------------------- runners */

  listRunners(): Promise<RunnerInstance[]> {
    return this.runners.listRunners();
  }
  getRunner(id: string): Promise<RunnerInstance | null> {
    return this.runners.getRunner(id);
  }
  saveRunner(runner: RunnerInstance): Promise<RunnerInstance> {
    return this.runners.saveRunner(runner);
  }
  appendRunnerLog(runnerId: string, line: RunnerLogLine, maxLines?: number): Promise<void> {
    return this.runners.appendRunnerLog(runnerId, line, maxLines);
  }
  listRunnerLogs(runnerId: string): Promise<RunnerLogLine[]> {
    return this.runners.listRunnerLogs(runnerId);
  }
  deleteRunner(id: string): Promise<void> {
    return this.runners.deleteRunner(id);
  }

  /* ------------------------------------------------- outbound webhooks */

  listWebhookSubscriptions(): Promise<WebhookSubscription[]> {
    return this.webhooks.listWebhookSubscriptions();
  }
  getWebhookSubscription(id: string): Promise<WebhookSubscription | null> {
    return this.webhooks.getWebhookSubscription(id);
  }
  saveWebhookSubscription(sub: WebhookSubscription): Promise<WebhookSubscription> {
    return this.webhooks.saveWebhookSubscription(sub);
  }
  /** Drops the subscription AND its delivery log in one transaction. */
  deleteWebhookSubscription(id: string): Promise<boolean> {
    return this.webhooks.deleteWebhookSubscription(id);
  }

  /** Insert or overwrite a delivery row by id. */
  saveWebhookDelivery(d: WebhookDelivery, maxSettledRows?: number): Promise<WebhookDelivery> {
    return this.webhooks.saveWebhookDelivery(d, maxSettledRows);
  }
  getWebhookDelivery(id: string): Promise<WebhookDelivery | null> {
    return this.webhooks.getWebhookDelivery(id);
  }
  /** Newest first — the Settings log reads top-down from "what just happened". */
  listWebhookDeliveries(subscriptionId: string, limit?: number): Promise<WebhookDelivery[]> {
    return this.webhooks.listWebhookDeliveries(subscriptionId, limit);
  }
  /** Every delivery still owed — what a boot picks back up. */
  listPendingWebhookDeliveries(): Promise<WebhookDelivery[]> {
    return this.webhooks.listPendingWebhookDeliveries();
  }
  /** Retire settled rows created before `cutoff`. */
  sweepWebhookDeliveries(cutoff: number): Promise<number> {
    return this.webhooks.sweepWebhookDeliveries(cutoff);
  }

  /* ---------------------------------------------------- MCP port leases */

  listMcpPortLeases(): Promise<McpPortLease[]> {
    return this.mcpPorts.listMcpPortLeases();
  }

  /** Replace the whole lease list under one lock. */
  updateMcpPortLeases<T>(
    fn: (leases: McpPortLease[]) => { leases: McpPortLease[]; result: T } | Promise<{ leases: McpPortLease[]; result: T }>,
  ): Promise<T> {
    return this.mcpPorts.updateMcpPortLeases(fn);
  }

  /* --------------------------------------------------------- worktrees */

  /** Worktree ATTRIBUTION records, keyed by canonical path. */
  listWorktreeRecords(): Promise<WorktreeRecord[]> {
    return this.worktrees.listWorktreeRecords();
  }
  getWorktreeRecord(path: string): Promise<WorktreeRecord | null> {
    return this.worktrees.getWorktreeRecord(path);
  }
  saveWorktreeRecord(rec: WorktreeRecord): Promise<WorktreeRecord> {
    return this.worktrees.saveWorktreeRecord(rec);
  }
  deleteWorktreeRecord(path: string): Promise<void> {
    return this.worktrees.deleteWorktreeRecord(path);
  }

  /** Reconcile one project's rows against what git currently reports. */
  syncWorktreeRecords(...args: Parameters<WorktreeTable["syncWorktreeRecords"]>): Promise<WorktreeRecord[]> {
    return this.worktrees.syncWorktreeRecords(...args);
  }

  /** Upsert by path: `create` fields apply ONLY when the row is new, `update` always. */
  upsertWorktreeRecord(...args: Parameters<WorktreeTable["upsertWorktreeRecord"]>): Promise<WorktreeRecord> {
    return this.worktrees.upsertWorktreeRecord(...args);
  }

  /* --------------------------------------------------------- terminals */

  /** The terminal roster. Output lines are separate: {@link readTerminalLines}. */
  listTerminalRecords(): Promise<TerminalRecord[]> {
    return this.terminals.listTerminalRecords();
  }
  saveTerminalRecord(rec: TerminalRecord): Promise<TerminalRecord> {
    return this.terminals.saveTerminalRecord(rec);
  }
  /** Drop a row AND its transcript. */
  deleteTerminalRecord(id: string): Promise<TerminalRecord | null> {
    return this.terminals.deleteTerminalRecord(id);
  }

  /** Append output lines to a terminal's transcript. */
  appendTerminalLines(logId: string, lines: TerminalLineRecord[]): Promise<void> {
    return this.terminals.appendTerminalLines(logId, lines);
  }

  /** Read a transcript back, filtered. */
  readTerminalLines(...args: Parameters<TerminalTable["readTerminalLines"]>): Promise<TerminalLineRecord[]> {
    return this.terminals.readTerminalLines(...args);
  }

  /** Drop transcript lines older than `cutoff`, returning what's left. */
  pruneTerminalLog(logId: string, cutoff: number): Promise<{ lines: number; bytes: number }> {
    return this.terminals.pruneTerminalLog(logId, cutoff);
  }

  deleteTerminalLog(logId: string): Promise<void> {
    return this.terminals.deleteTerminalLog(logId);
  }

  /* --------------------------------------------------------------- PRs */

  /** Tracked PULL REQUESTS, keyed `owner/repo#number`. */
  listPrRecords(): Promise<PrRecord[]> {
    return this.prs.listPrRecords();
  }
  getPrRecord(key: string): Promise<PrRecord | null> {
    return this.prs.getPrRecord(key);
  }

  /**
   * Upsert by key: `create` fields apply ONLY when the row is new, `update` always — the same split
   * {@link upsertWorktreeRecord} uses, and here for the same hazard.
   */
  upsertPrRecord(...args: Parameters<PrTable["upsertPrRecord"]>): Promise<PrRecord> {
    return this.prs.upsertPrRecord(...args);
  }

  deletePrRecord(key: string): Promise<void> {
    return this.prs.deletePrRecord(key);
  }

  /* ------------------------------------------------------------ issues */

  listIssueClaims(projectId?: string): Promise<IssueClaim[]> {
    return this.issues.listIssueClaims(projectId);
  }

  getIssueClaim(key: string): Promise<IssueClaim | null> {
    return this.issues.getIssueClaim(key);
  }

  /** Take the issues that are not already on file, in ONE transaction, and say which ones were actually taken. */
  claimIssues(claims: IssueClaim[]): Promise<IssueClaim[]> {
    return this.issues.claimIssues(claims);
  }

  updateIssueClaim(key: string, update: Partial<Omit<IssueClaim, "key">>): Promise<IssueClaim | null> {
    return this.issues.updateIssueClaim(key, update);
  }

  deleteIssueClaim(key: string): Promise<void> {
    return this.issues.deleteIssueClaim(key);
  }

  getIssueWatch(projectId: string): Promise<IssueWatch | null> {
    return this.issues.getIssueWatch(projectId);
  }

  saveIssueWatch(watch: IssueWatch): Promise<IssueWatch> {
    return this.issues.saveIssueWatch(watch);
  }

  deleteIssueWatch(projectId: string): Promise<void> {
    return this.issues.deleteIssueWatch(projectId);
  }

  /* ---------------------------------------------------- schedule state */

  listScheduleStates(projectId: string): Promise<ScheduleState[]> {
    return this.schedules.listScheduleStates(projectId);
  }

  getScheduleState(projectId: string, scheduleId: string): Promise<ScheduleState | null> {
    return this.schedules.getScheduleState(projectId, scheduleId);
  }

  saveScheduleState(state: ScheduleState): Promise<ScheduleState> {
    return this.schedules.saveScheduleState(state);
  }

  deleteScheduleState(projectId: string, scheduleId: string): Promise<void> {
    return this.schedules.deleteScheduleState(projectId, scheduleId);
  }

  /* -------------------------------------------------------- chat wakes */

  /** Messages waiting to wake a chat, soonest first: one chat's, or every chat's. */
  listChatWakes(chatId?: string): Promise<ChatWake[]> {
    return this.wakes.listChatWakes(chatId);
  }

  saveChatWake(wake: ChatWake): Promise<ChatWake> {
    return this.wakes.saveChatWake(wake);
  }

  /** False when there was no such row. */
  deleteChatWake(id: string): Promise<boolean> {
    return this.wakes.deleteChatWake(id);
  }

  deleteChatWakes(chatId: string): Promise<void> {
    return this.wakes.deleteChatWakes(chatId);
  }

  /* ---------------------------------------------------- approval audit */

  /** Record how one plugin approval request ended. */
  appendApprovalAudit(row: ApprovalAuditRow): Promise<void> {
    return this.approvals.appendApprovalAudit(row);
  }

  /** The audit trail, newest first. */
  listApprovalAudit(q?: { pluginId?: string; chatId?: string; limit?: number }): Promise<ApprovalAuditRow[]> {
    return this.approvals.listApprovalAudit(q);
  }

  /* ------------------------------------------------------- checkpoints */

  getCheckpoints(chatId: string): Promise<Checkpoint[]> {
    return this.checkpoints.getCheckpoints(chatId);
  }
  getCheckpoint(chatId: string, messageId: string): Promise<Checkpoint | null> {
    return this.checkpoints.getCheckpoint(chatId, messageId);
  }
  /** Add a rollback point, or replace the one this message already has. */
  saveCheckpoint(cp: Checkpoint): Promise<Checkpoint> {
    return this.checkpoints.saveCheckpoint(cp);
  }
  /** Drop ONE rollback point. */
  deleteCheckpoint(chatId: string, messageId: string): Promise<void> {
    return this.checkpoints.deleteCheckpoint(chatId, messageId);
  }
  deleteCheckpoints(chatId: string): Promise<void> {
    return this.checkpoints.deleteCheckpoints(chatId);
  }

  /** Every (chat, worktree) pair the checkpoint rows name, with a row count. */
  listCheckpointWorktrees(): Promise<Array<{ chatId: string; worktreePath: string; count: number }>> {
    return this.checkpoints.listCheckpointWorktrees();
  }
  /** One chat's checkpoints taken in one worktree, oldest first. */
  getCheckpointsIn(chatId: string, worktreePath: string): Promise<Checkpoint[]> {
    return this.checkpoints.getCheckpointsIn(chatId, worktreePath);
  }
  /** Drop one chat's checkpoints taken in one worktree. */
  deleteCheckpointsIn(chatId: string, worktreePath: string): Promise<number> {
    return this.checkpoints.deleteCheckpointsIn(chatId, worktreePath);
  }

  /* ---------------------------------------------------------- settings */

  getSettings(): Promise<AppSettings> {
    return this.settings.getSettings();
  }
  /** {@link getSettings}, with a read fault logged and answered `null`. Which to call: read-fault.ts. */
  settingsOrNull(): Promise<AppSettings | null> {
    return this.getSettings().catch(readFault("settings"));
  }
  saveSettings(settings: AppSettings): Promise<AppSettings> {
    return this.settings.saveSettings(settings);
  }

  /** Read-modify-write under the settings lock. `fn` returning `null` writes nothing. */
  updateSettings(fn: (current: AppSettings) => AppSettings | null): Promise<AppSettings> {
    return this.settings.updateSettings(fn);
  }

  /* ---------------------------------------------------------- reviewer */

  /**
   * The reviewer's machine account, token included. **Server-side only**: a route
   * that answers with it must redact it through `reviewerStatus()`.
   */
  getReviewer(): Promise<ReviewerCredential | null> {
    return this.reviewer.getReviewer();
  }

  saveReviewer(cred: ReviewerCredential): Promise<ReviewerCredential> {
    return this.reviewer.saveReviewer(cred);
  }

  /** Forget the account. */
  clearReviewer(): Promise<void> {
    return this.reviewer.clearReviewer();
  }
}
