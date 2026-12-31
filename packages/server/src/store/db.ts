/**
 * The STATE root's SQLite database — connection, pragmas, schema versioning.
 *
 * Everything the Store keeps per-instance and rewrites constantly lives here.
 * The JSON files it replaces were whole-file read-modify-write maps: adding one
 * checkpoint rewrote all 2.4 MB of `checkpoints.json`, once per turn, forever.
 * A row is a row here, and the write is proportional to the change.
 *
 * WHY `node:sqlite` AND NOT better-sqlite3. No native module to rebuild per
 * Node/ABI version — the payload is a git clone built in place on the user's
 * machine (see tools/app/build-payload.mjs), so a prebuilt binary that doesn't
 * match their Node is a support burden nobody here can debug remotely.
 *
 * WHY THE NODE FLOOR IS 24, AND WHY A SMOKE TEST WON'T CATCH IT. Node 20 has no
 * `node:sqlite` at all, which fails loudly. Node 22 has it UNFLAGGED but built
 * WITHOUT FTS5: `new DatabaseSync()` succeeds, every table below is created, and
 * only `CREATE VIRTUAL TABLE … USING fts5` throws `no such module: fts5`. So a
 * boot check that merely opens a database passes on 22 and silently costs the
 * transcript search this store exists to make cheap. The floor is enforced in
 * `package.json` engines, `tools/install.mjs`, and the CI `node-version`.
 *
 * All access is SYNCHRONOUS (`DatabaseSync`). That reads wrong for a server
 * until you compare it to what it replaced: the old path awaited a multi-
 * megabyte `readFile` and then blocked the loop for the whole `JSON.parse` +
 * zod-validate of every row anyway. A prepared-statement read of 200 rows is
 * ~6 ms and never yields mid-transaction, which is what makes {@link tx}
 * atomic against other in-process callers without a mutex.
 */
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { TRANSCRIPT_CLAIMS_DDL } from "./transcript-claims.js";
import { CHAT_WAKE_DDL } from "./chat-wake-ddl.js";
import { PR_FLOW_DDL } from "./pr-flow.js";

/** The database file, inside the STATE root. WAL adds `-wal` / `-shm` beside it. */
export const STATE_DB_FILENAME = "state.db";

/** Absolute path to a state root's database file. */
export function stateDbPath(dataDir: string): string {
  return join(dataDir, STATE_DB_FILENAME);
}

/**
 * A span longer than this is "long": migration 20 gives such rows their own
 * partial index, `metric_span_long`, and `MetricsService.spanWhere` reads them
 * from it.
 *
 * Why it exists: a window read must find every span that OVERLAPS the window,
 * and `start_ts < to AND end_ts > from` cannot be answered from the start_ts
 * index. With `to = now`, the only usable bound matches the whole table, and on
 * a 900k-span ledger every Runtime query took 1–2 s (the 71 s stalls in the
 * request log were ~17 of those per click, back to back on the event loop).
 * Spans are NOT bounded at write time (a `queued` span measured 24 h, and a turn
 * waiting on a human can run for days), so the read is split instead: spans
 * that started within this distance of the window come from a start_ts range,
 * still-open ones from `metric_span_open`, and the rare long ones from this
 * index. A span is in at least one of the three whatever its length.
 *
 * 6 h because the live ledger had ~70 spans over it out of 900k, so the long
 * index stays tiny while the range scan only reaches 6 h before the window.
 *
 * NEVER CHANGE THIS VALUE IN PLACE. SQLite uses a partial index only when the
 * query repeats its WHERE expression verbatim, so a new value needs a new
 * migration that rebuilds the index. Results stay correct either way; a
 * mismatch only costs the speed back.
 */
export const SPAN_LONG_MS = 6 * 60 * 60 * 1000;

/** The {@link SPAN_LONG_MS} index's predicate, for migration 20 and every query that needs that index. */
export const SPAN_LONG_SQL = `end_ts - start_ts > ${SPAN_LONG_MS}`;

/**
 * Schema steps, applied in order and tracked by `PRAGMA user_version`.
 *
 * APPEND ONLY. `user_version` is the count of steps already applied, so
 * inserting or reordering a step re-runs the wrong SQL against a live store.
 * Editing an existing step is equally wrong for anyone who already migrated.
 */
