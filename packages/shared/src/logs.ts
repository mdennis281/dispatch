/**
 * The server log's record shape, level grammar, filter and human format —
 * everything about `<dataDir>/server.log` that is not file I/O.
 *
 * Here rather than beside the writer because three readers need the SAME
 * answers: the server's `/api/logs` route, the `dispatch logs` CLI (which must
 * work with the server down, so it cannot ask the server), and the in-app
 * viewer. A level spec the CLI accepts and the route refuses, or a filter that
 * matches a line in one and not the other, is the kind of drift that makes a
 * log untrustworthy at exactly the moment someone is relying on it.
 *
 * Pure and browser-safe — no `node:` imports. The file reader lives in
 * `@dispatch/cli/core` (`logs.ts`), the writer in `packages/server/src/log.ts`.
 */
import { z } from "zod";

/** `<dataDir>/server.log`, rotated to `server.log.1` … `.N`. */
export const SERVER_LOG_FILE = "server.log";
/** Rotated generations kept beside the live file. */
export const SERVER_LOG_GENERATIONS = 3;
/** Rotate the live file past this. Total disk is bounded at (1 + generations) × this. */
export const SERVER_LOG_MAX_BYTES = 5 * 1024 * 1024;
/**
 * `<dataDir>/log-level.json` — a runtime level override, `{ spec, until }`.
 *
 * A FILE, not just an HTTP call, so the CLI can raise the level of a running
 * server with no credentials: with sign-in on, an agent's shell holds nothing
 * the owner-only route would accept, but it can write the instance's data dir —
 * which is already owner-level access. The server polls it.
 */
export const LOG_LEVEL_OVERRIDE_FILE = "log-level.json";
export const LogLevelOverrideFileSchema = z.object({
  spec: z.string().min(1).max(500),
  /** ISO time it lapses. Always set — see LOG_OVERRIDE_MAX_MS. */
  until: z.string(),
});

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const LogLevelSchema = z.enum(LOG_LEVELS);

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function logLevelRank(level: LogLevel): number {
  return RANK[level];
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && Object.hasOwn(RANK, value);
}

/** An error as it lands in a record. `stack` is the frames only — see the writer. */
export interface LogError {
  name: string;
  message: string;
  code?: string | number;
  stack?: string;
  cause?: LogError;
  [extra: string]: unknown;
}

/**
 * One line of `server.log`. The named fields are the schema; anything else a
 * call site attached (`ms`, `count`, `repo`, …) rides alongside at top level so
 * `jq '.ms'` works without knowing which service wrote the line.
 */
export interface LogRecord {
  /** ISO-8601 UTC, millisecond precision. */
  time: string;
  level: LogLevel;
  /** The service that wrote it: `exec`, `pr-watcher`, `http`, `crash`, … */
  scope: string;
  msg: string;
  /** Which process. The file outlives restarts, so this is what separates boots. */
  pid: number;
  chatId?: string;
  projectId?: string;
  /**
   * The request's id, where the line came from one: the `x-request-id` its reply carried.
   * On a `client` line, the request whose failure the browser is reporting.
   */
  reqId?: string;
  err?: LogError;
  [field: string]: unknown;
}

/** Names the writer owns; a call site's field by one of these names is renamed `_<name>`. */
export const LOG_RESERVED_FIELDS = ["time", "level", "scope", "msg", "pid"] as const;

/* -------------------------------------------------------------- level spec */

/**
 * `info` — or `info,exec=debug,pr-watcher=debug`: a base level plus per-scope
 * overrides. A scope rule covers that scope and its dotted children (`exec`
 * covers `exec.git`), the longest matching rule wins.
 *
 * Per-scope matters more than it looks. The reason to raise the level at all is
 * one misbehaving service, and `debug` everywhere buries it under every spawn
 * in the process — the log rotates the evidence away before anyone reads it.
 */
export interface LevelSpec {
  base: LogLevel;
  scopes: Array<{ scope: string; level: LogLevel }>;
}

export const DEFAULT_LOG_LEVEL: LogLevel = "info";

const SCOPE_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

/** Parse a spec, or return why it is not one. Whitespace-tolerant, case-insensitive levels. */
export function parseLevelSpec(raw: string): LevelSpec | { error: string } {
  let base: LogLevel | undefined;
  const scopes: LevelSpec["scopes"] = [];
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq === -1) {
      const level = part.toLowerCase();
      if (!isLogLevel(level)) return { error: `"${part}" is not a level (${LOG_LEVELS.join(", ")})` };
      if (base) return { error: `two base levels ("${base}" and "${level}")` };
      base = level;
      continue;
    }
    const scope = part.slice(0, eq).trim();
    const level = part.slice(eq + 1).trim().toLowerCase();
    if (!SCOPE_NAME.test(scope)) return { error: `"${scope}" is not a scope name` };
    if (!isLogLevel(level)) return { error: `"${level}" is not a level (${LOG_LEVELS.join(", ")})` };
    scopes.push({ scope, level });
  }
  return { base: base ?? DEFAULT_LOG_LEVEL, scopes };
}

