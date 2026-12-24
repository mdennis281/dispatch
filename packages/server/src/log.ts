/**
 * The server's application log: `<dataDir>/server.log`, one JSON object per
 * line, leveled, scoped per service.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * Before it, the server had no logger at all. Fastify ran with `logger: false`,
 * the ninety-odd `console.*` calls went to `boot-<port>.log` — which
 * `launch.py` opens in "w" mode, so every restart erased the last run's
 * warnings — and the hundreds of `.catch(() => {})` sites meant a failed
 * auto-resume, trunk sync or PR poll left no trace anywhere. What grew instead
 * was one purpose-built file per incident: crash.log, perf.log, requests.log.
 * Those still exist and still work as they did (other tooling reads them), and
 * their events are now ALSO written here, so there is one place to look first.
 *
 * ── The invariants, each paid for by an earlier diagnostic ──────────────────
 *  - **Never throws, never re-enters.** crash-log.ts's first version looped on
 *    EPIPE and wrote 391,428 entries (106 MB) in three minutes off ONE seed
 *    fault. Every entry point here is wrapped, a log call made while a record
 *    is being written is dropped and counted, and console output latches dead
 *    on a stream `error` event (the async EPIPE that try/catch cannot see).
 *  - **Non-blocking.** Records are buffered and appended in batches off the
 *    hot path; the only synchronous writes are the shutdown/crash flushes,
 *    where an async write would lose the race against the exit.
 *  - **Bounded.** Rotates at SERVER_LOG_MAX_BYTES keeping SERVER_LOG_GENERATIONS;
 *    a flood guard caps any one message at FLOOD_MAX lines a minute; the
 *    in-memory buffer has a ceiling and counts what it had to drop. At the
 *    default level a healthy idle server writes a few lines per boot — the
 *    same bargain perf.log and requests.log make, because a diagnostic that
 *    costs disk when nothing is wrong gets turned off.
 *  - **Ids and metadata only.** No message or prompt content, no secrets, no
 *    environment values. Call sites pass ids and counts; the serialiser
 *    additionally scrubs credential shapes out of every string, blanks fields
 *    whose NAME says secret, keeps error stacks to their frames (the message
 *    line of an execa error is the whole command line, commit message and all)
 *    and replaces an execa error's message with program + subcommand + the
 *    first line of stderr.
 *  - **Test-friendly.** Nothing is written anywhere until `configureLogging()`
 *    runs, and only the production entrypoint (`start.ts`) calls it. The tests
 *    build dozens of apps on temp dirs in one process and never configure it,
 *    so they write no log files and print nothing; `captureLogs()` is their
 *    seam. Module-global rather than per-app (unlike request-log.ts) because
 *    the call sites are deep inside services and `exec-binary.ts`, which have
 *    no app to ask — and the per-app reason does not arise when only one
 *    caller in the process ever sets the destination.
 *
 * No logging library: pino would bring a worker-thread transport and a
 * dependency tree for a few hundred lines that crash-log, perf and request-log
 * already show how to write, and none of them would honour the invariants above
 * without the same wrapping anyway.
 */
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  HttpError,
  DEFAULT_LOG_LEVEL,
  LOG_LEVEL_OVERRIDE_FILE,
  LOG_OVERRIDE_DEFAULT_MS,
  LOG_OVERRIDE_MAX_MS,
  LogLevelOverrideFileSchema,
  SERVER_LOG_FILE,
  SERVER_LOG_GENERATIONS,
  SERVER_LOG_MAX_BYTES,
  envVar,
  formatLevelSpec,
  levelForScope,
  logLevelRank,
  mostVerbose,
  parseLevelSpec,
  type LevelSpec,
  type LogLevel,
  type LogLevelState,
  type LogRecord,
} from "@dispatch/shared";

import { buildRecord, normalizeFields, serialize, serializeError, type LogFields } from "./log-serialize.js";
import { ConsoleSink, FileSink } from "./log-sinks.js";

export { serializeError, type LogFields };

