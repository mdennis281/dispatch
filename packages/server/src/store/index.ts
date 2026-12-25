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
import {
  type Project, ChatSchema, type Chat, type AgentConfig, type ModeConfig, ChatMessageSchema, type ChatMessage,
  type RunnerInstance, type RunnerLogLine, type Checkpoint, type WorktreeRecord, type TerminalRecord,
  type TerminalLineRecord, type PrRecord, type IssueClaim, type IssueWatch, type ScheduleState,
  type McpPortLease, type WebhookSubscription, type WebhookDelivery, GLOBAL_PROJECT_ID, LEGACY_HARNESS,
} from "@dispatch/shared";
import type { ReviewerCredential } from "@dispatch/shared";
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
import { assertEntityId, isEntityId, ReservedProjectIdError } from "./entity-id.js";
import { readFault } from "./read-fault.js";
import { logger } from "../log.js";
import type { AppSettings } from "./app-settings.js";
import { ApprovalAuditTable, type ApprovalAuditRow } from "./approvals.js";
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
import { WebhookTable } from "./webhooks.js";
import { WorktreeTable } from "./worktrees.js";

export { InvalidEntityIdError, isEntityId, ReservedProjectError, ReservedProjectIdError } from "./entity-id.js";
export { AppSettingsSchema, type AppSettings } from "./app-settings.js";
export type { ApprovalAuditRow } from "./approvals.js";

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

