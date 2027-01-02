/**
 * ProcessTracker — the ONE place Dispatch learns which OS processes exist,
 * which chat each belongs to, and what each is costing.
 *
 * WHY IT EXISTS. Three features each read the process table on their own
 * schedule and attributed it their own way: the sidebar's per-chat count, the
 * Resources page's CPU/memory figures, and the kill button. The first two had
 * learned to share a cached read; the kill path deliberately bypassed it and
 * scanned FRESH, twice per chat (once to list the chat's pids, once more inside
 * `killPids` to prune descendants), then the client scanned a third time to
 * repaint the row. Each scan is a `powershell.exe` CIM query, and on the box
 * this was measured on that added up to a 21 s kill request — and the sidebar,
 * the Resources page and the kill could each disagree about which pids a chat
 * owned, because each derived it separately.
 *
 * WHAT IT DOES INSTEAD. Sweeps in the BACKGROUND on a timer and keeps the
 * latest {@link ProcessSnapshot}: the table, the per-chat ownership, and the
 * per-pid CPU rate against the previous sweep. Everything reads that. Nothing
 * on a request path waits for a scan unless it explicitly asks for one.
 *
 * THE COST. A standing sampler was rejected once (see the old note in
 * `resources.ts`) because every read was a fresh `powershell.exe` at ~3 s. The
 * native read behind a persistent one is ~60 ms (`proc-table-reader.ts`), and the
 * cadence backs off: {@link TrackerDeps.intervalMs} while someone is looking,
 * {@link TrackerDeps.idleIntervalMs} when nobody has asked in a while, and never
 * more often than four times the last sweep's own duration, so a box that is
 * struggling gets swept LESS, not more. The server sets both intervals the same,
 * because `resource-history/` records what happened while nobody was looking.
 *
 * PID REUSE. A snapshot can be seconds old, and a pid in it can have been
 * handed to an unrelated process since. Nothing here kills by snapshot pid
 * without checking identity — {@link sameProcess} compares name and start time
 * against a fresh row first. See `ChatProcessService.release`.
 */
import os from "node:os";
import type { McpCommand } from "@dispatch/shared";
import { attribute, couldBeParent, type Attribution, type ProcessRoot } from "./process-ownership.js";
import type { ProcRow, ProcTableFn, TerminalRoots } from "./processes.js";
import { logger } from "../log.js";

/** Which pids one chat holds, split by what started them. */
export interface ChatOwnership {
  /** Its runtime subprocess and everything that started (MCP servers included). */
  session: Set<number>;
  /** Everything else: its terminals, its sub-apps, and what they started. */
  shells: Set<number>;
}

/** One sweep: the table, who owns what, and the CPU rate since the last sweep. */
export interface ProcessSnapshot {
  rows: ProcRow[];
  byPid: Map<number, ProcRow>;
  /** pid → child pids. Self-parented rows (Windows pid 0) are dropped. */
  children: Map<number, number[]>;
  /** When the read of the table STARTED. */
  at: number;
  /**
   * The middle of that read — the best single answer to "when were these
   * counters true". Windows are measured between these, not between starts: a
   * read takes 2–4 s on a loaded box and varies by as much, which is a 15%
   * error on a 15 s window.
   */
  measuredAt: number;
  /** Whole-machine CPU ticks at {@link measuredAt}, to check the rates against. */
  ticks: CpuTicks;
  /**
   * Which successful READ this is. A sweep whose read failed hands back the
   * previous snapshot — same `seq` — so a caller that needs evidence newer
   * than something it already holds compares this, not `at` (two sweeps can
   * land in the same millisecond).
   */
  seq: number;
  /** pid → CPU %, over {@link windowMs}. Absent = not measured (no baseline). */
  cpuByPid: Map<number, number>;
  /**
   * CPU the machine burned over {@link windowMs} that no process in the table
   * accounts for, as a percent of ONE core; `null` when nothing was measured.
   *
   * Mostly processes that started AND exited between two sweeps, which a table
   * read cannot see at all — `git`, `gh`, a quick `tsc`. Measured at 16 points
   * of a 95%-busy machine even when sweeping every 5 s. It has to be reported
   * because the alternative is not zero: the UI computes "everything else" as
   * machine − Dispatch, so an unseen process was being called not-ours.
   */
  unseenCpuPct: number | null;
  /** The window the rates cover; 0 when there are none. */
  windowMs: number;
  /** chatId → what it holds. A chat holding nothing is absent. */
  owners: Map<string, ChatOwnership>;
  /** pid → what is known about it, for every row. See `process-ownership.ts`. */
  attributions: Map<number, Attribution>;
}