const MIGRATIONS: ReadonlyArray<string> = [
  // 1 — the whole-file maps. Each was one JSON document rewritten in full on
  // every single-key change; each is now one row per record.
  //
  // Every list-shaped table carries a `seq INTEGER PRIMARY KEY` (the rowid,
  // auto-assigned ascending) and its real key as a UNIQUE column. That is not
  // decoration: these replaced JSON ARRAYS, whose readers see insertion order,
  // and an upsert keyed on `seq` leaves it alone — so `ORDER BY seq` reproduces
  // the old order exactly instead of resorting the roster on every save.
  `
  CREATE TABLE runner (
    seq  INTEGER PRIMARY KEY,
    id   TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL
  );

  -- No natural key: the leases are allocated as a SET (pick the lowest free
  -- port across every project), and the store's only mutator hands back a whole
  -- replacement list. Modelled as exactly that — replace the table's contents in
  -- one transaction — rather than inventing a key the allocator doesn't have.
  CREATE TABLE mcp_port_lease (
    seq  INTEGER PRIMARY KEY,
    body TEXT NOT NULL
  );

  -- project_id is a real column, not just JSON: syncWorktreeRecords reconciles
  -- ONE project's rows against git and must not read (or rewrite) the others.
  CREATE TABLE worktree (
    seq        INTEGER PRIMARY KEY,
    path       TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    body       TEXT NOT NULL
  );
  CREATE INDEX worktree_project ON worktree(project_id);

  CREATE TABLE terminal (
    seq    INTEGER PRIMARY KEY,
    id     TEXT NOT NULL UNIQUE,
    log_id TEXT NOT NULL,
    body   TEXT NOT NULL
  );

  -- Columns, not a JSON body: TerminalLineSchema is exactly {stream, chunk, ts},
  -- and every read filters on ts/stream/substring. Storing the row twice to
  -- avoid a three-field rebuild would be the expensive way round.
  --
  -- No foreign key to the terminal table. Lines are appended by logId from the
  -- shell's write-behind flush, which can outlive (or briefly precede) the row;
  -- a constraint here would turn a harmless ordering into a lost transcript.
  -- Roster row and transcript are dropped together in one transaction instead —
  -- see deleteTerminalRecord, which used to do it as two file operations with a
  -- crash window between them that left an orphan JSONL nobody would ever read.
  CREATE TABLE terminal_line (
    seq    INTEGER PRIMARY KEY,
    log_id TEXT NOT NULL,
    ts     INTEGER NOT NULL,
    stream TEXT NOT NULL,
    chunk  TEXT NOT NULL
  );
  CREATE INDEX terminal_line_log ON terminal_line(log_id, seq);

  CREATE TABLE pr (
    seq  INTEGER PRIMARY KEY,
    key  TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL
  );

  -- The 2.4 MB read-modify-write, retired. 6177 checkpoints in one JSON map,
  -- rewritten whole to add one entry per turn.
  CREATE TABLE checkpoint (
    seq        INTEGER PRIMARY KEY,
    chat_id    TEXT NOT NULL,
    message_id TEXT NOT NULL,
    body       TEXT NOT NULL,
    UNIQUE (chat_id, message_id)
  );
  CREATE INDEX checkpoint_chat ON checkpoint(chat_id, seq);
  `,
  // 2 — the usage ledger behind the Metrics view. One row per thing an agent
  // reached for: a tool call, a manager MCP endpoint, a skill, a memory that
  // was surfaced or recalled, a block of project instructions that rode along.
  //
  // The one table here with no JSON `body` column. Every other table stores a
  // validated entity and reads it back whole; nothing ever reads a metric row
  // whole. Every read is an aggregate over its columns ("count by tool, by day,
  // for one agent"), so the columns ARE the record — a body would be dead weight
  // on the highest-row-count table in the file.
  `
  CREATE TABLE metric (
    seq        INTEGER PRIMARY KEY,
    ts         INTEGER NOT NULL,
    category   TEXT    NOT NULL,
    identifier TEXT    NOT NULL,
    detail     TEXT,
    project_id TEXT,
    chat_id    TEXT,
    agent      TEXT,
    subagent   TEXT,
    model      TEXT,
    harness    TEXT,
    turn       INTEGER,
    ok         INTEGER,
    source     TEXT    NOT NULL DEFAULT 'live',
    -- The idempotency key. Every insert is OR IGNORE against this UNIQUE index,
    -- which is what lets the transcript import (services/metrics-backfill.ts)
    -- re-run without doubling history, and lets it race live recording of the
    -- same call without either side having to know about the other.
    event_key  TEXT    NOT NULL UNIQUE
  );
  -- Every chart is "a time window, optionally narrowed, grouped by one column",
  -- so ts leads and the narrowing column follows.
  CREATE INDEX metric_ts         ON metric(ts);
  CREATE INDEX metric_category   ON metric(category, ts);
  CREATE INDEX metric_project    ON metric(project_id, ts);
  CREATE INDEX metric_chat       ON metric(chat_id, ts);
  CREATE INDEX metric_agent      ON metric(agent, ts);
  CREATE INDEX metric_identifier ON metric(identifier, ts);

  -- Bookkeeping for the ledger itself — currently just the transcript import's
  -- watermark, so a one-time import stays one-time across restarts.
  CREATE TABLE metric_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 3 — the runtime half of the ledger. Migration 2 records WHAT an agent
  // reached for; this records WHERE THE TIME WENT. One row per stretch of wall
  // clock an actor spent in one state.
  //
  // A separate table rather than a `duration_ms` column on `metric`, because
  // the two aggregate differently and irreconcilably: an event has a timestamp
  // and lands in exactly one bucket, while a span has a WIDTH and a four-hour
  // one starting at 23:00 belongs to two days. Bolting a width onto the event
  // table would mean every existing COUNT(*) query silently answering a
  // different question depending on which rows had one.
  //
  // No JSON body here either, for the same reason as `metric`: nothing reads a
  // span row whole except the activity tail.
  `
  CREATE TABLE metric_span (
    seq         INTEGER PRIMARY KEY,
    start_ts    INTEGER NOT NULL,
    -- NULL means STILL OPEN. Reads clip an open span to now, and the boot sweep
    -- closes any left behind by a crash at the last heartbeat (see
    -- MetricsService.recoverOpenSpans) rather than letting one read as a
    -- three-day tool call.
    end_ts      INTEGER,
    state       TEXT    NOT NULL,
    identifier  TEXT    NOT NULL,
    detail      TEXT,
    project_id  TEXT,
    chat_id     TEXT,
    -- The subagent run's id, or NULL for the chat's main loop. (chat_id, run_id)
    -- is the ACTOR: the unit whose spans form one timeline and whose intervals
    -- are unioned for a wall-clock figure.
    run_id      TEXT,
    agent       TEXT,
    subagent    TEXT,
    model       TEXT,
    harness     TEXT,
    turn        INTEGER,
    ok          INTEGER,
    -- The runtime's own duration, when it reports one. Stored beside the
    -- observed wall clock and never summed with it — one clock per install is
    -- what makes a Claude hour and a Codex hour comparable.
    reported_ms INTEGER,
    truncated   INTEGER,
    source      TEXT    NOT NULL DEFAULT 'live',
    -- Same idempotency discipline as metric.event_key, and double-duty: this
    -- is also the handle a caller closes an open span by, so the recorder never
    -- has to hold a rowid it hasn't been assigned yet.
    span_key    TEXT    NOT NULL UNIQUE
  );
  -- Every window read is a range over start_ts, optionally narrowed.
  CREATE INDEX metric_span_start   ON metric_span(start_ts);
  CREATE INDEX metric_span_state   ON metric_span(state, start_ts);
  CREATE INDEX metric_span_project ON metric_span(project_id, start_ts);
  -- The union pass walks spans actor by actor in time order. With this index
  -- that is an ordered scan instead of a sort of the whole window.
  CREATE INDEX metric_span_actor   ON metric_span(chat_id, run_id, start_ts);
  -- Partial: the boot sweep asks only for the handful a crash left open, and
  -- this keeps that from scanning a table of millions of closed ones.
  CREATE INDEX metric_span_open    ON metric_span(start_ts) WHERE end_ts IS NULL;
  `,

  // 4 — the per-chat runtime rollup's covering index.
  //
  // `MetricsService.chatRuntime` sums every span in the table grouped by chat,
  // for the figure on each sidebar row. `metric_span_actor` orders by chat but
  // stops at `(chat_id, run_id, start_ts)`, so the sum still had to fetch each
  // row for its `end_ts` — a table lookup per span, on a poll, over the whole
  // ledger. With `end_ts` in the index the query is answered from the index
  // alone and never touches the table.
  `
  CREATE INDEX metric_span_chat ON metric_span(chat_id, end_ts, start_ts);
  `,

  // 5 — durable subApp run output.
  //
  // Runner records have always survived process exit, but their stdout/stderr
  // lived only in RunnerService's in-memory ring. The service deleted that ring
  // on exit, so an immediate exit 1 lost its evidence exactly when it mattered.
  `
  CREATE TABLE runner_line (
    seq       INTEGER PRIMARY KEY,
    runner_id TEXT NOT NULL,
    ts        INTEGER NOT NULL,
    stream    TEXT NOT NULL,
    line      TEXT NOT NULL
  );
  CREATE INDEX runner_line_runner ON runner_line(runner_id, seq);
  `,

  // 6 — issue-triggered chats.
  //
  // `issue` is one row per tracker issue this instance has claimed (the label on
  // the issue is the other half of the lock, the half a second instance sees).
  // `issue_watch` is one row per project: the enrolment baseline and the last
  // poll. Both are JSON bodies validated by zod on read, like `pr`, so a field
  // added later is a schema edit rather than a migration.
  `
  CREATE TABLE issue (
    seq        INTEGER PRIMARY KEY,
    key        TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    body       TEXT NOT NULL
  );
  CREATE INDEX issue_project ON issue(project_id, seq);
  CREATE TABLE issue_watch (
    project_id TEXT PRIMARY KEY,
    body       TEXT NOT NULL
  );
  `,

  // 7 — plugin key/value storage (`ctx.kv`).
  //
  // A table and not a JSON file per plugin, for the reason runner state moved
  // here: a plugin writing a counter on every bus event would be rewriting a
  // whole file per event, and two instances sharing a plugin would race each
  // other's writes. Per-instance (it lives in the STATE root, not config/), so
  // the stable and dev servers each see their own values — the same split as
  // every other table here. `value` is JSON, validated by nobody: it is the
  // plugin's own data and the host only moves it.
  `
  CREATE TABLE plugin_kv (
    plugin     TEXT NOT NULL,
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (plugin, key)
  );
  `,

  // 8 — outbound webhooks.
  //
  // `webhook_subscription` is one JSON body per subscription, like `pr` and
  // `issue`: the filter shape will grow (a new wire event is a new option) and
  // zod on read is how that stays a schema edit rather than a migration.
  //
  // `webhook_delivery` is COLUMNS plus the signed body. Every read is a filter
  // over them — "pending rows due before now" on boot, "this subscription's
  // newest 100" in Settings, "older than seven days" in the sweep — and the
  // body is kept verbatim because a redelivery must re-send the exact bytes the
  // signature was computed over; re-serialising the event could reorder keys
  // and invalidate a signature the receiver already logged.
  //
  // No foreign key to the subscription table, on purpose: deleting a
  // subscription drops its deliveries in the same transaction (see
  // deleteWebhookSubscription), and a constraint here would make the boot
  // resume refuse a row whose subscription a crash deleted a moment earlier.
  `
  CREATE TABLE webhook_subscription (
    seq  INTEGER PRIMARY KEY,
    id   TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL
  );
  CREATE TABLE webhook_delivery (
    seq             INTEGER PRIMARY KEY,
    id              TEXT NOT NULL UNIQUE,
    subscription_id TEXT NOT NULL,
    event_type      TEXT NOT NULL,
    chat_id         TEXT,
    project_id      TEXT,
    status          TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_at         INTEGER,
    last_status     INTEGER,
    last_error      TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    body            TEXT NOT NULL
  );
  CREATE INDEX webhook_delivery_sub     ON webhook_delivery(subscription_id, seq);
  CREATE INDEX webhook_delivery_created ON webhook_delivery(created_at);
  -- Partial: the boot resume asks only for the handful a shutdown left pending.
  CREATE INDEX webhook_delivery_pending ON webhook_delivery(next_at) WHERE status = 'pending';
  `,

  // 9 — OAuth, both roles (docs/plugins.md → "OAuth").
  //
  // PER INSTANCE, like the integration tokens the grants mint: a refresh token
  // ROTATES, so two instances sharing one row would each invalidate the other's
  // rotation and a connector would be logged out by whichever instance it did
  // not talk to last. The same argument keeps `plugin_oauth_token` here rather
  // than in the (shared) secret store, and a flattened secret name built from
  // two hyphenated identifiers would be ambiguous anyway.
  //
  // `oauth_client` is one JSON body per registered connector (RFC 7591's
  // response is open-ended; zod on read keeps new fields a schema edit).
  // Refresh tokens are COLUMNS because every read is a lookup by hash, and
  // the grant is what revocation acts on: one row per approval, holding the
  // id of the access token it currently backs so revoking the grant can
  // revoke that token through the token service.
  //
  // Tokens the plugin flow stores are plaintext by necessity — the host has to
  // send them to the provider — in a database that is already the instance's
  // private state. Authorization codes and the consent nonce are in memory
  // only: they live a minute and ten minutes respectively, and a restart that
  // loses them costs one more click, not a credential.
  `
  CREATE TABLE oauth_client (
    id         TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    body       TEXT NOT NULL
  );
  CREATE TABLE oauth_grant (
    id                TEXT PRIMARY KEY,
    client_id         TEXT NOT NULL,
    scopes            TEXT NOT NULL,
    auth_epoch        INTEGER NOT NULL,
    created_at        INTEGER NOT NULL,
    last_refreshed_at INTEGER,
    revoked_at        INTEGER,
    access_token_id   TEXT
  );
  CREATE INDEX oauth_grant_client ON oauth_grant(client_id);
  CREATE TABLE oauth_refresh_token (
    hash       TEXT PRIMARY KEY,
    grant_id   TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER
  );
  CREATE INDEX oauth_refresh_grant ON oauth_refresh_token(grant_id);
  CREATE TABLE plugin_oauth_token (
    plugin        TEXT NOT NULL,
    name          TEXT NOT NULL,
    access_token  TEXT NOT NULL,
    refresh_token TEXT,
    token_type    TEXT,
    expires_at    INTEGER,
    scopes        TEXT NOT NULL,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (plugin, name)
  );
  `,

  // 10 — token accounting: one row per (turn × model), stamped with the account
  // that paid for it.
  //
  // Its own table, not numeric columns on `metric`: an event row is one COUNT
  // and every existing query is `COUNT(*)`, while a token row is four SUMs and a
  // price. Bolting those onto the event table would leave every row that isn't
  // a turn carrying four NULLs, and every existing chart one forgotten
  // `WHERE category = ...` away from summing tool calls as if they were turns.
  //
  // `subscription_id` is the column the whole view exists for. The chat record
  // only knows its CURRENT account, which a fallback or a manual switch changes
  // mid-chat, so a turn's account can only be known at the moment it ran.
  `
  CREATE TABLE metric_tokens (
    seq             INTEGER PRIMARY KEY,
    ts              INTEGER NOT NULL,
    project_id      TEXT,
    chat_id         TEXT,
    harness         TEXT,
    subscription_id TEXT,
    model           TEXT,
    turn            INTEGER,
    input           INTEGER NOT NULL DEFAULT 0,
    output          INTEGER NOT NULL DEFAULT 0,
    cache_read      INTEGER NOT NULL DEFAULT 0,
    cache_write     INTEGER NOT NULL DEFAULT 0,
    -- NULL, not 0, when the runtime reports no price: a Codex turn is not free,
    -- it is unpriced, and a SUM over a column of zeros would say otherwise.
    cost_usd        REAL,
    source          TEXT    NOT NULL DEFAULT 'live',
    -- (chat, result row, model). The live recorder and the transcript import
    -- derive the same key from the same result row, so the import can re-run —
    -- or race a live turn — without doubling anything.
    usage_key       TEXT    NOT NULL UNIQUE
  );
  CREATE INDEX metric_tokens_ts           ON metric_tokens(ts);
  CREATE INDEX metric_tokens_subscription ON metric_tokens(subscription_id, ts);
  CREATE INDEX metric_tokens_model        ON metric_tokens(model, ts);
  CREATE INDEX metric_tokens_chat         ON metric_tokens(chat_id, ts);
  `,
  // 11 — subscription limit history: every window's reading over time, and the
  // transitions between readings that mean something (a reset, an early reset,
  // a drop inside a window, a moved reset time).
  //
  // Samples and events are separate tables because they are read differently:
  // samples are a dense series the chart draws, events are the sparse log the
  // tab exists to surface. Deriving events at query time from samples would mean
  // re-running the classifier over every read, and keeping the sampler's state
  // (the previous reading) only in memory would lose it across a restart, which
  // is exactly when a reset tends to slip past unseen.
  //
  // `limit_accounts` carries the account-level facts a window row has no slot
  // for — the plan and Codex's reset-credit count — so a change in either is
  // still detectable after a restart.
  `
  CREATE TABLE limit_samples (
    seq             INTEGER PRIMARY KEY,
    ts              INTEGER NOT NULL,
    subscription_id TEXT    NOT NULL,
    provider        TEXT    NOT NULL,
    window_id       TEXT    NOT NULL,
    title           TEXT    NOT NULL,
    window_minutes  INTEGER,
    percent         REAL    NOT NULL,
    resets_at       INTEGER,
    source          TEXT    NOT NULL DEFAULT 'poll'
  );
  CREATE INDEX limit_samples_window ON limit_samples(subscription_id, window_id, ts);
  CREATE INDEX limit_samples_ts     ON limit_samples(ts);

  CREATE TABLE limit_events (
    seq             INTEGER PRIMARY KEY,
    ts              INTEGER NOT NULL,
    prev_ts         INTEGER,
    subscription_id TEXT    NOT NULL,
    provider        TEXT    NOT NULL,
    window_id       TEXT,
    title           TEXT    NOT NULL,
    kind            TEXT    NOT NULL,
    from_percent    REAL,
    to_percent      REAL,
    prev_resets_at  INTEGER,
    resets_at       INTEGER,
    detail          TEXT
  );
  CREATE INDEX limit_events_ts           ON limit_events(ts);
  CREATE INDEX limit_events_subscription ON limit_events(subscription_id, ts);

  CREATE TABLE limit_accounts (
    subscription_id TEXT PRIMARY KEY,
    provider        TEXT NOT NULL,
    plan_type       TEXT,
    reset_credits   INTEGER,
    updated_at      INTEGER NOT NULL
  );
  `,
  // 12 — how long each token row's turn RAN. A turn is booked when it ends, so
  // without its length a 90-minute turn lands whole in its last hour, and the
  // Limits tab's hourly "what did 1% buy" would put its tokens on the wrong
  // side of every reading it spanned. NULL for rows booked before this existed.
  `
  ALTER TABLE metric_tokens ADD COLUMN duration_ms INTEGER;
  `,
  // 13 — plugin cleanups that have not succeeded yet.
  //
  // A terminal backend's `onChatDeleted` used to be fire-and-forget: if the
  // hypervisor was unreachable at that moment the container it was meant to
  // destroy was orphaned, and nothing ever asked again. A failed (or timed-out)
  // call becomes a row here, retried with backoff and after the plugin's next
  // activation until it succeeds. Per-instance like every table here, because
  // the chat being cleaned up belongs to this instance.
  //
  // `target` is the backend id (one plugin may register several), `hook` the
  // call to repeat. Dropped wholesale when the plugin is uninstalled.
  `
  CREATE TABLE plugin_cleanup (
    plugin      TEXT    NOT NULL,
    target      TEXT    NOT NULL,
    hook        TEXT    NOT NULL,
    chat_id     TEXT    NOT NULL,
    project_id  TEXT,
    attempts    INTEGER NOT NULL,
    last_error  TEXT,
    created_at  INTEGER NOT NULL,
    next_at     INTEGER NOT NULL,
    PRIMARY KEY (plugin, target, hook, chat_id)
  );
  CREATE INDEX plugin_cleanup_due ON plugin_cleanup(next_at);
  `,
  // 14 — an OAuth grant's trust level (see IntegrationTrust). On the grant,
  // not the access token: that token is replaced every hour, and a level the
  // owner set on one would silently drop back to `external` at the next
  // refresh. NULL is `external`, which is what every existing grant was.
  `
  ALTER TABLE oauth_grant ADD COLUMN trust TEXT;
  `,
  // 15 — the integration event feed (services/event-feed.ts). AUTOINCREMENT,
  // not a plain rowid: `seq` IS the poller's cursor, and a plain rowid may hand
  // a pruned tail's numbers out again — a poller holding cursor 900 would then
  // silently skip the next events numbered 901… after a prune emptied the tail.
  `
  CREATE TABLE integration_event (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    type       TEXT    NOT NULL,
    chat_id    TEXT,
    project_id TEXT,
    ts         INTEGER NOT NULL,
    payload    TEXT    NOT NULL
  );
  CREATE INDEX integration_event_ts ON integration_event(ts);
  `,
  // 16 — what this instance last knew about each terminal backend a plugin
  // registered: its label, owner and `fallback` policy.
  //
  // A chat pinned to a backend whose plugin is switched off or uninstalled
  // resolves to NOTHING registered — and the policy was only ever on the
  // registration. A backend that refuses a local fallback (a Mac, whose
  // commands must never reach PowerShell here) would then have been read as
  // the default and handed a local shell at exactly the moment it was gone.
  // Rows outlive the plugin on purpose; nothing deletes them.
  `
  CREATE TABLE terminal_backend (
    id        TEXT    PRIMARY KEY,
    label     TEXT    NOT NULL,
    plugin    TEXT,
    fallback  TEXT    NOT NULL,
    seen_at   INTEGER NOT NULL
  );
  `,
  // 17 — scheduled chats' run state (services/schedule-runner.ts). One row per
  // (project, schedule): the slot last honoured and the chat it started. Here
  // and not in the schedule's file because that file is committed — a stamp
  // rewritten every run would dirty the repo on every fire — and per instance
  // because only one instance fires (see ScheduleRunner.active). JSON body,
  // zod-validated on read, like `issue_watch`.
  `
  CREATE TABLE schedule_state (
    project_id  TEXT NOT NULL,
    schedule_id TEXT NOT NULL,
    body        TEXT NOT NULL,
    PRIMARY KEY (project_id, schedule_id)
  );
  `,
  // 18 — every plugin approval request (`ctx.approvals.request`) and how it
  // ended. The transcript notice is the human-facing record, but a chat can be
  // deleted, and what was approved to run as root on someone's machine must
  // outlive the conversation that asked for it. Nothing deletes these rows —
  // not chat deletion, not plugin uninstall.
  //
  // One row per request, written when it settles (a request still open lives
  // only in memory, on its card). `by` is the account name of the person who
  // answered; NULL for a timeout or a withdrawal.
  `
  CREATE TABLE approval_audit (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id  TEXT    NOT NULL UNIQUE,
    plugin      TEXT    NOT NULL,
    chat_id     TEXT    NOT NULL,
    project_id  TEXT,
    title       TEXT    NOT NULL,
    command     TEXT,
    cwd         TEXT,
    machine     TEXT,
    decision    TEXT    NOT NULL,
    by          TEXT,
    requested_at INTEGER NOT NULL,
    decided_at  INTEGER NOT NULL
  );
  CREATE INDEX approval_audit_plugin ON approval_audit(plugin, decided_at);
  `,
  // 19 — the per-chat runtime rollup now filters on state.
  //
  // `MetricsService.chatRuntime` stopped counting blocked spans (queued,
  // waiting, sleeping), so it reads `state` as well. `metric_span_chat` (4)
  // doesn't carry it, which would turn the index-only sum back into a table
  // lookup per span on every sidebar poll. This replaces it with one that does.
  `
  DROP INDEX IF EXISTS metric_span_chat;
  CREATE INDEX metric_span_chat_state ON metric_span(chat_id, state, end_ts, start_ts);
  `,
  // 20 — spans longer than SPAN_LONG_MS, so a window read can find them
  // without scanning the ledger. See SPAN_LONG_MS for the whole story.
  `
  CREATE INDEX metric_span_long ON metric_span(start_ts) WHERE ${SPAN_LONG_SQL};
  `,
  // 21 — hourly rollups of both ledgers, so a 30- or 90-day Metrics read stops
  // walking hundreds of thousands of raw rows on every click. The whole design
  // (what is exact, why busy time needs segments, who writes what) is in
  // services/metrics-rollup.ts; this is only its storage.
  //
  // CREATED EMPTY, deliberately. Filling them here would put a full pass over
  // both ledgers (1.5M rows on the live install) on the boot path, before
  // `listen()` — the failure boot-path-must-not-scan-metric-span records. The
  // metrics worker builds them in the background instead, and every read falls
  // back to raw rows for any hour at or past `sealed_to` until it has.
  `
  -- One row. Every hour before sealed_to is rolled up and maintained;
  -- sealing_to is the far edge of a seal the worker has started but not yet
  -- committed, so the triggers below already flag changes inside it.
  CREATE TABLE metric_rollup_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    sealed_to  INTEGER NOT NULL,
    sealing_to INTEGER NOT NULL,
    version    INTEGER NOT NULL
  );
  INSERT INTO metric_rollup_state (id, sealed_to, sealing_to, version) VALUES (1, 0, 0, 0);

  -- Usage: one row per hour × every dimension the event ledger filters or
  -- groups on, so any filter + group-by the raw table answers, this answers
  -- too. Columns keep the raw table's names (and its NULLs) so the same
  -- WHERE builder runs against both.
  CREATE TABLE metric_hour (
    hour       INTEGER NOT NULL,
    category   TEXT    NOT NULL,
    identifier TEXT    NOT NULL,
    detail     TEXT,
    project_id TEXT,
    chat_id    TEXT,
    agent      TEXT,
    subagent   TEXT,
    model      TEXT,
    harness    TEXT,
    source     TEXT    NOT NULL,
    n          INTEGER NOT NULL,
    last       INTEGER NOT NULL
  );
  CREATE INDEX metric_hour_hour ON metric_hour(hour);

  -- Runtime: one row per hour × actor × every span dimension. ms is the
  -- attributed time inside the hour, n the spans that STARTED in it (so a
  -- span crossing six hours is counted once), last the latest clipped end.
  CREATE TABLE metric_span_hour (
    id         INTEGER PRIMARY KEY,
    hour       INTEGER NOT NULL,
    chat_id    TEXT,
    run_id     TEXT,
    state      TEXT    NOT NULL,
    identifier TEXT    NOT NULL,
    detail     TEXT,
    project_id TEXT,
    agent      TEXT,
    subagent   TEXT,
    model      TEXT,
    harness    TEXT,
    source     TEXT    NOT NULL,
    ms         INTEGER NOT NULL,
    n          INTEGER NOT NULL,
    last       INTEGER NOT NULL
  );
  CREATE INDEX metric_span_hour_hour ON metric_span_hour(hour, chat_id, run_id);

  -- Busy time. Within one actor-hour, the timeline is cut wherever the set of
  -- active rows changes; a segment is one distinct SET with its total length.
  -- The union of any selection of rows is the sum of the segments that hold
  -- at least one selected row, which is what makes busy time exact for every
  -- filter and group-by (see metrics-rollup.ts).
  CREATE TABLE metric_span_seg (
    id      INTEGER PRIMARY KEY,
    hour    INTEGER NOT NULL,
    chat_id TEXT,
    run_id  TEXT,
    dur     INTEGER NOT NULL
  );
  CREATE INDEX metric_span_seg_hour ON metric_span_seg(hour, chat_id, run_id);
  CREATE TABLE metric_span_seg_key (
    row_id INTEGER NOT NULL,
    seg_id INTEGER NOT NULL,
    PRIMARY KEY (row_id, seg_id)
  ) WITHOUT ROWID;

  -- Raw rows changed inside an hour that is already rolled up. Written by the
  -- triggers below, consumed by the worker. A read that finds one below
  -- sealed_to does not trust the rollup at all, so a stale hour is never
  -- served as current.
  CREATE TABLE metric_rollup_dirty (
    kind    TEXT    NOT NULL,
    chat_id TEXT,
    run_id  TEXT,
    lo      INTEGER NOT NULL,
    hi      INTEGER NOT NULL
  );

  -- TRIGGERS rather than a call in MetricsService.flush, because flush is not
  -- the only writer: recoverOpenSpans closes spans at boot, the legacy
  -- migrations rewrite columns, prune deletes. A trigger sees every one of
  -- them, including any added later by someone who never read this. They only
  -- record WHERE something changed; the recompute happens off the main thread.
  CREATE TRIGGER metric_rollup_ins AFTER INSERT ON metric
  WHEN NEW.ts < (SELECT MAX(sealed_to, sealing_to) FROM metric_rollup_state)
  BEGIN
    INSERT INTO metric_rollup_dirty (kind, lo, hi) VALUES ('u', NEW.ts, NEW.ts);
  END;
  CREATE TRIGGER metric_rollup_del AFTER DELETE ON metric
  WHEN OLD.ts < (SELECT MAX(sealed_to, sealing_to) FROM metric_rollup_state)
  BEGIN
    INSERT INTO metric_rollup_dirty (kind, lo, hi) VALUES ('u', OLD.ts, OLD.ts);
  END;
  CREATE TRIGGER metric_rollup_upd AFTER UPDATE ON metric
  WHEN MIN(OLD.ts, NEW.ts) < (SELECT MAX(sealed_to, sealing_to) FROM metric_rollup_state)
  BEGIN
    INSERT INTO metric_rollup_dirty (kind, lo, hi) VALUES ('u', OLD.ts, OLD.ts), ('u', NEW.ts, NEW.ts);
  END;
  -- Spans only matter once CLOSED: an open span is never rolled up (its end
  -- is "now", which moves), so opening one inside a sealed hour changes
  -- nothing until it closes.
  CREATE TRIGGER metric_span_rollup_ins AFTER INSERT ON metric_span
  WHEN NEW.end_ts IS NOT NULL
   AND NEW.start_ts < (SELECT MAX(sealed_to, sealing_to) FROM metric_rollup_state)
  BEGIN
    INSERT INTO metric_rollup_dirty (kind, chat_id, run_id, lo, hi)
    VALUES ('s', NEW.chat_id, NEW.run_id, NEW.start_ts, MAX(NEW.end_ts, NEW.start_ts));
  END;
  CREATE TRIGGER metric_span_rollup_del AFTER DELETE ON metric_span
  WHEN OLD.end_ts IS NOT NULL
   AND OLD.start_ts < (SELECT MAX(sealed_to, sealing_to) FROM metric_rollup_state)
  BEGIN
    INSERT INTO metric_rollup_dirty (kind, chat_id, run_id, lo, hi)
    VALUES ('s', OLD.chat_id, OLD.run_id, OLD.start_ts, MAX(OLD.end_ts, OLD.start_ts));
  END;
  CREATE TRIGGER metric_span_rollup_upd AFTER UPDATE ON metric_span
  WHEN MIN(OLD.start_ts, NEW.start_ts) < (SELECT MAX(sealed_to, sealing_to) FROM metric_rollup_state)
   AND (OLD.end_ts IS NOT NULL OR NEW.end_ts IS NOT NULL)
  BEGIN
    INSERT INTO metric_rollup_dirty (kind, chat_id, run_id, lo, hi)
    SELECT 's', OLD.chat_id, OLD.run_id, OLD.start_ts, MAX(OLD.end_ts, OLD.start_ts)
     WHERE OLD.end_ts IS NOT NULL;
    INSERT INTO metric_rollup_dirty (kind, chat_id, run_id, lo, hi)
    SELECT 's', NEW.chat_id, NEW.run_id, NEW.start_ts, MAX(NEW.end_ts, NEW.start_ts)
     WHERE NEW.end_ts IS NOT NULL;
  END;
  `,
  TRANSCRIPT_CLAIMS_DDL, // 22 — see store/transcript-claims.ts
  PR_FLOW_DDL, // 23 — see store/pr-flow.ts
  CHAT_WAKE_DDL, // 24 — see store/chat-wake-ddl.ts
];

/** Schema version a database must be at for this build to use it. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * A state database handle: lazily opened, statement-cached, transaction-aware.
 *
 * Lazy because `new Store(dir)` is synchronous and ~40 tests construct one for a
 * temp dir they may never write to; creating a WAL database (three files) per
 * construction would be pure waste. The handle opens on first real use.
 */
export interface StateDbOptions {
  /**
   * Open read-only, never migrate, never write. The metrics worker's query
   * connection (services/metrics-worker.ts): it runs on another thread against
   * a file the main thread owns, so a schema step or a stray write from there
   * would race the owner. The main thread migrates before the worker starts;
   * a reader that finds any other version refuses to open rather than read
   * tables whose shape it does not know.
   */
  readOnly?: boolean;
  /**
   * Run `PRAGMA optimize` when this handle closes (see {@link StateDb.close}).
   * Only the main thread's handle sets it: it is the one that lives for the
   * process and sees the whole workload the planner should be tuned for.
   */
  optimizeOnClose?: boolean;
}

export class StateDb {
  readonly file: string;
  private db: DatabaseSync | null = null;
  private readonly stmts = new Map<string, StatementSync>();
  private txDepth = 0;

  constructor(
    private readonly dataDir: string,
    private readonly opts: StateDbOptions = {},
  ) {
    this.file = stateDbPath(dataDir);
  }

  /** The state root this handle's file lives in — what a worker re-opens. */
  get root(): string {
    return this.dataDir;
  }

  /** Whether the handle is open. Used by tests and by `close()`'s idempotence. */
  get isOpen(): boolean {
    return this.db !== null;
  }

  /** Open (if needed), apply pragmas, bring the schema up to date. Idempotent. */
  open(): DatabaseSync {
    if (this.db) return this.db;
    if (this.opts.readOnly) return this.openReadOnly();
    mkdirSync(this.dataDir, { recursive: true });
    const db = new DatabaseSync(this.file);
    // WAL is the whole reason two processes can now share a state root at all:
    // a reader gets a consistent snapshot instead of whatever half-written bytes
    // the other instance's rewrite happened to leave. InspectService opens the
    // INSTALLED instance's store from dev (services/container.ts, `makeStore`)
    // and used to read JSON files mid-rename to do it.
    db.exec("PRAGMA journal_mode = WAL");
    // NORMAL, not FULL: a WAL checkpoint still fsyncs, so the loss window is the
    // last commits before an OS-level crash — not a process crash. Paying an
    // fsync per checkpoint/terminal-line write to narrow that is the wrong trade
    // for a local dev tool that writes thousands of rows a minute.
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    // Cross-PROCESS contention is real here (dev, stable, and the migration
    // script can all hold the same file). Without this a writer that finds the
    // lock held fails instantly with SQLITE_BUSY instead of waiting the ~ms it
    // takes the other side to commit.
    db.exec("PRAGMA busy_timeout = 5000");
    this.db = db;
    try {
      this.migrate(db);
    } catch (err) {
      // A half-migrated handle must not be left behind for the next caller to
      // find "already open" and use at the wrong schema version.
      this.close();
      throw err;
    }
    return db;
  }

  private openReadOnly(): DatabaseSync {
    const db = new DatabaseSync(this.file, { readOnly: true });
    // A reader still waits rather than failing when a checkpoint briefly holds
    // the lock it needs to open its snapshot.
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (Number(row.user_version ?? 0) !== MIGRATIONS.length) {
      db.close();
      throw new Error(
        `${this.file} is at schema version ${row.user_version}, expected ${MIGRATIONS.length}; ` +
          `a read-only handle never migrates, so the owner must open it first.`,
      );
    }
    this.db = db;
    return db;
  }

  /**
   * Apply pending schema steps. `user_version` counts the steps already run, so
   * an existing database only pays for what's new.
   */
  private migrate(db: DatabaseSync): void {
    const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
    const at = Number(row.user_version ?? 0);
    if (at > MIGRATIONS.length) {
      throw new Error(
        `${this.file} is at schema version ${at}, but this build only knows ${MIGRATIONS.length}.\n` +
          `  It was written by a NEWER Dispatch. Update this checkout rather than downgrading the data.`,
      );
    }
    for (let v = at; v < MIGRATIONS.length; v++) {
      // Each step is one transaction: an interrupted upgrade leaves the database
      // at the last version that fully landed, never half-way through one.
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(MIGRATIONS[v]!);
        // Interpolated, not bound: PRAGMA does not accept parameters. `v` is a
        // loop counter over a literal array, never user input.
        db.exec(`PRAGMA user_version = ${v + 1}`);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  /** A cached prepared statement. Re-preparing per call is the dominant cost. */
  prepare(sql: string): StatementSync {
    const hit = this.stmts.get(sql);
    if (hit) return hit;
    const stmt = this.open().prepare(sql);
    this.stmts.set(sql, stmt);
    return stmt;
  }

  exec(sql: string): void {
    this.open().exec(sql);
  }

  /**
   * Run `fn` against ONE consistent snapshot of the database.
   *
   * A metrics read is several statements — a raw edge, the rolled-up middle,
   * the rollup's own frontier — and with the rollup worker committing on
   * another connection, two statements in autocommit can see two different
   * databases: the frontier from before a seal and the rows from after it.
   * A deferred transaction pins every statement to the snapshot of the first.
   *
   * Inside an open transaction it just runs `fn`: that one already is a
   * snapshot.
   */
  read<T>(fn: () => T): T {
    const db = this.open();
    if (this.txDepth > 0) return fn();
    db.exec("BEGIN DEFERRED");
    this.txDepth = 1;
    try {
      return fn();
    } finally {
      this.txDepth = 0;
      try {
        db.exec("COMMIT");
      } catch {
        // A read transaction has nothing to commit; COMMIT failing means it was
        // already ended, and there is nothing to report.
      }
    }
  }

  /**
   * Run `fn` inside a write transaction, nesting-safe.
   *
   * IMMEDIATE rather than the default deferred: a transaction that starts as a
   * reader and only later wants the write lock can deadlock against another
   * process doing the same, and SQLite resolves that by failing one of them with
   * SQLITE_BUSY that no busy_timeout will clear.
   *
   * `fn` must be SYNCHRONOUS. That's not a limitation to work around — it's what
   * makes read-modify-write callers (upsertPrRecord, syncWorktreeRecords) atomic
   * against other in-process callers with no mutex at all: there is no await
   * point for anyone else's turn to interleave at.
   */
  tx<T>(fn: () => T): T {
    const db = this.open();
    if (this.txDepth > 0) {
      // Already inside one. Joining it (rather than nesting a SAVEPOINT) keeps
      // the whole thing one atomic unit, which is what every caller here wants.
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    db.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // A failed ROLLBACK means the transaction is already gone (SQLite rolled
        // it back itself on a fatal error). Reporting THAT would bury the real
        // error the caller needs to see.
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  /**
   * Close the handle. Idempotent, and NOT terminal — the next call reopens.
   *
   * Load-bearing on Windows, where `rm(dir, { recursive: true })` fails EPERM
   * while any file under it is open: SQLite opens without FILE_SHARE_DELETE, so
   * an unclosed handle turns every store test's teardown into a failure, and the
   * installed app's `data/` into a directory the updater can't move aside.
   *
   * Reopening rather than throwing afterwards is deliberate. Shutdown is racy by
   * nature — a fire-and-forget `patchChat` can land after `dispose()` — and a
   * store that throws "closed" would turn those stragglers into unhandled
   * rejections that kill the process on the way out. Reopening costs one file
   * handle nobody will use again; the alternative costs a clean exit.
   */
  close(): void {
    if (!this.db) return;
    // Statements hold references into the connection; dropping them first keeps
    // close() from failing on a still-live statement.
    this.stmts.clear();
    if (this.opts.optimizeOnClose && !this.opts.readOnly) {
      // SQLite's own advice: optimize as a connection closes, when it knows
      // which tables this workload actually queried. The live store had NO
      // sqlite_stat1 at all, so the planner guessed — and guessed wrong on the
      // metrics reads (see metric-span-window-reads-need-subselect-not-or).
      // Once stats exist this is ~0 ms; the first time it samples (~1 s on the
      // live ledger), which is why it is here on shutdown and not on open,
      // where it would sit on the boot path. The metrics worker separately
      // runs a FULL analyze of the metric tables once, because a sampled
      // estimate of `metric_span_state` came out 150x too selective.
      try {
        this.db.exec("PRAGMA optimize");
      } catch {
        /* advisory: a failed optimize must never fail a shutdown */
      }
    }
    try {
      this.db.close();
    } finally {
      this.db = null;
      this.txDepth = 0;
    }
  }
}

/* ------------------------------------------------------- the legacy tree */

/**
 * The JSON/JSONL state the SQLite tables replaced.
 *
 * MIRROR: `LEGACY_STATE_ENTRIES` in tools/app/paths.mjs, which the migration
 * script reads. Two lists because one is TypeScript the server bundles and the
 * other is a standalone `.mjs` tool — the same reason `paths.mjs` already
 * mirrors `launch.py`. Keep them in step; both are intentionally tiny.
 */
export const LEGACY_STATE_ENTRIES = [
  "runners.json",
  "mcp-ports.json",
  "worktrees.json",
  "terminals.json",
  "terminals",
  "prs.json",
  "checkpoints.json",
] as const;

/**
 * Legacy state files still present in `dataDir` — the signal that a store has
 * data the database doesn't.
 *
 * Deliberately NOT wired to an auto-migration. A 73-second silent pause during
 * boot, on data nobody has a second copy of, is the wrong way to learn that
 * something ran: the caller ({@link assertStateMigrated}) refuses to start and
 * names the script instead.
 */
export function findLegacyState(dataDir: string): string[] {
  return LEGACY_STATE_ENTRIES.filter((name) => existsSync(join(dataDir, name)));
}

/**
 * `_migration` — `tools/app/migrate-store.mjs`'s bookkeeping: one row per unit
 * it has copied, plus {@link MIGRATION_COMPLETE_UNIT} once the whole run
 * verified.
 *
 * Defined HERE, in the module that reads it, even though only the script writes
 * it. The guard below is the one thing standing between a user and a silently
 * half-migrated store; a second copy of this DDL in a standalone `.mjs` is
 * exactly the kind of duplicate that drifts and is only discovered by the
 * failure it was supposed to prevent.
 */
export const MIGRATION_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS _migration (
    unit    TEXT PRIMARY KEY,
    rows    INTEGER NOT NULL,
    sha256  TEXT NOT NULL,
    done_at INTEGER NOT NULL
  )
`;