export interface ThrottleOptions {
  /**
   * At most one record per this many ms for the same key; the next one that
   * gets through carries `suppressed: N`. For failures that repeat on a poll's
   * cadence: the worktree detector ticks every 4s, and a project whose repo is
   * broken would otherwise write the same line 21,600 times a day — at the
   * DEFAULT level, which is the level that must stay quiet.
   */
  every?: number;
  /**
   * What counts as "the same". Default: scope + msg + the record's chatId/projectId.
   * Given without `every`, it only splits the flood guard: one hot template
   * (`exec`'s "spawn") is then 60 a minute PER key, not 60 a minute in all.
   */
  key?: string;
}

export interface SwallowOptions extends ThrottleOptions {
  /** Default `warn`. `debug` for failures that are expected in normal operation (a send racing a close). */
  level?: LogLevel;
}

export interface Logger {
  readonly scope: string;
  debug(msg: string, fields?: LogFields | Error): void;
  info(msg: string, fields?: LogFields | Error): void;
  warn(msg: string, fields?: LogFields | Error): void;
  error(msg: string, fields?: LogFields | Error): void;
  /** Any level, with throttling — the form for a call site that fires on a timer. */
  log(level: LogLevel, msg: string, fields?: LogFields, opts?: ThrottleOptions): void;
  /** Whether a record at `level` would be kept — guard any field that costs something to build. */
  enabled(level: LogLevel): boolean;
  /** `child("sweep")` → scope `<scope>.sweep`; `child({ chatId })` binds fields to every record. */
  child(scopeOrFields: string | LogFields, fields?: LogFields): Logger;
  /**
   * A `.catch` handler that RECORDS the failure and then does exactly what
   * `() => {}` did. The conversion of a silent swallow is one mechanical edit:
   *
   *   void trunkSync.syncForChat(chatId, "merge").catch(log.swallow("trunk sync failed", { chatId }));
   */
  swallow(msg: string, fields?: LogFields, opts?: SwallowOptions): (err: unknown) => undefined;
  /** As {@link swallow}, resolving to `value` — the logged form of `.catch(() => null)`. */
  fallback<T>(value: T, msg: string, fields?: LogFields, opts?: SwallowOptions): (err: unknown) => T;
}

/* ------------------------------------------------------------------- knobs */

/** Any one (level, scope, msg) past this many lines in a minute is suppressed and counted. */
export const FLOOD_MAX = 60;
const FLOOD_WINDOW_MS = 60_000;
/** How often the override file is checked. A stat on an idle server; the CLI says "within 5s". */
export const LEVEL_POLL_MS = 5_000;

/* ------------------------------------------------------------------- state */

interface Override {
  spec: LevelSpec;
  raw: string;
  until: number;
}

interface LogState {
  base: LevelSpec;
  baseRaw: string;
  override: Override | undefined;
  effective: LevelSpec;
  /** Rank of the most verbose level anything asks for: below it, `emit` returns at once. */
  floor: number;
  /** scope → minimum rank under `effective`. */
  cache: Map<string, number>;
  file: FileSink | undefined;
  console: ConsoleSink | undefined;
  /** `captureLogs()` sinks. */
  taps: Set<(record: LogRecord) => void>;
  /** The data dir `configureLogging` was given — where the override file lives. */
  dataDir: string | undefined;
  emitting: boolean;
  /** Records dropped because they arrived while one was being written. */
  reentered: number;
  flood: Map<string, { start: number; n: number; suppressed: number }>;
  /** `every`-throttled keys: when one last got through, and what has been held back since. */
  throttle: Map<string, { at: number; suppressed: number }>;
}

function envBase(env: NodeJS.ProcessEnv): { spec: LevelSpec; raw: string } {
  const raw = envVar(env, "LOG_LEVEL")?.trim();
  if (raw) {
    const parsed = parseLevelSpec(raw);
    if (!("error" in parsed)) return { spec: parsed, raw: formatLevelSpec(parsed) };
  }
  return { spec: { base: DEFAULT_LOG_LEVEL, scopes: [] }, raw: DEFAULT_LOG_LEVEL };
}

function freshState(env: NodeJS.ProcessEnv = process.env): LogState {
  const base = envBase(env);
  return {
    base: base.spec,
    baseRaw: base.raw,
    override: undefined,
    effective: base.spec,
    floor: logLevelRank(mostVerbose(base.spec)),
    cache: new Map(),
    file: undefined,
    console: undefined,
    taps: new Set(),
    dataDir: undefined,
    emitting: false,
    reentered: 0,
    flood: new Map(),
    throttle: new Map(),
  };
}

