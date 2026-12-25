/**
 * A chat's images, video, audio and files (`chats/<id>/assets/`), and the record of
 * the ones retention deleted. Names come from outside, so every path goes through
 * `safeAssetPath`.
 */
import { createReadStream, existsSync, type Dirent } from "node:fs";
import { copyFile, mkdir, readdir, readFile as fsReadFile, rm, stat, writeFile as fsWriteFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { Readable } from "node:stream";
import { logger } from "../log.js";
import { isMissing, readJson, writeJsonAtomic, type KeyedMutex } from "./fsq.js";
import type { StorePaths } from "./paths.js";

export class ChatAssets {
  constructor(
    private readonly paths: StorePaths,
    private readonly mutex: KeyedMutex,
  ) {}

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
}