/** Cumulative tick counts summed over every core. */
export interface CpuTicks {
  idle: number;
  total: number;
}

/** What one pair of sweeps says about CPU. */
interface Rates {
  cpuByPid: Map<number, number>;
  windowMs: number;
  unseenCpuPct: number | null;
}

/** When one table read happened, and the machine's ticks at that moment. */
type ReadTime = Pick<ProcessSnapshot, "at" | "measuredAt" | "ticks">;

const NO_RATES: Rates = { cpuByPid: new Map(), windowMs: 0, unseenCpuPct: null };

export interface TrackerDeps {
  /** One table read. Never expected to reject; `[]` means the read failed. */
  read: ProcTableFn;
  /** Live session roots, as `chatId → pid`. Usually `broker.sessionPids()`. */
  sessionPids: () => Map<string, number>;
  /** MCP servers a chat's runtime loaded itself, to name their processes by. */
  mcpCommands?: (chatId: string) => readonly McpCommand[];
  /** Live shells and who owns them. */
  terminals?: TerminalRoots;
  /** Live sub-apps, and the chat each was started for, if any. */
  subApps?: { livePids(): { pid: number; chatId?: string; name: string }[] };
  /** This instance's id, which its processes carry in `DISPATCH_OWNER_INSTANCE`. */
  instanceId?: () => string | undefined;
  /** The server's own pid: never a chat's, nor anything above it. */
  serverPid?: number;
  /** Dispatch's own helper processes, likewise. */
  infraPids?: () => Iterable<number | undefined>;
  /**
   * Is this chat one of THIS instance's? Gates the browser-MCP marker below.
   *
   * The marker is a directory under the OS temp dir, shared by every Dispatch
   * on the machine, so without this a dev instance attributed the stable
   * instance's browser shims to chats it has never heard of — seen live: a
   * scratch instance with no chats at all reported fifteen. Omitted → trust
   * every marker (tests, single-instance callers).
   */
  ownsChat?: (chatId: string) => boolean;
  /** Injectable `os.cpus()` (tests). */
  cpus?: () => os.CpuInfo[];
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable wait, for the baseline prime (tests). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Background cadence while somebody is reading, ms. `0` disables the timer
   * entirely — tests drive {@link ProcessTracker.sweep} by hand.
   */
  intervalMs?: number;
  /** Background cadence once nobody has read for {@link activeForMs}. */
  idleIntervalMs?: number;
  /** How long after a read the tracker counts as "being looked at". */
  activeForMs?: number;
  /** Gap between the two sweeps that establish the first CPU baseline. */
  primeDelayMs?: number;
  /** Called after every successful sweep — the idle-shell reaper hangs here. */
  onSweep?: (snapshot: ProcessSnapshot) => void | Promise<void>;
}

export const DEFAULT_INTERVAL_MS = 15_000;
export const DEFAULT_IDLE_INTERVAL_MS = 60_000;
const DEFAULT_ACTIVE_FOR_MS = 120_000;
const DEFAULT_PRIME_DELAY_MS = 1_000;

/**
 * Below this, a CPU delta is noise: two scans 40 ms apart divide a scheduling
 * quantum by a near-zero window and produce percentages in the hundreds for
 * processes that did nothing. The previous sweep's rates are served instead.
 */
const MIN_WINDOW_MS = 250;

/**
 * Above this, a baseline is too old to difference against. With background
 * sweeps the window is normally the interval; this only trips after the tracker
 * was stopped, or a sweep stalled for minutes. Averaging over a window that
 * long hides exactly the spike someone opened the page to find, and every
 * process spawned in it is "new" and skipped — the bug that once read
 * "Dispatch 1.2%" on a machine where Dispatch held half the cores.
 */
const MAX_WINDOW_MS = 5 * DEFAULT_IDLE_INTERVAL_MS;

/** Two readings of a start time this close are the same process (POSIX `etime` is whole seconds). */
const START_TOLERANCE_MS = 2_000;

export class ProcessTracker {
  private readonly readTable: ProcTableFn;
  private readonly sessionPids: () => Map<string, number>;
  private readonly mcpCommands: (chatId: string) => readonly McpCommand[];
  private readonly terminals?: TerminalRoots;
  private readonly subApps: TrackerDeps["subApps"];
  private readonly instanceId: () => string | undefined;
  private readonly infraPids: () => Iterable<number | undefined>;
  /** The server's own pid. */
  readonly serverPid: number;
  private readonly ownsChat: (chatId: string) => boolean;
  private readonly cpus: () => os.CpuInfo[];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly intervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly activeForMs: number;
  private readonly primeDelayMs: number;
  private readonly onSweep?: (snapshot: ProcessSnapshot) => void | Promise<void>;

