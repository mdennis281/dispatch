/**
 * The resource history tables: what the recorder writes, the hourly totals, and
 * the pruning that keeps them small. Reading them back is `report.ts`.
 *
 * SIZE. Minute by minute is the fine detail, kept a week. The totals of each hour
 * are a tenth of that, kept for half a year.
 */
import type { ProcessRole } from "@dispatch/shared";
import type { StateDb } from "../../store/db.js";
import { DAY, HOUR, Minutes, hourOf } from "./minutes.js";

export const FINE_RETENTION_MS = 7 * DAY;
export const HOUR_RETENTION_MS = 180 * DAY;
export const PROCESS_RETENTION_MS = 30 * DAY;
/** Most fine detail one prune deletes, so the first one after a long time off does not hold the server up. */
const PRUNE_STEP_MS = 6 * HOUR;

/** In `resource_hour`, a total over every value. */
export const ANY = "*";
/** The role of the key that is the whole machine. */
export const MACHINE = "machine";

/** Who a row is about. `""` is no chat, or no project. */
export interface ResourceKey {
  projectId: string;
  chatId: string;
  role: ProcessRole | typeof MACHINE;
}

/** One key's minutes within an hour. */
export interface KeyMinutes {
  key: ResourceKey;
  minutes: Minutes;
}

/** An hour's keys, by {@link keyText}. */
export type HourOfMinutes = Map<string, KeyMinutes>;

/** One process's record. Its figures are all in `series`. */
export interface ProcessRecord extends ResourceKey {
  id: string;
  label?: string;
  name?: string;
  startedAt: number;
  firstSeen: number;
  lastSeen: number;
  /** Set once it has exited. */
  endedAt?: number;
  /** See `encodeStretches`; its times count from `firstSeen`. */
  series: Uint8Array;
}

export const keyText = (k: { projectId: string; chatId: string; role: string }): string =>
  `${k.projectId}\n${k.chatId}\n${k.role}`;

export class ResourceLedger {
  private readonly ids = new Map<string, number>();
  constructor(private readonly db: StateDb) {}

  /** An hour as it was last saved. Empty for one never recorded. */
  load(hour: number): HourOfMinutes {
    const rows = this.db
      .prepare(
        `SELECT project_id AS projectId, chat_id AS chatId, role, minutes
           FROM resource_fine JOIN resource_key ON id = key WHERE t = ?`,
      )
      .all(hour) as unknown as (ResourceKey & { minutes: Uint8Array })[];
    return new Map(rows.map(({ minutes, ...key }) => [keyText(key), { key, minutes: Minutes.decode(minutes) }]));
  }

