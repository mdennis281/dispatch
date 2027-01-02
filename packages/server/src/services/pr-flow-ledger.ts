/**
 * The PR flow table: one row per merged PR, holding WHEN each milestone
 * happened. The stages are derived on read, so changing how a stage is defined
 * re-reads history rather than leaving old rows on the old definition.
 *
 * Its own table rather than fields on the `pr` row because the two live
 * differently: the catalog row is rewritten by every poll and may be swept,
 * while a landed PR's timings never change and are the history itself.
 */
import {
  PR_STAGES,
  PrFlowQuerySchema,
  resolveBucket,
  stageDurations,
  type PrFlowQueryInput,
  type PrFlowReport,
  type PrFlowRow,
  type PrFlowStat,
  type PrFlowSummary,
  type PrMilestones,
  type PrStage,
} from "@dispatch/shared";
import type { StateDb } from "../store/db.js";
import { fillBuckets } from "./metrics.js";
import { bucketStart } from "./metrics-spans.js";

/**
 * Bump when the milestones themselves are found differently: rows written by an
 * older version count as unmeasured, so the collector does them again.
 */
export const PR_FLOW_VERSION = 1;

/** How many PRs the "slowest" list holds. */
const SLOWEST = 12;

export interface PrFlowRecord extends Omit<PrMilestones, "mergedAt" | "openedAt"> {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  projectId: string | null;
  chatId: string | null;
  /** Null when GitHub has no such merged PR: remembered, so it is not asked for again. */
  openedAt: number | null;
  mergedAt: number | null;
}

type Measured = PrFlowRow & { openedAt: number; startedAt: number | null };

const UNMEASURED =
  "NOT EXISTS (SELECT 1 FROM pr_flow f WHERE f.key = pr.key AND f.version = ?)" +
  " AND json_extract(pr.body, '$.state') = 'merged'";

export class PrFlowLedger {
  constructor(
    private readonly db: StateDb,
    private readonly now: () => number = Date.now,
  ) {}

