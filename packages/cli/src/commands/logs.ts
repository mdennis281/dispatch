/**
 * `dispatch logs` — sift the server's application log from a terminal.
 *
 * Reads `<dataDir>/server.log` (and its rotations) DIRECTLY rather than asking
 * the server, so it works with the server down, which is exactly when you need
 * it. Which instance is printed on stderr every time — there are two (stable
 * on 4318, dev on 4319), they never share a data dir, and reading the wrong
 * one's log while believing it is the other is a whole afternoon.
 *
 * `--json` is one record per line (NDJSON) for agents; the default is one
 * compact ASCII line per record for humans (see `formatLogRecord`).
 */
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  LOG_LEVELS,
  LOG_OVERRIDE_DEFAULT_MS,
  SERVER_LOG_FILE,
  formatLogRecord,
  isLogLevel,
  parseLogDuration,
  parseLogTime,
  type LogFilter,
  type LogRecord,
} from "@dispatch/shared";
import { CmError } from "../core/manifest.js";
import { flag, has, parseArgs, type ParsedArgs } from "../core/args.js";
import {
  clearLevelOverride,
  listLogFiles,
  readLevelOverride,
  readLogRecords,
  readLogSince,
  resolveLogDataDir,
  writeLevelOverride,
} from "../core/logs.js";

const HELP = `dispatch logs - read the server's application log (<dataDir>/${SERVER_LOG_FILE})

Usage:
  dispatch logs [filters] [--follow] [--json]   Recent records, oldest first
  dispatch logs level                           Show the level in force (override, if any)
  dispatch logs level <spec> [--for 1h]         Raise it on a RUNNING server, no restart
  dispatch logs level reset                     Drop the override
  dispatch logs files                           The log files, sizes and paths

Which instance (printed on stderr):
  --instance stable|dev   stable = installed app (4318), dev = this checkout's pnpm dev (4319)
  --data-dir <dir>        any data dir
  default: DISPATCH_DATA_DIR (set inside Dispatch chats), else stable if installed, else dev

Filters:
  --level <l>             minimum level: ${LOG_LEVELS.join(" | ")}
  --scope <a,b>           only these services (a scope covers its dotted children: exec -> exec.*)
  --chat <id>             one chat          --project <id>   one project
  --req <id>              one HTTP request: the id shown beside an error in the app
  --since <t>             1h, 30m, 2d, or an ISO time     --until <t>   same forms
  --grep <text>, -g       case-insensitive substring, anywhere in the record
  --limit <n>, -n         newest n matches (default 200)
  --follow, -f            keep printing new records (Ctrl-C to stop)
  --stack                 print error stacks (human format)
  --json                  NDJSON, one record per line - for agents and jq

Level spec: a base level, optionally with per-scope rules -
  "debug", or "info,exec=debug,pr-watcher=debug". An override always lapses
  (--for, default 1h, max 24h); the server notices the file within 5s.

Common cases:
  dispatch logs --since 1h --level warn          last hour of warnings and errors
  dispatch logs --chat <chatId> --since 1d       everything about one chat
  dispatch logs --req <id> --stack               the failure behind an error on screen
  dispatch logs -f                               follow live
  dispatch logs level exec=debug --for 30m       every git/gh spawn, for half an hour
`;

/** `-f` means `--force` everywhere else in this CLI; here it is tail's `-f`. */
function expandShortFlags(argv: string[]): string[] {
  const map: Record<string, string> = { "-f": "--follow", "-n": "--limit", "-g": "--grep", "-l": "--level" };
  return argv.map((a) => map[a] ?? a);
}

export async function runLogsCommand(argv: string[]): Promise<void> {
  const [first, ...rest] = argv;
  if (first === "help" || first === "--help" || first === "-h") {
    process.stdout.write(HELP);
    return;
  }
  if (first === "level") return level(parseArgs(expandShortFlags(rest)));
  if (first === "files") return files(parseArgs(expandShortFlags(rest)));
  return query(parseArgs(expandShortFlags(argv)));
}

function dataDirOf(args: ParsedArgs): string {
  const resolved = resolveLogDataDir({
    dataDir: flag(args, "data-dir"),
    instance: flag(args, "instance"),
    here: fileURLToPath(import.meta.url),
  });
  process.stderr.write(`# ${resolved.dataDir}  (${resolved.source})\n`);
  return resolved.dataDir;
}

function timeFlag(args: ParsedArgs, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const t = parseLogTime(raw);
  if (t === null) throw new CmError(`--${name} "${raw}" is neither a duration (1h, 30m, 2d) nor a date`);
  return t;
}