  private current?: ProcessSnapshot;
  /** The sweep in flight. */
  private running?: Promise<ProcessSnapshot>;
  /** A sweep promised to callers who arrived while {@link running} was underway. */
  private queued?: Promise<ProcessSnapshot>;
  /** Rates of the last sweep that could measure any, for a too-short window. */
  private lastRates?: Rates & { at: number };
  /** pid → when it was forgotten; a sweep whose read STARTED earlier must not resurrect it. */
  private forgotten = new Map<number, number>();
  private lastReadAt = 0;
  private lastSweepMs = 0;
  /** When the last sweep's read ended, whether or not it produced a table. */
  private lastSweptAt = 0;
  private seq = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;

  constructor(deps: TrackerDeps) {
    this.readTable = deps.read;
    this.sessionPids = deps.sessionPids;
    this.mcpCommands = deps.mcpCommands ?? (() => []);
    this.terminals = deps.terminals;
    this.subApps = deps.subApps;
    this.instanceId = deps.instanceId ?? (() => undefined);
    this.infraPids = deps.infraPids ?? (() => []);
    this.serverPid = deps.serverPid ?? process.pid;
    this.ownsChat = deps.ownsChat ?? (() => true);
    this.cpus = deps.cpus ?? (() => os.cpus());
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.idleIntervalMs = Math.max(this.intervalMs, deps.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS);
    this.activeForMs = deps.activeForMs ?? DEFAULT_ACTIVE_FOR_MS;
    this.primeDelayMs = deps.primeDelayMs ?? DEFAULT_PRIME_DELAY_MS;
    this.onSweep = deps.onSweep;
  }