  /** Store an hour so far, and processes. Saved again, each replaces what was there. */
  save(hours: ReadonlyMap<number, HourOfMinutes>, processes: readonly ProcessRecord[]): void {
    this.tx(() => {
      for (const [hour, keys] of hours) this.putMinutes(hour, keys);
      const put = this.db.prepare(
        `INSERT OR REPLACE INTO resource_process
           (id, project_id, chat_id, role, label, name, started_at, first_seen, last_seen, ended_at, series)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const p of processes) {
        put.run(
          p.id, p.projectId, p.chatId, p.role, p.label ?? null, p.name ?? null,
          p.startedAt, p.firstSeen, p.lastSeen, p.endedAt ?? null, p.series,
        );
      }
    });
  }

  /** An hour that is over: its minutes, and its totals for every combination a report asks about. */
  finish(hour: number, keys: HourOfMinutes): void {
    const wider = new Map<string, Minutes>();
    const widen = (key: { projectId: string; chatId: string; role: string }, minutes: Minutes): void => {
      const text = keyText(key);
      let sum = wider.get(text);
      if (!sum) wider.set(text, (sum = new Minutes()));
      sum.join(minutes);
    };
    for (const { key, minutes } of keys.values()) {
      widen(key, minutes);
      if (key.role === MACHINE) continue;
      widen({ ...key, role: ANY }, minutes);
      widen({ ...key, chatId: ANY }, minutes);
      widen({ ...key, chatId: ANY, role: ANY }, minutes);
      widen({ projectId: ANY, chatId: ANY, role: key.role }, minutes);
    }
    const put = this.db.prepare(
      `INSERT OR REPLACE INTO resource_hour
         (t, key, ms, core_ms, parked_ms, mem_kb, peak_mem_kb, peak_mem_at, peak_cores, peak_cores_at, procs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const touch = this.db.prepare("UPDATE resource_key SET last_t = ? WHERE id = ? AND last_t < ?");
    this.tx(() => {
      this.putMinutes(hour, keys);
      for (const [text, minutes] of wider) {
        const t = minutes.total(hour);
        if (!t) continue;
        const [projectId, chatId, role] = text.split("\n") as [string, string, string];
        const id = this.idOf({ projectId, chatId, role }, hour);
        put.run(
          hour, id, Math.round(t.ms), Math.round(t.coreMs), Math.round(t.parkedMs), Math.round(t.memKbMs / t.ms),
          Math.round(t.peakMemKb), t.peakMemAt, t.peakCores, t.peakCoresAt, t.procs,
        );
        touch.run(hour, id, hour);
      }
    });
  }

  /** Hours before this one that were saved but never totalled, because Dispatch stopped during them. */
  unfinished(before: number): number[] {
    const done = this.db.prepare("SELECT MAX(t) AS t FROM resource_hour").get() as { t: number | null };
    const rows = this.db
      .prepare("SELECT DISTINCT t FROM resource_fine WHERE t > ? AND t < ? ORDER BY t")
      .all(done.t ?? -1, before) as { t: number }[];
    return rows.map((r) => r.t);
  }

  prune(now: number): void {
    const oldest = (this.db.prepare("SELECT MIN(t) AS t FROM resource_fine").get() as { t: number | null }).t;
    const fine = Math.min(hourOf(now) - FINE_RETENTION_MS, (oldest ?? 0) + PRUNE_STEP_MS);
    this.tx(() => {
      this.db.prepare("DELETE FROM resource_fine WHERE t < ?").run(fine);
      this.db.prepare("DELETE FROM resource_hour WHERE t < ?").run(now - HOUR_RETENTION_MS);
      this.db.prepare("DELETE FROM resource_process WHERE last_seen < ?").run(now - PROCESS_RETENTION_MS);
      const gone = this.db.prepare("DELETE FROM resource_key WHERE last_t < ?").run(now - HOUR_RETENTION_MS);
      if (Number(gone.changes) > 0) this.ids.clear();
    });
  }

  /** Processes recorded as running when this was last written. */
  openProcesses(): ProcessRecord[] {
    const rows = this.db.prepare("SELECT * FROM resource_process WHERE ended_at IS NULL").all();
    return rows.map((r) => processRecord(r as unknown as ProcessRow));
  }

  /** The same process, under the id it goes by now. */
  renameProcess(from: string, to: string, startedAt: number): void {
    this.db.prepare("UPDATE OR REPLACE resource_process SET id = ?, started_at = ? WHERE id = ?").run(to, startedAt, from);
  }

  /** The project a chat's readings were last recorded under, for a chat that is gone. */
  projectOf(chatId: string): string | undefined {
    const row = this.db
      .prepare("SELECT project_id FROM resource_key WHERE chat_id = ? AND project_id <> '' ORDER BY last_t DESC LIMIT 1")
      .get(chatId) as { project_id: string } | undefined;
    return row?.project_id;
  }

  /* ------------------------------------------------------------- internals */

  /** A key created in a transaction that failed was never stored, so none of them can be trusted after one. */
  private tx(fn: () => void): void {
    try {
      this.db.tx(fn);
    } catch (err) {
      this.ids.clear();
      throw err;
    }
  }

  private idOf(k: { projectId: string; chatId: string; role: string }, t: number): number {
    const text = keyText(k);
    const known = this.ids.get(text);
    if (known !== undefined) return known;
    const { id } = this.db
      .prepare(
        `INSERT INTO resource_key (project_id, chat_id, role, last_t) VALUES (?, ?, ?, ?)
         ON CONFLICT (chat_id, project_id, role) DO UPDATE SET last_t = MAX(last_t, excluded.last_t)
         RETURNING id`,
      )
      .get(k.projectId, k.chatId, k.role, t) as { id: number };
    this.ids.set(text, id);
    return id;
  }

  private putMinutes(hour: number, keys: HourOfMinutes): void {
    const put = this.db.prepare(
      "INSERT INTO resource_fine (t, key, minutes) VALUES (?, ?, ?) ON CONFLICT (t, key) DO UPDATE SET minutes = excluded.minutes",
    );
    for (const { key, minutes } of keys.values()) put.run(hour, this.idOf(key, hour), minutes.encode());
  }
}

export interface ProcessRow {
  id: string;
  project_id: string;
  chat_id: string;
  role: ProcessRole;
  label: string | null;
  name: string | null;
  started_at: number;
  first_seen: number;
  last_seen: number;
  ended_at: number | null;
  series: Uint8Array;
}

export function processRecord(r: ProcessRow): ProcessRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    chatId: r.chat_id,
    role: r.role,
    ...(r.label !== null && { label: r.label }),
    ...(r.name !== null && { name: r.name }),
    startedAt: r.started_at,
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    ...(r.ended_at !== null && { endedAt: r.ended_at }),
    series: r.series,
  };
}
