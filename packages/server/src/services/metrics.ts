/**
 * MetricsService — the append-only usage ledger behind the Metrics view.
 *
 * ONE row per thing an agent actually reached for: a tool call, a manager MCP
 * endpoint, a skill, a third-party MCP tool, a durable memory that was surfaced
 * or recalled, a block of project instructions that got injected. Each row
 * carries WHO (agent/subagent/model/runtime), WHERE (project/chat) and WHEN, so
 * one table answers both "which agent leans on which tool" and "is anyone
 * actually reading these memories".
 *
 * It lives in the STATE database (`metric` table, migration 2) rather than in a
 * file of its own — same connection, same migration list, same close-before-you-
 * delete story on Windows. The aggregation SQL lives HERE rather than on `Store`
 * because it stores no entity and reads nothing whole; see `Store.stateDb`.
 *
 * WRITES ARE BUFFERED. `record()` pushes onto an in-memory queue and returns; a
 * timer flushes the queue in one transaction. A tool call must never wait on an
 * fsync, and telemetry must never be able to fail a turn — every path here
 * swallows its own errors.
 *
 * IDEMPOTENCY. Every row carries a derived `event_key` under a UNIQUE index and
 * inserts are `INSERT OR IGNORE`, so re-importing a transcript, or a live
 * recording racing the one-time backfill, can only ever produce one row.
 */
import {
  METRIC_ACTIVITY_CLASS_LABELS,
  METRIC_MAX_BUCKETS,
  METRIC_OTHER_KEY,
  METRIC_STATES,
  METRIC_STATE_LABELS,
  activityClass,
  resolveBucket,
  type ChatRuntimeResponse,
  type MetricActivityClass,
  type MetricDimension,
  type MetricEvent,
  type MetricFacetsResponse,
  type MetricFilter,
  type MetricQueryInput,
  type MetricSeriesResponse,
  type MetricSource,
  type MetricSpan,
  type MetricSpanDimension,
  type MetricSpanFacetsResponse,
  type MetricSpanFilter,
  type MetricSpanQueryInput,
  type MetricSpanSeriesResponse,
  type MetricSpanSummary,
  type MetricSpanTotalsResponse,
  type MetricState,
  type MetricTotalsResponse,
  LEGACY_MANAGER_SERVER,
  LEGACY_MANAGER_TOOL_PREFIX,
  MANAGER_TOOL_CATEGORY,
  MANAGER_TOOL_NAMES,
  managerToolQualifiedName,
} from "@dispatch/shared";
import {
  SPAN_COLUMN,
  SPAN_DIMENSIONS,
  bucketStart,
  distributeSpan,
  spanKey,
  unionByGroup,
  unionUnder,
  type UnionRow,
} from "./metrics-spans.js";
import { SPAN_LONG_MS, SPAN_LONG_SQL, type StateDb } from "../store/db.js";
import { HOUR_MS, floorHour, invalidateRollups, rollupFrontier } from "./metrics-rollup.js";
import { logger } from "../log.js";

const log = logger("metrics");

/**
 * The states that are the agent actually running — everything outside the
 * `blocked` class. Derived from the shared class map rather than listed, so a
 * state re-classified there moves in or out of the sidebar figure with it.
 */
const RUNNING_STATES: readonly MetricState[] = METRIC_STATES.filter(
  (s) => activityClass(s) !== "blocked",
);

/** How long a partly-filled write buffer waits before it's flushed. */
const FLUSH_INTERVAL_MS = 1_000;
/** Flush immediately once the buffer reaches this many rows. */
const FLUSH_AT_ROWS = 250;
/**
 * Hard cap on the buffer. If flushing keeps failing (a locked file, a full
 * disk) we drop the OLDEST rows rather than grow without bound — losing
 * telemetry is survivable, exhausting the heap is not.
 */
const MAX_BUFFERED_ROWS = 20_000;
/** Widest window a `facets` call will offer values for, per dimension. */
const FACET_LIMIT = 200;

/**
 * Wire dimension → ledger column. One map, so a dimension can't be filterable
 * but not groupable — and so no caller can put a raw string where a column name
 * goes. Every SQL fragment below indexes through this; the VALUES are always
 * bound, never interpolated.
 */
const COLUMN: Record<MetricDimension, string> = {
  category: "category",
  identifier: "identifier",
  projectId: "project_id",
  chatId: "chat_id",
  agent: "agent",
  subagent: "subagent",
  model: "model",
  harness: "harness",
  detail: "detail",
  source: "source",
};

const DIMENSIONS = Object.keys(COLUMN) as MetricDimension[];

/** Every dimension column of the event ledger — the rollup's key, and what a
 * usage read's source selects so any filter or group-by can run over it. */
const USAGE_COLUMNS = "category, identifier, detail, project_id, chat_id, agent, subagent, model, harness, source";

/**
 * Dimensions the filter UI does NOT offer as a pick-list. Both are unbounded —
 * every tool name that ever ran, every chat that ever existed — so the UI
 * narrows them by typing instead, and computing 200 facet values for them on
 * every page load would be pure waste.
 */
const UNFACETED: ReadonlySet<MetricDimension> = new Set<MetricDimension>(["identifier", "chatId"]);

const INSERT_SQL = `
INSERT OR IGNORE INTO metric
  (ts, category, identifier, detail, project_id, chat_id, agent, subagent, model, harness, turn, ok, source, event_key)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`;

const INSERT_SPAN_SQL = `
INSERT OR IGNORE INTO metric_span
  (start_ts, end_ts, state, identifier, detail, project_id, chat_id, run_id, agent, subagent,
   model, harness, turn, ok, reported_ms, truncated, source, span_key)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`;

/**
 * Close an open span.
 *
 * `AND end_ts IS NULL` is what makes closing idempotent: a duplicate close, or a
 * transcript import re-deriving a span the live recorder already finished, is a
 * no-op rather than a rewrite. `MAX(start_ts, ?)` refuses to record a negative
 * duration — a close whose timestamp precedes its open means the clock moved,
 * not that time ran backwards.
 */
const CLOSE_SPAN_SQL = `
UPDATE metric_span
   SET end_ts      = MAX(start_ts, ?),
       ok          = COALESCE(?, ok),
       reported_ms = COALESCE(?, reported_ms)
 WHERE span_key = ? AND end_ts IS NULL
`;

/**
 * `metric_meta` key holding the last flush's wall clock.
 *
 * The only thing crash recovery has to go on. A span left open by a process
 * that died is closed at this stamp rather than at boot time, so a crash on
 * Friday doesn't read as a tool call that ran all weekend.
 */
const SPAN_HEARTBEAT_KEY = "span.heartbeat";

/**
 * `metric_meta` key recording that {@link MetricsService.migrateLegacyManagerDetail}
 * has finished on this database.
 *
 * It is a watermark rather than "the WHERE matches nothing the second time"
 * because those two are only the same when the WHERE is cheap to evaluate, and
 * for `metric_span` it is not: `identifier` carries no index, so each of the 62
 * per-tool UPDATEs is a full scan of the table. On a 367k-row `metric_span`
 * that measured 5.7 SECONDS of synchronous, event-loop-blocking work — paid on
 * EVERY boot, before `app.listen()`, and growing with the metric history. It
 * was a large part of installs timing out at `launch.py`'s 60s start deadline.
 *
 * Once-only is safe because nothing writes the legacy spellings any more:
 * `classifyTool` forward-maps the old name at ingest, and the transcript
 * backfill that could import historical rows is itself watermarked by
 * `BACKFILL_VERSION` and never re-runs where it has already completed.
 */
const MANAGER_DETAIL_MIGRATION_KEY = "migration.managerDetail";

/**
 * Span dimensions the filter UI does NOT offer as a pick-list — unbounded sets
 * the UI narrows by typing instead. Same three reasons as {@link UNFACETED},
 * plus `runId`: there is one value per subagent run ever spawned.
 */
const SPAN_UNFACETED: ReadonlySet<MetricSpanDimension> = new Set<MetricSpanDimension>([
  "identifier",
  "chatId",
  "runId",
]);

/**
 * Distinct ACTORS — chats plus the subagent runs inside them.
 *
 * `char(31)` is a unit separator: it cannot occur in a chat id or a tool_use id,
 * so two different pairs can never concatenate into the same string. Counting
 * distinct chats and distinct runs separately would answer neither question.
 */
const ACTOR_COUNT_SQL = "COUNT(DISTINCT COALESCE(chat_id, '') || char(31) || COALESCE(run_id, ''))";

/**
 * The identity of an event, for dedup. Built from the fields that make two
 * recordings the SAME occurrence rather than two similar ones.
 *
 * A tool call has a natural key — the runtime's `toolUseId`, unique within its
 * chat — which is exactly what makes re-importing a transcript safe. Rows with
 * no such id (a memory surface, an instruction injection) fall back to their
 * coordinates plus the timestamp: that collapses a genuine double-record within
 * one millisecond and keeps everything else distinct.
 */
export function eventKey(
  event: Pick<MetricEvent, "category" | "identifier" | "chatId" | "detail"> & { ts: number },
  toolUseId?: string,
): string {
  const chat = event.chatId ?? "-";
  if (toolUseId) return `${event.category}:${chat}:${toolUseId}`;
  return `${event.category}:${chat}:${event.identifier}:${event.detail ?? "-"}:${event.ts}`;
}

/** A row on the way in: the event, plus the natural id that makes it dedupable. */
export interface MetricInput extends Omit<MetricEvent, "id" | "ts" | "source" | "eventKey"> {
  /** Defaults to now when omitted — which every live call site does. */
  ts?: number;
  source?: MetricEvent["source"];
  /** The runtime's tool_use id, when this row came from a tool call. */
  toolUseId?: string;
}

/**
 * A span on the way in.
 *
 * `endTs` is normally omitted — a live recorder opens a span when the work
 * starts and closes it by key when the work ends, because at open time nobody
 * knows how long a shell command will take. A caller that already knows the
 * whole extent (a transcript import; a tool whose call and result arrived in
 * the same tick) passes both and the span is written closed.
 */
export interface MetricSpanInput
  extends Omit<MetricSpan, "id" | "startTs" | "endTs" | "source" | "spanKey" | "truncated"> {
  /** Defaults to now when omitted — which every live call site does. */
  startTs?: number;
  /** Set only when the span's end is already known. */
  endTs?: number | null;
  source?: MetricSource;
  /** The runtime's tool_use id, when this span is one tool call. */
  toolUseId?: string;
  /** Override the derived key. The transcript import supplies its own. */
  spanKey?: string;
}

/** A buffered span row, mutable until it is flushed. */
interface BufferedSpan {
  startTs: number;
  endTs: number | null;
  state: MetricState;
  identifier: string;
  detail?: string;
  projectId?: string;
  chatId?: string;
  runId?: string;
  agent?: string;
  subagent?: string;
  model?: string;
  harness?: string;
  turn?: number;
  ok?: boolean;
  reportedMs?: number;
  source: MetricSource;
  spanKey: string;
}

/** A close waiting to be applied to a span already on disk. */
interface BufferedClose {
  endTs: number;
  ok?: boolean;
  reportedMs?: number;
}