let state: LogState = freshState();

function setEffective(spec: LevelSpec): void {
  state.effective = spec;
  state.floor = logLevelRank(mostVerbose(spec));
  state.cache.clear();
}

function minRankFor(scope: string): number {
  let rank = state.cache.get(scope);
  if (rank === undefined) {
    rank = logLevelRank(levelForScope(state.effective, scope));
    // Scopes are a small fixed set in practice; the cap only guards a caller
    // that builds scope names from data.
    if (state.cache.size > 500) state.cache.clear();
    state.cache.set(scope, rank);
  }
  return rank;
}

function enabledFor(scope: string, level: LogLevel): boolean {
  const rank = logLevelRank(level);
  return rank >= state.floor && rank >= minRankFor(scope);
}

/**
 * The per-message flood guard. Returns -1 to suppress, else how many earlier
 * copies were suppressed (to be noted on this one).
 *
 * The lesson of crash-log's 106 MB: a logger that faithfully records a fault
 * firing in a loop is how a diagnostic fills a disk. Keyed by the message
 * TEMPLATE (call sites pass constant strings and put the variables in fields),
 * so a thousand chats each failing once are not one flood.
 */
function floodCheck(level: LogLevel, scope: string, msg: string, now: number): number {
  const key = `${level}|${scope}|${msg}`;
  const slot = state.flood.get(key);
  if (!slot || now - slot.start >= FLOOD_WINDOW_MS) {
    const carried = slot?.suppressed ?? 0;
    if (state.flood.size > 2_000) state.flood.clear();
    state.flood.set(key, { start: now, n: 1, suppressed: 0 });
    return carried;
  }
  slot.n++;
  if (slot.n > FLOOD_MAX) {
    slot.suppressed++;
    return -1;
  }
  return 0;
}

/** As {@link floodCheck}, for one key on a caller-chosen interval. */
function throttleCheck(key: string, every: number, now: number): number {
  const slot = state.throttle.get(key);
  if (slot && now - slot.at < every) {
    slot.suppressed++;
    return -1;
  }
  if (state.throttle.size > 2_000) state.throttle.clear();
  state.throttle.set(key, { at: now, suppressed: 0 });
  return slot?.suppressed ?? 0;
}

interface EmitOptions extends ThrottleOptions {
  console?: boolean;
}

function emit(
  level: LogLevel,
  scope: string,
  bound: LogFields | undefined,
  msg: string,
  fields: LogFields | Error | undefined,
  opts?: EmitOptions,
): void {
  try {
    if (!enabledFor(scope, level)) return;
    if (state.emitting) {
      state.reentered++;
      return;
    }
    state.emitting = true;
    try {
      const now = Date.now();
      const normalized = normalizeFields(fields);
      let held = 0;
      if (opts?.every) {
        const ids = { ...bound, ...normalized };
        const key = opts.key ?? `${String(ids.chatId ?? "")}|${String(ids.projectId ?? "")}`;
        held = throttleCheck(`${level}|${scope}|${msg}|${key}`, opts.every, now);
        if (held < 0) return;
      }
      const flooded = floodCheck(level, scope, opts?.key ? `${msg}|${opts.key}` : msg, now);
      if (flooded < 0) return;
      const record = buildRecord(level, scope, msg, bound, normalized, now);
      if (held + flooded > 0) record.suppressed = held + flooded;
      if (state.reentered) {
        record.reentered = state.reentered;
        state.reentered = 0;
      }
      if (state.file) state.file.write(serialize(record));
      if (state.console && opts?.console !== false) state.console.write(record);
      for (const tap of state.taps) {
        try {
          tap(record);
        } catch {
          /* a test's tap is not allowed to break logging either */
        }
      }
    } finally {
      state.emitting = false;
    }
  } catch {
    // Nothing escapes. A logger that can throw turns every call site into a
    // new way to fail — and inside a crash handler, into a loop.
  }
}

/* ------------------------------------------------------------------ loggers */

class ScopedLogger implements Logger {
  constructor(
    readonly scope: string,
    private readonly bound: LogFields | undefined,
  ) {}

  enabled(level: LogLevel): boolean {
    try {
      return enabledFor(this.scope, level);
    } catch {
      return false;
    }
  }

  debug(msg: string, fields?: LogFields | Error): void {
    emit("debug", this.scope, this.bound, msg, fields);
  }

