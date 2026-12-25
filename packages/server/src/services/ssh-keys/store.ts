/**
 * The SSH key store: app-level private keys plus who may use them.
 *
 * WHERE. `<config>/ssh-keys.json` + `<config>/ssh-keys.key`, beside the secret
 * store, so the stable and dev instances share one set of keys and one set of
 * project grants (they share `config/`, never `data/`). Chat grants live in
 * the same file: chat ids are random and per-instance, so the other instance
 * simply never matches them, and one file keeps "what can this chat use"
 * a single read.
 *
 * AT REST. Each private key is sealed (AES-256-GCM, DPAPI-wrapped data key —
 * see `data-key.ts`) with its id as the AAD; the summary fields beside it are
 * public by nature (a public key and its fingerprint). In memory the keys are
 * held as `KeyObject`s, because the agent must sign synchronously inside a
 * socket handler.
 *
 * NOT A SECRET. Keys deliberately do not go through `SecretsService`: anything
 * in that store can be spliced into an MCP server's env with `${secret:NAME}`,
 * which is a way for an agent to read a value back. A key here has no path out
 * of this process except a signature.
 *
 * TWO PROCESSES. Same discipline as the secret store: every mutation re-reads
 * the current file under the mutex, every read re-checks the mtime, and a
 * `watchFile` poll notices the other instance's saves.
 *
 * PLUGIN GRANTS GET THEIR OWN FILE, `<config>/ssh-key-plugin-grants.json`. The
 * two instances are routinely different versions, and an older one parses
 * `ssh-keys.json` with a schema that knows only chat and project grants: a
 * plugin grant in there either fails that parse (and the older instance loses
 * every key) or is stripped and written back without it on its next save — a
 * "last used" flush is enough. A file it has never heard of it leaves alone.
 * The cost is that an older instance deleting a key leaves its plugin grants
 * behind; they name a key that no longer exists, so they are filtered out of
 * every read here and grant nothing.
 */
import { randomBytes } from "node:crypto";
import { unwatchFile, watchFile } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import {
  HttpError,
  type SshGrantScope,
  type SshKeyCreate,
  type SshKeyGrant,
  SshKeyGrantSchema,
  type SshKeyPluginGrant,
  SshKeyPluginGrantSchema,
  type SshKeysListing,
  type SshKeySummary,
  SshKeySummarySchema,
} from "@dispatch/shared";
import { KeyedMutex, readJson, statIfExists, writeJsonAtomic } from "../../store/fsq.js";
import { DataKeyFile, defaultKeyProtector, type KeyProtector, seal, unseal } from "../data-key.js";
import type { AgentIdentity } from "./agent.js";
import {
  exportPrivate,
  fingerprint,
  generateEd25519,
  loadPrivate,
  parsePrivateKey,
  publicKeyLine,
  type SshPrivateKey,
} from "./openssh.js";
import { logger } from "../../log.js";

const log = logger("ssh-keys");

const KeyEntrySchema = SshKeySummarySchema.extend({ iv: z.string(), tag: z.string(), data: z.string() });
const PluginGrantsFileSchema = z.object({ version: z.literal(1), grants: z.array(SshKeyPluginGrantSchema) });
type KeyEntry = z.infer<typeof KeyEntrySchema>;
const FileSchema = z.object({
  version: z.literal(1),
  keys: z.array(KeyEntrySchema),
  grants: z.array(SshKeyGrantSchema),
});
type StoreFile = z.infer<typeof FileSchema>;
type PluginGrantsFile = z.infer<typeof PluginGrantsFileSchema>;

/** "Last used" is a hint for Settings, not an audit log — at most one write a minute per key. */
const USE_FLUSH_MS = 60_000;

export interface SshKeyStoreOptions {
  configDir: string;
  protector?: KeyProtector;
}

export interface GrantInput {
  keyId: string;
  scope: SshGrantScope;
  projectId: string;
  chatId?: string;
  via: SshKeyGrant["via"];
  reason?: string;
}

/** `create(…, { uniqueName: true })` found the name in use. */
export class SshKeyNameTaken extends Error {
  constructor(
    readonly existingName: string,
    readonly existingFingerprint: string,
  ) {
    super(`A key named "${existingName}" already exists.`);
  }
}

/** Thrown for a request the caller got wrong (→ 400/404), as opposed to an I/O failure. */
export class SshKeyError extends HttpError {
  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(status, message);
  }
}