function filterOf(args: ParsedArgs): LogFilter {
  const level = flag(args, "level")?.toLowerCase();
  if (level !== undefined && !isLogLevel(level)) {
    throw new CmError(`--level must be one of ${LOG_LEVELS.join(", ")}`);
  }
  const scopes = flag(args, "scope")?.split(",").map((s) => s.trim()).filter(Boolean);
  const since = timeFlag(args, "since");
  const until = timeFlag(args, "until");
  return {
    ...(level ? { level } : {}),
    ...(scopes?.length ? { scopes } : {}),
    ...(flag(args, "chat") ? { chatId: flag(args, "chat") } : {}),
    ...(flag(args, "project") ? { projectId: flag(args, "project") } : {}),
    ...(flag(args, "req") ? { reqId: flag(args, "req") } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(flag(args, "grep") ? { text: flag(args, "grep") } : {}),
  };
}

function printer(args: ParsedArgs): (record: LogRecord) => void {
  if (has(args, "json")) return (r) => process.stdout.write(`${JSON.stringify(r)}\n`);
  const stack = has(args, "stack");
  return (r) => process.stdout.write(`${formatLogRecord(r, { stack })}\n`);
}

async function query(args: ParsedArgs): Promise<void> {
  const dataDir = dataDirOf(args);
  const filter = filterOf(args);
  const rawLimit = flag(args, "limit");
  const limit = rawLimit === undefined ? 200 : Number.parseInt(rawLimit, 10);
  if (!Number.isFinite(limit) || limit < 1) throw new CmError("--limit must be a positive number");
  const print = printer(args);
  const result = await readLogRecords(dataDir, { ...filter, limit });
  for (const r of result.records) print(r);
  if (!has(args, "json")) {
    const files = await listLogFiles(dataDir);
    if (!files.some((f) => f.name === SERVER_LOG_FILE)) {
      process.stderr.write(`# no ${SERVER_LOG_FILE} here yet - is this the right instance, and has it run since logging landed?\n`);
    } else if (result.truncated) {
      process.stderr.write(`# showing the newest ${limit}; narrow the filters or raise --limit for more\n`);
    } else if (result.records.length === 0) {
      process.stderr.write("# no matching records\n");
    }
  }
  if (!has(args, "follow")) return;
  // Live: poll from the end of what was just printed. `until` is meaningless here.
  const { until: _until, ...live } = filter;
  let cursor = result.cursor;
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  while (!stop.signal.aborted) {
    try {
      const next = await readLogSince(dataDir, cursor, live);
      for (const r of next.records) print(r);
      cursor = next.cursor;
    } catch {
      /* a rotation mid-read, a locked file — the next poll tries again */
    }
    await sleep(500, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}

async function level(args: ParsedArgs): Promise<void> {
  const dataDir = dataDirOf(args);
  const spec = args.positionals[0];
  if (spec === undefined) {
    const current = await readLevelOverride(dataDir);
    const payload = current ?? { spec: null, note: "no override; the server runs at DISPATCH_LOG_LEVEL or info" };
    process.stdout.write(has(args, "json") ? `${JSON.stringify(payload)}\n`
      : current ? `${current.spec}  (until ${current.until})\n` : `no override (server default: DISPATCH_LOG_LEVEL, else info)\n`);
    return;
  }
  if (spec === "reset" || spec === "clear") {
    await clearLevelOverride(dataDir);
    process.stdout.write("override removed; the server returns to its default within 5s\n");
    return;
  }
  const rawFor = flag(args, "for");
  const forMs = rawFor === undefined ? LOG_OVERRIDE_DEFAULT_MS : parseLogDuration(rawFor);
  if (forMs === null || forMs <= 0) throw new CmError(`--for "${rawFor}" is not a duration (30m, 1h, 6h)`);
  const written = await writeLevelOverride(dataDir, spec, forMs);
  process.stdout.write(`level ${written.spec} until ${written.until}; a running server applies it within 5s\n`);
}

async function files(args: ParsedArgs): Promise<void> {
  const dataDir = dataDirOf(args);
  const list = await listLogFiles(dataDir);
  if (has(args, "json")) {
    process.stdout.write(`${JSON.stringify(list)}\n`);
    return;
  }
  if (list.length === 0) {
    process.stdout.write("no log files\n");
    return;
  }
  for (const f of list) {
    process.stdout.write(`${f.name.padEnd(18)} ${String(f.bytes).padStart(10)}  ${f.modified}  ${f.path}\n`);
  }
}