  write(records: readonly PrFlowRecord[]): void {
    if (!records.length) return;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO pr_flow
         (key, version, repo, number, title, url, project_id, chat_id,
          started_at, edited_at, committed_at, opened_at, reviewed_at, ready_at, merged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.tx(() => {
      for (const r of records) {
        stmt.run(
          r.key, PR_FLOW_VERSION, r.repo, r.number, r.title, r.url, r.projectId, r.chatId,
          r.startedAt, r.editedAt, r.committedAt, r.openedAt, r.reviewedAt, r.readyAt, r.mergedAt,
        );
      }
    });
  }

  /** Whether this PR is already measured by this version. */
  has(key: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM pr_flow WHERE key = ? AND version = ?")
      .get(key, PR_FLOW_VERSION);
  }

  /**
   * Merged PRs nobody has measured, newest first so the recent weeks fill in
   * before old history does. Reads every catalog row's JSON, so it is for the
   * start of a run, not for every merge.
   */
  unmeasured(): string[] {
    const rows = this.db
      .prepare(`SELECT key FROM pr WHERE ${UNMEASURED} ORDER BY seq DESC`)
      .all(PR_FLOW_VERSION) as { key: string }[];
    return rows.map((r) => r.key);
  }

  private rows(from: number, to: number): Measured[] {
    const raw = this.db
      .prepare("SELECT * FROM pr_flow WHERE merged_at >= ? AND merged_at < ? AND opened_at IS NOT NULL")
      .all(from, to) as Record<string, string | number | null>[];
    const instant = (v: string | number | null | undefined) => (v == null ? null : Number(v));
    return raw.map((r) => {
      const startedAt = instant(r.started_at);
      const mergedAt = Number(r.merged_at);
      const openedAt = Number(r.opened_at);
      return {
        key: String(r.key),
        repo: String(r.repo),
        number: Number(r.number),
        title: String(r.title),
        url: String(r.url),
        projectId: r.project_id === null ? null : String(r.project_id),
        chatId: r.chat_id === null ? null : String(r.chat_id),
        startedAt,
        openedAt,
        mergedAt,
        totalMs: startedAt === null ? null : mergedAt - startedAt,
        stages: stageDurations({
          startedAt,
          editedAt: instant(r.edited_at),
          committedAt: instant(r.committed_at),
          openedAt,
          reviewedAt: instant(r.reviewed_at),
          readyAt: instant(r.ready_at),
          mergedAt,
        }),
      };
    });
  }

  report(input: PrFlowQueryInput): PrFlowReport {
    const q = PrFlowQuerySchema.parse(input);
    const ledger = this.db
      .prepare("SELECT COUNT(*) AS n, MIN(merged_at) AS lo FROM pr_flow WHERE merged_at IS NOT NULL")
      .get() as { n: number; lo: number | null };
    const pending = this.db
      .prepare(`SELECT COUNT(*) AS n FROM pr WHERE ${UNMEASURED}`)
      .get(PR_FLOW_VERSION) as { n: number };

    const to = q.to ?? this.now() + 1;
    const from = Math.min(q.from ?? ledger.lo ?? to, to);
    const bucket = resolveBucket(q.bucket, from, to);
    const wanted = q.projectIds?.length ? new Set(q.projectIds) : null;
    const mine = (r: Measured) => !wanted || wanted.has(r.projectId ?? "");

    const inWindow = this.rows(from, to);
    const current = inWindow.filter(mine);
    const previous = this.rows(from - (to - from), from).filter(mine);

    const projects = new Map<string, number>();
    for (const r of inWindow) projects.set(r.projectId ?? "", (projects.get(r.projectId ?? "") ?? 0) + 1);

    const byBucket = new Map<number, Measured[]>();
    for (const r of current) {
      const b = bucketStart(r.mergedAt, bucket);
      const group = byBucket.get(b);
      if (group) group.push(r);
      else byBucket.set(b, [r]);
    }
    // Filled over the WINDOW, not from the first merge to the last: a fortnight in
    // which nothing landed has to show as empty weeks, and ending the axis at the
    // last merge hid exactly that.
    const covered = Math.min(Math.max(from, ledger.lo ?? from), to);
    const buckets = current.length
      ? fillBuckets(bucketStart(covered, bucket), bucketStart(to - 1, bucket), bucket)
      : [];
    const perBucket = (pick: (r: Measured) => number | null) =>
      buckets.map((b) => summarise((byBucket.get(b) ?? []).map(pick))[q.stat satisfies PrFlowStat]);

    const total = (r: Measured) => r.totalMs;
    const toOpen = (r: Measured) => (r.startedAt === null ? null : Math.max(0, r.openedAt - r.startedAt));
    const stages = {} as PrFlowReport["summary"]["stages"];
    for (const stage of PR_STAGES) {
      stages[stage] = {
        current: summarise(current.map((r) => r.stages[stage])),
        previous: summarise(previous.map((r) => r.stages[stage])),
      };
    }

    return {
      bucket,
      from: covered,
      to,
      buckets,
      stages: PR_STAGES.map((stage: PrStage) => ({ stage, values: perBucket((r) => r.stages[stage]) })),
      totals: perBucket(total),
      merged: buckets.map((b) => byBucket.get(b)?.length ?? 0),
      summary: {
        total: summarise(current.map(total)),
        previousTotal: summarise(previous.map(total)),
        toOpen: summarise(current.map(toOpen)),
        previousToOpen: summarise(previous.map(toOpen)),
        stages,
        merged: current.length,
        previousMerged: previous.length,
      },
      slowest: current
        .filter((r) => r.totalMs !== null)
        .sort((a, b) => b.totalMs! - a.totalMs!)
        .slice(0, SLOWEST)
        .map(({ openedAt: _o, startedAt: _s, ...row }) => row),
      projects: [...projects]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
      measured: Number(ledger.n),
      pending: Number(pending.n),
      // Only the collector knows; the route moves its share out of `pending`.
      unanswered: 0,
      oldest: ledger.lo,
    };
  }
}

/** Average, median and 90th percentile (nearest rank) of the known values. */
export function summarise(values: readonly (number | null)[]): PrFlowSummary {
  const v = values.filter((x): x is number => x !== null).sort((a, b) => a - b);
  const n = v.length;
  if (!n) return { n, average: null, median: null, p90: null };
  const mid = n >> 1;
  return {
    n,
    average: v.reduce((a, b) => a + b, 0) / n,
    median: n % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2,
    p90: v[Math.ceil(n * 0.9) - 1]!,
  };
}
