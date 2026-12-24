/**
 * The server-log viewer's logic, kept out of the component: the client's tests
 * run in node with no DOM, so what isn't a pure function here goes untested.
 */
import type { LogError, LogLevel, LogLevelState, LogRecord } from "@dispatch/shared";
import type { Tone } from "../../ui/Chip.js";
import type { LogQuery } from "../../../lib/logsApi.js";

/**
 * Owner only, as on the server (routes/logs.ts). With auth off the install is
 * one local person, who is the owner. Pure so the test can reach it: a zustand
 * store renders its INITIAL state under static render, whatever a test sets.
 */
export function canReadLogs(authEnabled: boolean, owner: boolean): boolean {
  return !authEnabled || owner;
}

/** What the filter bar holds. Strings, so an empty one simply means "any". */
export interface LogFilters {
  level: LogLevel;
  since: string;
  q: string;
  scope: string;
  chat: string;
  project: string;
  req: string;
}

/**
 * `info` by default rather than everything. At the default level the file has
 * no debug lines anyway, and once someone raises it the viewer would otherwise
 * open on a wall of spawn lines.
 */
export const DEFAULT_FILTERS: LogFilters = { level: "info", since: "", q: "", scope: "", chat: "", project: "", req: "" };

/** Newest N on first load. "Show more" asks for the route's cap. */
export const PAGE_LIMIT = 300;
export const MAX_LIMIT = 2_000;
/**
 * Rows kept while tailing. A server under `debug` can append thousands a
 * minute, and a phone tab left on Live must not grow without bound.
 */
export const MAX_ROWS = 2_000;
export const TAIL_MS = 2_000;

export const SINCE_OPTIONS = [
  { value: "", label: "Any time" },
  { value: "15m", label: "Last 15 min" },
  { value: "1h", label: "Last hour" },
  { value: "6h", label: "Last 6 hours" },
  { value: "1d", label: "Last day" },
  { value: "7d", label: "Last week" },
];

/** How long a raise lasts. It always lapses; 24h is the server's cap. */
export const RAISE_FOR_OPTIONS = [
  { value: "900000", label: "for 15 min" },
  { value: "3600000", label: "for 1 hour" },
  { value: "14400000", label: "for 4 hours" },
  { value: "86400000", label: "for 24 hours" },
];

export const LEVEL_TONE: Record<LogLevel, Tone> = {
  debug: "muted",
  info: "info",
  warn: "warn",
  error: "danger",
};

/** The filters as `/api/logs` takes them: whitespace trimmed, empties dropped by the client. */
export function toQuery(f: LogFilters, limit: number): LogQuery {
  return {
    level: f.level,
    since: f.since,
    q: f.q.trim(),
    scope: f.scope.replace(/\s+/g, ""),
    chat: f.chat.trim(),
    project: f.project.trim(),
    // Pasted from an error, where it reads "request 3f9a2b1c0d".
    req: f.req.trim().replace(/^request\s+/i, ""),
    limit,
  };
}

/** A record with an id the list can key on. Records have no id of their own, and a tail prepends. */
export interface LogRow {
  id: number;
  record: LogRecord;
}

/** A first page (oldest first, as the route sends it) as rows, newest first. */
export function rowsFromPage(records: LogRecord[], nextId: () => number): LogRow[] {
  const rows: LogRow[] = [];
  for (let i = records.length - 1; i >= 0; i--) rows.push({ id: nextId(), record: records[i]! });
  return rows;
}

/**
 * Tail records (oldest first) onto the list (newest first): new ones go on
 * top, and the oldest fall off past {@link MAX_ROWS}.
 */
export function mergeTail(rows: LogRow[], incoming: LogRecord[], nextId: () => number, cap = MAX_ROWS): LogRow[] {
  if (incoming.length === 0) return rows;
  return [...rowsFromPage(incoming, nextId), ...rows].slice(0, cap);
}

const SKIP = new Set(["time", "level", "scope", "msg", "pid", "err"]);
const LABEL: Record<string, string> = { chatId: "chat", projectId: "project", reqId: "req" };

function short(value: unknown, max = 160): string {
  let s: string;
  if (typeof value === "string") s = value;
  else {
    try {
      s = JSON.stringify(value) ?? String(value);
    } catch {
      s = String(value);
    }
  }
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The record's own fields, as `label=value` pairs, in the order the server wrote them. */
export function fieldsOf(record: LogRecord): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(record)) {
    if (SKIP.has(k) || v === undefined) continue;
    out.push([LABEL[k] ?? k, short(v)]);
  }
  return out;
}

/** `ExecaError: git status failed: exit 128 [ENOENT]`. The code only when the message doesn't already lead with it. */
export function errorSummary(err: LogError | undefined): string | undefined {
  if (!err) return undefined;
  let s = `${err.name}: ${err.message}`;
  if (err.code !== undefined && !String(err.message).startsWith(String(err.code))) s += ` [${err.code}]`;
  return s;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

/**
 * The record's time in the VIEWER's zone. The file is UTC so that two
 * instances, and a log copied to another machine, agree; a person reading it
 * thinks in their own clock. The date is shown only when it isn't today.
 */
export function formatLogTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? clock : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

/** What the level panel says. `minutesLeft` rounds up, so a live override never reads "0 min left". */
export function describeLevel(
  state: LogLevelState,
  now = Date.now(),
): { effective: string; base: string; override?: { spec: string; minutesLeft: number } } {
  if (!state.override) return { effective: state.effective, base: state.base };
  const left = Date.parse(state.override.until) - now;
  if (!(left > 0)) return { effective: state.base, base: state.base };
  return {
    effective: state.effective,
    base: state.base,
    override: { spec: state.override.spec, minutesLeft: Math.ceil(left / 60_000) },
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