  info(msg: string, fields?: LogFields | Error): void {
    emit("info", this.scope, this.bound, msg, fields);
  }

  warn(msg: string, fields?: LogFields | Error): void {
    emit("warn", this.scope, this.bound, msg, fields);
  }

  error(msg: string, fields?: LogFields | Error): void {
    emit("error", this.scope, this.bound, msg, fields);
  }

  log(level: LogLevel, msg: string, fields?: LogFields, opts?: ThrottleOptions): void {
    emit(level, this.scope, this.bound, msg, fields, opts);
  }

  child(scopeOrFields: string | LogFields, fields?: LogFields): Logger {
    if (typeof scopeOrFields === "string") {
      return new ScopedLogger(`${this.scope}.${scopeOrFields}`, mergeFields(this.bound, fields));
    }
    return new ScopedLogger(this.scope, mergeFields(this.bound, scopeOrFields));
  }

  swallow(msg: string, fields?: LogFields, opts?: SwallowOptions): (err: unknown) => undefined {
    return (err: unknown) => {
      emit(opts?.level ?? "warn", this.scope, this.bound, msg, { ...fields, err }, opts);
      return undefined;
    };
  }

  fallback<T>(value: T, msg: string, fields?: LogFields, opts?: SwallowOptions): (err: unknown) => T {
    return (err: unknown) => {
      emit(opts?.level ?? "warn", this.scope, this.bound, msg, { ...fields, err }, opts);
      return value;
    };
  }
}

function mergeFields(a: LogFields | undefined, b: LogFields | undefined): LogFields | undefined {
  if (!a) return b;
  if (!b) return a;
  return { ...a, ...b };
}

/** A logger for one service. Cheap: create one per module, at the top. */
export function logger(scope: string, fields?: LogFields): Logger {
  return new ScopedLogger(scope, fields);
}

/**
 * Run one background pass with its lifecycle on the record: `<what> started` /
 * `<what> finished` (with `ms` and whatever `summarize` counts) at debug, and
 * `<what> failed` at warn — always — before the rejection carries on to the
 * caller exactly as it would have.
 */
export async function traced<T>(
  log: Logger,
  what: string,
  run: () => Promise<T>,
  summarize?: (result: T) => LogFields,
): Promise<T> {
  const t0 = performance.now();
  log.debug(`${what} started`);
  try {
    const result = await run();
    if (log.enabled("debug")) {
      let counts: LogFields | undefined;
      try {
        counts = summarize?.(result);
      } catch {
        counts = undefined;
      }
      log.debug(`${what} finished`, { ms: Math.round(performance.now() - t0), ...counts });
    }
    return result;
  } catch (err) {
    log.warn(`${what} failed`, { ms: Math.round(performance.now() - t0), err });
    throw err;
  }
}

/**
 * The `.catch` for a promise whose failure {@link traced} has already recorded:
 * a sweep timer's `void this.sweep().catch(alreadyLogged)`, where the retry is
 * the next tick. Named so it never reads as one of the silent swallows.
 */
export function alreadyLogged(): undefined {
  return undefined;
}

/* ------------------------------------------------------------ the override */

function readOverride(raw: string, now: number): Override | undefined {
  const parsed = LogLevelOverrideFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return undefined;
  const spec = parseLevelSpec(parsed.data.spec);
  if ("error" in spec) return undefined;
  const until = Date.parse(parsed.data.until);
  if (!Number.isFinite(until) || until <= now) return undefined;
  // Even a hand-written file cannot pin a raised level for longer than the cap.
  return { spec, raw: formatLevelSpec(spec), until: Math.min(until, now + LOG_OVERRIDE_MAX_MS) };
}

function applyOverride(next: Override | undefined, by: string): void {
  const before = formatLevelSpec(state.effective);
  state.override = next;
  setEffective(next?.spec ?? state.base);
  const after = formatLevelSpec(state.effective);
  if (before !== after) {
    internal.info("log level changed", {
      spec: after,
      from: before,
      by,
      ...(next ? { until: new Date(next.until).toISOString() } : {}),
    });
  }
}

/** Drop an override whose time is up. Cheap; called wherever the state is read. */
function expireOverride(now = Date.now()): boolean {
  if (!state.override || now < state.override.until) return false;
  applyOverride(undefined, "expiry");
  return true;
}

