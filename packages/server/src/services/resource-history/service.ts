/**
 * ResourceHistory: keeps what each chat cost, sweep after sweep, and answers for
 * any stretch of it.
 *
 * It reads nothing itself. The {@link ProcessTracker} hands it every sweep, and
 * what it writes is the difference between one and the next.
 *
 * NO READING IS NOT ZERO. The first sweep after a start, and the first after a
 * gap, only give the next one something to be compared with. Nothing is written
 * for the time between, and a report shows that time as not recorded.
 *
 * WHAT IT CANNOT SEE. A process that starts and exits between two sweeps, and what
 * one used after the last sweep that saw it. `machine` in a report counts both,
 * because it comes from the cores' own counters.
 */
import os from "node:os";
import {
  type MemoryKind,
  type ProcessRole,
  type TrackedProcess,
  type UsageQuery,
  type UsageReport,
} from "@dispatch/shared";
import { logger } from "../../log.js";
import type { Store } from "../../store/index.js";
import type { MetricsReader } from "../metrics-reader.js";
import { cpuBurned, sameProcess, type ProcessSnapshot } from "../process-tracker.js";
import { memoryKind, processId, readingOf } from "../resources.js";
import { MACHINE, keyText, type HourOfMinutes, type ProcessRecord, type ResourceKey, type ResourceLedger } from "./ledger.js";
import { MINUTE, Minutes, hourOf, type Use } from "./minutes.js";
import { addStretch, decodeStretches, encodeStretches, type Stretch } from "./stretches.js";

const log = logger("processes");

/**
 * How often the process table is swept, watched or not.
 *
 * Measured over 1,090 processes on a busy 28-core machine: a sweep took 32 ms of
 * this server's thread and 56 ms in its helper, so 0.9% of one core. Sweeping
 * every 5 s found no more of the chats' CPU; every 15 s missed a fifth of it, in
 * processes too short to be seen twice.
 */
export const RECORDING_INTERVAL_MS = 10_000;

/** Two sweeps further apart than this have a gap between them: a sleeping laptop, or reads that failed. */
const MAX_GAP_MS = 2 * MINUTE;
/** Too close together to compare: kills and Reload sweep at once. The next sweep covers the time. */
const MIN_GAP_MS = 500;

/** A process is worth a record once it has used this much CPU, or held this much memory. */
const NOTABLE_CORE_MS = 10_000;
const NOTABLE_MEM_BYTES = 256 * 1024 * 1024;
/** How often what is in memory is written, which is the most a crash can lose. */
const SAVE_EVERY_MS = 5 * MINUTE;
/** Hours held back while the database will not take them. */
const MAX_HELD = 6;

export interface ResourceHistoryDeps {
  ledger: ResourceLedger;
  reader: Pick<MetricsReader, "call">;
  store: Pick<Store, "listChats" | "listProjects">;
  /** The project a chat is in, for a chat this instance knows. */
  projectOf: (chatId: string) => string | undefined;
  /** Is a turn under way in this chat? Waiting on a tool or a person counts, waiting in the queue does not. */
  turnRunning: (chatId: string) => boolean;
  serverPid?: number;
  usedMemory?: () => number;
  cores?: () => number;
  now?: () => number;
}

/** One process as it is being recorded. */
interface Track extends Omit<ProcessRecord, "series" | "role"> {
  role: ProcessRole;
  stretches: Stretch[];
}

export class ResourceHistory {
  private readonly deps: Required<ResourceHistoryDeps>;
  private previous?: { snap: ProcessSnapshot; turns: ReadonlySet<string> };
  /** Chats that had a turn since the last sweep taken in, however short. */
  private turned = new Set<string>();
  /** The hour under way, and any finished one that is not stored yet. */
  private readonly hours = new Map<number, HourOfMinutes>();
  private tracks?: Map<string, Track>;
  /** Exited and worth keeping, until written. */
  private ended: ProcessRecord[] = [];
  private readonly projects = new Map<string, string>();
  private savedAt = 0;
  private memory: MemoryKind = process.platform === "win32" ? "private" : "resident";
  private stopped = false;

  constructor(deps: ResourceHistoryDeps) {
    this.deps = {
      serverPid: process.pid,
      usedMemory: () => os.totalmem() - os.freemem(),
      cores: () => os.cpus().length,
      now: () => Date.now(),
      ...deps,
    };
  }

  /** Take in one sweep. Never throws: history must not be why sweeping stops. */
  record(snap: ProcessSnapshot): void {
    if (this.stopped) return;
    try {
      this.add(snap);
    } catch (err) {
      log.log("warn", "resource history not recorded", { err }, { every: 10 * MINUTE });
      // Held for a retry, but not for ever: past this the time shows as not recorded.
      if (this.hours.size > MAX_HELD) this.hours.clear();
    }
  }

  /** A turn is under way in this chat. Told as it happens: one can begin and end between two sweeps. */
  sawTurn(chatId: string): void {
    this.turned.add(chatId);
  }

