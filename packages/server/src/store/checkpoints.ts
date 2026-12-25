/**
 * Rollback points, one per chat and message (`checkpoint`). The git refs they name
 * belong to CheckpointService.
 */
import { CheckpointSchema, type Checkpoint } from "@dispatch/shared";
import { StateTable } from "./state-table.js";

export class CheckpointTable extends StateTable {
  async getCheckpoints(chatId: string): Promise<Checkpoint[]> {
    return this.rows(
      "SELECT body FROM checkpoint WHERE chat_id = ? ORDER BY seq",
      chatId,
    ).map((r) => CheckpointSchema.parse(JSON.parse(r.body as string)));
  }
  async getCheckpoint(chatId: string, messageId: string): Promise<Checkpoint | null> {
    const row = this.db
      .prepare("SELECT body FROM checkpoint WHERE chat_id = ? AND message_id = ?")
      .get(chatId, messageId);
    return row ? CheckpointSchema.parse(JSON.parse(row.body as string)) : null;
  }
  /**
   * One row, one INSERT. This is the write that motivated the whole move: it
   * used to read all 2.4 MB of `checkpoints.json`, splice one entry in and write
   * every byte back — once per turn, against a map that only ever grew.
   */
  async saveCheckpoint(cp: Checkpoint): Promise<Checkpoint> {
    const validated = CheckpointSchema.parse(cp);
    this.db
      .prepare(
        "INSERT INTO checkpoint (chat_id, message_id, body) VALUES (?, ?, ?)" +
          " ON CONFLICT(chat_id, message_id) DO UPDATE SET body = excluded.body",
      )
      .run(validated.chatId, validated.messageId, JSON.stringify(validated));
    return validated;
  }
  /**
   * Drop ONE rollback point.
   *
   * Exists for the per-chat cap in CheckpointService: retiring a checkpoint
   * means deleting its git ref, and leaving the row behind would put a rollback
   * button in the UI whose ref resolves to nothing.
   */
  async deleteCheckpoint(chatId: string, messageId: string): Promise<void> {
    this.db
      .prepare("DELETE FROM checkpoint WHERE chat_id = ? AND message_id = ?")
      .run(chatId, messageId);
  }
  async deleteCheckpoints(chatId: string): Promise<void> {
    this.db.prepare("DELETE FROM checkpoint WHERE chat_id = ?").run(chatId);
  }

  /**
   * Every (chat, worktree) pair the checkpoint rows name, with a row count.
   *
   * Grouped rather than listed because the retention sweep only needs to ask
   * "does this directory still exist?" once per directory — on stable that is a
   * few hundred questions, against 24k rows. Rows with no `worktreePath` are
   * left out: they can never be rolled back, and nothing here could say which
   * repository their ref lives in.
   */
  async listCheckpointWorktrees(): Promise<
    Array<{ chatId: string; worktreePath: string; count: number }>
  > {
    return this.rows(
      "SELECT chat_id, json_extract(body, '$.worktreePath') AS path, COUNT(*) AS n" +
        " FROM checkpoint WHERE path IS NOT NULL GROUP BY chat_id, path",
    ).map((r) => ({
      chatId: String(r.chat_id),
      worktreePath: String(r.path),
      count: Number(r.n),
    }));
  }
  /** One chat's checkpoints taken in one worktree, oldest first. */
  async getCheckpointsIn(chatId: string, worktreePath: string): Promise<Checkpoint[]> {
    return this.rows(
      "SELECT body FROM checkpoint WHERE chat_id = ? AND json_extract(body, '$.worktreePath') = ?" +
        " ORDER BY seq",
      chatId,
      worktreePath,
    ).map((r) => CheckpointSchema.parse(JSON.parse(r.body as string)));
  }
  /** Drop one chat's checkpoints taken in one worktree. Returns the rows removed. */
  async deleteCheckpointsIn(chatId: string, worktreePath: string): Promise<number> {
    const res = this.db
      .prepare(
        "DELETE FROM checkpoint WHERE chat_id = ? AND json_extract(body, '$.worktreePath') = ?",
      )
      .run(chatId, worktreePath);
    return Number(res.changes);
  }
}
