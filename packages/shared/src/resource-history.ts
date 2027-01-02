/**
 * What chats, projects and processes used over time.
 *
 * `resources.ts` is the machine now; this is the record of it, kept whether or
 * not anybody was looking. The server writes one row per chat and role each
 * minute, and one record per process that used enough to matter.
 */
import type { ProcessRole } from "./process-ownership.js";
import type { MemoryKind } from "./resources.js";

export const USAGE_GROUP_BY = ["project", "chat", "role", "process"] as const;
export type UsageGroupBy = (typeof USAGE_GROUP_BY)[number];

/** Points in a series when the query does not say, and the most it may ask for. */
export const DEFAULT_USAGE_BUCKETS = 60;
export const MAX_USAGE_BUCKETS = 500;

/**
 * The most groups `groupBy: "process"` returns: the biggest by core time, and the
 * biggest by peak memory. A busy week has thousands. The rest are counted in
 * {@link UsageReport.omitted}. Other groupings are never cut.
 */
export const MAX_USAGE_PROCESSES = 200;

export interface UsageQuery {
  /** Epoch ms. */
  from: number;
  to: number;
  projectId?: string;
  chatIds?: string[];
  groupBy: UsageGroupBy;
  /** Points wanted in each series. The server rounds to a whole number of minutes, hours or days. */
  buckets?: number;
}

export interface UsageTotals {
  /** CPU time, in ms of one core. */
  coreMs: number;
  /** The part burned while the chat had no turn running. */
  parkedCoreMs: number;
  /** Time it had at least one process. */
  observedMs: number;
  /** `coreMs / observedMs`. */
  avgCores: number;
  /** The busiest minute, and when it started. For a process, its busiest reading. */
  peakCores: number;
  peakCoresAt: number | null;
  /** While it had a process. */
  avgMemBytes: number;
  peakMemBytes: number;
  peakMemAt: number | null;
  peakProcs: number;
}

/** One step of a series. `null` means not recorded, which is not zero: Dispatch was off, or a read failed. */
export interface UsagePoint {
  /** When the step starts, epoch ms. */
  t: number;
  /** Averages over the recorded part of the step. */
  cores: number | null;
  memBytes: number | null;
  /** The most at once. */
  procs: number | null;
}

export interface UsageGroup {
  /** The project, chat or process id, or the role. Empty for what no chat owns, which has no `projectId` or `chatId` either. */
  key: string;
  /** A chat's title, a project's name, or a process's image name. Absent once the chat or project is deleted. */
  label?: string;
  projectId?: string;
  chatId?: string;
  role?: ProcessRole;
  /** The MCP server, terminal or sub-app a process is part of, by name. */
  part?: string;
  processId?: string;
  startedAt?: number;
  /** When it was last seen, for a process that has exited. Absent while it runs. */
  endedAt?: number;
  totals: UsageTotals;
  /**
   * For a process, its last ten minutes are as read, and the rest of its life is in
   * up to 60 even steps, so a day-old one has nothing finer than about half an hour.
   */
  series: UsagePoint[];
}

export interface UsageReport {
  /** What the report covers: the query's window, with `from` rounded down to a whole minute or hour. */
  from: number;
  to: number;
  bucketMs: number;
  /** When history begins; `null` when there is none. */
  recordedSince: number | null;
  /** What the groups' memory counts. {@link machine} is always the OS's own "in use". */
  memory: MemoryKind;
  /** Most core time first. Includes one for what no chat owns. */
  groups: UsageGroup[];
  /** The whole machine, for comparison. */
  machine: UsagePoint[];
  /** Processes left out by {@link MAX_USAGE_PROCESSES}. Absent when none were. */
  omitted?: number;
}

/** What `POST /api/resources/processes/stop` did with each id it was given. */
export interface StopProcessesResult {
  stopped: string[];
  /** Everything else, each with a sentence saying why. */
  failed: { id: string; error: string }[];
}