export class Store {
  private readonly mutex = new KeyedMutex();
  /**
   * Parsed `chat.json` by chat id. Write-through; see {@link readChatRecord} for
   * why an in-memory copy is authoritative here and what still isn't cached.
   */
  private readonly chatCache = new Map<string, Chat>();
  private readonly db: StateDb;
  private freshInstall = true;
  /*
   * One module per domain. Each public method below that belongs to one only
   * passes the call on, and hands back the module's own promise. Those methods
   * are `async`, so a bad id REJECTS and never throws into the caller's frame.
   */
  private readonly paths: StorePaths;
  private readonly files = new EntityFiles(this.mutex);
  private readonly entities: ConfigEntities;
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
    this.settings = new SettingsFile(this.paths, this.mutex);
    this.reviewer = new ReviewerFile(this.paths, this.mutex);
    this.db = new StateDb(dataDir, { optimizeOnClose: true });
    this.runners = new RunnerTable(this.db);
    this.webhooks = new WebhookTable(this.db);
    this.mcpPorts = new McpPortTable(this.db, this.mutex, { listMcpPortLeases: () => this.listMcpPortLeases() });
    this.worktrees = new WorktreeTable(this.db);
    this.terminals = new TerminalTable(this.db);
    this.prs = new PrTable(this.db);
    this.issues = new IssueTable(this.db);
    this.schedules = new ScheduleTable(this.db);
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
    assertStateMigrated(this.paths.dataDir);
    // Capture this before seedDefaultsIfEmpty creates the standard project and
    // modes. Auth uses it to show first-run setup only to genuinely new data,
    // never as a surprise blocker after upgrading an existing installation.
    const existing = async (dir: string): Promise<boolean> => {
      try { return (await readdir(dir)).length > 0; } catch { return false; }
    };
    // Any legacy file at either exact root proves this is an upgrade. Looking
    // only in today's entity directories misclassified old roots containing
    // just runners.json/checkpoints.json and showed them a first-run overlay.
    const dataHadContent = await existing(this.paths.dataDir);
    const sameRoot = resolve(this.paths.dataDir) === resolve(this.paths.configDir);
    const configHadContent = sameRoot ? dataHadContent : await existing(this.paths.configDir);
    this.freshInstall = !dataHadContent && !configHadContent;
    await mkdir(this.paths.dataDir, { recursive: true });
    await mkdir(this.paths.configDir, { recursive: true });
    await Promise.all([
      mkdir(this.paths.projectsDir(), { recursive: true }),
      mkdir(this.paths.agentsDir(), { recursive: true }),
      mkdir(this.paths.modesDir(), { recursive: true }),
      mkdir(this.paths.chatsDir(), { recursive: true }),
      mkdir(this.paths.globalProjectDir(), { recursive: true }),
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
    const chatsMarker = join(this.paths.dataDir, ".legacy-harness-chats");
    const settingsMarker = join(this.paths.configDir, ".legacy-harness-settings");
    const note = `Rows written before provider selection were given "${LEGACY_HARNESS}" once. Do not delete.\n`;

    if (!existsSync(chatsMarker)) {
      let failed = 0;
      if (!this.freshInstall) {
        const entries = await readdir(this.paths.chatsDir(), { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isDirectory() || !isEntityId(entry.name)) continue;
          const file = join(this.paths.chatsDir(), entry.name, "chat.json");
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
        const raw = (await readJson(this.paths.settingsFile())) as Record<string, unknown> | undefined;
        const harness = raw?.harness as Record<string, unknown> | undefined;
        if (raw && !harness?.defaultHarness) {
          await this.mutex.run("settings", () =>
            writeJsonAtomic(this.paths.settingsFile(), {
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
    const legacy = this.files.entityFile(this.paths.projectsDir(), GLOBAL_PROJECT_ID);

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
    const dir = this.paths.projectConfigDir(GLOBAL_PROJECT_ID);
    if (existsSync(dir)) found.push(`  directory         ${dir}`);
    for (const c of chats.slice(0, SHOWN)) {
      found.push(`  chat              ${this.paths.chatFile(c.id)}`);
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
    return join(this.paths.globalProjectDir(), ".reserved");
  }

  private async markGlobalIdReserved(): Promise<void> {
    await mkdir(this.paths.globalProjectDir(), { recursive: true });
    await fsWriteFile(
      this.globalReservationMarker(),
      "The global chat owns the reserved project id. Do not delete: without this, " +
        "chats under that id are taken for a pre-reservation project's and refused.\n",
      "utf8",
    );
  }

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
    return this.listChatsBy((id) => this.getChat(id), projectId);
  }
  /**
   * Every chat that can be read; one that can't is logged and left out, where `listChats`
   * rejects over it. For a pass that only ACTS on what it finds (resuming), never for one that
   * deletes what it doesn't.
   */
  listReadableChats(): Promise<Chat[]> {
    return this.listChatsBy((id) => this.chatOrNull(id));
  }
  private async listChatsBy(
    read: (id: string) => Promise<Chat | null>,
    projectId?: string,
  ): Promise<Chat[]> {
    // `readdir` is the only unconditional disk hit (~0.4ms for 353 entries), and
    // it is what keeps the cache fresh in the direction that matters: a chat
    // dir added or removed underneath us is seen on the very next call.
    let entries: Dirent[];
    try {
      entries = await readdir(this.paths.chatsDir(), { withFileTypes: true });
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
    const all = await Promise.all(ids.map(read));
    const chats = all.filter((c): c is Chat => c !== null);
    return projectId ? chats.filter((c) => c.projectId === projectId) : chats;
  }

  async getChat(id: string): Promise<Chat | null> {
    const chat = await this.readChatRecord(id);
    return chat && { ...chat, updatedAt: await this.lastActivityAt(chat) };
  }

  /** {@link getChat}, with a read fault logged and answered `null`. Which to call: read-fault.ts. */
  chatOrNull(id: string): Promise<Chat | null> {
    return this.getChat(id).catch(readFault("chat", { chatId: id }));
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
    const chat = await this.files.readEntity(this.paths.chatFile(id), ChatSchema);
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
      const { mtimeMs } = await stat(this.paths.messagesFile(chat.id));
      return Math.max(chat.updatedAt ?? 0, Math.round(mtimeMs));
    } catch {
      return chat.updatedAt ?? chat.createdAt; // no transcript yet
    }
  }
  async saveChat(chat: Chat): Promise<Chat> {
    const validated = ChatSchema.parse(chat);
    await mkdir(this.paths.chatDir(chat.id), { recursive: true });
    await this.mutex.run(`chat:${chat.id}`, () =>
      writeJsonAtomic(this.paths.chatFile(chat.id), validated),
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
      await writeJsonAtomic(this.paths.chatFile(id), validated);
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
      await writeJsonAtomic(this.paths.chatFile(id), validated);
      this.cacheChat(validated);
      return validated;
    });
  }

  async deleteChat(id: string): Promise<void> {
    const dir = this.paths.chatDir(id); // validates before the lock — see deleteProject
    await this.mutex.run(`chat:${id}`, () =>
      rm(dir, { recursive: true, force: true }),
    );
    this.chatCache.delete(id);
    await this.deleteCheckpoints(id);
  }

  /* -------------------------------------------------- chat messages (JSONL) */

  async appendMessage(msg: ChatMessage): Promise<ChatMessage> {
    const validated = ChatMessageSchema.parse(msg);
    await mkdir(this.paths.chatDir(validated.chatId), { recursive: true });
    await this.mutex.run(`messages:${validated.chatId}`, () =>
      appendJsonl(this.paths.messagesFile(validated.chatId), validated),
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
        await readJsonlTail(this.paths.messagesFile(chatId), opts.limit),
      );
    }
    let lines = await readJsonlLines(this.paths.messagesFile(chatId));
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
    return readJsonlLines(this.paths.messagesFile(chatId));
  }

  async scanMessages(
    chatId: string,
    visit: (row: Record<string, unknown>) => void,
  ): Promise<void> {
    for (const line of await readJsonlLines(this.paths.messagesFile(chatId))) {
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
    const lines = await readJsonlLines(this.paths.messagesFile(chatId));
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
    const dir = this.paths.chatAssetsDir(chatId);
    const abs = resolve(dir, base);
    const rel = relative(dir, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return abs;
  }

  /** Persist a chat asset (image) under assets/. Returns the relative path. */
  async writeChatAsset(chatId: string, name: string, data: Buffer): Promise<string> {
    const abs = this.safeAssetPath(chatId, name);
    if (!abs) throw new Error(`invalid asset name: ${name}`);
    await mkdir(this.paths.chatAssetsDir(chatId), { recursive: true });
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
    await mkdir(this.paths.chatAssetsDir(chatId), { recursive: true });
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
    return join(this.paths.chatDir(chatId), "assets-expired.json");
  }

  /** Files in a chat's assets dir, with sizes. `[]` when the chat has none. */
  async listChatAssets(chatId: string): Promise<Array<{ name: string; size: number }>> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.paths.chatAssetsDir(chatId), { withFileTypes: true });
    } catch {
      return [];
    }
    const out: Array<{ name: string; size: number }> = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const s = await stat(join(this.paths.chatAssetsDir(chatId), e.name)).catch(() => null);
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
      if (!existsSync(this.paths.chatDir(chatId))) return [];
      // Before anything is deleted: read as empty after a fault, this record was rewritten
      // without its earlier entries, and those images went from "expired" to "not found".
      const record = await this.readExpiredAssets(chatId);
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
      for (const name of deleted) record[name] ??= at;
      await writeJsonAtomic(this.expiredAssetsFile(chatId), record);
      return deleted;
    });
  }

  /** When retention deleted this asset, or null if it never did. */
  async chatAssetExpiredAt(chatId: string, name: string): Promise<number | null> {
    const base = basename(String(name));
    const at = (await this.readExpiredAssets(chatId).catch(logger("store").fallback({} as Record<string, number>, "expired asset list read failed", { chatId })))[base];
    return typeof at === "number" ? at : null;
  }

  private async readExpiredAssets(chatId: string): Promise<Record<string, number>> {
    const raw = await readJson(this.expiredAssetsFile(chatId));
    return (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, number>;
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
