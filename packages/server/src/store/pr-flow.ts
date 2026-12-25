/** Migration 23. When each merged PR reached each milestone — see services/pr-flow-ledger.ts. */
export const PR_FLOW_DDL = `
  CREATE TABLE pr_flow (
    key          TEXT PRIMARY KEY,
    version      INTEGER NOT NULL,
    repo         TEXT    NOT NULL,
    number       INTEGER NOT NULL,
    title        TEXT    NOT NULL,
    url          TEXT    NOT NULL,
    project_id   TEXT,
    chat_id      TEXT,
    started_at   INTEGER,
    edited_at    INTEGER,
    committed_at INTEGER,
    opened_at    INTEGER,
    reviewed_at  INTEGER,
    ready_at     INTEGER,
    merged_at    INTEGER
  );
  CREATE INDEX pr_flow_merged ON pr_flow(merged_at);
`;