/**
 * Watches `<dataDir>/log-level.json`. A stat every LEVEL_POLL_MS — which is
 * what lets the CLI raise the level of a running server (see
 * LOG_LEVEL_OVERRIDE_FILE for why it is a file) — plus the expiry that makes a
 * forgotten `debug` lapse on its own.
 */
class OverrideWatcher {
  private mtime = -1;
  private readonly timer: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(
    private readonly file: string,
    pollMs: number,
  ) {
    this.loadSync();
    this.timer = setInterval(() => void this.tick(), pollMs);
    this.timer.unref();
  }

  /** At boot: a raise that outlives a restart is still in force until it lapses. */
  private loadSync(): void {
    try {
      this.mtime = statSync(this.file).mtimeMs;
      const next = readOverride(readFileSync(this.file, "utf8"), Date.now());
      if (next) applyOverride(next, "file");
    } catch {
      /* no override, or an unreadable one — the env default stands */
    }
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (expireOverride()) await rm(this.file, { force: true }).catch(() => undefined);
      let mtime: number;
      try {
        mtime = (await stat(this.file)).mtimeMs;
      } catch {
        // Deleted by hand or by `dispatch logs level reset`: back to the default.
        if (this.mtime !== -1 && state.override) applyOverride(undefined, "file");
        this.mtime = -1;
        return;
      }
      if (mtime === this.mtime) return;
      this.mtime = mtime;
      let next: Override | undefined;
      try {
        next = readOverride(await readFile(this.file, "utf8"), Date.now());
      } catch {
        next = undefined;
      }
      applyOverride(next, "file");
    } catch {
      /* the poll is best-effort; the next tick tries again */
    } finally {
      this.busy = false;
    }
  }

  /** Our own write: remember its mtime so the next tick doesn't re-apply it. */
  noteWritten(mtime: number): void {
    this.mtime = mtime;
  }

  close(): void {
    clearInterval(this.timer);
  }
}

let watcher: OverrideWatcher | undefined;

/** What `/api/logs/level` reports. */
export function logLevelState(): LogLevelState {
  try {
    expireOverride();
  } catch {
    /* reporting must not fail */
  }
  return {
    effective: formatLevelSpec(state.effective),
    base: state.baseRaw,
    ...(state.override
      ? { override: { spec: state.override.raw, until: new Date(state.override.until).toISOString() } }
      : {}),
  };
}

export class InvalidLevelSpecError extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

/**
 * Raise (or with `spec: null`, clear) the level at runtime — the owner-only
 * route's half. Applies in memory at once and persists to `dataDir`'s override
 * file, the same file the CLI writes, so both doors lead to one state and a
 * raise survives a restart until it lapses.
 */
export async function setLogLevelOverride(
  dataDir: string,
  spec: string | null | undefined,
  forMs: number = LOG_OVERRIDE_DEFAULT_MS,
): Promise<LogLevelState> {
  const file = join(dataDir, LOG_LEVEL_OVERRIDE_FILE);
  if (!spec) {
    await rm(file, { force: true });
    applyOverride(undefined, "http");
    return logLevelState();
  }
  const parsed = parseLevelSpec(spec);
  if ("error" in parsed) throw new InvalidLevelSpecError(`Invalid level: ${parsed.error}`);
  const until = Date.now() + Math.min(Math.max(1_000, forMs), LOG_OVERRIDE_MAX_MS);
  const raw = formatLevelSpec(parsed);
  await mkdir(dataDir, { recursive: true });
  await writeFile(file, JSON.stringify({ spec: raw, until: new Date(until).toISOString() }) + "\n");
  try {
    if (watcher && state.dataDir === dataDir) watcher.noteWritten((await stat(file)).mtimeMs);
  } catch {
    /* the watcher re-reads it, which applies the same override again */
  }
  applyOverride({ spec: parsed, raw, until }, "http");
  return logLevelState();
}

/* ---------------------------------------------------------------- lifecycle */

export interface LoggingOptions {
  /** Where `server.log` and the override file live (`config.dataDir`). */
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  /** Echo to stdout/stderr. Default true. */
  console?: boolean;
  /** Minimum level echoed. Default `info` whatever the file level, so a raised `exec=debug` doesn't flood the terminal. */
  consoleLevel?: LogLevel;
  /** Test seams. */
  maxBytes?: number;
  generations?: number;
  levelPollMs?: number;
}