  async report(query: UsageQuery, signal?: AbortSignal): Promise<UsageReport> {
    const report = await this.deps.reader.call(
      "resourceHistory",
      {
        query,
        now: this.deps.now(),
        memory: this.memory,
        held: query.groupBy === "process" ? this.held(query) : [],
        open: [...this.hours].map(([hour, keys]) => ({
          hour,
          keys: [...keys.values()].map(({ key, minutes }) => ({ key, minutes: minutes.encode() })),
        })),
      },
      signal,
    );
    await this.label(report, query);
    return report;
  }

  /** Write everything held. Processes still running are left open, for the next start to pick up. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.save();
  }

  /* ----------------------------------------------------------- recording */

  private add(snap: ProcessSnapshot): void {
    const { previous } = this;
    const ms = previous ? snap.measuredAt - previous.snap.measuredAt : 0;
    // Each one waits for the chat list first, so two close together can arrive out of order.
    if (previous && snap.seq <= previous.snap.seq) return;
    if (previous && ms >= 0 && ms < MIN_GAP_MS) return;
    this.memory = memoryKind(snap);
    const turns = new Set([...this.turned, ...[...snap.owners.keys()].filter((id) => this.deps.turnRunning(id))]);
    this.turned = new Set();
    this.previous = { snap, turns };
    if (!previous || ms < 0 || ms > MAX_GAP_MS) return;

    // The middle of a read can fall on half a millisecond, and the tables hold whole ones.
    const from = Math.round(previous.snap.measuredAt);
    const to = Math.round(snap.measuredAt);
    // `to` is the middle of the read, and the counters are from some moment in it. Up
    // to its end is the longest a new process can have lived to use what it has.
    const readEnd = 2 * to - snap.at;
    const burned = cpuBurned(previous.snap, snap.rows);
    const limit = ms * this.deps.cores();
    const reading = readingOf(snap, this.deps.serverPid);
    const tracks = (this.tracks ??= this.resume(snap));
    const seen = new Set<string>();
    const keys = new Map<string, ResourceKey & { from: number; coreMs: number; parkedMs: number; memBytes: number; procs: number }>();

    const take = (p: TrackedProcess, chatId: string): void => {
      const coreMs = Math.min(burned.get(p.pid) ?? 0, limit);
      // Parked only if no turn was running at either end or in between: one that was
      // may well be what the CPU went on.
      const parked = chatId !== "" && !turns.has(chatId) && !previous.turns.has(chatId);
      const parkedMs = parked ? coreMs : 0;
      // One started during the read would otherwise have no time at all to have used
      // its CPU in, and a few ms of it would stand as a peak of a dozen cores.
      const lived = p.startedAt === undefined ? ms : Math.max(MIN_GAP_MS, readEnd - p.startedAt);
      const since = Math.round(Math.max(from, to - lived));
      const projectId = chatId === "" ? "" : this.projectOf(chatId);
      const id = `${projectId}\n${chatId}\n${p.role}`;
      const key = keys.get(id);
      if (!key) keys.set(id, { projectId, chatId, role: p.role, from: since, coreMs, parkedMs, memBytes: p.memBytes, procs: 1 });
      else {
        key.from = Math.min(key.from, since);
        key.coreMs += coreMs;
        key.parkedMs += parkedMs;
        key.memBytes += p.memBytes;
        key.procs += 1;
      }
      if (p.startedAt === undefined) return; // Nothing would tell it from the next process with its pid.
      seen.add(p.id);
      this.track(tracks, p, { projectId, chatId }, since, to, coreMs, parkedMs);
    };
    for (const p of reading.owned) take(p, p.chatId);
    for (const p of reading.unowned) take(p, "");
    for (const key of keys.values()) this.spread(key, key.from, to, key);
    this.spread({ projectId: "", chatId: "", role: MACHINE }, from, to, {
      coreMs: machineCoreMs(previous.snap, snap, limit),
      parkedMs: 0,
      memBytes: this.deps.usedMemory(),
      procs: snap.rows.length,
    });

    for (const [id, track] of tracks) {
      if (seen.has(id)) continue;
      tracks.delete(id);
      if (isNotable(track)) this.ended.push({ ...toRecord(track), endedAt: track.lastSeen });
    }
    this.finish(hourOf(to));
    if (to - this.savedAt >= SAVE_EVERY_MS) {
      this.save();
      this.savedAt = to;
    }
  }

  /** Share one reading out over the minutes it covers. */
  private spread(key: ResourceKey, from: number, to: number, use: Omit<Use, "from" | "to">): void {
    for (let start = from; start < to; ) {
      const minute = start - (start % MINUTE);
      const end = Math.min(to, minute + MINUTE);
      const share = (end - start) / (to - from);
      const hour = hourOf(start);
      // From what was saved, so a restart carries on with the hour it interrupted.
      let keys = this.hours.get(hour);
      if (!keys) this.hours.set(hour, (keys = this.deps.ledger.load(hour)));
      const text = keyText(key);
      let held = keys.get(text);
      if (!held) keys.set(text, (held = { key: { projectId: key.projectId, chatId: key.chatId, role: key.role }, minutes: new Minutes() }));
      held.minutes.add((minute - hour) / MINUTE, {
        from: start - minute, to: end - minute, coreMs: use.coreMs * share, parkedMs: use.parkedMs * share, memBytes: use.memBytes, procs: use.procs,
      });
      start = end;
    }
  }

