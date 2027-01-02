/**
 * Answering a usage query. Runs on the metrics worker thread, so a week of
 * history is read without the server waiting.
 *
 * WHICH TABLE. Minutes answer everything they still cover, exactly. Hours answer
 * what is older, and the whole hours of a window whose points are an hour or more
 * apart, where they give the same totals from a fraction of the work. Except when
 * several chats are added into one group: no total was stored for that, and hours
 * can only say how little it was.
 */
import {
  DEFAULT_USAGE_BUCKETS,
  MAX_USAGE_BUCKETS,
  MAX_USAGE_PROCESSES,
  type MemoryKind,
  type ProcessRole,
  type UsageGroup,
  type UsagePoint,
  type UsageQuery,
  type UsageReport,
} from "@dispatch/shared";
import type { StateDb } from "../../store/db.js";
import {
  ANY, FINE_RETENTION_MS, MACHINE, processRecord,
  type ProcessRecord, type ProcessRow, type ResourceKey,
} from "./ledger.js";
import { DAY, HOUR, MINUTE, Minutes, addTally, hourOf, joinHour, totalsOf, type Tally } from "./minutes.js";
import { clip, decodeStretches, type Stretch } from "./stretches.js";

/** Plain data: it crosses to the worker thread. */
export interface ReportRequest {
  query: UsageQuery;
  now: number;
  memory: MemoryKind;
  /** Processes in the recorder's memory: all that are running, and any that just exited. They replace what was saved of them. */
  held: ProcessRecord[];
  /** The hours not finished yet, likewise. They replace whatever part of them was saved. */
  open: { hour: number; keys: { key: ResourceKey; minutes: Uint8Array }[] }[];
}

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440].map((m) => m * MINUTE);

/** The smallest round step that gives no more than the points asked for. */
export function stepFor(span: number, buckets: number): number {
  const wanted = span / Math.min(Math.max(1, buckets), MAX_USAGE_BUCKETS);
  return STEPS.find((s) => s >= wanted) ?? Math.ceil(wanted / DAY) * DAY;
}

/** The machine's rows travel with the rest, under a name no id can have. */
const MACHINE_GROUP = "\n";

export function usageReport(db: StateDb, { query, now, memory, held, open }: ReportRequest): UsageReport {
  return db.read(() => {
    const keys = readKeys(db);
    const fineFrom = hourOf(now) - FINE_RETENTION_MS;
    let step = stepFor(query.to - query.from, query.buckets ?? DEFAULT_USAGE_BUCKETS);
    if (query.from < fineFrom) step = Math.max(step, HOUR);
    const from = step >= HOUR ? hourOf(query.from) : query.from - (query.from % MINUTE);
    const window: Window = { from, to: query.to, step, points: Math.ceil((query.to - from) / step) };

    const byProcess = query.groupBy === "process";
    const grouping = groupingOf(query);
    const machine = new Series(window);
    const series = new Map<string, Series>();
    const totals = new Map<string, Tally>();
    const take = (group: string, t: number, m: Tally): void => {
      if (group === MACHINE_GROUP) return machine.add(t, m.coreMs, m.memKbMs, m.procs, m.ms);
      let s = series.get(group);
      if (!s) series.set(group, (s = new Series(window)));
      s.add(t, m.coreMs, m.memKbMs, m.procs);
      const total = totals.get(group);
      if (total) addTally(total, m);
      else totals.set(group, { ...m });
    };
    const groupOf = (key: Key, wide: boolean): string | undefined =>
      key.role === MACHINE ? MACHINE_GROUP : byProcess ? undefined : grouping(key, wide);
    const merged = query.groupBy !== "chat" && (query.chatIds?.length ?? 0) > 1;
    const split = splitOf(db, window, fineFrom, merged);
    for (const [group, t, tally] of fromHours(db, keys, from, split, (k) => groupOf(k, true))) take(group, t, tally);
    for (const [hour, groups] of fromMinutes(db, keys, Math.max(from, split), query.to, open, (k) => groupOf(k, false))) {
      for (const [group, minutes] of groups) minutes.each(hour, from, query.to, (t, m) => take(group, t, m));
    }

    const recorded = machine.recorded;
    let groups: UsageGroup[];
    let omitted = 0;
    if (byProcess) ({ groups, omitted } = processGroups(db, query, window, held, recorded));
    else {
      const describe = describer(query.groupBy, keys, open);
      groups = [...totals].map(([key, tally]) => ({
        key,
        ...describe(key),
        totals: totalsOf(tally),
        series: series.get(key)!.points(recorded),
      }));
      groups.sort((a, b) => b.totals.coreMs - a.totals.coreMs || (a.key < b.key ? -1 : 1));
    }
    return {
      from, to: query.to, bucketMs: step,
      recordedSince: since(db, open),
      memory,
      groups,
      machine: machine.points(recorded),
      ...(omitted > 0 && { omitted }),
    };
  });
}

