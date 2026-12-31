/**
 * Messages waiting to wake a chat at a set time (`chat_wake`).
 *
 * Rows rather than a field on the chat record: several services save a whole
 * chat they read a moment earlier, and one of those landing over a new wake
 * would drop it without a word.
 */
import { ChatWakeSchema, type ChatWake } from "@dispatch/shared";
import { decodeRow, StateTable } from "./state-table.js";

export class ChatWakeTable extends StateTable {
  /** Soonest first: one chat's, or every chat's. */
  async listChatWakes(chatId?: string): Promise<ChatWake[]> {
    const rows = chatId === undefined
      ? this.rows("SELECT body FROM chat_wake ORDER BY due_at, id")
      : this.rows("SELECT body FROM chat_wake WHERE chat_id = ? ORDER BY due_at, id", chatId);
    return rows.map((r) => decodeRow(ChatWakeSchema, r.body)).filter((w): w is ChatWake => w !== null);
  }

  async saveChatWake(wake: ChatWake): Promise<ChatWake> {
    const parsed = ChatWakeSchema.parse(wake);
    this.db
      .prepare(
        "INSERT INTO chat_wake (id, chat_id, due_at, body) VALUES (?, ?, ?, ?)" +
          " ON CONFLICT(id) DO UPDATE SET chat_id = excluded.chat_id, due_at = excluded.due_at, body = excluded.body",
      )
      .run(parsed.id, parsed.chatId, parsed.at, JSON.stringify(parsed));
    return parsed;
  }

  /** False when there was no such row. */
  async deleteChatWake(id: string): Promise<boolean> {
    return Number(this.db.prepare("DELETE FROM chat_wake WHERE id = ?").run(id).changes) > 0;
  }

  async deleteChatWakes(chatId: string): Promise<void> {
    this.db.prepare("DELETE FROM chat_wake WHERE chat_id = ?").run(chatId);
  }
}