  private track(
    tracks: Map<string, Track>, p: TrackedProcess, owner: { projectId: string; chatId: string },
    from: number, to: number, coreMs: number, parkedCoreMs: number,
  ): void {
    let track = tracks.get(p.id);
    if (!track) {
      track = { id: p.id, ...owner, role: p.role, startedAt: p.startedAt!, firstSeen: from, lastSeen: to, stretches: [] };
      tracks.set(p.id, track);
    }
    // Ownership can become clear after the first look.
    Object.assign(track, owner, { role: p.role, label: p.label, name: p.name, lastSeen: to });
    addStretch(track.stretches, {
      from, to, coreMs, parkedCoreMs,
      memBytes: p.memBytes, peakMemBytes: p.memBytes, peakMemAt: from,
      peakCores: coreMs / (to - from), peakCoresAt: from,
    });
  }

  /** What the last run left: hours it never totalled, and processes it had open. Any of those gone by now are closed by the sweep that asked. */
  private resume(snap: ProcessSnapshot): Map<string, Track> {
    const { ledger } = this.deps;
    for (const hour of ledger.unfinished(hourOf(snap.measuredAt))) ledger.finish(hour, ledger.load(hour));
    return new Map(ledger.openProcesses().map(({ series, ...r }) => {
      const track: Track = { ...r, role: r.role as ProcessRole, stretches: decodeStretches(series, r.firstSeen) };
      // POSIX start times are worked out afresh by each run and land up to a second
      // apart. Under its old id the process would be listed twice, once as exited.
      const pid = Number.parseInt(r.id, 10);
      const now = snap.byPid.get(pid);
      if (now?.startedAt !== undefined && sameProcess({ pid, ppid: 0, name: r.name, startedAt: r.startedAt }, now)) {
        const id = processId(now);
        if (id !== r.id) ledger.renameProcess(r.id, id, now.startedAt);
        Object.assign(track, { id, startedAt: now.startedAt });
      }
      return [track.id, track];
    }));
  }

  private projectOf(chatId: string): string {
    const now = this.deps.projectOf(chatId);
    if (now !== undefined) this.projects.set(chatId, now);
    // A deleted chat's processes can outlive it, and its project still paid for them.
    else if (!this.projects.has(chatId)) this.projects.set(chatId, this.deps.ledger.projectOf(chatId) ?? "");
    return this.projects.get(chatId)!;
  }

  /** Total and store every hour that is over. It leaves memory only once stored, so a locked database costs a retry. */
  private finish(current: number): void {
    const over = [...this.hours.keys()].filter((hour) => hour < current);
    for (const hour of over) {
      this.deps.ledger.finish(hour, this.hours.get(hour)!);
      this.hours.delete(hour);
    }
    if (over.length > 0) this.deps.ledger.prune(current);
  }

  private save(): void {
    this.deps.ledger.save(this.hours, [...this.ended, ...this.notable()]);
    this.ended = [];
  }

  private notable(): ProcessRecord[] {
    return [...(this.tracks?.values() ?? [])].filter(isNotable).map(toRecord);
  }

  /* ------------------------------------------------------------- reading */

  private held(query: UsageQuery): ProcessRecord[] {
    const chats = query.chatIds && new Set(query.chatIds);
    const asked = (p: { projectId: string; chatId: string }): boolean =>
      (query.projectId === undefined || p.projectId === query.projectId) && (!chats || chats.has(p.chatId));
    return [...[...(this.tracks?.values() ?? [])].filter(asked).map(toRecord), ...this.ended.filter(asked)];
  }

  /** Names are read now, not stored: a renamed chat's history is under its new name. */
  private async label(report: UsageReport, { groupBy }: UsageQuery): Promise<void> {
    if (groupBy !== "chat" && groupBy !== "project") return;
    const names = groupBy === "chat"
      ? new Map((await this.deps.store.listChats()).map((c) => [c.id, c.title]))
      : new Map((await this.deps.store.listProjects()).map((p) => [p.id, p.name]));
    for (const g of report.groups) {
      const name = names.get(g.key);
      if (name) g.label = name;
    }
  }
}

function machineCoreMs(before: ProcessSnapshot, after: ProcessSnapshot, limit: number): number {
  const total = after.ticks.total - before.ticks.total;
  const idle = after.ticks.idle - before.ticks.idle;
  return total > 0 && idle >= 0 ? limit * Math.max(0, 1 - idle / total) : 0;
}

function isNotable({ stretches }: Track): boolean {
  let coreMs = 0;
  for (const s of stretches) {
    coreMs += s.coreMs;
    if (coreMs >= NOTABLE_CORE_MS || s.peakMemBytes >= NOTABLE_MEM_BYTES) return true;
  }
  return false;
}

function toRecord({ stretches, ...track }: Track): ProcessRecord {
  return { ...track, series: encodeStretches(stretches, track.firstSeen) };
}