/* ------------------------------------------------------------------ window */

interface Window {
  from: number;
  to: number;
  step: number;
  points: number;
}

/** Where the window goes from being read by the hour to being read by the minute. */
function splitOf(db: StateDb, { from, to, step }: Window, fineFrom: number, fineOnly: boolean): number {
  const last = (db.prepare("SELECT MAX(t) AS t FROM resource_hour").get() as { t: number | null }).t;
  // Hours are totalled in order, so everything before this has been.
  const totalled = last === null ? 0 : last + HOUR;
  // A last hour the window only reaches into is read by the minute while it can be.
  const whole = Math.max(hourOf(to), Math.min(to, fineFrom));
  return Math.min(Math.max(from, step >= HOUR && !fineOnly ? whole : Math.min(fineFrom, whole)), totalled, to);
}

function* fromHours(
  db: StateDb, keys: ReadonlyMap<number, Key>, from: number, to: number, groupOf: (key: Key) => string | undefined,
): Generator<[group: string, t: number, tally: Tally]> {
  // Picked out first: most keys are the parts of a total that is stored as well.
  const wanted = new Map<number, string>();
  for (const [id, key] of keys) {
    const group = groupOf(key);
    if (group !== undefined) wanted.set(id, group);
  }
  const rows = db
    .prepare(
      `SELECT t, key, ms, core_ms AS coreMs, parked_ms AS parkedMs, mem_kb * ms AS memKbMs, peak_mem_kb AS peakMemKb,
              peak_mem_at AS peakMemAt, peak_cores AS peakCores, peak_cores_at AS peakCoresAt, procs
         FROM resource_hour WHERE t >= ? AND t < ? AND key IN (SELECT value FROM json_each(?)) ORDER BY t`,
    )
    .iterate(from, to, JSON.stringify([...wanted.keys()])) as Iterable<unknown> as Iterable<Tally & { t: number; key: number }>;
  let hour = 0;
  let groups = new Map<string, Tally>();
  for (const { t, key, ...tally } of rows) {
    if (t !== hour) {
      for (const [group, sum] of groups) yield [group, hour, sum];
      [hour, groups] = [t, new Map()];
    }
    const group = wanted.get(key)!;
    const sum = groups.get(group);
    if (sum) joinHour(sum, tally, hour);
    else groups.set(group, tally);
  }
  for (const [group, sum] of groups) yield [group, hour, sum];
}

function* fromMinutes(
  db: StateDb, keys: ReadonlyMap<number, Key>, from: number, to: number,
  open: ReportRequest["open"], groupOf: (key: Key) => string | undefined,
): Generator<[hour: number, groups: Map<string, Minutes>]> {
  if (from >= to) return;
  const read = db.prepare("SELECT key, minutes FROM resource_fine WHERE t = ?");
  const stored = db.prepare("SELECT DISTINCT t FROM resource_fine WHERE t >= ? AND t < ?").all(hourOf(from), to) as { t: number }[];
  const hours = new Set([...stored.map((r) => r.t), ...open.map((o) => o.hour).filter((h) => h >= hourOf(from) && h < to)]);
  for (const hour of [...hours].sort((a, b) => a - b)) {
    const live = open.find((o) => o.hour === hour)?.keys;
    const rows: { key: Omit<Key, "lastT"> | undefined; minutes: Uint8Array }[] = live ??
      (read.all(hour) as { key: number; minutes: Uint8Array }[]).map((r) => ({ key: keys.get(r.key), minutes: r.minutes }));
    const groups = new Map<string, Minutes>();
    for (const { key, minutes } of rows) {
      const group = key && groupOf({ ...key, lastT: hour });
      if (group === undefined) continue;
      const sum = groups.get(group);
      if (sum) sum.join(Minutes.decode(minutes));
      else groups.set(group, Minutes.decode(minutes));
    }
    yield [hour, groups];
  }
}