export interface MetricsServiceDeps {
  /** The state database. Shared with `Store` — same file, same connection. */
  db: StateDb;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Buffer flush cadence; 0 disables the timer so tests flush by hand. */
  flushMs?: number;
}

/** A `ts >= ? AND ts < ?` window plus its narrowing clauses and bind values. */
interface Where {
  sql: string;
  params: (string | number)[];
}

/** The `clipped` CTE a span read opens with; `mid` is the rolled-up stretch
 * `[h1, h2)` when the read is mixed, null when it is raw throughout. */
interface SpanPlan extends Where {
  mid: { h1: number; h2: number } | null;
}

/**
 * Where a metric row lands when it names a Dispatch tool that no longer exists.
 *
 * Not a category: the tool is gone, so it has none. A distinct label keeps those
 * rows countable without pretending they belong somewhere.
 */
export const RETIRED_TOOL_DETAIL = "(retired)";

/**
 * SQL string literal. Only ever applied to registry constants, never to user
 * input — but written out rather than interpolated bare so the next person to
 * reach for this helper doesn't have to work that out.
 */
function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export class MetricsService {
  private readonly db: StateDb;
  private readonly now: () => number;
  private readonly flushMs: number;
  private buffer: MetricInput[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Rows dropped because the buffer overflowed a persistently failing flush. */
  private dropped = 0;
  /** Spans not yet inserted, in insertion order. */
  private spanBuffer: BufferedSpan[] = [];
  /**
   * The same rows by key, so a close arriving before the flush edits the row in
   * place instead of queueing an UPDATE against one that isn't there yet. Most
   * tool calls finish inside a flush interval, so most spans are written once,
   * complete, and never cost a second statement.
   */
  private spanPending = new Map<string, BufferedSpan>();
  /** Closes for spans already on disk, applied as UPDATEs on the next flush. */
  private spanCloses = new Map<string, BufferedClose>();
  /** Keys this process opened and hasn't closed — what the heartbeat is for. */
  private readonly openKeys = new Set<string>();
  private readonly memos = new Map<string, { stamp: string; value: unknown }>();

  constructor(deps: MetricsServiceDeps) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
    this.flushMs = deps.flushMs ?? FLUSH_INTERVAL_MS;
  }

  /**
   * Close out the previous process's open spans, then arm the flush timer. The
   * database itself opens lazily on first use (see `StateDb`), so there is
   * nothing to connect here.
   *
   * Recovery runs BEFORE the timer and before any session can open a span, so
   * it can safely treat every open row in the table as abandoned.
   */
  start(): void {
    try {
      const recovered = this.recoverOpenSpans();
      if (recovered > 0) {
        log.info("closed spans left open by a crash", { spans: recovered });
      }
    } catch (err) {
      log.error("span recovery failed", { err });
    }
    if (this.timer || this.flushMs <= 0) return;
    this.timer = setInterval(() => this.tick(), this.flushMs);
    // Never hold the process open just to write telemetry.
    this.timer.unref?.();
  }

  /**
   * One timer beat: write what's buffered, and keep the heartbeat moving while
   * anything is still open even when there was nothing to write. An idle agent
   * asleep in `wait` for an hour buffers nothing for that hour — and is exactly
   * the span crash recovery must not truncate back to the start of it.
   */
  private tick(): void {
    this.flush();
    if (this.openKeys.size > 0) this.stampHeartbeat();
  }

  /**
   * Flush what's buffered and disarm. Does NOT close the database — `Store`
   * owns that handle and closes it in its own teardown.
   */
  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // A clean shutdown KNOWS when its open spans ended: now. Leaving them for
    // the next boot's recovery sweep would mark perfectly good measurements
    // `truncated` and clamp them back to the last heartbeat.
    const at = this.now();
    for (const key of [...this.openKeys]) this.closeSpan(key, at);
    this.flush();
  }

  /**
   * Buffer one row. Returns immediately — nothing on a turn's hot path waits on
   * the disk. `ts` defaults to now.
   *
   * Returns the rows written IF this call tripped the size cap, else 0. Live
   * callers ignore that; a bulk importer totalling its own writes must not (see
   * {@link recordMany}).
   */
  record(event: MetricInput): number {
    this.buffer.push(event.ts === undefined ? { ...event, ts: this.now() } : event);
    return this.buffer.length >= FLUSH_AT_ROWS ? this.flush() : 0;
  }

  /**
   * Buffer several rows at once (one injection that names ten memories, one
   * chat's whole transcript).
   *
   * Returns what an auto-flush wrote ON THE WAY THROUGH. That return value is
   * the whole reason this isn't a bare loop: a batch longer than the size cap
   * flushes mid-way, and a caller that only counted its own trailing `flush()`
   * reported a fraction of what it actually imported — the first transcript
   * import claimed 1,616 rows for a ledger holding 55,116.
   */
  recordMany(events: readonly MetricInput[]): number {
    let written = 0;
    for (const e of events) written += this.record(e);
    return written;
  }

  /**
   * Write the buffer in one transaction. Called on the timer, at the size cap,
   * on dispose, and at the top of every read — so a chart never omits a number
   * that is already in memory but not yet on disk.
   *
   * Returns rows actually WRITTEN, which can be fewer than were offered:
   * `INSERT OR IGNORE` drops duplicates silently. That's the dedup working, not
   * an error.
   */
  flush(): number {
    if (this.buffer.length === 0 && this.spanBuffer.length === 0 && this.spanCloses.size === 0) {
      return 0;
    }
    const rows = this.buffer;
    const spans = this.spanBuffer;
    const closes = this.spanCloses;
    this.buffer = [];
    this.spanBuffer = [];
    this.spanPending.clear();
    this.spanCloses = new Map();
    try {
      return this.db.tx(() => {
        const insert = this.db.prepare(INSERT_SQL);
        let written = 0;
        for (const row of rows) {
          const ts = row.ts ?? this.now();
          const res = insert.run(
            ts,
            row.category,
            row.identifier,
            row.detail ?? null,
            row.projectId ?? null,
            row.chatId ?? null,
            row.agent ?? null,
            row.subagent ?? null,
            row.model ?? null,
            row.harness ?? null,
            row.turn ?? null,
            row.ok === undefined ? null : row.ok ? 1 : 0,
            row.source ?? "live",
            eventKey({ ...row, ts }, row.toolUseId),
          );
          written += Number(res.changes ?? 0);
        }
        if (spans.length) {
          const insertSpan = this.db.prepare(INSERT_SPAN_SQL);
          for (const s of spans) {
            const res = insertSpan.run(
              s.startTs,
              s.endTs,
              s.state,
              s.identifier,
              s.detail ?? null,
              s.projectId ?? null,
              s.chatId ?? null,
              s.runId ?? null,
              s.agent ?? null,
              s.subagent ?? null,
              s.model ?? null,
              s.harness ?? null,
              s.turn ?? null,
              s.ok === undefined ? null : s.ok ? 1 : 0,
              s.reportedMs ?? null,
              null,
              s.source,
              s.spanKey,
            );
            written += Number(res.changes ?? 0);
          }
        }
        // Closes are applied AFTER the inserts in the same transaction, so a
        // span opened and closed across a flush boundary lands in either order
        // of arrival with the same result.
        if (closes.size) {
          const close = this.db.prepare(CLOSE_SPAN_SQL);
          for (const [key, c] of closes) {
            close.run(c.endTs, c.ok === undefined ? null : c.ok ? 1 : 0, c.reportedMs ?? null, key);
          }
        }
        this.setMeta(SPAN_HEARTBEAT_KEY, String(this.now()));
        return written;
      });
    } catch (err) {
      // Put them back, so a transient failure (a busy lock) doesn't lose them —
      // but BOUNDED, so a persistent one can't eat the heap. Oldest go first:
      // recent activity is the part anyone is actually looking at.
      this.buffer = [...rows, ...this.buffer];
      if (this.buffer.length > MAX_BUFFERED_ROWS) {
        const overflow = this.buffer.length - MAX_BUFFERED_ROWS;
        this.buffer = this.buffer.slice(overflow);
        this.dropped += overflow;
      }
      this.spanBuffer = [...spans, ...this.spanBuffer];
      if (this.spanBuffer.length > MAX_BUFFERED_ROWS) {
        const overflow = this.spanBuffer.length - MAX_BUFFERED_ROWS;
        this.spanBuffer = this.spanBuffer.slice(overflow);
        this.dropped += overflow;
      }
      for (const s of this.spanBuffer) this.spanPending.set(s.spanKey, s);
      // A close recorded WHILE this flush was failing is newer than the one it
      // is being merged with, so it wins.
      for (const [key, c] of closes) if (!this.spanCloses.has(key)) this.spanCloses.set(key, c);
      log.error("metrics flush failed", { err });
      return 0;
    }
  }

  /* ------------------------------------------------------------- meta */

  /** Read a `metric_meta` value (the backfill watermark). */
  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM metric_meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined;
    return row?.value ?? null;
  }

  /** Write a `metric_meta` value. */
  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO metric_meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  /**
   * Re-file historical manager rows onto their category.
   *
   * Before the split, a Dispatch tool call was stored as
   * `{category:"manager", identifier:"create_pr", detail:"manager"}` — `detail`
   * was the SERVER, and there was one. Now it is the CATEGORY. Grouping the
   * Metrics view by `identifier` was always fine (the bare tool name never
   * changed), but grouping by `detail` showed a permanent legacy `manager`
   * bucket sitting alongside the eight real ones: the same `create_pr` calls
   * split across two series with the rename as the fault line.
   *
   * WHY NOT THE BACKFILL. `classifyTool` forward-maps the old NAME, which covers
   * anything imported from here on — but the transcript import is watermarked by
   * `BACKFILL_VERSION` and never re-runs on an install that already completed it,
   * and its INSERT is `OR IGNORE` on `event_key`, so a re-import could not update
   * an existing row's `detail` even if it did run. Rows already on disk need an
   * UPDATE, and this is it.
   *
   * RETIRED TOOLS MOVE TOO, onto {@link RETIRED_TOOL_DETAIL}. A first version
   * looped the registry and matched on `identifier`, which left every row for a
   * tool that has since been deleted — `wait_for_pr`, removed days before this
   * shipped — sitting under the old server name forever. That is the ninth
   * bucket this exists to remove, just smaller, and it would never have emptied.
   * Their real category is genuinely unknown, so they get an honest label rather
   * than a guessed one.
   *
   * Runs AT MOST ONCE per database, gated on {@link MANAGER_DETAIL_MIGRATION_KEY}.
   * The statements are still individually idempotent — the WHEREs only match
   * rows carrying the retired spellings, and a migrated row no longer does — but
   * idempotent is not the same as free, and re-proving it cost seconds of a
   * blocked event loop on every boot. See the watermark for the measurement.
   *
   * Returns how many rows moved ACROSS BOTH TABLES, for the boot log; 0 once the
   * watermark is set, which is also what a clean re-run would have returned.
   */
  migrateLegacyManagerDetail(): number {
    if (this.getMeta(MANAGER_DETAIL_MIGRATION_KEY)) return 0;
    // One statement, so a row is classified exactly once: a per-tool loop plus a
    // catch-all pass would re-read rows the loop had just rewritten.
    const cases = MANAGER_TOOL_NAMES.map(
      (tool) => `WHEN ${quote(tool)} THEN ${quote(MANAGER_TOOL_CATEGORY[tool])}`,
    ).join(" ");
    return this.db.tx(() => {
      const res = this.db
        .prepare(
          `UPDATE metric
              SET detail = CASE identifier ${cases} ELSE ${quote(RETIRED_TOOL_DETAIL)} END
            WHERE category = 'manager' AND detail = ?`,
        )
        .run(LEGACY_MANAGER_SERVER);
      const moved = Number(res.changes ?? 0) + this.migrateLegacySpanIdentifiers();
      // INSIDE the transaction: a crash between the UPDATEs and the watermark
      // would otherwise leave the rows migrated and the work scheduled forever,
      // or — worse the other way — the watermark set over a rolled-back update.
      this.setMeta(MANAGER_DETAIL_MIGRATION_KEY, String(this.now()));
      return moved;
    });
  }

  /**
   * The same split, one table over.
   *
   * `metric_span.identifier` holds the FULLY-QUALIFIED tool name — `occupy()`
   * passes the raw name straight through — and `identifier` is a groupable span
   * dimension. So the runtime view grouped by identifier showed a pre-split
   * `terminal` call and `mcp__dispatch-workspace__terminal` as two disjoint
   * series with the rename as the fault line: exactly the failure
   * {@link migrateLegacyManagerDetail} exists to prevent for `metric`, missed
   * because the two tables spell the same tool differently.
   *
   * A tool that no longer exists is LEFT ALONE here, unlike in `metric`. There
   * the old value named a server that is gone; here it names the call that was
   * actually made, which stays true.
   *
   * Runs inside the caller's transaction, and only behind the caller's
   * watermark: `metric_span.identifier` has no index, so every one of these
   * per-tool UPDATEs is a full table scan. 62 tools × a 367k-row table measured
   * 5.7s. That is affordable exactly once.
   */
  private migrateLegacySpanIdentifiers(): number {
    const update = this.db.prepare(`UPDATE metric_span SET identifier = ? WHERE identifier = ?`);
    let moved = 0;
    for (const tool of MANAGER_TOOL_NAMES) {
      const res = update.run(
        managerToolQualifiedName(tool),
        `${LEGACY_MANAGER_TOOL_PREFIX}${tool}`,
      );
      moved += Number(res.changes ?? 0);
    }
    return moved;
  }

  /* ------------------------------------------------------------ query */

  /**
   * WHERE for a window + filter.
   *
   * Filters are OR within a dimension and AND across them — which is how the
   * chips read: "project A or B, and agent X". Values go in as BIND PARAMETERS;
   * only the column name comes from {@link COLUMN}, so nothing a client sends
   * ever reaches the SQL text.
   */
  private where(from: number, to: number, filter: MetricFilter | undefined, col = "ts"): Where {
    const clauses = [`${col} >= ?`, `${col} < ?`];
    const params: (string | number)[] = [from, to];
    for (const dim of DIMENSIONS) {
      const values = filter?.[dim];
      if (!values || values.length === 0) continue;
      const column = COLUMN[dim];
      // An explicit "" selects rows where the column is NULL. "(default agent)"
      // is a real group in every chart, so it has to be a selectable one too.
      const hasNull = values.includes("");
      const concrete = values.filter((v) => v !== "");
      const parts: string[] = [];
      if (concrete.length) {
        parts.push(`${column} IN (${concrete.map(() => "?").join(",")})`);
        params.push(...concrete);
      }
      if (hasNull) parts.push(`${column} IS NULL`);
      clauses.push(`(${parts.join(" OR ")})`);
    }
    return { sql: clauses.join(" AND "), params };
  }

  /** Default the window to the last 30 days when the caller doesn't state one. */
  private window(q: { from?: number; to?: number }): { from: number; to: number } {
    // `+1` so a default window is inclusive of a row recorded this very ms —
    // `to` is exclusive, and "now" is exactly when the newest row lands.
    const to = q.to ?? this.now() + 1;
    const from = q.from ?? to - 30 * 86_400_000;
    return { from: Math.min(from, to), to };
  }

  /**
   * Every usage row in a window, as `(t, <dimensions>, n, last)` — the one
   * source the Usage reads aggregate over.
   *
   * Whole hours below the rollup frontier come from `metric_hour` (one row per
   * hour × dimension tuple, `n` rows each); the partial hours at either end,
   * and anything past the frontier, come from `metric` with `n = 1`. Counts,
   * distinct chats and latest-ts are all exact over that union, because every
   * dimension is in the rollup's key — see services/metrics-rollup.ts. A 90-day
   * read used to walk ~570k raw rows; it now walks the rollup plus two edge
   * hours.
   *
   * Call inside `db.read()`: the frontier and the rows it licenses must be
   * read from the same snapshot.
   */
  private usageRows(from: number, to: number, filter: MetricFilter | undefined): Where {
    const raw = (a: number, b: number): Where => {
      const w = this.where(a, b, filter);
      return {
        sql: `SELECT ts AS t, ${USAGE_COLUMNS}, 1 AS n, ts AS last FROM metric WHERE ${w.sql}`,
        params: w.params,
      };
    };
    const h1 = Math.ceil(from / HOUR_MS) * HOUR_MS;
    const h2 = Math.min(floorHour(to), rollupFrontier(this.db));
    if (h2 <= h1) return raw(from, to);
    const left = raw(from, h1);
    const mid = this.where(h1, h2, filter, "hour");
    const right = raw(h2, to);
    return {
      sql: `${left.sql}
        UNION ALL SELECT hour AS t, ${USAGE_COLUMNS}, n, last FROM metric_hour WHERE ${mid.sql}
        UNION ALL ${right.sql}`,
      params: [...left.params, ...mid.params, ...right.params],
    };
  }

  /**
   * The time chart. Buckets are GAP-FILLED, so a quiet day renders as a zero
   * rather than as a straight line drawn between its neighbours.
   */
  series(query: MetricQueryInput): MetricSeriesResponse {
    this.flush();
    const { from, to } = this.window(query);
    const bucket = resolveBucket(query.bucket ?? "auto", from, to);
    const empty: MetricSeriesResponse = { buckets: [], bucket, series: [], total: 0, truncated: 0 };

    const groupCol = query.groupBy ? COLUMN[query.groupBy] : null;
    // Every bucket width is a whole number of UTC hours, so bucketing a rollup
    // row by its hour lands it exactly where its raw rows would have gone.
    const rows = this.db.read(() => {
      const src = this.usageRows(from, to, query.filter);
      return this.db
        .prepare(
          `SELECT ${bucketSql(bucket, "t")} AS b, ${groupCol ? `COALESCE(${groupCol}, '')` : "''"} AS g,
                  SUM(n) AS c
           FROM (${src.sql}) GROUP BY b, g`,
        )
        .all(...src.params) as { b: number; g: string; c: number }[];
    });
    if (rows.length === 0) return empty;

    // Rank the groups by total and keep the top `limit`; the rest fold into one
    // "Other" series. A long tail of one-off tool names would otherwise render
    // as hundreds of unreadable lines.
    const totals = new Map<string, number>();
    for (const r of rows) totals.set(r.g, (totals.get(r.g) ?? 0) + Number(r.c));
    const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const limit = query.limit ?? 8;
    const kept = new Set(ranked.slice(0, limit).map(([k]) => k));
    const truncated = Math.max(0, ranked.length - kept.size);

    let lo = Number.POSITIVE_INFINITY;
    let hi = 0;
    for (const r of rows) {
      lo = Math.min(lo, Number(r.b));
      hi = Math.max(hi, Number(r.b));
    }
    const buckets = fillBuckets(lo, hi, bucket);
    const index = new Map(buckets.map((b, i) => [b, i]));

    const byKey = new Map<string, number[]>();
    for (const r of rows) {
      const key = kept.has(r.g) ? r.g : METRIC_OTHER_KEY;
      let values = byKey.get(key);
      if (!values) byKey.set(key, (values = new Array<number>(buckets.length).fill(0)));
      const i = index.get(Number(r.b));
      if (i !== undefined) values[i]! += Number(r.c);
    }

    const series = [...byKey]
      .map(([key, values]) => ({
        key,
        label: labelFor(key, query.groupBy),
        total: values.reduce((a, b) => a + b, 0),
        values,
      }))
      // "Other" always sorts last, whatever its size — it's a residue, not a group.
      .sort((a, b) =>
        a.key === METRIC_OTHER_KEY ? 1 : b.key === METRIC_OTHER_KEY ? -1 : b.total - a.total,
      );

    return {
      buckets,
      bucket,
      series,
      total: series.reduce((sum, s) => sum + s.total, 0),
      truncated,
    };
  }

  /** The leaderboard behind the pie/bar charts and the breakdown table. */
  totals(query: MetricQueryInput & { groupBy: MetricDimension }): MetricTotalsResponse {
    this.flush();
    const { from, to } = this.window(query);
    const col = COLUMN[query.groupBy];
    const { rows, reach } = this.db.read(() => {
      const src = this.usageRows(from, to, query.filter);
      const rows = this.db
        .prepare(
          `SELECT COALESCE(${col}, '') AS g, SUM(n) AS c,
                  COUNT(DISTINCT chat_id) AS chats, MAX(last) AS last
           FROM (${src.sql})
           GROUP BY g ORDER BY c DESC, g ASC`,
        )
        .all(...src.params) as { g: string; c: number; chats: number; last: number }[];
      // Counted across the whole filtered set rather than folded out of `rows`:
      // one chat shows up under many groups, so a sum over-reports its reach and
      // a max under-reports it.
      const reach = this.db
        .prepare(`SELECT COUNT(DISTINCT chat_id) AS chats FROM (${src.sql})`)
        .get(...src.params) as { chats: number } | undefined;
      return { rows, reach };
    });

    const limit = query.limit ?? 8;
    const totals = rows.slice(0, limit).map((r) => ({
      key: r.g,
      label: labelFor(r.g, query.groupBy),
      count: Number(r.c),
      chats: Number(r.chats),
      lastAt: Number(r.last),
    }));
    const rest = rows.slice(limit);
    if (rest.length) {
      totals.push({
        key: METRIC_OTHER_KEY,
        label: `Other (${rest.length})`,
        count: rest.reduce((sum, r) => sum + Number(r.c), 0),
        // NOT summed: one chat can appear in several folded groups, so adding
        // their chat counts would over-report reach. The widest single folded
        // group is the strongest claim this query can honestly support.
        chats: rest.reduce((max, r) => Math.max(max, Number(r.chats)), 0),
        lastAt: rest.reduce((max, r) => Math.max(max, Number(r.last)), 0),
      });
    }
    return {
      totals,
      total: rows.reduce((sum, r) => sum + Number(r.c), 0),
      groups: rows.length,
      chats: Number(reach?.chats ?? 0),
    };
  }

  /**
   * Distinct values per dimension, for the filter controls — computed from the
   * LEDGER, not from the projects/agents stores. A filter that offers a project
   * with no rows is a dead end, and one that omits a DELETED project hides
   * history which still exists.
   */
  facets(opts: { from?: number; to?: number; filter?: MetricFilter } = {}): MetricFacetsResponse {
    this.flush();
    const { from, to } = this.window(opts);
    return this.db.read(() => {
      const facets: MetricFacetsResponse["facets"] = {};
      for (const dim of DIMENSIONS) {
        if (UNFACETED.has(dim)) continue;
        // Each dimension's options are computed WITHOUT its own filter applied, so
        // selecting "agent: X" doesn't make every other agent vanish from the list
        // you'd need in order to change your mind.
        const filter = { ...(opts.filter ?? {}) };
        delete filter[dim];
        const src = this.usageRows(from, to, filter);
        const rows = this.db
          .prepare(
            // `v ASC` is a tie-break, not a nicety. Without it SQLite may return
            // equal-count values in any order, so a pick-list would reshuffle
            // between loads — and worse, at the LIMIT boundary the tie decides
            // which values are in the list at all. Matches `totals()`, which
            // already breaks its ties the same way.
            `SELECT COALESCE(${COLUMN[dim]}, '') AS v, SUM(n) AS c FROM (${src.sql})
             GROUP BY v ORDER BY c DESC, v ASC LIMIT ${FACET_LIMIT}`,
          )
          .all(...src.params) as { v: string; c: number }[];
        facets[dim] = rows.map((r) => ({ value: r.v, count: Number(r.c) }));
      }
      const span = this.memo(
        "range:metric",
        () =>
          this.db.prepare("SELECT MIN(ts) AS lo, MAX(ts) AS hi, COUNT(*) AS n FROM metric").get() as
            | { lo: number | null; hi: number | null; n: number }
            | undefined,
      );
      return {
        facets,
        range: { from: span?.lo ?? null, to: span?.hi ?? null },
        rows: Number(span?.n ?? 0),
      };
    });
  }

  /**
   * Remember a whole-ledger read until the database changes.
   *
   * The facets' `range` is `MIN/MAX/COUNT` over an entire table — 50–120 ms
   * warm on the live ledger and several times that cold, paid on every facet
   * refresh, for a figure that only moves when a row is written.
   * `PRAGMA data_version` changes whenever ANOTHER connection commits — on the
   * worker, every write the main thread or the rollup builder makes;
   * `total_changes()` covers this connection's own, which data_version
   * deliberately ignores.
   */
  private memo<T>(key: string, compute: () => T): T {
    const v = this.db
      .prepare("SELECT (SELECT data_version FROM pragma_data_version) AS dv, total_changes() AS tc")
      .get() as { dv: number; tc: number } | undefined;
    const stamp = `${v?.dv ?? 0}:${v?.tc ?? 0}`;
    const hit = this.memos.get(key);
    if (hit && hit.stamp === stamp) return hit.value as T;
    const value = compute();
    this.memos.set(key, { stamp, value });
    return value;
  }

  /** The most recent matching rows — the activity tail under the charts. */
  recent(
    opts: { from?: number; to?: number; filter?: MetricFilter; limit?: number } = {},
  ): MetricEvent[] {
    this.flush();
    const { from, to } = this.window(opts);
    const w = this.where(from, to, opts.filter);
    const limit = Math.min(Math.max(1, opts.limit ?? 100), 500);
    const rows = this.db
      .prepare(`SELECT * FROM metric WHERE ${w.sql} ORDER BY ts DESC, seq DESC LIMIT ?`)
      .all(...w.params, limit) as Record<string, unknown>[];
    return rows.map(rowToEvent);
  }

  /** Write health alone — the half of {@link stats} that lives in this
   * process's memory rather than in the database, so the route can take the
   * counts from the worker and these from the thread that owns the buffer. */
  bufferStats(): { buffered: number; dropped: number; spansBuffered: number; openSpans: number } {
    return {
      buffered: this.buffer.length,
      dropped: this.dropped,
      spansBuffered: this.spanBuffer.length + this.spanCloses.size,
      openSpans: this.openKeys.size,
    };
  }

  /** Ledger size + write health, for the page footer. */
  stats(): {
    rows: number;
    buffered: number;
    dropped: number;
    spans: number;
    spansBuffered: number;
    openSpans: number;
  } {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM metric").get() as
      | { n: number }
      | undefined;
    const spans = this.db.prepare("SELECT COUNT(*) AS n FROM metric_span").get() as
      | { n: number }
      | undefined;
    return {
      rows: Number(row?.n ?? 0),
      buffered: this.buffer.length,
      dropped: this.dropped,
      spans: Number(spans?.n ?? 0),
      spansBuffered: this.spanBuffer.length + this.spanCloses.size,
      openSpans: this.openKeys.size,
    };
  }

  /**
   * Total recorded runtime for EVERY chat, keyed by id — the sidebar's per-row
   * figure. See {@link ChatRuntimeResponse} for what the number means.
   *
   * Deliberately not `spanTotals({ groupBy: "chatId" })`, which is the obvious
   * reuse and the wrong one twice over: it caps at 50 groups and folds the rest
   * into `__other__`, and it ships every clipped span row out to Node to union
   * them into `busyMs`. Neither is survivable on a poll that has to label every
   * row in the list.
   *
   * Only `thinking` and `working` spans count. A `blocked` span (queued, waiting
   * on a human, parked in `watch_pr`, asleep) is the agent doing nothing: summing
   * it made an afternoon in the queue read as hours of work, and booked a main
   * loop's wait for its subagents ON TOP of their own spans. The Metrics view
   * still charts blocked time.
   *
   * One statement, answered from `metric_span_chat_state` without touching the
   * table. The `+` in `+state` is what gets it that index: it hides the column
   * from `metric_span_state`, which the planner otherwise prefers, and which then
   * costs a table lookup per span. On 1.36M spans that was 2.6 s a poll against
   * 0.5 s (2026-12-24). `MAX(end, start)` floors a row whose end precedes its
   * start; `COALESCE(end_ts, at)` counts a span still running, up to now.
   */
  chatRuntime(): ChatRuntimeResponse {
    this.flush();
    const at = this.now();
    const rows = this.db
      .prepare(
        `SELECT chat_id AS id,
                SUM(MAX(COALESCE(end_ts, ?), start_ts) - start_ts) AS ms
           FROM metric_span
          WHERE chat_id IS NOT NULL
            AND +state IN (${RUNNING_STATES.map(() => "?").join(", ")})
          GROUP BY chat_id`,
      )
      .all(at, ...RUNNING_STATES) as { id: string; ms: number | null }[];
    const byChat: Record<string, number> = {};
    for (const row of rows) {
      const ms = Number(row.ms ?? 0);
      // Absent rather than 0: the row renders nothing for a chat it has no
      // reading for, and "0s" is a claim that it ran and took no time.
      if (ms > 0) byChat[row.id] = ms;
    }
    return { byChat, at };
  }

  /**
   * A project's newest ledger row whatever its age, 0 when it has none. One seek
   * on `metric_project`, for callers whose window may not reach back that far.
   */
  lastEventAt(projectId: string): number {
    this.flush();
    const row = this.db
      .prepare("SELECT MAX(ts) AS last FROM metric WHERE project_id = ?")
      .get(projectId) as { last: number | null } | undefined;
    return row?.last ?? 0;
  }

  /**
   * Per-project event counts, attributed runtime and a daily spark, for ONE
   * window — the homepage's whole read of the ledger, in two statements.
   *
   * TWO statements, and both shapes were measured against the real install
   * (338 MB, 298k events, 400k spans) rather than reasoned about.
   *
   * Deliberately not `totals({ groupBy: "projectId" })` +
   * `spanTotals({ groupBy: "projectId" })`, for the same reason
   * {@link chatRuntime} is not `spanTotals({ groupBy: "chatId" })`: `spanTotals`
   * ships every clipped span row out of SQLite into Node so it can union the
   * intervals into `busyMs`. Over a 7-day window the aggregate alone is ~110 ms
   * and the row shipment another ~140 ms — a quarter-second of blocked event
   * loop, paid by every live chat streaming through the same loop, for a page
   * whose headline feature is arriving instantly.
   *
   * What that trade gives up is EXACTNESS of the time figure, and only of that
   * figure: this returns ATTRIBUTED ms (the plain sum of span durations), so a
   * turn that ran five tool calls at once books all five. The Metrics view
   * still reports the union — that is the page you open when the number has to
   * be defensible. Here it is a glance, and a glance that over-reports parallel
   * work by a roughly constant factor still ranks the projects correctly.
   */
  projectRollup(
    from: number,
    to: number,
    bucketMs: number,
  ): {
    byProject: Record<string, { events: number; runtimeMs: number; lastAt: number }>;
    /** project id → bucket index (0 = oldest, measured from `from`) → count. */
    spark: Record<string, Record<number, number>>;
  } {
    this.flush();
    const at = this.now();
    // ONE pass for the counts, the spark AND the recency stamp, grouped by
    // (project, bucket). Three separate aggregates was the obvious shape and
    // cost roughly three times as much: `metric_ts` locates the window but the
    // group key lives in the table, so each statement re-walked the same rows.
    // Summing the buckets back up in JS is a few hundred tuples.
    //
    // The bucket is measured FROM `from`, not from the epoch. Flooring `ts` to
    // a calendar day is the obvious key and it skews both ends of the shape: a
    // trailing 24-hour window read at 01:00 lands 23 hours in one bucket and 1
    // in the next, so steady activity draws a cliff. Offsetting by `from` makes
    // every bucket exactly `bucketMs` wide, because the window is an exact
    // multiple of it.
    //
    // The CAST is load-bearing, not decoration. `/` in SQLite is integer
    // division only when BOTH operands are INTEGER, and a bound parameter
    // arrives as a double — so without it the bucket key came back as 5.9999
    // and every lookup against an integer index missed, which reads as a
    // sparkline that is flat at zero while the totals beside it are right.
    // Truncation is floor here because the window predicate makes `ts - from`
    // non-negative.
    const eventRows = this.db
      .prepare(
        `SELECT COALESCE(project_id, '') AS g, CAST((ts - ?) / ? AS INTEGER) AS d,
                COUNT(*) AS c, MAX(ts) AS last
           FROM metric WHERE ts >= ? AND ts < ? GROUP BY g, d`,
      )
      .all(from, bucketMs, from, to) as { g: string; d: number; c: number; last: number }[];
    // Selected by `start_ts` ALONE. The overlap predicate every other span read
    // uses (`start_ts < to AND COALESCE(end_ts, now) > from`) cannot use the
    // index on a window that ends at now — `start_ts < now` matches the whole
    // table — and measured 112 ms where this measures 30. The cost is that a
    // span which began before the window is attributed to the window it STARTED
    // in rather than split across both; at the widths this page offers that
    // moves a handful of long sleeps and nothing else.
    const runtime = this.db
      .prepare(
        `SELECT COALESCE(project_id, '') AS g,
                SUM(MAX(COALESCE(end_ts, ?), start_ts) - start_ts) AS ms
           FROM metric_span WHERE start_ts >= ? AND start_ts < ? GROUP BY g`,
      )
      .all(at, from, to) as { g: string; ms: number | null }[];

    // NULL-PROTOTYPE, both of them. The key is a project id, and a project id
    // can be authored rather than generated ("hivebreak", "zomboid-rcon" are
    // real ones) — so `__proto__` is a legal id. On a `{}` literal
    // `byProject[g] ??= …` would then resolve the INHERITED property instead of
    // creating a row, writing through to `Object.prototype` and reporting
    // garbage totals for everything else.
    const byProject: Record<string, { events: number; runtimeMs: number; lastAt: number }> =
      Object.create(null) as Record<string, { events: number; runtimeMs: number; lastAt: number }>;
    const row = (g: string): { events: number; runtimeMs: number; lastAt: number } =>
      (byProject[g] ??= { events: 0, runtimeMs: 0, lastAt: 0 });
    const spark: Record<string, Record<number, number>> = Object.create(null) as Record<
      string,
      Record<number, number>
    >;
    for (const r of eventRows) {
      const e = row(r.g);
      const c = Number(r.c);
      e.events += c;
      e.lastAt = Math.max(e.lastAt, Number(r.last ?? 0));
      (spark[r.g] ??= Object.create(null) as Record<number, number>)[Number(r.d)] = c;
    }
    for (const r of runtime) row(r.g).runtimeMs = Math.max(0, Number(r.ms ?? 0));
    return { byProject, spark };
  }

  /**
   * Drop rows older than `before`. Deliberately NOT on a timer: a metrics ledger
   * that silently forgets last quarter is worse than a large one, so retention
   * is a button someone presses, not a policy that runs behind them.
   */
  prune(before: number): number {
    this.flush();
    return this.db.tx(() => {
      // FIRST, so the rollup triggers see a frontier of 0 and stay quiet:
      // left armed they would log every one of a few hundred thousand deleted
      // rows as dirty, only for the worker to recompute hours that a rebuild
      // from scratch serves faster. Reads go raw until the rebuild catches up.
      invalidateRollups(this.db);
      const events = this.db.prepare("DELETE FROM metric WHERE ts < ?").run(before);
      // A span is history once it ENDED before the cut-off. One still running,
      // or one that started last month and is still going, is not.
      const spans = this.db
        .prepare("DELETE FROM metric_span WHERE end_ts IS NOT NULL AND end_ts < ?")
        .run(before);
      return Number(events.changes ?? 0) + Number(spans.changes ?? 0);
    });
  }

  /* ------------------------------------------------------- span recording */

  /**
   * Open a span and return its key — the handle {@link closeSpan} takes.
   *
   * Buffered like every other write: opening a span must never make a tool call
   * wait on the disk. The row is written with `end_ts` NULL, so a span that is
   * still running is VISIBLE (clipped to now on read) rather than invisible
   * until it finishes. That matters most for exactly the spans this feature
   * exists to show: the four-hour sleep, the build that hasn't come back.
   */
  openSpan(input: MetricSpanInput): string {
    const startTs = input.startTs ?? this.now();
    const key = input.spanKey ?? spanKey({ ...input, startTs }, input.toolUseId);
    const endTs = input.endTs ?? null;
    const row: BufferedSpan = {
      startTs,
      endTs: endTs === null ? null : Math.max(endTs, startTs),
      state: input.state,
      identifier: input.identifier,
      detail: input.detail,
      projectId: input.projectId,
      chatId: input.chatId,
      runId: input.runId,
      agent: input.agent,
      subagent: input.subagent,
      model: input.model,
      harness: input.harness,
      turn: input.turn,
      ok: input.ok,
      reportedMs: input.reportedMs,
      source: input.source ?? "live",
      spanKey: key,
    };
    this.spanBuffer.push(row);
    this.spanPending.set(key, row);
    if (row.endTs === null) this.openKeys.add(key);
    this.maybeFlushSpans();
    return key;
  }

  /**
   * Close the span with this key. Unknown keys are harmless — a close for a span
   * that was never opened (or that a previous process opened and recovery
   * already truncated) updates nothing.
   *
   * `reportedMs` is the RUNTIME's own duration for the same stretch, recorded
   * beside the observed one and never in place of it. Mixing the two would mean
   * a window's total was measured on two different clocks.
   */
  closeSpan(
    key: string,
    at?: number,
    extra?: { ok?: boolean; reportedMs?: number },
  ): void {
    const endTs = at ?? this.now();
    this.openKeys.delete(key);
    const pending = this.spanPending.get(key);
    if (pending) {
      // Still in the buffer — close it in place, and the row is written once,
      // complete. The common case by far: most tool calls finish inside a flush
      // interval, so most spans never cost an UPDATE at all.
      //
      // A span that already has an end is LEFT ALONE, matching what
      // `AND end_ts IS NULL` does on the disk path. Without this the same
      // duplicate close would extend a span or not depending purely on whether
      // a flush happened to land between the two calls.
      if (pending.endTs !== null) return;
      pending.endTs = Math.max(endTs, pending.startTs);
      if (extra?.ok !== undefined) pending.ok = extra.ok;
      if (extra?.reportedMs !== undefined) pending.reportedMs = extra.reportedMs;
      return;
    }
    // Likewise first-close-wins for a row already on disk: a second close
    // queued behind the first would overwrite it before either is applied.
    if (this.spanCloses.has(key)) return;
    this.spanCloses.set(key, { endTs, ok: extra?.ok, reportedMs: extra?.reportedMs });
    this.maybeFlushSpans();
  }

  /**
   * Open several spans at once — a transcript import, or a batch whose extents
   * are all already known. Returns their keys, in order.
   */
  recordSpans(inputs: readonly MetricSpanInput[]): string[] {
    return inputs.map((input) => this.openSpan(input));
  }

  /** Flush once the span buffers reach the same size cap events use. */
  private maybeFlushSpans(): void {
    if (this.spanBuffer.length + this.spanCloses.size >= FLUSH_AT_ROWS) this.flush();
  }

  /**
   * Close every span left open by a process that is no longer running, at the
   * last heartbeat it wrote.
   *
   * Called once at {@link start}, before anything can open a new one. Without
   * it a crash mid-turn leaves rows whose `end_ts` is NULL forever, and every
   * read clips them to NOW — so a tool call interrupted on Friday grows by a
   * day every day until someone notices the chart.
   *
   * Clamped to the heartbeat rather than to boot time because that stamp is the
   * last moment the span is KNOWN to have been running; anything after it is a
   * guess. The rows are marked `truncated` so a reader can tell a measured
   * duration from a floor.
   */
  recoverOpenSpans(): number {
    const stamped = Number(this.getMeta(SPAN_HEARTBEAT_KEY) ?? 0);
    const now = this.now();
    const end = stamped > 0 ? Math.min(stamped, now) : now;
    const res = this.db
      .prepare(
        "UPDATE metric_span SET end_ts = MAX(start_ts, ?), truncated = 1 WHERE end_ts IS NULL",
      )
      .run(end);
    return Number(res.changes ?? 0);
  }

  /** Stamp the heartbeat. Called on every flush that wrote, and on idle ticks
   * while spans are open — see {@link recoverOpenSpans} for why it matters. */
  private stampHeartbeat(): void {
    try {
      this.setMeta(SPAN_HEARTBEAT_KEY, String(this.now()));
    } catch {
      /* telemetry bookkeeping must never throw into a caller */
    }
  }

  /* ---------------------------------------------------------- span query */

  /**
   * WHERE for a window + filter, over spans.
   *
   * Note the test: a span is in the window when it OVERLAPS it, not when it
   * started in it. An eight-hour run that began yesterday is part of today, and
   * the event ledger's `ts >= from AND ts < to` would drop it entirely.
   *
   * `live` is what an open span's missing end is read as — now, clamped by the
   * window's own end downstream.
   *
   * The overlap test alone (`start_ts < to AND COALESCE(end_ts, live) > from`)
   * has no lower bound an index can use, so every read walked the whole ledger:
   * 1–2 s per query on 900k spans, ~17 queries per Runtime click, all on the
   * event loop. The `seq IN (…)` narrows it first to the three places an
   * overlapping span can be (see SPAN_LONG_MS for why that set is complete):
   *   1. started in `[from - SPAN_LONG_MS, to)`, by `metric_span_start`;
   *   2. still open and started earlier, by `metric_span_open`;
   *   3. longer than SPAN_LONG_MS and started earlier, by `metric_span_long`.
   * A closed span that started before `from - SPAN_LONG_MS` and is not long
   * ended before `from`, so it could never overlap.
   *
   * A sub-select rather than an OR: with no `sqlite_stat1` (the live store has
   * none) the planner ignored a three-way OR and kept the full `start_ts < ?`
   * scan, and with a state filter it split the OR onto `metric_span_state` and
   * got slower than before. The sub-select pins each branch to its index.
   */
  private spanWhere(
    from: number,
    to: number,
    live: number,
    filter: MetricSpanFilter | undefined,
  ): Where {
    const lo = spanLookback(from, to);
    const rest = this.spanOverlapAndFilter(from, live, filter);
    return {
      sql: `seq IN (SELECT seq FROM metric_span WHERE start_ts >= ? AND start_ts < ?
        UNION ALL SELECT seq FROM metric_span WHERE end_ts IS NULL AND start_ts < ?
        UNION ALL SELECT seq FROM metric_span WHERE ${SPAN_LONG_SQL} AND start_ts < ?)
        AND ${rest.sql}`,
      params: [lo, to, lo, lo, ...rest.params],
    };
  }

  /** The overlap test's upper half plus the dimension filter — everything in a
   * span read except the start_ts window, which {@link spanWhere} and
   * {@link recentSpans} each bound their own way. */
  private spanOverlapAndFilter(
    from: number,
    live: number,
    filter: MetricSpanFilter | undefined,
  ): Where {
    const f = this.spanFilter(filter);
    return {
      sql: f.sql ? `COALESCE(end_ts, ?) > ? AND ${f.sql}` : "COALESCE(end_ts, ?) > ?",
      params: [live, from, ...f.params],
    };
  }

  /** Just the dimension filter, as `AND`-joined clauses ("" when there is
   * none). Column names are shared by `metric_span` and `metric_span_hour`, so
   * this narrows either. */
  private spanFilter(filter: MetricSpanFilter | undefined): Where {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    for (const dim of SPAN_DIMENSIONS) {
      const values = filter?.[dim];
      if (!values || values.length === 0) continue;
      const col = SPAN_COLUMN[dim];
      const hasNull = values.includes("");
      const concrete = values.filter((v) => v !== "");
      const parts: string[] = [];
      if (concrete.length) {
        parts.push(`${col} IN (${concrete.map(() => "?").join(",")})`);
        params.push(...concrete);
      }
      if (hasNull) parts.push(`${col} IS NULL`);
      clauses.push(`(${parts.join(" OR ")})`);
    }
    return { sql: clauses.join(" AND "), params };
  }

  /**
   * The CTE every span read opens with: `clipped`, the window's spans as
   * `(g, state, chat_id, run_id, still_open, s, e, ms, n, src)`. Readers SUM
   * `ms` (attributed time inside the window) and `n` (spans counted), take
   * `MAX(e)` for recency, and union `[s, e)` per actor where `src = 0`.
   *
   * RAW, when the rollup cannot cover a whole hour of the window: one row per
   * span, CLIPPED to the window. Clipping here rather than in each query is
   * what lets the readers be simple sums — `e - s` is already the part of the
   * span that belongs to this window. `MAX(e0, s0)` floors the pathological
   * row whose end precedes its start.
   *
   * MIXED, otherwise. The window is cut at `h1` (the first hour boundary
   * strictly after `from`) and `h2` (the last one at or before `to`, never
   * past the rollup frontier):
   *   - closed spans overlapping [from, h1): raw, clipped to it, n = 1;
   *   - closed spans overlapping [h2, to): raw, clipped to it, n = 1 only if
   *     they STARTED there (one that started earlier was counted already).
   *     "Overlapping" is the raw test exactly — a span ENDING on h2 is not in
   *     it, or its empty piece would conjure a chart bucket the raw read has
   *     no row for. And when `to` IS h2 the edge is empty and yields nothing,
   *     for the same reason;
   *   - open spans: raw, clipped to the whole window, n = 1 — never rolled up;
   *   - the closed spans' slices in [h1, h2): `metric_span_hour`, `src = 1`.
   * Every closed span is counted once, by the slice its clipped start falls
   * in, and its time is split across slices that partition the window — so
   * every sum equals the raw one. `h1` is STRICTLY after `from` because the
   * raw overlap test drops a zero-length span sitting exactly on `from`, while
   * the rollup files it under that hour.
   *
   * Call inside `db.read()`.
   */
  private spanPlan(
    from: number,
    to: number,
    live: number,
    filter: MetricSpanFilter | undefined,
    groupExpr: string,
  ): SpanPlan {
    // COALESCE, because "" IS the NULL group everywhere else in the feature —
    // `spanLabelFor` renders it, and a filter chip sends it back to select the
    // NULL rows. Without it the commonest group of all leaks out as a literal
    // null: `run_id` is NULL for every main-loop span, so grouping by run would
    // key the whole main loop on nothing.
    const g = `COALESCE(${groupExpr}, '')`;
    const h1 = floorHour(from) + HOUR_MS;
    const h2 = Math.min(floorHour(to), rollupFrontier(this.db));
    if (h2 <= h1) {
      const w = this.spanWhere(from, to, live, filter);
      return {
        sql: `WITH raw AS (
          SELECT ${g} AS g, state, chat_id, run_id,
                 CASE WHEN end_ts IS NULL THEN 1 ELSE 0 END AS still_open,
                 MAX(start_ts, ?) AS s0, MIN(COALESCE(end_ts, ?), ?) AS e0
          FROM metric_span WHERE ${w.sql}
        ), clipped AS (
          SELECT g, state, chat_id, run_id, still_open, s0 AS s, MAX(e0, s0) AS e,
                 MAX(e0, s0) - s0 AS ms, 1 AS n, 0 AS src FROM raw
        )`,
        params: [from, live, to, ...w.params],
        mid: null,
      };
    }
    const f = this.spanFilter(filter);
    const and = f.sql ? ` AND ${f.sql}` : "";
    const left = this.spanWhere(from, h1, live, filter);
    const rlo = h2 - SPAN_LONG_MS;
    const cols = `${g} AS g, state, chat_id, run_id, start_ts, end_ts`;
    return {
      sql: `WITH lr AS (
        SELECT ${cols} FROM metric_span WHERE ${left.sql} AND end_ts IS NOT NULL
      ), rr AS (
        SELECT ${cols} FROM metric_span
         WHERE seq IN (SELECT seq FROM metric_span WHERE start_ts >= ? AND start_ts < ?
                       UNION ALL SELECT seq FROM metric_span WHERE ${SPAN_LONG_SQL} AND start_ts < ?)
           AND end_ts IS NOT NULL AND (end_ts > ? OR start_ts >= ?) AND ? < ?${and}
      ), op AS (
        SELECT ${cols} FROM metric_span WHERE end_ts IS NULL AND start_ts < ? AND ? > ?${and}
      ), pieces AS (
        SELECT g, state, chat_id, run_id, 0 AS still_open, MAX(start_ts, ?) AS s,
               MIN(end_ts, ?) AS e0, 1 AS n FROM lr
        UNION ALL
        SELECT g, state, chat_id, run_id, 0, MAX(start_ts, ?), MIN(end_ts, ?),
               CASE WHEN start_ts >= ? THEN 1 ELSE 0 END FROM rr
        UNION ALL
        SELECT g, state, chat_id, run_id, 1, MAX(start_ts, ?), MIN(?, ?), 1 FROM op
      ), clipped AS (
        SELECT g, state, chat_id, run_id, still_open, s, MAX(e0, s) AS e, MAX(e0, s) - s AS ms, n,
               0 AS src FROM pieces
        UNION ALL
        SELECT ${g}, state, chat_id, run_id, 0, hour, last, ms, n, 1 FROM metric_span_hour
         WHERE hour >= ? AND hour < ?${and}
      )`,
      params: [
        ...left.params,
        rlo, to, rlo, h2, h2, h2, to, ...f.params,
        to, live, from, ...f.params,
        from, h1,
        h2, to, h2,
        from, live, to,
        h1, h2, ...f.params,
      ],
      mid: { h1, h2 },
    };
  }

  /**
   * Busy time (wall clock, each actor's intervals unioned) for a plan, split
   * into what JS must union and what the rollup already knows.
   *
   * `rows` are the RAW intervals, sorted for {@link unionByGroup}; `roll` is
   * the rollup's share, per group plus "everything" and the fold of every
   * group NOT in `kept`. The two halves cover disjoint time per actor, so a
   * group's busy time is `union(rows)[g] + roll.byGroup[g]` — exactly what one
   * raw union over the whole window gives.
   *
   * The rollup's share is the sum of `metric_span_seg` segments holding at
   * least one selected row (see metrics-rollup.ts for why that is the exact
   * union). One wrinkle: an OPEN span is not in the rollup, and the union of
   * an open interval with stored segments can't be recovered from lengths. So
   * for any actor with an open span reaching into [h1, h2), the hours from its
   * start on are taken out of the rollup's share and that actor's closed spans
   * there are read raw instead. Open spans are a handful at any moment.
   */
  private spanBusy(
    plan: SpanPlan,
    live: number,
    filter: MetricSpanFilter | undefined,
    groupExpr: string,
    kept: ReadonlySet<string> | null,
  ): { rows: UnionRow[]; roll: { byGroup: Map<string, number>; all: number; other: number } } {
    const roll = { byGroup: new Map<string, number>(), all: 0, other: 0 };
    if (!plan.mid) {
      const rows = this.db
        .prepare(
          `${plan.sql} SELECT g, COALESCE(chat_id, '') AS c, COALESCE(run_id, '') AS r, s, e
           FROM clipped ORDER BY g, c, r, s`,
        )
        .all(...plan.params) as UnionRow[];
      return { rows, roll };
    }
    const { h1, h2 } = plan.mid;
    const g = `COALESCE(${groupExpr}, '')`;
    const f = this.spanFilter(filter);
    const and = f.sql ? ` AND ${f.sql}` : "";
    const rows = this.db
      .prepare(
        `${plan.sql} SELECT g, COALESCE(chat_id, '') AS c, COALESCE(run_id, '') AS r, s, e
         FROM clipped WHERE src = 0`,
      )
      .all(...plan.params) as UnionRow[];

    // Actors whose open span reaches into the rolled-up hours, and from which
    // hour on. `s` is already clipped to `from`, which is < h1.
    const open = this.db
      .prepare(
        `${plan.sql} SELECT chat_id, run_id, MIN(s) AS s FROM clipped
         WHERE still_open = 1 AND s < ? GROUP BY chat_id, run_id`,
      )
      .all(...plan.params, h2) as { chat_id: string | null; run_id: string | null; s: number }[];
    const exclude: string[] = [];
    const excludeParams: (string | number | null)[] = [];
    for (const o of open) {
      const hx = Math.max(h1, floorHour(Number(o.s)));
      const lo = hx - SPAN_LONG_MS;
      const extra = this.db
        .prepare(
          `SELECT ${g} AS g, COALESCE(chat_id, '') AS c, COALESCE(run_id, '') AS r,
                  MAX(start_ts, ?) AS s, MAX(MIN(end_ts, ?), MAX(start_ts, ?)) AS e
             FROM metric_span
            WHERE seq IN (SELECT seq FROM metric_span
                           WHERE chat_id IS ? AND run_id IS ? AND start_ts >= ? AND start_ts < ?
                          UNION ALL SELECT seq FROM metric_span
                           WHERE ${SPAN_LONG_SQL} AND start_ts < ? AND chat_id IS ? AND run_id IS ?)
              AND end_ts IS NOT NULL AND end_ts > ?${and}`,
        )
        .all(hx, h2, hx, o.chat_id, o.run_id, lo, h2, lo, o.chat_id, o.run_id, hx, ...f.params) as UnionRow[];
      rows.push(...extra);
      exclude.push("(chat_id IS ? AND run_id IS ? AND hour >= ?)");
      excludeParams.push(o.chat_id, o.run_id, hx);
    }
    rows.sort((a, b) =>
      a.g < b.g ? -1 : a.g > b.g ? 1 : a.c < b.c ? -1 : a.c > b.c ? 1 : a.r < b.r ? -1 : a.r > b.r ? 1 : a.s - b.s,
    );

    // The selected rollup rows, as a sub-select every busy query below joins
    // to its segments through.
    const sel = `SELECT id, ${g} AS g FROM metric_span_hour
                  WHERE hour >= ? AND hour < ?${and}${exclude.length ? ` AND NOT (${exclude.join(" OR ")})` : ""}`;
    const selParams = [h1, h2, ...f.params, ...excludeParams] as (string | number | null)[];
    // DISTINCT (segment, group): a segment counts once per group that has a
    // row active in it, however many of that group's rows it holds.
    for (const r of this.db
      .prepare(
        `SELECT x.g AS g, SUM(sg.dur) AS busy FROM (
           SELECT DISTINCT k.seg_id AS seg, r.g AS g FROM (${sel}) r
             JOIN metric_span_seg_key k ON k.row_id = r.id) x
         JOIN metric_span_seg sg ON sg.id = x.seg GROUP BY x.g`,
      )
      .all(...selParams) as { g: string; busy: number }[]) {
      roll.byGroup.set(r.g, Number(r.busy ?? 0));
    }
    const segSum = (where: string, params: (string | number | null)[]): number =>
      Number(
        (
          this.db
            .prepare(
              `SELECT SUM(dur) AS busy FROM metric_span_seg WHERE id IN (
                 SELECT k.seg_id FROM (${sel}) r JOIN metric_span_seg_key k ON k.row_id = r.id ${where})`,
            )
            .get(...selParams, ...params) as { busy: number | null } | undefined
        )?.busy ?? 0,
      );
    roll.all = roll.byGroup.size <= 1 ? [...roll.byGroup.values()].reduce((a, b) => a + b, 0) : segSum("", []);
    if (kept) {
      const keys = [...kept];
      roll.other = keys.length
        ? segSum(`WHERE r.g NOT IN (${keys.map(() => "?").join(",")})`, keys)
        : roll.all;
    }
    return { rows, roll };
  }

  /**
   * The runtime time chart: milliseconds per bucket, per group.
   *
   * Two queries rather than one, and the split is the point. A span that lies
   * inside a single bucket can be summed in SQL, which is nearly all of them; a
   * span that STRADDLES a boundary has to be cut up, which SQL cannot do without
   * a recursive walk, so those few come back as rows and are distributed here.
   * The alternative — banking every span whole against the bucket it started in
   * — is wrong by exactly the amount that matters, because the spans that
   * straddle are the long ones. A rollup row always lies inside its own hour,
   * and every bucket is whole hours, so rollup rows are always "contained".
   */
  spanSeries(query: MetricSpanQueryInput): MetricSpanSeriesResponse {
    this.flush();
    const { from, to } = this.window(query);
    const live = this.now();
    const bucket = resolveBucket(query.bucket ?? "auto", from, to);
    const groupExpr = query.groupBy ? SPAN_COLUMN[query.groupBy] : "''";
    // The bucket a clipped span starts in, and the one its LAST millisecond
    // falls in. Equal ⇒ it fits in one bucket. `MAX(s, e - 1)` keeps a
    // zero-length span (a tool whose call and result arrived in the same tick)
    // on the contained side instead of sending it round the split for 0 ms.
    const startB = bucketSql(bucket, "s");
    const endB = bucketSql(bucket, "MAX(s, e - 1)");
    const { contained, straddling } = this.db.read(() => {
      const cte = this.spanPlan(from, to, live, query.filter, groupExpr);
      return {
        contained: this.db
          .prepare(
            `${cte.sql} SELECT g, ${startB} AS b, SUM(ms) AS ms, SUM(n) AS n
             FROM clipped WHERE ${startB} = ${endB} GROUP BY g, b`,
          )
          .all(...cte.params) as { g: string; b: number; ms: number; n: number }[],
        straddling: this.db
          .prepare(`${cte.sql} SELECT g, s, e, n FROM clipped WHERE ${startB} <> ${endB}`)
          .all(...cte.params) as { g: string; s: number; e: number; n: number }[],
      };
    });

    const empty: MetricSpanSeriesResponse = {
      buckets: [],
      bucket,
      series: [],
      total: 0,
      spans: 0,
      truncated: 0,
    };
    if (contained.length === 0 && straddling.length === 0) return empty;

    // Rank the groups by time spent, keep the top `limit`, fold the rest into
    // "Other" — same policy as the event series, for the same reason.
    const totals = new Map<string, number>();
    const counts = new Map<string, number>();
    let lo = Number.POSITIVE_INFINITY;
    let hi = 0;
    const seen = (g: string, ms: number, n: number) => {
      totals.set(g, (totals.get(g) ?? 0) + ms);
      counts.set(g, (counts.get(g) ?? 0) + n);
    };
    for (const r of contained) {
      seen(r.g, Number(r.ms), Number(r.n));
      lo = Math.min(lo, Number(r.b));
      hi = Math.max(hi, Number(r.b));
    }
    for (const r of straddling) {
      seen(r.g, r.e - r.s, Number(r.n));
      lo = Math.min(lo, bucketStart(r.s, bucket));
      hi = Math.max(hi, bucketStart(Math.max(r.s, r.e - 1), bucket));
    }
    const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const limit = query.limit ?? 8;
    const kept = new Set(ranked.slice(0, limit).map(([k]) => k));
    const truncated = Math.max(0, ranked.length - kept.size);
    const fold = (g: string) => (kept.has(g) ? g : METRIC_OTHER_KEY);

    const buckets = fillBuckets(lo, hi, bucket);
    const index = new Map(buckets.map((b, i) => [b, i]));
    const byKey = new Map<string, number[]>();
    const valuesFor = (key: string): number[] => {
      let values = byKey.get(key);
      if (!values) byKey.set(key, (values = new Array<number>(buckets.length).fill(0)));
      return values;
    };
    for (const r of contained) {
      const i = index.get(Number(r.b));
      if (i !== undefined) valuesFor(fold(r.g))[i]! += Number(r.ms);
    }
    for (const r of straddling) distributeSpan(r.s, r.e, buckets, bucket, valuesFor(fold(r.g)));

    const foldedCounts = new Map<string, number>();
    for (const [g, n] of counts) foldedCounts.set(fold(g), (foldedCounts.get(fold(g)) ?? 0) + n);

    const series = [...byKey]
      .map(([key, values]) => ({
        key,
        label: spanLabelFor(key, query.groupBy),
        // Summed from the distributed buckets rather than carried alongside
        // them, so the headline of a series can never disagree with the points
        // drawn for it.
        total: values.reduce((a, b) => a + b, 0),
        count: foldedCounts.get(key) ?? 0,
        values,
      }))
      .sort((a, b) =>
        a.key === METRIC_OTHER_KEY ? 1 : b.key === METRIC_OTHER_KEY ? -1 : b.total - a.total,
      );

    return {
      buckets,
      bucket,
      series,
      total: series.reduce((sum, s) => sum + s.total, 0),
      spans: series.reduce((sum, s) => sum + s.count, 0),
      truncated,
    };
  }

  /**
   * The runtime leaderboard — "which chat / subagent / tool owns this window".
   *
   * Carries BOTH measures per row, because they answer different questions and
   * the gap between them is itself informative: `ms` is attributed time (a plain
   * sum, which parallel tool calls inflate) and `busyMs` is wall clock (each
   * actor's intervals unioned first). For a chat that runs five agents at once
   * the first is agent-hours and the second is hours.
   */
  spanTotals(
    query: MetricSpanQueryInput & { groupBy: MetricSpanDimension },
  ): MetricSpanTotalsResponse {
    this.flush();
    const { from, to } = this.window(query);
    const live = this.now();
    const groupExpr = SPAN_COLUMN[query.groupBy];
    const limit = query.limit ?? 8;
    const { rows, reach, busy } = this.db.read(() => {
      const cte = this.spanPlan(from, to, live, query.filter, groupExpr);
      const rows = this.db
        .prepare(
          `${cte.sql} SELECT g, SUM(ms) AS ms, SUM(n) AS n,
                  COUNT(DISTINCT chat_id) AS chats, ${ACTOR_COUNT_SQL} AS actors, MAX(e) AS last
           FROM clipped GROUP BY g ORDER BY ms DESC, g ASC`,
        )
        .all(...cte.params) as {
        g: string;
        ms: number;
        n: number;
        chats: number;
        actors: number;
        last: number;
      }[];
      const reach = this.db
        .prepare(
          `${cte.sql} SELECT COUNT(DISTINCT chat_id) AS chats, ${ACTOR_COUNT_SQL} AS actors FROM clipped`,
        )
        .get(...cte.params) as { chats: number; actors: number } | undefined;
      const kept = rows.length > limit ? new Set(rows.slice(0, limit).map((r) => r.g)) : null;
      return { rows, reach, busy: this.spanBusy(cte, live, query.filter, groupExpr, kept) };
    });
    const unionRows = busy.rows;
    const busyByGroup = unionByGroup(unionRows);

    const head = rows.slice(0, limit);
    const totals = head.map((r) => ({
      key: r.g,
      label: spanLabelFor(r.g, query.groupBy),
      ms: Number(r.ms),
      busyMs: (busyByGroup.get(r.g) ?? 0) + (busy.roll.byGroup.get(r.g) ?? 0),
      count: Number(r.n),
      chats: Number(r.chats),
      actors: Number(r.actors),
      lastAt: Number(r.last),
    }));
    const rest = rows.slice(limit);
    if (rest.length) {
      const kept = new Set(head.map((r) => r.g));
      totals.push({
        key: METRIC_OTHER_KEY,
        label: `Other (${rest.length})`,
        ms: rest.reduce((sum, r) => sum + Number(r.ms), 0),
        // RE-UNIONED across the folded groups rather than summed from them: one
        // actor can appear in several, and adding their wall clocks would report
        // it twice. Same trap the `chats` column below sidesteps by taking a max.
        busyMs: unionUnder(unionRows, METRIC_OTHER_KEY, (g) => !kept.has(g)) + busy.roll.other,
        count: rest.reduce((sum, r) => sum + Number(r.n), 0),
        chats: rest.reduce((max, r) => Math.max(max, Number(r.chats)), 0),
        actors: rest.reduce((max, r) => Math.max(max, Number(r.actors)), 0),
        lastAt: rest.reduce((max, r) => Math.max(max, Number(r.last)), 0),
      });
    }
    return {
      totals,
      ms: rows.reduce((sum, r) => sum + Number(r.ms), 0),
      busyMs: unionUnder(unionRows, "") + busy.roll.all,
      groups: rows.length,
      chats: Number(reach?.chats ?? 0),
      actors: Number(reach?.actors ?? 0),
    };
  }

  /** The headline numbers for a window — one call, everything a hero row needs. */
  spanSummary(
    opts: { from?: number; to?: number; filter?: MetricSpanFilter } = {},
  ): MetricSpanSummary {
    this.flush();
    const { from, to } = this.window(opts);
    const live = this.now();
    const { byState, reach, busy } = this.db.read(() => {
      const cte = this.spanPlan(from, to, live, opts.filter, "''");
      return {
        byState: this.db
          .prepare(
            `${cte.sql} SELECT state, SUM(ms) AS ms, SUM(n) AS n, SUM(still_open) AS open
             FROM clipped GROUP BY state`,
          )
          .all(...cte.params) as { state: MetricState; ms: number; n: number; open: number }[],
        reach: this.db
          .prepare(
            `${cte.sql} SELECT COUNT(DISTINCT chat_id) AS chats, ${ACTOR_COUNT_SQL} AS actors FROM clipped`,
          )
          .get(...cte.params) as { chats: number; actors: number } | undefined,
        // One group, so the rows are already actor-then-time and the union is
        // a single pass.
        busy: this.spanBusy(cte, live, opts.filter, "''", null),
      };
    });

    const states: MetricSpanSummary["byState"] = {};
    const classes: Partial<Record<MetricActivityClass, number>> = {};
    let attributedMs = 0;
    let spans = 0;
    let open = 0;
    for (const row of byState) {
      const ms = Number(row.ms);
      states[row.state] = (states[row.state] ?? 0) + ms;
      const cls = activityClass(row.state);
      classes[cls] = (classes[cls] ?? 0) + ms;
      attributedMs += ms;
      spans += Number(row.n);
      open += Number(row.open);
    }
    return {
      from,
      to,
      busyMs: (unionByGroup(busy.rows).get("") ?? 0) + busy.roll.all,
      attributedMs,
      byState: states,
      byClass: classes,
      spans,
      chats: Number(reach?.chats ?? 0),
      actors: Number(reach?.actors ?? 0),
      open,
    };
  }

  /** Distinct values per span dimension, for the runtime filter controls. */
  spanFacets(
    opts: { from?: number; to?: number; filter?: MetricSpanFilter } = {},
  ): MetricSpanFacetsResponse {
    this.flush();
    const { from, to } = this.window(opts);
    const live = this.now();
    return this.db.read(() => {
      const facets: MetricSpanFacetsResponse["facets"] = {};
      for (const dim of SPAN_DIMENSIONS) {
        if (SPAN_UNFACETED.has(dim)) continue;
        // A dimension's own filter is dropped before computing its options, so
        // picking one value doesn't hide the others you'd need to change your mind.
        const filter = { ...(opts.filter ?? {}) };
        delete filter[dim];
        // `SUM(n)` over the plan counts each span in the window once — the
        // same number the raw `COUNT(*)` over the overlap test gave.
        const cte = this.spanPlan(from, to, live, filter, SPAN_COLUMN[dim]);
        const rows = this.db
          .prepare(
            `${cte.sql} SELECT g AS v, SUM(n) AS c FROM clipped
             GROUP BY v ORDER BY c DESC, v ASC LIMIT ${FACET_LIMIT}`,
          )
          .all(...cte.params) as { v: string; c: number }[];
        facets[dim] = rows.map((r) => ({ value: r.v, count: Number(r.c) }));
      }
      const range = this.spanRange();
      // An open span's effective end is NOW, exactly as every read treats it —
      // falling back to its START would leave the range short of the present for
      // as long as anything is running, which is when someone is most likely to
      // be looking.
      const hi = range.open ? Math.max(live, range.maxEnd ?? live) : range.maxEnd;
      return {
        facets,
        range: { from: range.lo, to: hi },
        rows: range.n,
      };
    });
  }

  /**
   * The span ledger's extent, for the facets' `range`: earliest start, latest
   * closed end, row count, and whether anything is open (whose end is "now",
   * applied by the caller so the memo never freezes the clock).
   *
   * `MAX(end_ts)` has no index, so the obvious query scans the table. With
   * the rollup it doesn't have to: a slice in a later hour always ends later
   * than any slice in an earlier one, so the latest end among sealed spans is
   * in the newest rolled-up hour; a span ending past the frontier either
   * started within SPAN_LONG_MS of it or is long, and both are indexed.
   */
  private spanRange(): { lo: number | null; maxEnd: number | null; n: number; open: boolean } {
    return this.memo("range:span", () => {
      const base = this.db
        .prepare(
          `SELECT MIN(start_ts) AS lo, COUNT(*) AS n,
                  EXISTS (SELECT 1 FROM metric_span WHERE end_ts IS NULL) AS open
             FROM metric_span`,
        )
        .get() as { lo: number | null; n: number; open: number } | undefined;
      const S = rollupFrontier(this.db);
      const end = (
        S > 0
          ? this.db
              .prepare(
                `SELECT MAX(
                   COALESCE((SELECT MAX(last) FROM metric_span_hour
                              WHERE hour = (SELECT MAX(hour) FROM metric_span_hour WHERE hour < ?)), 0),
                   COALESCE((SELECT MAX(end_ts) FROM metric_span WHERE start_ts >= ?), 0),
                   COALESCE((SELECT MAX(end_ts) FROM metric_span
                              WHERE ${SPAN_LONG_SQL} AND start_ts < ?), 0)) AS hi`,
              )
              .get(S, S - SPAN_LONG_MS, S - SPAN_LONG_MS)
          : this.db.prepare("SELECT MAX(end_ts) AS hi FROM metric_span").get()
      ) as { hi: number | null } | undefined;
      const maxEnd = end?.hi === null || end?.hi === undefined || Number(end.hi) === 0 ? null : Number(end.hi);
      return {
        lo: base?.lo ?? null,
        maxEnd,
        n: Number(base?.n ?? 0),
        open: Number(base?.open ?? 0) === 1,
      };
    });
  }

  /** The most recent matching spans — the runtime activity tail. */
  recentSpans(
    opts: { from?: number; to?: number; filter?: MetricSpanFilter; limit?: number } = {},
  ): MetricSpan[] {
    this.flush();
    const { from, to } = this.window(opts);
    const live = this.now();
    const limit = Math.min(Math.max(1, opts.limit ?? 100), 500);
    const lo = spanLookback(from, to);
    const rest = this.spanOverlapAndFilter(from, live, opts.filter);
    // NOT through spanWhere's `seq IN (…)`. Newest-first with a LIMIT is the
    // one read that was already cheap: it walks metric_span_start backwards
    // from `to` and stops at the 50th match (~1 ms). The sub-select would
    // materialise and sort the whole window first (~400 ms at 7 days). Every
    // span that started in [lo, to) is newer than every open or long one that
    // started before `lo`, so the range is read first, newest-first and
    // early-stopping, and the other two branches only fill whatever is left.
    const recent = this.db
      .prepare(
        `SELECT * FROM metric_span WHERE start_ts >= ? AND start_ts < ? AND ${rest.sql}
         ORDER BY start_ts DESC, seq DESC LIMIT ?`,
      )
      .all(lo, to, ...rest.params, limit) as Record<string, unknown>[];
    const older =
      recent.length < limit
        ? (this.db
            .prepare(
              `SELECT * FROM metric_span WHERE seq IN (
                 SELECT seq FROM metric_span WHERE end_ts IS NULL AND start_ts < ?
                 UNION ALL SELECT seq FROM metric_span WHERE ${SPAN_LONG_SQL} AND start_ts < ?)
               AND ${rest.sql} ORDER BY start_ts DESC, seq DESC LIMIT ?`,
            )
            .all(lo, lo, ...rest.params, limit - recent.length) as Record<string, unknown>[])
        : [];
    return [...recent, ...older].map(rowToSpan);
  }
}

