/**
 * Every pull request the app has seen, and its last known state (`pr`).
 */
import { PrRecordSchema, type PrRecord } from "@dispatch/shared";
import { decodeRow, StateTable } from "./state-table.js";

export class PrTable extends StateTable {
  /**
   * Tracked PULL REQUESTS, keyed `owner/repo#number`.
   *
   * Unlike worktrees — where git's `worktree list` is ground truth and the row
   * only carries what git can't say — this row IS the state. Nothing else in the
   * app remembers what a PR's CI, reviewers or threads looked like: `Chat.prs`
   * holds a pointer, and every other read went straight to `gh` and kept
   * nothing. So a row here outlives its PR deliberately, and a settled PR keeps
   * its final state rather than being deleted.
   *
   * A malformed row is DROPPED rather than throwing, matching the MCP port
   * leases: one bad row costs one PR from the roster until its next poll, where
   * a throw would cost the entire catalog.
   */
  async listPrRecords(): Promise<PrRecord[]> {
    return this.rows("SELECT body FROM pr ORDER BY seq").flatMap((r) => {
      const pr = decodeRow(PrRecordSchema, r.body);
      return pr ? [pr] : [];
    });
  }
  async getPrRecord(key: string): Promise<PrRecord | null> {
    const row = this.db.prepare("SELECT body FROM pr WHERE key = ?").get(key);
    return row ? decodeRow(PrRecordSchema, row.body) : null;
  }

  /**
   * Upsert by key: `create` fields apply ONLY when the row is new, `update`
   * always — the same split `upsertWorktreeRecord` uses, and here for the
   * same hazard. The discovery sweep sees every open PR in a project including
   * ones a chat opened; without the split it would restate an attributed row
   * with no `chatId` and orphan it from the chat that owns it.
   *
   * The read and the write are one synchronous transaction: the discovery sweep
   * and a `create_pr` land on this concurrently, and a hand-rolled
   * get-then-save pair loses whichever attribution loses the race.
   */
  async upsertPrRecord(
    key: string,
    create: Omit<PrRecord, "key">,
    update: Partial<Omit<PrRecord, "key">> = {},
  ): Promise<PrRecord> {
    return this.db.tx(() => {
      const row = this.db.prepare("SELECT body FROM pr WHERE key = ?").get(key);
      // Lenient, matching listPrRecords: a row this build can no longer read is
      // replaced by the poll that's writing right now, rather than throwing and
      // wedging that PR out of the roster for good.
      const prev = row ? decodeRow(PrRecordSchema, row.body) : null;
      const result = PrRecordSchema.parse({ ...(prev ?? create), ...update, key });
      this.db
        .prepare(
          "INSERT INTO pr (key, body) VALUES (?, ?)" +
            " ON CONFLICT(key) DO UPDATE SET body = excluded.body",
        )
        .run(key, JSON.stringify(result));
      return result;
    });
  }

  async deletePrRecord(key: string): Promise<void> {
    this.db.prepare("DELETE FROM pr WHERE key = ?").run(key);
  }
}