  /**
   * Begin background sweeping. The first two sweeps run a second apart, so the
   * very first snapshot anyone reads after boot already carries CPU rates.
   */
  start(): void {
    if (this.started || this.intervalMs <= 0) return;
    this.started = true;
    void (async () => {
      await this.sweep().catch(() => undefined);
      await this.sleep(this.primeDelayMs);
      if (!this.started) return;
      await this.sweep().catch(() => undefined);
      this.schedule();
    })();
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The latest snapshot, without waiting. Undefined before the first sweep lands. */
  latest(): ProcessSnapshot | undefined {
    return this.current;
  }

  /**
   * The latest snapshot, or a sweep's when there is none yet (or `fresh`).
   *
   * Every read marks the tracker as being looked at, which keeps the
   * background cadence at {@link TrackerDeps.intervalMs}. The FIRST read after
   * an idle spell also starts a sweep: the timer it finds was armed for a
   * minute, and leaving it there served a minute-old picture to whoever had
   * just opened the meter to see what was happening now.
   */
  async read(fresh = false): Promise<ProcessSnapshot> {
    this.lastReadAt = this.now();
    if (fresh || !this.current) return this.sweep();
    this.sweepIfOverdue();
    return this.current;
  }

  /**
   * A sweep that STARTS no earlier than this call.
   *
   * Joining a sweep already in flight would be wrong for the callers that ask
   * for one — a kill wants the table as it is AFTER the kill, and the in-flight
   * read may have started before it. So a caller arriving mid-sweep gets the
   * NEXT one, shared with everyone else who arrived in the meantime.
   */
  sweep(): Promise<ProcessSnapshot> {
    if (this.queued) return this.queued;
    if (this.running) {
      const queued = this.running
        .catch(() => undefined)
        .then(() => {
          this.queued = undefined;
          return this.runSweep();
        });
      this.queued = queued;
      return queued;
    }
    return this.runSweep();
  }

  /**
   * Drop pids from the latest snapshot — called after a kill, with the pids
   * that are confirmed gone, so the sidebar and Resources page show the reap at
   * once instead of a full interval later. A sweep whose read started before
   * this call cannot put them back.
   */
  forget(pids: Iterable<number>): void {
    const at = this.now();
    const gone = new Set<number>();
    for (const pid of pids) {
      gone.add(pid);
      this.forgotten.set(pid, at);
    }
    if (!this.current || gone.size === 0) return;
    this.current = this.derive(
      this.current.rows.filter((r) => !gone.has(r.pid)),
      this.current,
      this.current,
      this.current.seq,
    );
  }

  /** Every pid a chat holds in the latest snapshot, with its row. */
  owned(chatId: string): ProcRow[] {
    const snap = this.current;
    const own = snap?.owners.get(chatId);
    if (!snap || !own) return [];
    return [...own.session, ...own.shells].flatMap((pid) => {
      const row = snap.byPid.get(pid);
      return row ? [row] : [];
    });
  }

  /* ------------------------------------------------------------- internals */

  private runSweep(): Promise<ProcessSnapshot> {
    const run = this.doSweep().finally(() => {
      if (this.running === run) this.running = undefined;
    });
    this.running = run;
    return run;
  }

  private async doSweep(): Promise<ProcessSnapshot> {
    const startedAt = this.now();
    const before = sumCpuTicks(this.cpus());
    let table: { at: number; ticks: CpuTicks } | undefined;
    const onTable = (): void => {
      table = { at: this.now(), ticks: sumCpuTicks(this.cpus()) };
    };
    const rows = await this.readTable(onTable).catch(() => [] as ProcRow[]);
    if (!table) onTable();
    const { at: tableAt, ticks: after } = table!;
    this.lastSweptAt = this.now();
    this.lastSweepMs = Math.max(0, this.lastSweptAt - startedAt);
    // Averaged so the ticks describe the same instant as `measuredAt`.
    const read: ReadTime = {
      at: startedAt,
      measuredAt: (startedAt + tableAt) / 2,
      ticks: { idle: (before.idle + after.idle) / 2, total: (before.total + after.total) / 2 },
    };
    // An empty table is a FAILED read, not a machine with no processes —
    // serving it would tell every consumer every chat holds nothing.
    if (rows.length === 0) return this.current ?? this.derive([], read, NO_RATES, 0);

    // Pids forgotten while this read was in flight are dead as far as anyone
    // is concerned; the read just predates the kill. Older entries are
    // settled — a read that started after them saw the real state.
    const skip = new Set<number>();
    for (const [pid, at] of this.forgotten) {
      if (at >= startedAt) skip.add(pid);
      else this.forgotten.delete(pid);
    }
    const live = this.settle(skip.size ? rows.filter((r) => !skip.has(r.pid)) : rows);
    const rates = this.rates(live, read);
    let snap: ProcessSnapshot;
    try {
      snap = this.derive(live, read, rates, this.seq + 1);
    } catch {
      // A root source that throws (a broker mid-teardown) makes this sweep a
      // failed one, exactly like an empty read — never a crash.
      return this.current ?? this.derive([], read, NO_RATES, 0);
    }
    this.seq += 1;
    this.current = snap;
    // Detached, not awaited: a consumer that itself asks for a sweep (the
    // reaper killing a shell, say) would otherwise wait on the very sweep that
    // is waiting on it. And its failure must not break sweeping.
    if (this.onSweep) {
      const onSweep = this.onSweep;
      void Promise.resolve()
        .then(() => onSweep(snap))
        .catch(logger("processes").swallow("process sweep consumer failed", undefined, { every: 10 * 60_000 }));
    }
    return snap;
  }

  /**
   * Keep the first start time read for each process. On POSIX it is worked out
   * from `etime`, so it wobbles by a second between reads, and an identity that
   * changes while the process runs is not one.
   */
  private settle(rows: ProcRow[]): ProcRow[] {
    const before = this.current?.byPid;
    if (!before) return rows;
    return rows.map((row) => {
      const was = before.get(row.pid);
      if (was?.startedAt === undefined || was.startedAt === row.startedAt) return row;
      return row.startedAt !== undefined && sameProcess(was, row) ? { ...row, startedAt: was.startedAt } : row;
    });
  }

  private schedule(): void {
    if (!this.started) return;
    const active = this.now() - this.lastReadAt < this.activeForMs;
    this.timer = setTimeout(
      () => this.sweepThenSchedule(),
      this.paced(active ? this.intervalMs : this.idleIntervalMs),
    );
    this.timer.unref?.();
  }

  /**
   * Self-pacing: a sweep that took 3 s on a loaded box waits at least 12 s
   * before the next, so the tracker never occupies more than a fifth of the
   * time it is meant to be measuring.
   */
  private paced(base: number): number {
    return Math.max(base, this.lastSweepMs * 4);
  }

  private sweepThenSchedule(): void {
    // Cleared so `sweepIfOverdue` can tell "waiting" from "already sweeping".
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // `.catch` before `.finally`: a rejection carried through `finally` is
    // still unhandled, and an unhandled rejection takes the server down.
    void this.sweep()
      .catch(() => undefined)
      .finally(() => this.schedule());
  }

  /** Bring an idle-cadence sweep forward now that somebody is looking. */
  private sweepIfOverdue(): void {
    if (!this.timer || this.running || !this.current) return;
    // Since the last ATTEMPT, not the last good table: on a box where reads are
    // timing out, the table's age is always overdue and every poll would sweep.
    const age = this.now() - this.lastSweptAt;
    if (age >= this.paced(this.intervalMs)) this.sweepThenSchedule();
  }

  /**
   * CPU % per pid between the previous sweep and this one.
   *
   * What counts as burned in between is {@link cpuBurned}.
   */
  private rates(rows: ProcRow[], read: ReadTime): Rates {
    const at = read.measuredAt;
    const prev = this.current;
    const windowMs = prev ? at - prev.measuredAt : 0;
    if (!prev || windowMs < MIN_WINDOW_MS || windowMs > MAX_WINDOW_MS) {
      // Too short to divide by but measured recently: serve the last real
      // answer rather than blanking every figure over a scheduling accident.
      const last = this.lastRates;
      if (prev && windowMs < MIN_WINDOW_MS && last && at - last.at <= MAX_WINDOW_MS) {
        return { cpuByPid: last.cpuByPid, windowMs: last.windowMs, unseenCpuPct: last.unseenCpuPct };
      }
      return NO_RATES;
    }
    const cores = Math.max(1, this.logicalCores());
    const cpuByPid = new Map<number, number>();
    for (const [pid, ms] of cpuBurned(prev, rows)) {
      cpuByPid.set(pid, clampPct((100 * ms) / windowMs, 100 * cores));
    }
    if (cpuByPid.size === 0) return NO_RATES;
    let seen = 0;
    for (const pct of cpuByPid.values()) seen += pct;
    const total = read.ticks.total - prev.ticks.total;
    const idle = read.ticks.idle - prev.ticks.idle;
    const unseenCpuPct =
      total > 0 && idle >= 0
        ? clampPct(100 * cores * (1 - idle / total) - seen, 100 * cores)
        : null;
    this.lastRates = { cpuByPid, windowMs, unseenCpuPct, at };
    return { cpuByPid, windowMs, unseenCpuPct };
  }

  private cores = 0;
  private logicalCores(): number {
    return (this.cores ||= this.cpus().length || 1);
  }

  /** Build the derived views (index, tree, ownership) over a set of rows. */
  private derive(
    rows: ProcRow[],
    { at, measuredAt, ticks }: ReadTime,
    { cpuByPid, windowMs, unseenCpuPct }: Rates,
    seq: number,
  ): ProcessSnapshot {
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const children = childMap(rows);

    const roots: ProcessRoot[] = [
      // Sub-apps and terminals first: where one pid is listed twice the later wins,
      // and a session is the more exact answer.
      ...safely(() => this.subApps?.livePids() ?? [], []).map(
        ({ pid, chatId, name }): ProcessRoot => ({ pid, chatId, kind: "subapp", label: name }),
      ),
      ...safely(() => this.terminals?.livePids() ?? [], []).map(
        ({ pid, chatId, name }): ProcessRoot => ({ pid, chatId, kind: "terminal", label: name }),
      ),
      ...[...safely(() => this.sessionPids(), new Map<string, number>())].map(
        ([chatId, pid]): ProcessRoot => ({ pid, chatId, kind: "session" }),
      ),
    ];
    const before = this.current;
    const attributions = attribute({
      rows,
      byPid,
      roots,
      // Resolving it can write the instance file, so only once there is a tag to check.
      instanceId: rows.some((r) => r.owner) ? safely(() => this.instanceId(), undefined) : undefined,
      serverPid: this.serverPid,
      infraPids: this.infraPids(),
      ownsChat: this.ownsChat,
      mcpCommands: (chatId) => safely(() => this.mcpCommands(chatId), []),
      // The previous reading is enough: each one carries its answers into the
      // next for as long as the process lives. A start time is required, because
      // without one a recycled pid would inherit its predecessor's chat.
      remembered: (row) => {
        const was = before?.byPid.get(row.pid);
        if (was?.startedAt === undefined || row.startedAt === undefined) return undefined;
        return sameProcess(was, row) ? before!.attributions.get(row.pid) : undefined;
      },
    });

    // A chat holding nothing is absent rather than empty: "0" would claim we
    // looked and found nothing, which is what a failed read also produces.
    const owners = new Map<string, ChatOwnership>();
    for (const [pid, { chatId, bySession }] of attributions) {
      if (chatId === undefined) continue;
      let own = owners.get(chatId);
      if (!own) owners.set(chatId, (own = { session: new Set(), shells: new Set() }));
      (bySession ? own.session : own.shells).add(pid);
    }
    return {
      rows,
      byPid,
      children,
      at,
      measuredAt,
      ticks,
      seq,
      cpuByPid,
      windowMs,
      unseenCpuPct,
      owners,
      attributions,
    };
  }
}

/* ------------------------------------------------------------------ helpers */

/** A root source's answer, or `fallback` if it throws. */
function safely<T>(read: () => T, fallback: T): T {
  try {
    return read() ?? fallback;
  } catch {
    return fallback;
  }
}

/** Summed idle and total tick counts across every core. */
export function sumCpuTicks(cores: os.CpuInfo[]): CpuTicks {
  let idle = 0;
  let total = 0;
  for (const core of cores) {
    for (const [key, value] of Object.entries(core.times)) {
      total += value;
      if (key === "idle") idle += value;
    }
  }
  return { idle, total };
}

/**
 * CPU each process used between an earlier sweep and these rows, in ms. Absent = not measured.
 *
 * Cumulative CPU counters only become a rate across two readings. A pid
 * absent from the previous reading — or present with a different start time,
 * i.e. a recycled pid — is new, and is charged only if it STARTED inside the
 * window: then its whole counter was burned here. One with an older or
 * unknown start is skipped, because its lifetime CPU is not this window's.
 *
 * Skipping every new process is what this used to do, and agent work is
 * mostly new processes: on a 95%-busy box the tree read 12.5% of the machine
 * over a minute in which finer sampling of the same tree found 27.1%.
 */
export function cpuBurned(prev: Pick<ProcessSnapshot, "at" | "byPid">, rows: readonly ProcRow[]): Map<number, number> {
  const burned = new Map<number, number>();
  for (const row of rows) {
    if (row.cpuMs === undefined) continue;
    const was = prev.byPid.get(row.pid);
    const known = was !== undefined && sameStart(was, row);
    // The tolerance is for POSIX, whose start times are whole seconds.
    const born = !known && row.startedAt !== undefined && row.startedAt >= prev.at - START_TOLERANCE_MS;
    const base = known ? was.cpuMs : born ? 0 : undefined;
    if (base === undefined) continue;
    const delta = row.cpuMs - base;
    // Backwards means a recycled pid the start time could not catch.
    if (delta >= 0) burned.set(row.pid, delta);
  }
  return burned;
}

/**
 * Is `fresh` the same process `old` described? Same name and — when both carry
 * one — the same start time. A recycled pid fails one or the other; a process
 * we cannot tell apart from the original on either axis is treated as it.
 */
export function sameProcess(old: ProcRow, fresh: ProcRow | undefined): boolean {
  if (!fresh || fresh.pid !== old.pid) return false;
  if (old.name && fresh.name && old.name.toLowerCase() !== fresh.name.toLowerCase()) return false;
  return sameStart(old, fresh);
}

function sameStart(a: ProcRow, b: ProcRow): boolean {
  if (a.startedAt === undefined || b.startedAt === undefined) return true;
  return Math.abs(a.startedAt - b.startedAt) <= START_TOLERANCE_MS;
}

/**
 * pid → its children. Self-parented rows are dropped so walks terminate, and so
 * is a child older than its "parent", whose real parent's pid was handed out again.
 */
export function childMap(rows: readonly ProcRow[]): Map<number, number[]> {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const children = new Map<number, number[]>();
  for (const row of rows) {
    if (row.ppid === row.pid) continue;
    const parent = byPid.get(row.ppid);
    if (parent && !couldBeParent(parent, row)) continue;
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  return children;
}

/**
 * `roots` plus every descendant. A SET, because the two kinds of root can
 * overlap; iterative and `seen`-guarded, so a pid-reuse cycle can't spin.
 */
export function descendantsOf(
  roots: Iterable<number>,
  children: Map<number, number[]>,
): Set<number> {
  const seen = new Set<number>();
  const stack = [...roots];
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return seen;
}

/** Keep a computed percentage inside the range it can physically occupy. */
export function clampPct(pct: number, max = 100): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(max, pct));
}
