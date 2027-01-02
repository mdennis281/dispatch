/**
 * Chat records (`chats/<id>/chat.json`) and the in-memory copy they are served
 * from. The rows of a chat are in transcripts.ts, its images in chat-assets.ts.
 *
 * Every write goes through a method here, under the lock `chat:<id>`, and updates
 * the cache after the file. A write that went round this class would leave the
 * cache answering with the old record until the server restarts.
 */
import type { Dirent } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { ChatSchema, type Chat } from "@dispatch/shared";
import type { EntityFiles } from "./entity-files.js";
import { assertEntityId, isEntityId } from "./entity-id.js";
import { isMissing, writeJsonAtomic, type KeyedMutex } from "./fsq.js";
import type { StorePaths } from "./paths.js";

/** The Store's own methods, so that one replaced there is used by the lists and by a delete too. */
export interface ChatFacade {
  getChat(id: string): Promise<Chat | null>;
  chatOrNull(id: string): Promise<Chat | null>;
  deleteCheckpoints(chatId: string): Promise<void>;
}

export type ChatPatch = Partial<Chat> | ((current: Chat) => Partial<Chat>);

export class ChatRecords {
  constructor(
    private readonly paths: StorePaths,
    private readonly files: EntityFiles,
    private readonly mutex: KeyedMutex,
    private readonly facade: ChatFacade,
  ) {}

  /** Drop a cached record, for the boot pass that rewrites `chat.json` itself. */
  forgetChat(id: string): void {
    this.chatCache.delete(id);
  }

  /**
   * Parsed `chat.json` by chat id. Write-through; see {@link readChatRecord} for
   * why an in-memory copy is authoritative here and what still isn't cached.
   */
  private readonly chatCache = new Map<string, Chat>();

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
    return this.listChatsBy((id) => this.facade.getChat(id), projectId);
  }
  /**
   * Every chat that can be read; one that can't is logged and left out, where `listChats`
   * rejects over it. For a pass that only ACTS on what it finds (resuming), never for one that
   * deletes what it doesn't.
   */
  listReadableChats(): Promise<Chat[]> {
    return this.listChatsBy((id) => this.facade.chatOrNull(id));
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
   * outside this lock can let either whole-file rewrite erase the other. Pass a
   * function when what to write depends on what is there.
   */
  async patchChat(id: string, patch: ChatPatch): Promise<Chat | null> {
    assertEntityId("chat", id); // before the lock — see deleteProject
    return this.mutex.run(`chat:${id}`, async () => {
      const current = await this.readChatRecord(id);
      if (!current) return null;
      const fields = typeof patch === "function" ? patch(current) : patch;
      const validated = ChatSchema.parse({ ...current, ...fields, id });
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
    await this.facade.deleteCheckpoints(id);
  }
}