const aad = (id: string) => `ssh-key|${id}`;
const newId = () => randomBytes(9).toString("base64url");

export class SshKeyStore {
  private readonly file: string;
  private readonly pluginFile: string;
  private readonly keys: DataKeyFile;
  private readonly mutex = new KeyedMutex();
  private state: StoreFile = { version: 1, keys: [], grants: [] };
  private pluginGrants: SshKeyPluginGrant[] = [];
  private loaded: Map<string, SshPrivateKey> = new Map();
  private mtimeMs = -1;
  private pluginMtimeMs = -1;
  /** Why the plugin grants could not be read last time. While set, they are not written either. */
  private pluginFault: unknown;
  /** The plugin grants were read and make no sense. They grant nothing, until somebody mends the file. */
  private pluginDamaged = false;
  private synced = false;
  private watching = false;
  private listeners = new Set<() => void>();
  /** keyId → last use not yet written. */
  private pendingUse = new Map<string, number>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(opts: SshKeyStoreOptions) {
    this.file = join(opts.configDir, "ssh-keys.json");
    this.pluginFile = join(opts.configDir, "ssh-key-plugin-grants.json");
    this.keys = new DataKeyFile(join(opts.configDir, "ssh-keys.key"), opts.protector ?? defaultKeyProtector(), "SSH key store");
  }

  async start(opts: { watch?: boolean } = {}): Promise<void> {
    await this.locked(() => this.sync()).catch((err) => {
      log.warn("SSH keys could not be loaded", { err });
    });
    if (opts.watch) {
      for (const f of [this.file, this.pluginFile]) {
        watchFile(f, { interval: 2_000, persistent: false }, () => {
          void this.locked(() => this.sync(true)).catch(log.swallow("SSH keys reload failed"));
        });
      }
      this.watching = true;
    }
  }

  async stop(): Promise<void> {
    if (this.watching) {
      unwatchFile(this.file);
      unwatchFile(this.pluginFile);
    }
    this.watching = false;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    await this.flushUse().catch(log.swallow("last-used times not saved at shutdown"));
  }

  /** Any change, from this instance or the other one. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async list(): Promise<SshKeysListing> {
    await this.locked(() => this.sync(true));
    return this.snapshot();
  }

  /** The cached view, without touching disk — for tool calls that just ran `list()` or a mutation. */
  snapshot(): SshKeysListing {
    return {
      keys: this.state.keys.map(summaryOf).sort((a, b) => a.name.localeCompare(b.name)),
      grants: [...this.state.grants],
      pluginGrants: this.livePluginGrants(),
    };
  }

  /**
   * `uniqueName` refuses a name already in use (case-insensitive), checked
   * under the same lock as the write. `ssh_key_create` needs that: its card
   * can sit unanswered indefinitely, so a name free when it went up may be
   * taken by Settings or another chat's card by the time it is approved, and
   * `findKey` resolving by name would then be ambiguous. Settings and import
   * don't pass it, so their behaviour is unchanged.
   */
  async create(input: SshKeyCreate, opts: { uniqueName?: boolean } = {}): Promise<SshKeySummary> {
    let key: SshPrivateKey;
    let comment: string | undefined;
    if (input.mode === "generate") {
      key = generateEd25519();
      comment = input.comment?.trim() || `dispatch:${input.name}`;
    } else {
      try {
        const parsed = parsePrivateKey(input.privateKey, input.passphrase || undefined);
        key = parsed.key;
        comment = parsed.comment;
      } catch (err) {
        throw new SshKeyError(err instanceof Error ? err.message : String(err));
      }
    }
    const fp = fingerprint(key.blob);
    return this.mutate(async (s) => {
      const dup = s.keys.find((k) => k.fingerprint === fp);
      if (dup) throw new SshKeyError(`That key is already stored as "${dup.name}".`, 409);
      const name = input.name.trim();
      const taken = opts.uniqueName ? s.keys.find((k) => k.name.toLowerCase() === name.toLowerCase()) : undefined;
      if (taken) throw new SshKeyNameTaken(taken.name, taken.fingerprint);
      const id = newId();
      const summary: SshKeySummary = {
        id,
        name,
        type: key.type,
        fingerprint: fp,
        publicKey: publicKeyLine(key, comment),
        ...(comment ? { comment } : {}),
        source: input.mode === "generate" ? "generated" : "imported",
        createdAt: Date.now(),
      };
      s.keys.push({ ...summary, ...seal(await this.keys.get(), aad(id), exportPrivate(key)) });
      this.loaded.set(id, key);
      return summary;
    });
  }

