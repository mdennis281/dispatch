/**
 * Terminal rows and their transcripts (`terminal`, `terminal_line`).
 */
import { TerminalLineSchema, TerminalRecordSchema, type TerminalLineRecord, type TerminalRecord } from "@dispatch/shared";
import { StateTable } from "./state-table.js";

/** Rebuild a TerminalLineRecord from its three columns (see the schema). */
function toTerminalLine(row: Record<string, unknown>): TerminalLineRecord {
  return TerminalLineSchema.parse({ ts: row.ts, stream: row.stream, chunk: row.chunk });
}

export class TerminalTable extends StateTable {
  /**
   * Terminal ROWS. The output lines live in their own table (see
   * {@link appendTerminalLines}) rather than inside the row, because output is
   * high-volume and the row is small and changes rarely.
   */
  async listTerminalRecords(): Promise<TerminalRecord[]> {
    return this.rows("SELECT body FROM terminal ORDER BY seq").map((r) =>
      TerminalRecordSchema.parse(JSON.parse(r.body as string)),
    );
  }
  async saveTerminalRecord(rec: TerminalRecord): Promise<TerminalRecord> {
    const validated = TerminalRecordSchema.parse(rec);
    this.db
      .prepare(
        "INSERT INTO terminal (id, log_id, body) VALUES (?, ?, ?)" +
          " ON CONFLICT(id) DO UPDATE SET log_id = excluded.log_id, body = excluded.body",
      )
      .run(validated.id, validated.logId, JSON.stringify(validated));
    return validated;
  }
  /**
   * Drop a row AND its transcript. Returns the row that was removed, if any.
   *
   * Both in ONE transaction. As two file operations this was a whole-file
   * rewrite and an unlink with a crash window between them, and a crash there
   * left a `terminals/<logId>.jsonl` no roster row referenced — an orphan
   * nothing would ever read, list or clean up.
   */
  async deleteTerminalRecord(id: string): Promise<TerminalRecord | null> {
    return this.db.tx(() => {
      const row = this.db.prepare("SELECT body FROM terminal WHERE id = ?").get(id);
      if (!row) return null;
      const removed = TerminalRecordSchema.parse(JSON.parse(row.body as string));
      this.db.prepare("DELETE FROM terminal WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM terminal_line WHERE log_id = ?").run(removed.logId);
      return removed;
    });
  }

  /** Append output lines to a terminal's transcript. */
  async appendTerminalLines(logId: string, lines: TerminalLineRecord[]): Promise<void> {
    if (lines.length === 0) return;
    // ONE transaction for the whole batch. A write-behind flush of a dev
    // server's output is routinely hundreds of lines, and a commit each would
    // make the batching pointless — the same reason this used to be one
    // appendFile rather than a loop of them.
    this.db.tx(() => {
      const ins = this.db.prepare(
        "INSERT INTO terminal_line (log_id, ts, stream, chunk) VALUES (?, ?, ?, ?)",
      );
      for (const line of lines) {
        const v = TerminalLineSchema.parse(line);
        ins.run(logId, v.ts, v.stream, v.chunk);
      }
    });
  }

  /**
   * Read a transcript back, filtered.
   *
   * The filters are here rather than in the caller because this is also the
   * programmatic read — `terminal_output({ grep, since })` and the Workspace
   * view's search both land on it, and a `tail` that windows AFTER filtering is
   * the only one that means "the last 50 lines that matched".
   *
   * `since` and `stream` go into the WHERE clause, but `q` does NOT: SQLite's
   * `lower()` folds ASCII only, and pushing the substring test down would
   * quietly stop matching the non-ASCII output `String.toLowerCase()` handles
   * today. A `q` scan has to read the candidate rows anyway. Without `q` the
   * tail becomes `ORDER BY seq DESC LIMIT n` — which is the whole point, since
   * "the last 50 lines" no longer means reading a 40 MB log to get to them.
   */
  async readTerminalLines(
    logId: string,
    opts: {
      tail?: number;
      since?: number;
      q?: string;
      stream?: TerminalLineRecord["stream"];
    } = {},
  ): Promise<TerminalLineRecord[]> {
    const where = ["log_id = ?"];
    const params: Array<string | number> = [logId];
    if (opts.since !== undefined) {
      where.push("ts >= ?");
      params.push(opts.since);
    }
    if (opts.stream) {
      where.push("stream = ?");
      params.push(opts.stream);
    }
    const select = `SELECT ts, stream, chunk FROM terminal_line WHERE ${where.join(" AND ")}`;
    const tail = opts.tail && opts.tail > 0 ? opts.tail : undefined;

    if (!opts.q && tail !== undefined) {
      const rows = this.rows(`${select} ORDER BY seq DESC LIMIT ?`, ...params, tail);
      return rows.reverse().map((r) => toTerminalLine(r));
    }
    let lines = this.rows(`${select} ORDER BY seq`, ...params).map((r) => toTerminalLine(r));
    if (opts.q) {
      const needle = opts.q.toLowerCase();
      lines = lines.filter((l) => l.chunk.toLowerCase().includes(needle));
    }
    return tail !== undefined ? lines.slice(-tail) : lines;
  }

  /**
   * Drop transcript lines older than `cutoff`, returning what's left.
   *
   * `bytes` is SQLite's `length()`, which counts CHARACTERS where the old
   * `chunk.length` counted UTF-16 units — they differ only on astral-plane
   * codepoints, and this number exists to drive a retention sweep, not to
   * reconcile against anything.
   */
  async pruneTerminalLog(
    logId: string,
    cutoff: number,
  ): Promise<{ lines: number; bytes: number }> {
    return this.db.tx(() => {
      this.db.prepare("DELETE FROM terminal_line WHERE log_id = ? AND ts < ?").run(logId, cutoff);
      const row = this.db
        .prepare(
          "SELECT COUNT(*) AS lines, COALESCE(SUM(LENGTH(chunk)), 0) AS bytes" +
            " FROM terminal_line WHERE log_id = ?",
        )
        .get(logId)!;
      return { lines: Number(row.lines), bytes: Number(row.bytes) };
    });
  }

  async deleteTerminalLog(logId: string): Promise<void> {
    this.db.prepare("DELETE FROM terminal_line WHERE log_id = ?").run(logId);
  }
}
