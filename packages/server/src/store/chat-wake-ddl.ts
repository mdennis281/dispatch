/** Messages waiting to wake a chat at a set time. Read and written by chat-wakes.ts. */
export const CHAT_WAKE_DDL = `
  CREATE TABLE chat_wake (
    id      TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    due_at  INTEGER NOT NULL,
    body    TEXT NOT NULL
  );
  CREATE INDEX chat_wake_chat ON chat_wake(chat_id, due_at);
`;