/* --------------------------------------------------------------- helpers */

/**
 * The earliest start a CLOSED, not-long span can have and still overlap a
 * window opening at `from` (see SPAN_LONG_MS). Capped at `to` so a degenerate
 * window never yields a range whose bounds are crossed.
 */
function spanLookback(from: number, to: number): number {
  return Math.min(to, from - SPAN_LONG_MS);
}

/**
 * SQL that snaps `ts` to the start of its bucket, back in epoch ms.
 *
 * All four widths go through SQLite's date functions rather than integer
 * division, because two of them cannot be done any other way: months are not a
 * fixed number of ms, and weeks need an anchor. Everything is UTC, including the
 * client's rendering of the result — a bucket boundary that moved with the
 * viewer's timezone would make the same query disagree with itself.
 */
export function bucketSql(bucket: "hour" | "day" | "week" | "month", expr = "ts"): string {
  const t = `${expr} / 1000, 'unixepoch'`;
  switch (bucket) {
    case "hour":
      return `unixepoch(strftime('%Y-%m-%d %H:00:00', ${t})) * 1000`;
    case "day":
      return `unixepoch(date(${t})) * 1000`;
    // `weekday 1` moves FORWARD to the next Monday (or stays put on one), so the
    // -7 days walks back to the Monday on or before the timestamp.
    case "week":
      return `unixepoch(date(${t}, 'weekday 1', '-7 days')) * 1000`;
    case "month":
      return `unixepoch(date(${t}, 'start of month')) * 1000`;
  }
}