/**
 * `_migration.unit` value the script writes AFTER its verify passes — and clears
 * again the moment a later run starts writing.
 */
export const MIGRATION_COMPLETE_UNIT = "@complete";

/**
 * Did a migration of this database actually FINISH?
 *
 * The existence of `state.db` proves nothing: the script creates it before it
 * copies the first row, so a run killed halfway leaves a real, openable, PARTLY
 * POPULATED database. Booting off that with the legacy JSON still on disk would
 * silently hide every rollback point the interrupted unit hadn't reached yet —
 * no error, just an empty checkpoint list next to a 2.4 MB file full of them.
 *
 * Read-only, so asking the question can't create the thing being asked about.
 * Any failure to answer counts as NOT complete: the only caller already knows
 * there is un-migrated JSON on disk, and in that state "couldn't tell" must
 * never read as "fine".
 */
function migrationFinished(dbFile: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const table = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = '_migration'")
      .get();
    if (!table) return false;
    return (
      db.prepare("SELECT 1 AS ok FROM _migration WHERE unit = ?").get(MIGRATION_COMPLETE_UNIT) !==
      undefined
    );
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch { /* nothing useful to do with a close failure on a read-only probe */
    }
  }
}

/**
 * Refuse to start on a state root whose JSON hasn't been fully migrated.
 *
 * Only fires when legacy files are actually present. Once they're gone
 * (`--prune`) there is nothing to be inconsistent with — and while they're still
 * there beside a FINISHED migration, that's the documented rollback path, not a
 * problem: delete `state.db` and the old tree boots again unchanged.
 */
export function assertStateMigrated(dataDir: string): void {
  const legacy = findLegacyState(dataDir);
  if (legacy.length === 0) return; // fresh install, or already pruned
  const dbFile = stateDbPath(dataDir);
  const started = existsSync(dbFile);
  if (started && migrationFinished(dbFile)) return;
  throw new Error(
    (started
      ? `This state root has a migration that never finished:\n` +
        `  ${dataDir}\n` +
        `  ${STATE_DB_FILENAME} exists but carries no completed-and-verified marker, so it\n` +
        `  may be missing rows the JSON below still holds. Booting off it would hide them.\n` +
        `  still on disk: ${legacy.join(", ")}\n\n` +
        `Finish it — the run RESUMES from where it stopped:\n`
      : `This state root predates the SQLite store and has not been migrated:\n` +
        `  ${dataDir}\n` +
        `  found: ${legacy.join(", ")}\n\n` +
        `Migrate it (the source is COPIED, never modified):\n`) +
      `  pnpm app:migrate-store -- --source "${dataDir}" --dry-run\n` +
      `  pnpm app:migrate-store -- --source "${dataDir}"\n`,
  );
}