/** When the first recorded minute began, or its hour once the minutes are gone. */
function since(db: StateDb, open: ReportRequest["open"]): number | null {
  const first = (table: string): number =>
    (db.prepare(`SELECT MIN(t) AS t FROM ${table}`).get() as { t: number | null }).t ?? Infinity;
  const hour = Math.min(first("resource_hour"), first("resource_fine"), ...open.map((o) => o.hour));
  if (hour === Infinity) return null;
  const minutes = open.find((o) => o.hour === hour)?.keys.find((k) => k.key.role === MACHINE)?.minutes ??
    (db.prepare("SELECT minutes FROM resource_fine JOIN resource_key ON id = key WHERE t = ? AND role = ?")
      .get(hour, MACHINE) as { minutes: Uint8Array } | undefined)?.minutes;
  let at: number | undefined;
  if (minutes) Minutes.decode(minutes).each(hour, hour, hour + HOUR, (t) => (at ??= t));
  return at ?? hour;
}

/** What is added up into the points of one line. */
class Series {
  private readonly core: Float64Array;
  private readonly mem: Float64Array;
  private readonly procs: Float64Array;
  /** How much of each step was measured. Only the machine's line knows. */
  readonly recorded: Float64Array;

  constructor(private readonly window: Window) {
    this.core = new Float64Array(window.points);
    this.mem = new Float64Array(window.points);
    this.procs = new Float64Array(window.points);
    this.recorded = new Float64Array(window.points);
  }

  add(t: number, coreMs: number, memKbMs: number, procs: number, recordedMs = 0): void {
    const i = Math.floor((t - this.window.from) / this.window.step);
    if (i < 0 || i >= this.window.points) return;
    this.core[i]! += coreMs;
    this.mem[i]! += memKbMs;
    this.procs[i] = Math.max(this.procs[i]!, procs);
    this.recorded[i]! += recordedMs;
  }

  points(recorded: Float64Array): UsagePoint[] {
    return Array.from(recorded, (ms, i) => ({
      t: this.window.from + i * this.window.step,
      cores: ms > 0 ? this.core[i]! / ms : null,
      memBytes: ms > 0 ? (this.mem[i]! / ms) * 1024 : null,
      procs: ms > 0 ? this.procs[i]! : null,
    }));
  }
}

/* --------------------------------------------------- chats, projects, roles */

interface Key extends Omit<ResourceKey, "role"> {
  role: ResourceKey["role"] | typeof ANY;
  lastT: number;
}

function readKeys(db: StateDb): Map<number, Key> {
  const rows = db.prepare("SELECT id, project_id, chat_id, role, last_t FROM resource_key").all() as {
    id: number; project_id: string; chat_id: string; role: Key["role"]; last_t: number;
  }[];
  return new Map(rows.map((r) => [r.id, { projectId: r.project_id, chatId: r.chat_id, role: r.role, lastT: r.last_t }]));
}

/**
 * The group a key adds to, or undefined when it is filtered out. An hour holds
 * the same use under several keys at once, as parts and as totals, so exactly one
 * kind of key may count there: the widest one the filters allow.
 */
function groupingOf(query: UsageQuery): (key: Key, wide: boolean) => string | undefined {
  const { projectId, groupBy } = query;
  const chats = query.chatIds && new Set(query.chatIds);
  const byRole = groupBy === "role";
  const anyProject = byRole && projectId === undefined && !chats;
  const anyChat = groupBy !== "chat" && !chats;
  return (key, wide) => {
    if (wide) {
      if ((key.projectId === ANY) !== anyProject) return undefined;
      if ((key.chatId === ANY) !== anyChat) return undefined;
      if ((key.role === ANY) === byRole) return undefined;
    }
    if (projectId !== undefined && key.projectId !== projectId) return undefined;
    if (chats && !chats.has(key.chatId)) return undefined;
    return groupBy === "chat" ? key.chatId : groupBy === "project" ? key.projectId : key.role;
  };
}

function describer(
  groupBy: UsageQuery["groupBy"], keys: ReadonlyMap<number, Key>, open: ReportRequest["open"],
): (key: string) => Partial<UsageGroup> {
  if (groupBy === "project") return (key) => (key ? { projectId: key } : {});
  if (groupBy === "role") return (key) => ({ role: key as ProcessRole });
  // A chat that moved has readings under both projects; the latest is where it is.
  const latest = new Map<string, { projectId: string; lastT: number }>();
  const see = (k: { chatId: string; projectId: string }, lastT: number): void => {
    if (lastT >= (latest.get(k.chatId)?.lastT ?? 0)) latest.set(k.chatId, { projectId: k.projectId, lastT });
  };
  for (const k of keys.values()) see(k, k.lastT);
  // Last, and in the order they were first seen: a chat is only stored with the next save.
  for (const { hour, keys: unsaved } of open) for (const { key } of unsaved) see(key, hour);
  return (key) => {
    const projectId = latest.get(key)?.projectId;
    return key ? { chatId: key, ...(projectId && { projectId }) } : {};
  };
}