/**
 * Every bucket start from `first` to `last` inclusive, so gaps render as zeros.
 *
 * The `METRIC_MAX_BUCKETS` guard is a BACKSTOP against a runaway allocation,
 * not a policy: `resolveBucket` has already coarsened the width so the window
 * fits, and `first`/`last` come from the DATA (whose span can only be narrower
 * than the requested window), so it should never bind. It must not be relied on
 * to trim, because a row whose bucket got trimmed away is a row silently
 * dropped from both its series and the response total.
 */
export function fillBuckets(
  first: number,
  last: number,
  bucket: "hour" | "day" | "week" | "month",
): number[] {
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return [];
  const out: number[] = [];
  if (bucket === "month") {
    // Months aren't a fixed width, so step the calendar rather than the clock.
    const start = new Date(first);
    let cur = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
    while (cur <= last && out.length < METRIC_MAX_BUCKETS) {
      out.push(cur);
      const c = new Date(cur);
      cur = Date.UTC(c.getUTCFullYear(), c.getUTCMonth() + 1, 1);
    }
    return out;
  }
  const step = bucket === "hour" ? 3_600_000 : bucket === "day" ? 86_400_000 : 604_800_000;
  for (let t = first; t <= last && out.length < METRIC_MAX_BUCKETS; t += step) out.push(t);
  return out;
}