export function formatLevelSpec(spec: LevelSpec): string {
  return [spec.base, ...spec.scopes.map((s) => `${s.scope}=${s.level}`)].join(",");
}

/** Does a rule for `rule` cover records from `scope`? Exact, or a dotted child. */
export function scopeCovers(rule: string, scope: string): boolean {
  return scope === rule || scope.startsWith(`${rule}.`);
}

/** The effective minimum level for `scope` under `spec`. */
export function levelForScope(spec: LevelSpec, scope: string): LogLevel {
  let best: { scope: string; level: LogLevel } | undefined;
  for (const rule of spec.scopes) {
    if (!scopeCovers(rule.scope, scope)) continue;
    if (!best || rule.scope.length > best.scope.length) best = rule;
  }
  return best?.level ?? spec.base;
}

/** The most verbose level any rule in `spec` asks for — what the writer must not drop early. */
export function mostVerbose(spec: LevelSpec): LogLevel {
  let min = spec.base;
  for (const rule of spec.scopes) if (RANK[rule.level] < RANK[min]) min = rule.level;
  return min;
}

/** What `/api/logs/level` reports and accepts. */
export interface LogLevelState {
  /** The spec in force right now. */
  effective: string;
  /** `DISPATCH_LOG_LEVEL`, or the built-in default — what an expired override falls back to. */
  base: string;
  /** A runtime raise, if one is active. */
  override?: { spec: string; until: string };
}

export const LogLevelUpdateSchema = z.object({
  /** A level spec; omit or null to clear the override. */
  spec: z.string().max(500).nullable().optional(),
  /** How long the override lasts. Capped — see LOG_OVERRIDE_MAX_MS. */
  forMs: z.number().int().positive().optional(),
});
export type LogLevelUpdate = z.infer<typeof LogLevelUpdateSchema>;

/**
 * Runtime overrides always EXPIRE. A level raised to chase one problem and then
 * forgotten is how a diagnostic ends up costing disk while nothing is wrong —
 * and a diagnostic that costs disk while nothing is wrong gets turned off.
 */
export const LOG_OVERRIDE_DEFAULT_MS = 60 * 60_000;
export const LOG_OVERRIDE_MAX_MS = 24 * 60 * 60_000;

/* -------------------------------------------------------------------- wire */

// What the file reader returns and `/api/logs` sends as-is. Here, not in the
// CLI that implements the reader, because the client can't import the CLI and
// a hand-copied shape is one the viewer and the route quietly disagree on.

/** A page of records: the NEWEST matches, oldest first. */
export interface LogPage {
  records: LogRecord[];
  /** True when the limit cut the result: there are older matches. */
  truncated: boolean;
  /** Where the live tail continues from: `<ino>:<offset>` of the live file. */
  cursor: string;
}

/** Records appended after a cursor: the live tail. */
export interface LogTail {
  records: LogRecord[];
  cursor: string;
  /** The cursor pointed at a file that no longer exists (rotated twice over, or deleted). */
  reset?: boolean;
}

/** One file in the data dir, for `dispatch logs files` and the viewer's footer. */
export interface LogFileInfo {
  name: string;
  path: string;
  bytes: number;
  modified: string;
}

/* ------------------------------------------------------------------ filter */

export interface LogFilter {
  /** Minimum level. */
  level?: LogLevel;
  /** Only these scopes (and their dotted children). */
  scopes?: string[];
  chatId?: string;
  projectId?: string;
  /** One HTTP request, by the id its reply carried (http-error.ts). */
  reqId?: string;
  /** Epoch ms, inclusive. */
  since?: number;
  /** Epoch ms, exclusive. */
  until?: number;
  /** Case-insensitive substring, matched against the whole record. */
  text?: string;
}

/**
 * Cheap rejection on the raw line, before paying for `JSON.parse`. Only ever
 * answers "definitely not" — a `true` still goes through {@link matchesLogFilter}.
 * The reader scans up to the whole rotation set (tens of MB) inside the
 * server's event loop, so skipping the parse for the obvious misses is what
 * keeps a query from being a loop stall of its own.
 */
export function mayMatchLine(line: string, filter: LogFilter): boolean {
  if (filter.chatId && !line.includes(filter.chatId)) return false;
  if (filter.projectId && !line.includes(filter.projectId)) return false;
  if (filter.reqId && !line.includes(filter.reqId)) return false;
  // Only for printable-ASCII text. The file is asciiSafe'd, so `é` is `\u00e9`
  // in it, and `É` is `\u00c9`, which no lowercasing can match to `é`: that
  // case is left to `matchesLogFilter` rather than rejected here.
  if (filter.text && PRINTABLE_ASCII.test(filter.text) &&
    !line.toLowerCase().includes(jsonNeedle(filter.text))) return false;
  return true;
}

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/**
 * The search text as it appears inside a JSON line: `C:\work` is `C:\\work`
 * there and `say "hi"` is `say \"hi\"`. Searched for raw, a Windows path,
 * the thing most worth grepping for, would never match.
 */