/* --------------------------------------------------------------- processes */

function processGroups(
  db: StateDb,
  query: UsageQuery,
  window: Window,
  held: readonly ProcessRecord[],
  recorded: Float64Array,
): { groups: UsageGroup[]; omitted: number } {
  const known = new Set(held.map((p) => p.id));
  const stored = db
    .prepare("SELECT * FROM resource_process WHERE last_seen >= ? AND first_seen < ?")
    .all(window.from, window.to) as unknown as ProcessRow[];
  const chats = query.chatIds && new Set(query.chatIds);
  const found: { record: ProcessRecord; stretches: Stretch[]; tally: Tally }[] = [];
  for (const record of [...held, ...stored.filter((r) => !known.has(r.id)).map(processRecord)]) {
    if (query.projectId !== undefined && record.projectId !== query.projectId) continue;
    if (chats && !chats.has(record.chatId)) continue;
    const stretches = decodeStretches(record.series, record.firstSeen)
      .flatMap((s) => clip(s, window.from, window.to) ?? []);
    if (stretches.length > 0) found.push({ record, stretches, tally: tallyOf(stretches) });
  }
  const kept = biggest(found);
  const groups = kept.map(({ record: r, stretches, tally }): UsageGroup => ({
    key: r.id,
    ...(r.name && { label: r.name }),
    ...(r.projectId && { projectId: r.projectId }),
    ...(r.chatId && { chatId: r.chatId }),
    role: r.role as ProcessRole,
    ...(r.label && { part: r.label }),
    processId: r.id,
    startedAt: r.startedAt,
    // One the table has as running and the recorder has not seen went while Dispatch was off.
    ...((r.endedAt !== undefined || !known.has(r.id)) && { endedAt: r.endedAt ?? r.lastSeen }),
    totals: totalsOf(tally),
    series: seriesOf(stretches, window).points(recorded),
  }));
  return { groups, omitted: found.length - kept.length };
}

/** Most of the places go by core time; the rest to what held the most memory of what is left. */
function biggest<T extends { tally: Tally }>(all: T[]): T[] {
  all.sort((a, b) => b.tally.coreMs - a.tally.coreMs);
  if (all.length <= MAX_USAGE_PROCESSES) return all;
  const byCpu = Math.ceil(MAX_USAGE_PROCESSES * 0.75);
  const rest = all.slice(byCpu).sort((a, b) => b.tally.peakMemKb - a.tally.peakMemKb);
  return [...all.slice(0, byCpu), ...rest.slice(0, MAX_USAGE_PROCESSES - byCpu).sort((a, b) => b.tally.coreMs - a.tally.coreMs)];
}

function tallyOf(stretches: readonly Stretch[]): Tally {
  const total: Tally = { ms: 0, coreMs: 0, parkedMs: 0, memKbMs: 0, peakMemKb: 0, peakMemAt: 0, peakCores: 0, peakCoresAt: 0, procs: 1 };
  for (const s of stretches) {
    addTally(total, {
      ms: s.to - s.from,
      coreMs: s.coreMs,
      parkedMs: s.parkedCoreMs,
      memKbMs: (s.memBytes / 1024) * (s.to - s.from),
      peakMemKb: s.peakMemBytes / 1024,
      peakMemAt: s.peakMemAt,
      peakCores: s.peakCores,
      peakCoresAt: s.peakCoresAt,
      procs: 1,
    });
  }
  return total;
}

/** A long stretch crosses several steps, and each gets its share. */
function seriesOf(stretches: readonly Stretch[], window: Window): Series {
  const out = new Series(window);
  for (const s of stretches) {
    for (let t = s.from; t < s.to; ) {
      const end = Math.min(s.to, window.from + (Math.floor((t - window.from) / window.step) + 1) * window.step);
      const share = (end - t) / (s.to - s.from);
      out.add(t, s.coreMs * share, (s.memBytes / 1024) * (end - t), 1);
      t = end;
    }
  }
  return out;
}