/** Human label for a group key. `""` means the column was NULL. */
function labelFor(key: string, dim: MetricDimension | undefined): string {
  if (key === METRIC_OTHER_KEY) return "Other";
  if (key !== "") return key;
  switch (dim) {
    case "agent":
      return "(default agent)";
    case "subagent":
      return "(main loop)";
    case "model":
      return "(default model)";
    default:
      return "(none)";
  }
}

/** A DB row back into the wire shape (nulls dropped, `ok` back to a boolean). */
function rowToEvent(row: Record<string, unknown>): MetricEvent {
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
  return {
    id: Number(row.seq),
    ts: Number(row.ts),
    category: row.category as MetricEvent["category"],
    identifier: String(row.identifier),
    detail: str(row.detail),
    projectId: str(row.project_id),
    chatId: str(row.chat_id),
    agent: str(row.agent),
    subagent: str(row.subagent),
    model: str(row.model),
    harness: str(row.harness),
    turn: num(row.turn),
    ok: row.ok === null || row.ok === undefined ? undefined : Number(row.ok) === 1,
    source: (str(row.source) ?? "live") as MetricEvent["source"],
    eventKey: str(row.event_key),
  };
}

/** Human label for a span group key. `""` means the column was NULL. */
function spanLabelFor(key: string, dim: MetricSpanDimension | undefined): string {
  if (key === METRIC_OTHER_KEY) return "Other";
  // The two derived dimensions have authored labels; everything else IS its
  // value, and inventing a prettier one would break the filter chip that has to
  // send the value back.
  if (dim === "state") return METRIC_STATE_LABELS[key as MetricState] ?? key;
  if (dim === "class") return METRIC_ACTIVITY_CLASS_LABELS[key as MetricActivityClass] ?? key;
  if (key !== "") return key;
  switch (dim) {
    case "agent":
      return "(default agent)";
    case "runId":
    case "subagent":
      return "(main loop)";
    case "model":
      return "(default model)";
    default:
      return "(none)";
  }
}

/** A span row back into the wire shape (nulls dropped, flags back to booleans). */
function rowToSpan(row: Record<string, unknown>): MetricSpan {
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
  const bool = (v: unknown) => (v === null || v === undefined ? undefined : Number(v) === 1);
  return {
    id: Number(row.seq),
    startTs: Number(row.start_ts),
    endTs: row.end_ts === null || row.end_ts === undefined ? null : Number(row.end_ts),
    state: row.state as MetricState,
    identifier: String(row.identifier),
    runId: str(row.run_id),
    detail: str(row.detail),
    projectId: str(row.project_id),
    chatId: str(row.chat_id),
    agent: str(row.agent),
    subagent: str(row.subagent),
    model: str(row.model),
    harness: str(row.harness),
    turn: num(row.turn),
    ok: bool(row.ok),
    source: (str(row.source) ?? "live") as MetricSpan["source"],
    reportedMs: num(row.reported_ms),
    truncated: bool(row.truncated),
    spanKey: str(row.span_key),
  };
}