  async rename(id: string, name: string): Promise<SshKeySummary> {
    return this.mutate(async (s) => {
      const k = s.keys.find((e) => e.id === id);
      if (!k) throw new SshKeyError("No such key.", 404);
      k.name = name.trim();
      return summaryOf(k);
    });
  }

  /** Deleting a key takes every grant of it with it. */
  async delete(id: string): Promise<boolean> {
    const removed = await this.mutate(async (s, p) => {
      const before = s.keys.length;
      s.keys = s.keys.filter((k) => k.id !== id);
      s.grants = s.grants.filter((g) => g.keyId !== id);
      p.grants = p.grants.filter((g) => g.keyId !== id);
      return s.keys.length !== before;
    });
    // Only once it is written: a delete that was refused must leave the key usable.
    this.loaded.delete(id);
    return removed;
  }

  /** Idempotent: an identical grant that already exists is returned as is. */
  async grant(input: GrantInput): Promise<SshKeyGrant> {
    if ((input.scope === "chat") !== Boolean(input.chatId)) {
      throw new SshKeyError("A chat grant needs a chatId, and only a chat grant has one.");
    }
    return this.mutate(async (s) => {
      if (!s.keys.some((k) => k.id === input.keyId)) throw new SshKeyError("No such key.", 404);
      const same = s.grants.find(
        (g) => g.keyId === input.keyId && g.scope === input.scope && g.projectId === input.projectId && g.chatId === input.chatId,
      );
      if (same) return same;
      const grant: SshKeyGrant = {
        id: newId(),
        keyId: input.keyId,
        scope: input.scope,
        projectId: input.projectId,
        ...(input.chatId ? { chatId: input.chatId } : {}),
        grantedAt: Date.now(),
        via: input.via,
        ...(input.reason ? { reason: input.reason } : {}),
      };
      s.grants.push(grant);
      return grant;
    });
  }

  /** Hand a key to a plugin. Idempotent, like {@link grant}. */
  async grantPlugin(keyId: string, pluginId: string): Promise<SshKeyPluginGrant> {
    if (!SshKeyPluginGrantSchema.shape.pluginId.safeParse(pluginId).success) throw new SshKeyError("Not a plugin id.");
    return this.mutate(async (s, p) => {
      if (!s.keys.some((k) => k.id === keyId)) throw new SshKeyError("No such key.", 404);
      const same = p.grants.find((g) => g.keyId === keyId && g.pluginId === pluginId);
      if (same) return same;
      const grant: SshKeyPluginGrant = { id: newId(), keyId, pluginId, grantedAt: Date.now(), via: "settings" };
      p.grants.push(grant);
      return grant;
    });
  }

  /** Any grant — chat, project or plugin — by its id. */
  async revoke(grantId: string): Promise<boolean> {
    return this.mutate(async (s, p) => {
      const before = s.grants.length + p.grants.length;
      s.grants = s.grants.filter((g) => g.id !== grantId);
      p.grants = p.grants.filter((g) => g.id !== grantId);
      return s.grants.length + p.grants.length !== before;
    });
  }

  /**
   * Take back every key a plugin was granted: it was uninstalled, or another is about to be
   * installed under its id. Answers the names of the keys it had.
   *
   * Looks at the plugin grants by themselves first. With none to take back, a key store that
   * cannot be opened is no reason to fail, and failing here refuses a plugin install.
   */
  async revokePlugin(pluginId: string): Promise<string[]> {
    const granted = await this.locked(async () => {
      const changed = await this.syncPluginGrants();
      if (changed && this.synced) this.emit();
      // Not read is not "none": the grant is still on disk, and works again once it can be read.
      if (this.pluginFault) throw this.unreadableGrants();
      if (this.pluginDamaged) throw new Error(`${this.pluginFile} is not a valid list of plugin key grants. Fix or delete it.`);
      return this.pluginGrants.some((g) => g.pluginId === pluginId);
    });
    if (!granted) return [];
    return this.mutate(async (s, p) => {
      const ids = new Set(p.grants.filter((g) => g.pluginId === pluginId).map((g) => g.keyId));
      p.grants = p.grants.filter((g) => g.pluginId !== pluginId);
      return s.keys.filter((k) => ids.has(k.id)).map((k) => k.name);
    }).catch((err: unknown) => {
      // A JSON error quotes the file, and these files hold keys. Both callers show the message
      // to the owner and log it, so the original goes no further, not even as the cause.
      throw err instanceof SyntaxError ? new Error("an SSH key file is not valid JSON") : err;
    });
  }

