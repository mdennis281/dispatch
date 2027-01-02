/**
 * Migration 25. What each chat cost over time — see services/resource-history/.
 *
 * `resource_key` names a (project, chat, role) once, so the recorded rows carry a
 * small integer. `resource_fine` is one key's hour, minute by minute, packed into
 * a blob: as a row per minute, a day was 180,000 rows to read for one chart.
 *
 * In `resource_hour` a key may also hold `*`, for a total over all chats or roles:
 * a peak of a sum cannot be worked out from the peaks of its parts, so every total
 * that gets asked for is stored. The whole machine is the key with role `machine`,
 * which doubles as the record of which minutes were measured at all.
 */
export const RESOURCE_HISTORY_DDL = `
  CREATE TABLE resource_key (
    id         INTEGER PRIMARY KEY,
    project_id TEXT    NOT NULL,
    chat_id    TEXT    NOT NULL,
    role       TEXT    NOT NULL,
    last_t     INTEGER NOT NULL,
    UNIQUE (chat_id, project_id, role)
  );
  -- minutes: see services/resource-history/minutes.ts.
  CREATE TABLE resource_fine (
    t       INTEGER NOT NULL,
    key     INTEGER NOT NULL,
    minutes BLOB    NOT NULL,
    PRIMARY KEY (t, key)
  );
  CREATE TABLE resource_hour (
    t             INTEGER NOT NULL,
    key           INTEGER NOT NULL,
    ms            INTEGER NOT NULL,
    core_ms       INTEGER NOT NULL,
    parked_ms     INTEGER NOT NULL,
    mem_kb        INTEGER NOT NULL,
    peak_mem_kb   INTEGER NOT NULL,
    peak_mem_at   INTEGER NOT NULL,
    peak_cores    REAL    NOT NULL,
    peak_cores_at INTEGER NOT NULL,
    procs         INTEGER NOT NULL,
    PRIMARY KEY (t, key)
  ) WITHOUT ROWID;
  -- Times are epoch ms. ended_at is null while it runs. series: see services/resource-history/stretches.ts.
  CREATE TABLE resource_process (
    id         TEXT    PRIMARY KEY,
    project_id TEXT    NOT NULL,
    chat_id    TEXT    NOT NULL,
    role       TEXT    NOT NULL,
    label      TEXT,
    name       TEXT,
    started_at INTEGER NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    ended_at   INTEGER,
    series     BLOB    NOT NULL
  );
  CREATE INDEX resource_process_last_seen ON resource_process(last_seen);
`;
