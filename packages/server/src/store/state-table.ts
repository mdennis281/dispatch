/**
 * What every module over a table in `state.db` starts from: the database handle,
 * and how a row's JSON body is read back.
 *
 * Reads and writes are synchronous, so a read-modify-write is safe inside
 * `db.tx` with no lock. Only something that must wait in the middle needs the
 * store's mutex as well (see `mcp-ports.ts`).
 */
import type * as z from "zod";
import type { StateDb } from "./db.js";

/**
 * Decode a row body LENIENTLY: `null` when it doesn't parse as JSON, and `null`
 * when it doesn't satisfy the schema.
 *
 * The two failures have to be treated alike. As one JSON document per file, a
 * malformed row could not exist — the whole file parsed or it didn't. Row by
 * row, a body this build can't even `JSON.parse` is exactly the case the
 * tolerant readers exist for, and letting it throw would cost the entire
 * PR roster (or every session's port lease) for one corrupt record.
 */
export function decodeRow<T>(schema: z.ZodType<T>, body: unknown): T | null {
  let raw: unknown;
  try {
    raw = JSON.parse(String(body));
  } catch {
    return null;
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export abstract class StateTable {
  constructor(protected readonly db: StateDb) {}

  /**
   * `all()` typed as the loose row shape `node:sqlite` actually returns. Every
   * caller here immediately narrows a known column, so a shared cast beats
   * repeating it at three dozen call sites.
   */
  protected rows(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>> {
    return this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  }
}