  /** A deleted chat's grants go with it. */
  async revokeChat(chatId: string): Promise<void> {
    if (!this.state.grants.some((g) => g.chatId === chatId)) return;
    await this.mutate(async (s) => {
      s.grants = s.grants.filter((g) => g.chatId !== chatId);
    });
  }

  /** Every grant that lets this chat use `keyId` (a project grant and a chat grant may both exist). */
  grantsFor(keyId: string, projectId: string, chatId: string): SshKeyGrant[] {
    return this.state.grants.filter(
      (g) => g.keyId === keyId && g.projectId === projectId && (g.scope === "project" || g.chatId === chatId),
    );
  }

  /**
   * What the chat's agent may serve right now. SYNC — called on every agent
   * message — so it reads the cache the watcher keeps current; a revoke from
   * the other instance lands within its 2 s poll.
   */
  identitiesFor(projectId: string, chatId: string): AgentIdentity[] {
    return this.identities((id) => this.grantsFor(id, projectId, chatId).length > 0);
  }

  /**
   * What a project's sub-apps may use: its PROJECT grants, never a chat's. A
   * chat grant was approved for one conversation; the dev server or CI script
   * that conversation launched belongs to the project and outlives it.
   */
  identitiesForProject(projectId: string): AgentIdentity[] {
    return this.identities((id) =>
      this.state.grants.some((g) => g.keyId === id && g.scope === "project" && g.projectId === projectId),
    );
  }

  /** What a plugin's `ctx.ssh` agent may use — optionally just one key of them. */
  identitiesForPlugin(pluginId: string, keyId?: string): AgentIdentity[] {
    return this.identities(
      (id) => (keyId === undefined || id === keyId) && this.pluginGrants.some((g) => g.keyId === id && g.pluginId === pluginId),
    );
  }