const internal = logger("log");

let offExit: (() => void) | undefined;

/**
 * Start writing. Called once, first thing, by the production entrypoint
 * (`start.ts`). Returns the uninstall. Configuring twice replaces the first —
 * the same rule as `installCrashNet`, and for the same reason: two live file
 * sinks would interleave half-batches into one file.
 */
export function configureLogging(opts: LoggingOptions): () => void {
  uninstall();
  const env = opts.env ?? process.env;
  const base = envBase(env);
  state.base = base.spec;
  state.baseRaw = base.raw;
  setEffective(state.override?.spec ?? base.spec);
  state.dataDir = opts.dataDir;
  try {
    mkdirSync(opts.dataDir, { recursive: true });
  } catch {
    /* the first append will fail and count the loss; never a reason not to boot */
  }
  state.file = new FileSink(
    join(opts.dataDir, SERVER_LOG_FILE),
    opts.maxBytes ?? SERVER_LOG_MAX_BYTES,
    opts.generations ?? SERVER_LOG_GENERATIONS,
  );
  const consoleLevel = (() => {
    const raw = envVar(env, "LOG_CONSOLE")?.trim().toLowerCase();
    const parsed = raw ? parseLevelSpec(raw) : undefined;
    return parsed && !("error" in parsed) ? parsed.base : (opts.consoleLevel ?? "info");
  })();
  if (opts.console !== false) state.console = new ConsoleSink(logLevelRank(consoleLevel));
  watcher = new OverrideWatcher(join(opts.dataDir, LOG_LEVEL_OVERRIDE_FILE), opts.levelPollMs ?? LEVEL_POLL_MS);
  // The exit backstop: whatever is still buffered when the process goes — the
  // grace timer's `exit(1)`, a `process.exit` from anywhere — written
  // synchronously, because nothing async runs after `exit`.
  const onExit = (): void => flushLogsSync();
  process.on("exit", onExit);
  offExit = () => process.off("exit", onExit);
  return uninstall;
}

function uninstall(): void {
  try {
    state.file?.flushSync();
  } catch {
    /* best-effort */
  }
  state.file = undefined;
  state.console?.close();
  state.console = undefined;
  watcher?.close();
  watcher = undefined;
  offExit?.();
  offExit = undefined;
  state.dataDir = undefined;
}

/** Resolves once every record so far is on disk. Awaited by graceful shutdown. */
export function flushLogs(): Promise<void> {
  try {
    return state.file?.flush() ?? Promise.resolve();
  } catch {
    return Promise.resolve();
  }
}

/** Synchronous flush — the crash and exit paths. */
export function flushLogsSync(): void {
  try {
    state.file?.flushSync();
  } catch {
    /* nothing left to try */
  }
}

/** The live file, or undefined when unconfigured. */
export function serverLogFile(): string | undefined {
  return state.file?.file;
}

/**
 * crash-log.ts's half of "one place to look first": a fault it recorded, also
 * written here — synchronously, for the reason crash-log writes synchronously,
 * and without the console echo, because crash-log already printed it.
 */
export function logCrash(kind: string, err: unknown): void {
  emit("error", "crash", undefined, kind, { err }, { console: false });
  flushLogsSync();
}

/* -------------------------------------------------------------- test seams */

export interface LogCapture {
  records: LogRecord[];
  restore(): void;
}

/**
 * Collect every record emitted from now on, at `level` (default `debug`) and
 * above, for a test to assert on. Nothing is written to disk.
 */
export function captureLogs(opts: { level?: string } = {}): LogCapture {
  const records: LogRecord[] = [];
  const tap = (r: LogRecord): void => {
    records.push(r);
  };
  const previous = state.effective;
  const spec = parseLevelSpec(opts.level ?? "debug");
  if (!("error" in spec)) setEffective(spec);
  state.taps.add(tap);
  return {
    records,
    restore() {
      state.taps.delete(tap);
      setEffective(previous);
    },
  };
}

/** Back to an unconfigured, default-level logger. */
export function resetLoggingForTest(env: NodeJS.ProcessEnv = process.env): void {
  uninstall();
  state = freshState(env);
}
