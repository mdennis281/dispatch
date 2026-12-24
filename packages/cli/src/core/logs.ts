/**
 * Reading `<dataDir>/server.log` — the half of the server log that has to work
 * with the server DOWN, which is exactly when someone needs it.
 *
 * One implementation for both readers: `dispatch logs` (this package) and the
 * owner-only `/api/logs` route (the server imports this module, as it already
 * does for the MCP config tools). The record shape, level grammar and filter
 * live in `@dispatch/shared/logs.ts`; this module is only the file I/O.
 *
 * Fs-only, no console: the server calls it inside its event loop, so every read
 * is async and chunked — a query over the whole rotation set (up to ~20 MB)
 * yields between chunks instead of parsing it in one stall.
 */
import { open, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  LOG_LEVEL_OVERRIDE_FILE,
  LOG_OVERRIDE_DEFAULT_MS,
  LOG_OVERRIDE_MAX_MS,
  LogLevelOverrideFileSchema,
  SERVER_LOG_FILE,
  SERVER_LOG_GENERATIONS,
  formatLevelSpec,
  isLogRecord,
  matchesLogFilter,
  mayMatchLine,
  parseLevelSpec,
  type LogFilter,
  type LogRecord,
} from "@dispatch/shared";
import { CmError } from "./manifest.js";

/* ------------------------------------------------------------------- files */

/** The rotation set, oldest first: `server.log.3`, `.2`, `.1`, `server.log`. */
export function serverLogFiles(dataDir: string, generations = SERVER_LOG_GENERATIONS): string[] {
  const live = join(dataDir, SERVER_LOG_FILE);
  const out: string[] = [];
  for (let g = generations; g >= 1; g--) out.push(`${live}.${g}`);
  out.push(live);
  return out;
}

/** The purpose-built diagnostics that predate server.log, which still write their own files. */
export const LEGACY_LOG_FILES = ["crash.log", "perf.log", "requests.log"] as const;

export interface LogFileInfo {
  name: string;
  path: string;
  bytes: number;
  modified: string;
}

/** What exists in `dataDir`, for `dispatch logs files` and the viewer's footer. */
export async function listLogFiles(dataDir: string): Promise<LogFileInfo[]> {
  const names = [
    ...serverLogFiles(dataDir).map((p) => p.slice(dataDir.length + 1)).reverse(),
    ...LEGACY_LOG_FILES.flatMap((n) => [n, `${n}.1`]),
    LOG_LEVEL_OVERRIDE_FILE,
  ];
  const out: LogFileInfo[] = [];
  for (const name of names) {
    const path = join(dataDir, name);
    const s = await stat(path).catch(() => null);
    if (s?.isFile()) out.push({ name, path, bytes: s.size, modified: s.mtime.toISOString() });
  }
  return out;
}

/* ----------------------------------------------------------------- reading */

const CHUNK = 64 * 1024;

/**
 * Complete lines of `file`, LAST first, read backwards in chunks. A torn final
 * line (an append mid-flight) is skipped — the next read sees it whole.
 */
