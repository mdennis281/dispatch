/**
 * Which worktrees a chat's TRANSCRIPT says it made or entered.
 *
 * Split out of `worktree-detector.ts`, which folds these into its ownership
 * maps. Two halves: the scan (a whole-file read and a `JSON.parse` per row) and
 * the memory of its result, keyed to the file's size and mtime, so a transcript
 * is read again only after it changed. See `store/transcript-claims.ts` for what
 * re-reading all of them on every boot used to cost.
 */
import { stat } from "node:fs/promises";
import { z } from "zod";
import type { Store } from "../store/index.js";
import {
  pruneTranscriptClaims,
  readTranscriptClaims,
  writeTranscriptClaims,
  type TranscriptStamp,
} from "../store/transcript-claims.js";
import { logger } from "../log.js";
import {
  looksLikeWorktreeCreate,
  parseEnterWorktreeResult,
  parseWorktreeBranches,
} from "./worktree-commands.js";

const log = logger("worktree-detector");

/**
 * BUMP THIS when `scanWorktreeClaims` or a parser in `worktree-commands.ts`
 * starts reading a transcript differently. Saved claims from an older version
 * are ignored; without the bump, a parser fix would never reach any transcript
 * that has already been read.
 */
export const CLAIMS_VERSION = 1;

const ClaimSchema = z.object({
  /** A branch it created, a path it entered, or an `EnterWorktree` name (resolved against the repo later). */
  kind: z.enum(["branch", "path", "name"]),
  value: z.string(),
  ts: z.number(),
});
export type WorktreeClaim = z.infer<typeof ClaimSchema>;

/** What an `EnterWorktree` INPUT claims: its path form wins, else its name form. */
export function enterClaim(
  input: Record<string, unknown> | undefined,
): Pick<WorktreeClaim, "kind" | "value"> | null {
  const path = typeof input?.path === "string" ? input.path.trim() : "";
  if (path) return { kind: "path", value: path };
  const name = typeof input?.name === "string" ? input.name.trim() : "";
  return name ? { kind: "name", value: name } : null;
}

/** Read a chat's whole transcript for claims, keeping the EARLIEST ts of each. */
export async function scanWorktreeClaims(
  store: Pick<Store, "scanMessages">,
  chatId: string,
  now: () => number,
): Promise<WorktreeClaim[]> {
  const found = new Map<string, WorktreeClaim>();
  const add = (kind: WorktreeClaim["kind"], value: string, ts: number): void => {
    const key = `${kind}:${value}`;
    const prev = found.get(key);
    if (!prev || ts < prev.ts) found.set(key, { kind, value, ts });
  };
  // `EnterWorktree` calls whose result row hasn't come up yet (rows are in
  // order). The result carries no tool name, so the call is the only link.
  const openEnters = new Set<string>();
  // `scanMessages`, NOT `readMessages`: this reads four fields off each row and
  // already treats every one of them as untrusted, so zod-validating the whole
  // discriminated union bought nothing and cost 77% of the scan. On a real store
  // that was a 3.3s freeze across one project's 157 chats, on the first poll tick
  // after a restart — see Store.scanMessages.
  await store.scanMessages(chatId, (m) => {
    const ts = typeof m.ts === "number" ? m.ts : now();
    const toolUseId = typeof m.toolUseId === "string" ? m.toolUseId : "";
    const input =
      m.input && typeof m.input === "object" ? (m.input as Record<string, unknown>) : undefined;
    if (m.kind === "tool_result") {
      if (!toolUseId || !openEnters.delete(toolUseId)) return;
      const hit = parseEnterWorktreeResult(m.content);
      if (hit) add("path", hit.path, ts);
      return;
    }
    if (m.kind !== "tool_use") return;
    if (m.name === "EnterWorktree") {
      if (toolUseId) openEnters.add(toolUseId);
      const claim = enterClaim(input);
      if (claim) add(claim.kind, claim.value, ts);
      return;
    }
    const command = input?.command;
    if (typeof command !== "string" || !command) return;
    if (!looksLikeWorktreeCreate(command)) return;
    for (const branch of parseWorktreeBranches(command)) add("branch", branch, ts);
  });
  return [...found.values()];
}

/** {@link scanWorktreeClaims}, remembered in `state.db` between boots. */
export class TranscriptClaims {
  /** Transcripts read off disk / answered from the saved row, since boot. */
  read = 0;
  reused = 0;

  constructor(
    private readonly store: Store,
    private readonly now: () => number,
  ) {}

  /** Rejects only when the transcript itself cannot be read. */
  async load(chatId: string): Promise<WorktreeClaim[]> {
    const at = await this.stamp(chatId);
    if (!at) return []; // no transcript yet
    const saved = this.saved(chatId, at);
    if (saved) {
      this.reused += 1;
      return saved;
    }
    const claims = await scanWorktreeClaims(this.store, chatId, this.now);
    this.read += 1;
    try {
      writeTranscriptClaims(this.store.stateDb, chatId, at, JSON.stringify(claims));
    } catch (err) {
      // Costs the next boot a re-read of this one file, nothing else.
      log.swallow("could not save transcript claims", { chatId }, { every: 60_000 })(err);
    }
    return claims;
  }

  /** Forget chats that no longer exist. */
  prune(liveChatIds: readonly string[]): number {
    return pruneTranscriptClaims(this.store.stateDb, liveChatIds);
  }

  /**
   * Taken BEFORE the read, deliberately. A row appended while the file is being
   * read makes this stamp the OLD one, so the next boot sees a mismatch and reads
   * again. Stamping afterwards would file the partial answer under the new size.
   */
  private async stamp(chatId: string): Promise<TranscriptStamp | null> {
    try {
      const s = await stat(this.store.chatTranscriptPath(chatId));
      return { size: s.size, mtimeMs: s.mtimeMs, version: CLAIMS_VERSION };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private saved(chatId: string, at: TranscriptStamp): WorktreeClaim[] | null {
    try {
      const json = readTranscriptClaims(this.store.stateDb, chatId, at);
      if (json === null) return null;
      const parsed = z.array(ClaimSchema).safeParse(JSON.parse(json));
      return parsed.success ? parsed.data : null;
    } catch (err) {
      // An unreadable row is a cache miss; the transcript is still there.
      log.swallow("could not read saved transcript claims", { chatId }, { every: 60_000 })(err);
      return null;
    }
  }
}
