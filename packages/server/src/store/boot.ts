/**
 * What happens to a store before anything reads it: both folder trees made, rows
 * from older builds brought up to date once, an install that used the reserved
 * project id refused, and the database opened. The order of those is the point;
 * the comments in `init` say what each step must come before.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile as fsWriteFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { GLOBAL_PROJECT_ID, LEGACY_HARNESS, type Chat } from "@dispatch/shared";
import { logger } from "../log.js";
import { assertStateMigrated, type StateDb } from "./db.js";
import type { EntityFiles } from "./entity-files.js";
import { isEntityId, ReservedProjectIdError } from "./entity-id.js";
import { readJson, writeJsonAtomic, type KeyedMutex } from "./fsq.js";
import type { StorePaths } from "./paths.js";

/** What a boot needs of the chats. `listChats` is the Store's own. */
export interface BootChats {
  listChats(projectId: string): Promise<Chat[]>;
  /** Drop a cached record: its file was rewritten underneath the cache. */
  forgetChat(id: string): void;
}

export class StoreBoot {
  constructor(
    private readonly paths: StorePaths,
    private readonly files: EntityFiles,
    private readonly mutex: KeyedMutex,
    private readonly db: StateDb,
    private readonly facade: BootChats,
  ) {}

  private freshInstall = true;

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
            this.facade.forgetChat(entry.name);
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
      return await this.facade.listChats(GLOBAL_PROJECT_ID);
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
}