  /** The keys granted to a plugin, from the cache. */
  keysForPlugin(pluginId: string): SshKeySummary[] {
    const granted = new Set(this.pluginGrants.filter((g) => g.pluginId === pluginId).map((g) => g.keyId));
    return this.state.keys
      .filter((k) => granted.has(k.id))
      .map(summaryOf)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /* ------------------------------------------------------------ internals */

  private identities(allowed: (keyId: string) => boolean): AgentIdentity[] {
    const out: AgentIdentity[] = [];
    for (const entry of this.state.keys) {
      const key = this.loaded.get(entry.id);
      if (!key || !allowed(entry.id)) continue;
      out.push({ key, comment: entry.name, onUse: () => this.recordUse(entry.id) });
    }
    return out;
  }

  /** Plugin grants whose key still exists — see the header on an older instance's deletes. */
  private livePluginGrants(): SshKeyPluginGrant[] {
    const ids = new Set(this.state.keys.map((k) => k.id));
    return this.pluginGrants.filter((g) => ids.has(g.keyId));
  }

  private recordUse(keyId: string): void {
    this.pendingUse.set(keyId, Date.now());
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushUse().catch(log.swallow("SSH key last-used flush failed"));
    }, USE_FLUSH_MS);
    this.flushTimer.unref?.();
  }

  private async flushUse(): Promise<void> {
    if (!this.pendingUse.size) return;
    const uses = new Map(this.pendingUse);
    this.pendingUse.clear();
    await this.mutate(async (s) => {
      for (const k of s.keys) {
        const at = uses.get(k.id);
        if (at && at > (k.lastUsedAt ?? 0)) k.lastUsedAt = at;
      }
    });
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutex.run("ssh-keys", fn);
  }

  /**
   * Read-modify-write of the CURRENT files, never the cached copy. Each file
   * is written only when the change touched it, so a key's rename never
   * creates the plugin file and a plugin grant never rewrites the keys.
   */
  private mutate<T>(fn: (s: StoreFile, p: PluginGrantsFile) => Promise<T>): Promise<T> {
    return this.locked(async () => {
      await this.sync(false);
      const draft: StoreFile = structuredClone(this.state);
      const pluginDraft: PluginGrantsFile = { version: 1, grants: structuredClone(this.pluginGrants) };
      const before = JSON.stringify(this.pluginGrants);
      const result = await fn(draft, pluginDraft);
      const grantsChanged = JSON.stringify(pluginDraft.grants) !== before;
      if (grantsChanged && this.pluginFault) throw this.unreadableGrants();
      if (JSON.stringify(draft) !== JSON.stringify(this.state)) {
        await writeJsonAtomic(this.file, draft, { mode: 0o600 });
        this.state = draft;
        this.mtimeMs = (await stat(this.file).catch(() => null))?.mtimeMs ?? -1;
      }
      if (grantsChanged) {
        await writeJsonAtomic(this.pluginFile, pluginDraft, { mode: 0o600 });
        this.pluginGrants = pluginDraft.grants;
        this.pluginDamaged = false;
        this.pluginMtimeMs = (await stat(this.pluginFile).catch(() => null))?.mtimeMs ?? -1;
      }
      this.emit();
      return result;
    });
  }

  private unreadableGrants(): Error {
    return new Error("The plugin key grants could not be read, so nothing was changed. Try again.", { cause: this.pluginFault });
  }

  private async sync(announce = false): Promise<void> {
    const pluginChanged = await this.syncPluginGrants();
    // Throws unless the file is truly absent: read as "no keys yet", a failed `stat` let the next
    // change write a store without any of the existing private keys.
    const st = await statIfExists(this.file);
    const mtime = st?.mtimeMs ?? -1;
    if (this.synced && mtime === this.mtimeMs) {
      if (pluginChanged && announce) this.emit();
      return;
    }
    const raw = st ? await readJson(this.file) : undefined;
    const parsed: StoreFile | undefined =
      raw === undefined ? { version: 1, keys: [], grants: [] } : FileSchema.safeParse(raw).data;
    if (!parsed) throw new Error(`${this.file} is not a valid SSH key store`);
    const loaded = new Map<string, SshPrivateKey>();
    if (parsed.keys.length) {
      const dataKey = await this.keys.get();
      for (const e of parsed.keys) {
        const have = this.loaded.get(e.id);
        if (have && fingerprint(have.blob) === e.fingerprint) {
          loaded.set(e.id, have);
          continue;
        }
        try {
          loaded.set(e.id, loadPrivate(unseal(dataKey, aad(e.id), e)));
        } catch {
          log.warn("an SSH key could not be decrypted and is unavailable", { key: e.name });
        }
      }
    }
    const first = !this.synced;
    this.state = parsed;
    this.loaded = loaded;
    this.mtimeMs = mtime;
    this.synced = true;
    if (announce && !first) this.emit();
  }

  /**
   * The plugin grants file. A broken one grants nothing rather than failing
   * the key store with it: chats and sub-apps must not lose their keys over a
   * file only plugins read.
   *
   * Broken is not the same as UNREADABLE. A file another process holds for a moment keeps the
   * grants already loaded and is read again next time; it used to count as empty, stay that way
   * until the file next changed, and lose every other plugin's grant to the next one added.
   */
  private async syncPluginGrants(): Promise<boolean> {
    let mtime = -1;
    let raw: unknown;
    try {
      mtime = (await statIfExists(this.pluginFile))?.mtimeMs ?? -1;
      this.pluginFault = undefined;
      if (this.synced && mtime === this.pluginMtimeMs) return false;
      if (mtime !== -1) raw = await readJson(this.pluginFile);
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        this.pluginFault = err;
        log.log("warn", "plugin grant list could not be read; keeping the last one", { err }, { every: 10 * 60_000 });
        return false;
      }
    }
    const parsed = raw === undefined ? undefined : PluginGrantsFileSchema.safeParse(raw).data;
    this.pluginDamaged = mtime !== -1 && !parsed;
    if (this.pluginDamaged) {
      log.warn("not a valid plugin grant list; no plugin can use an SSH key until it is fixed", { file: this.pluginFile });
    }
    this.pluginGrants = parsed?.grants ?? [];
    this.pluginMtimeMs = mtime;
    return true;
  }

  private emit(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch (err) {
        log.warn("SSH key change listener failed", { err });
      }
    }
  }
}

function summaryOf(e: KeyEntry): SshKeySummary {
  const { iv: _iv, tag: _tag, data: _data, ...summary } = e;
  return summary;
}
