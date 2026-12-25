/**
 * A chat's transcript (`chats/<id>/messages.jsonl`): one row per line, only ever
 * appended to. Reads work on raw lines for as long as they can, because parsing a
 * long transcript to return its last page was the main cost of opening a chat.
 */
import { mkdir } from "node:fs/promises";
import { ChatMessageSchema, type ChatMessage } from "@dispatch/shared";
import { appendJsonl, readJsonlLines, readJsonlTail, type KeyedMutex } from "./fsq.js";
import type { StorePaths } from "./paths.js";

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

export class Transcripts {
  constructor(
    private readonly paths: StorePaths,
    private readonly mutex: KeyedMutex,
  ) {}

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
}