async function* linesBackward(file: string): AsyncGenerator<string> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return;
  }
  try {
    // From the last COMPLETE line: whatever follows the final newline is an
    // append still in flight.
    let pos = await completeEnd(file, (await handle.stat()).size);
    let carry = "";
    while (pos > 0) {
      const len = Math.min(CHUNK, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, pos);
      const parts = (buf.toString("utf8") + carry).split("\n");
      // The first piece may be the tail of a line that starts in the next chunk back.
      carry = parts.shift() ?? "";
      for (let i = parts.length - 1; i >= 0; i--) if (parts[i]) yield parts[i]!;
    }
    if (carry) yield carry;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The record's time straight off the raw line — the writer always puts `time`
 * first — so a `since` bound can end the walk without parsing lines that would
 * be skipped anyway.
 */
function lineTime(line: string): number | null {
  if (!line.startsWith('{"time":"')) return null;
  const end = line.indexOf('"', 9);
  if (end === -1) return null;
  const t = Date.parse(line.slice(9, end));
  return Number.isFinite(t) ? t : null;
}

function parseLine(line: string): LogRecord | null {
  try {
    const value: unknown = JSON.parse(line);
    return isLogRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export interface ReadLogOptions extends LogFilter {
  /** At most this many records — the NEWEST matching ones. Default 200. */
  limit?: number;
}

export interface ReadLogResult {
  /** Oldest first, so a terminal reads top to bottom. */
  records: LogRecord[];
  /** True when `limit` cut the result — there are older matches. */
  truncated: boolean;
  /** Pass to {@link readLogSince} to continue from the end of the log. */
  cursor: string;
}

/**
 * The newest `limit` records matching `filter`, across the whole rotation set.
 *
 * Newest-first so a `--limit 50` over 20 MB touches only the tail, and a
 * `since` bound stops the walk as soon as the records get older than it.
 */
export async function readLogRecords(dataDir: string, opts: ReadLogOptions = {}): Promise<ReadLogResult> {
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 10_000));
  const files = serverLogFiles(dataDir).reverse();
  const cursor = await endCursor(dataDir);
  const found: LogRecord[] = [];
  let truncated = false;
  outer: for (const file of files) {
    for await (const line of linesBackward(file)) {
      if (opts.since !== undefined) {
        const t = lineTime(line);
        if (t !== null && t < opts.since) break outer;
      }
      if (!mayMatchLine(line, opts)) continue;
      const record = parseLine(line);
      if (!record || !matchesLogFilter(record, opts)) continue;
      if (found.length >= limit) {
        truncated = true;
        break outer;
      }
      found.push(record);
    }
  }
  return { records: found.reverse(), truncated, cursor };
}

/* ------------------------------------------------------------------ cursor */

/**
 * Where the log ends right now: the live file's identity and the offset just
 * past its last complete line. `<ino>:<offset>`.
 *
 * The inode, not the name, because rotation renames: the file a cursor points
 * into is `server.log` when issued and `server.log.1` a rotation later, and the
 * follow must finish it there before starting the new one at zero.
 */
export async function endCursor(dataDir: string): Promise<string> {
  const live = join(dataDir, SERVER_LOG_FILE);
  const s = await stat(live, { bigint: true }).catch(() => null);
  if (!s) return "0:0";
  return `${s.ino}:${await completeEnd(live, Number(s.size))}`;
}

/** Offset just past the last newline at or before `size`. */
async function completeEnd(file: string, size: number): Promise<number> {
  if (size === 0) return 0;
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return 0;
  try {
    let pos = size;
    while (pos > 0) {
      const len = Math.min(4096, pos);
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, pos - len);
      const nl = buf.lastIndexOf(0x0a);
      if (nl !== -1) return pos - len + nl + 1;
      pos -= len;
    }
    return 0;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parseCursor(cursor: string): { ino: string; offset: number } | null {
  const m = /^(\d+):(\d+)$/.exec(cursor);
  return m ? { ino: m[1]!, offset: Number(m[2]) } : null;
}

/** Complete lines of `file` from `offset`, and where they end. */
async function readForward(file: string, offset: number, maxBytes: number): Promise<{ lines: string[]; end: number }> {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return { lines: [], end: offset };
  try {
    const { size } = await handle.stat();
    if (offset > size) return { lines: [], end: offset };
    const len = Math.min(size - offset, maxBytes);
    if (len <= 0) return { lines: [], end: offset };
    const buf = Buffer.alloc(len);
    await handle.read(buf, 0, len, offset);
    const nl = buf.lastIndexOf(0x0a);
    if (nl === -1) return { lines: [], end: offset };
    const text = buf.subarray(0, nl).toString("utf8");
    return { lines: text.split("\n").filter(Boolean), end: offset + nl + 1 };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface ReadSinceResult {
  records: LogRecord[];
  cursor: string;
  /** The cursor pointed at a file that no longer exists (rotated twice over, or deleted). */
  reset?: boolean;
}

/**
 * Records appended after `cursor`, matching `filter` — the live tail behind
 * `dispatch logs --follow` and the viewer's poll.
 *
 * Follows a rotation: when the live file is no longer the one the cursor names,
 * the rest of the old one is read from whichever generation it became, then
 * the new live file from the start.
 */
export async function readLogSince(
  dataDir: string,
  cursor: string,
  filter: LogFilter = {},
  maxBytes = 4 * 1024 * 1024,
): Promise<ReadSinceResult> {
  const live = join(dataDir, SERVER_LOG_FILE);
  const at = parseCursor(cursor);
  const liveStat = await stat(live, { bigint: true }).catch(() => null);
  if (!liveStat) return { records: [], cursor: "0:0" };
  const liveIno = String(liveStat.ino);
  const lines: string[] = [];
  let offset = 0;
  let reset = false;
  if (at && at.ino === liveIno) {
    offset = at.offset;
  } else if (at && at.ino !== "0") {
    // Rotated since the cursor was issued: finish the old file where it went.
    let found = false;
    for (const file of serverLogFiles(dataDir).slice(0, -1).reverse()) {
      const s = await stat(file, { bigint: true }).catch(() => null);
      if (s && String(s.ino) === at.ino) {
        lines.push(...(await readForward(file, at.offset, maxBytes)).lines);
        found = true;
        break;
      }
    }
    if (!found) reset = true;
  }
  const fresh = await readForward(live, offset, maxBytes);
  lines.push(...fresh.lines);
  const records: LogRecord[] = [];
  for (const line of lines) {
    if (!mayMatchLine(line, filter)) continue;
    const record = parseLine(line);
    if (record && matchesLogFilter(record, filter)) records.push(record);
  }
  return { records, cursor: `${liveIno}:${fresh.end}`, ...(reset ? { reset } : {}) };
}

/* --------------------------------------------------------- level override */

export interface LevelOverride {
  spec: string;
  until: string;
}

/** The override the CLI or the owner-only route left, or null. Expired counts as none. */
export async function readLevelOverride(dataDir: string, now = Date.now()): Promise<LevelOverride | null> {
  try {
    const parsed = LogLevelOverrideFileSchema.safeParse(
      JSON.parse(await readFile(join(dataDir, LOG_LEVEL_OVERRIDE_FILE), "utf8")),
    );
    if (!parsed.success) return null;
    const until = Date.parse(parsed.data.until);
    return Number.isFinite(until) && until > now ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Write the override file a running server polls (every 5s). Validated here
 * with the server's own grammar, so the CLI refuses exactly what the server
 * would ignore.
 */
export async function writeLevelOverride(
  dataDir: string,
  spec: string,
  forMs: number = LOG_OVERRIDE_DEFAULT_MS,
  now = Date.now(),
): Promise<LevelOverride> {
  const parsed = parseLevelSpec(spec);
  if ("error" in parsed) throw new CmError(`invalid level: ${parsed.error}`);
  if (forMs > LOG_OVERRIDE_MAX_MS) {
    throw new CmError(`--for is capped at ${LOG_OVERRIDE_MAX_MS / 3_600_000}h; a raised level always lapses`);
  }
  const override = { spec: formatLevelSpec(parsed), until: new Date(now + forMs).toISOString() };
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, LOG_LEVEL_OVERRIDE_FILE), JSON.stringify(override) + "\n");
  return override;
}

export async function clearLevelOverride(dataDir: string): Promise<void> {
  await rm(join(dataDir, LOG_LEVEL_OVERRIDE_FILE), { force: true });
}

/* ---------------------------------------------------------------- instances */

/**
 * The installed deployment root, resolved the way `tools/app/launch.py`'s
 * `desktop_root()` does — `DISPATCH_HOME` wins, then the per-OS default.
 */
export function stableRoot(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.DISPATCH_HOME) return resolve(env.DISPATCH_HOME);
  if (platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "dispatch");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "dispatch");
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "dispatch");
}

/** The checkout `from` is inside: nearest ancestor holding `pnpm-workspace.yaml`. */
function checkoutOf(from: string): string | null {
  let dir = resolve(from);
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * A linked worktree's PRIMARY checkout. `pnpm dev` (the dev instance, 4319)
 * runs from the primary, so an agent in `.worktrees/<branch>` asking for "dev"
 * means that one's `.data`, not the empty one beside it.
 */
function primaryCheckout(checkout: string): string {
  try {
    const dotGit = join(checkout, ".git");
    if (!statSync(dotGit).isFile()) return checkout;
    const m = /gitdir:\s*(.+)/.exec(readFileSync(dotGit, "utf8"));
    if (!m) return checkout;
    // <primary>/.git/worktrees/<name>
    const gitdir = resolve(checkout, m[1]!.trim());
    const primary = dirname(dirname(dirname(gitdir)));
    return existsSync(join(primary, "pnpm-workspace.yaml")) ? primary : checkout;
  } catch {
    return checkout;
  }
}

export type InstanceName = "stable" | "dev";

export interface ResolvedDataDir {
  dataDir: string;
  /** How it was chosen — printed, so nobody reads the wrong instance's log believing it is the other. */
  source: string;
}

/**
 * Which instance's data dir to read. In order: `--data-dir`, `--instance`,
 * `DISPATCH_DATA_DIR` (set for every chat a Dispatch server runs, so an agent
 * reads the instance it is running under by default), then stable if it is
 * installed, else this checkout's dev `.data`.
 */
export function resolveLogDataDir(opts: {
  dataDir?: string;
  instance?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Where this module is installed — the fallback checkout for `dev`. */
  here?: string;
}): ResolvedDataDir {
  const env = opts.env ?? process.env;
  if (opts.dataDir) return { dataDir: resolve(opts.dataDir), source: "--data-dir" };
  const dev = (): string => {
    const checkout = checkoutOf(opts.cwd ?? process.cwd()) ?? (opts.here ? checkoutOf(opts.here) : null);
    if (!checkout) throw new CmError("--instance dev needs to run inside a Dispatch checkout (or pass --data-dir)");
    return join(primaryCheckout(checkout), ".data");
  };
  if (opts.instance) {
    if (opts.instance === "stable") return { dataDir: join(stableRoot(env), "data"), source: "--instance stable" };
    if (opts.instance === "dev") return { dataDir: dev(), source: "--instance dev" };
    throw new CmError(`--instance must be "stable" or "dev", got "${opts.instance}"`);
  }
  const fromEnv = env.DISPATCH_DATA_DIR ?? env.CM_DATA_DIR;
  if (fromEnv) return { dataDir: resolve(fromEnv), source: "DISPATCH_DATA_DIR" };
  const stable = join(stableRoot(env), "data");
  if (existsSync(stable)) return { dataDir: stable, source: "stable (installed)" };
  return { dataDir: dev(), source: "dev (no stable install found)" };
}