function jsonNeedle(text: string): string {
  return JSON.stringify(text.toLowerCase()).slice(1, -1);
}

export function matchesLogFilter(record: LogRecord, filter: LogFilter): boolean {
  if (filter.level && !(isLogLevel(record.level) && RANK[record.level] >= RANK[filter.level])) return false;
  if (filter.scopes?.length && !filter.scopes.some((s) => scopeCovers(s, String(record.scope)))) return false;
  if (filter.chatId && record.chatId !== filter.chatId) return false;
  if (filter.projectId && record.projectId !== filter.projectId) return false;
  if (filter.reqId && record.reqId !== filter.reqId) return false;
  if (filter.since !== undefined || filter.until !== undefined) {
    const t = Date.parse(record.time);
    if (filter.since !== undefined && !(t >= filter.since)) return false;
    if (filter.until !== undefined && !(t < filter.until)) return false;
  }
  if (filter.text && !JSON.stringify(record).toLowerCase().includes(jsonNeedle(filter.text))) return false;
  return true;
}

/** Is this parsed JSON a log record at all? A torn or foreign line is skipped, never fatal. */
export function isLogRecord(value: unknown): value is LogRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return typeof r.time === "string" && isLogLevel(r.level) && typeof r.scope === "string" &&
    typeof r.msg === "string";
}

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** `90s`, `15m`, `1h`, `2d`, `1w` → milliseconds, or null. */
export function parseLogDuration(raw: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhdw])\s*$/i.exec(raw);
  if (!m) return null;
  return Math.round(Number(m[1]) * UNIT_MS[m[2]!.toLowerCase()]!);
}

/**
 * A time bound: a duration AGO (`1h`) or an absolute date/time (anything
 * `Date.parse` takes — `2026-12-23`, `2026-12-23T10:00Z`). Null when neither.
 */
export function parseLogTime(raw: string, now: number = Date.now()): number | null {
  const ago = parseLogDuration(raw);
  if (ago !== null) return now - ago;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

/* ------------------------------------------------------------- human format */

/**
 * Replace everything outside printable ASCII with a `\uXXXX` escape.
 *
 * The human format is read in whatever console the operator has, and
 * `Get-Content` on Windows PowerShell is not UTF-8: requests.log learned that
 * when an em dash came back as mojibake in the middle of the one line being
 * squinted at. The writer applies the same rule to the raw JSON lines.
 */
export function asciiSafe(text: string): string {
  return text.replace(/[^\x20-\x7e\n\t]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const SKIP_IN_FIELDS = new Set(["time", "level", "scope", "msg", "pid", "err"]);
/** Short labels for the correlation ids, so the line stays one line. */
const FIELD_LABEL: Record<string, string> = { chatId: "chat", projectId: "project", reqId: "req" };

function fieldValue(value: unknown, max: number): string {
  const raw = typeof value === "string"
    ? (/^[^\s"=]+$/.test(value) ? value : JSON.stringify(value))
    : JSON.stringify(value) ?? String(value);
  return raw.length > max ? `${raw.slice(0, max - 3)}...` : raw;
}

export interface FormatLogOptions {
  /** `full` = `2026-12-23 10:11:12.345Z`; `short` = `10:11:12.345` (consoles). Default full. */
  time?: "full" | "short";
  /** Append the error's stack frames, indented, on following lines. */
  stack?: boolean;
  /** Longest a single field value may print. Default 200. */
  maxField?: number;
}

/**
 * One compact, ASCII-only line per record:
 *
 *   2026-12-23 10:11:12.345Z WARN  pr-watcher  sweep failed  chat=abc ms=420 - Error: boom
 */
export function formatLogRecord(record: LogRecord, opts: FormatLogOptions = {}): string {
  const iso = typeof record.time === "string" ? record.time : "";
  const time = opts.time === "short" ? iso.slice(11, 23) : iso.replace("T", " ");
  const level = String(record.level).toUpperCase().padEnd(5);
  const fields = Object.entries(record)
    .filter(([k, v]) => !SKIP_IN_FIELDS.has(k) && v !== undefined)
    .map(([k, v]) => `${FIELD_LABEL[k] ?? k}=${fieldValue(v, opts.maxField ?? 200)}`);
  let line = `${time} ${level} ${record.scope}  ${record.msg}`;
  if (fields.length) line += `  ${fields.join(" ")}`;
  const err = record.err;
  if (err) {
    line += ` - ${err.name}: ${err.message}`;
    if (err.code !== undefined && !String(err.message).startsWith(String(err.code))) line += ` [${err.code}]`;
    if (opts.stack) {
      for (let e: LogError | undefined = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
        if (depth > 0) line += `\n    caused by ${e.name}: ${e.message}`;
        if (e.stack) line += `\n${e.stack.split("\n").map((l) => `    ${l.trim()}`).join("\n")}`;
      }
    }
  }
  return asciiSafe(line);
}
