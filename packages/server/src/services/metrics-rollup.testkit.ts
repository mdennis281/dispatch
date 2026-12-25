/** The seeded ledger the short and the long rollup tests share. */
import { beforeEach, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { METRIC_STATES, type MetricState } from "@dispatch/shared";
import { removeTemp } from "../temp.testkit.js";
import { StateDb } from "../store/db.js";
import { MetricsService, type MetricInput, type MetricSpanInput } from "./metrics.js";
import { HOUR_MS, RollupBuilder, floorHour, readRollupState } from "./metrics-rollup.js";

export const NOW = Date.UTC(2026, 7, 18, 12, 20, 0) + 37; // deliberately off the hour
export const MIN = 60_000;
export const DAY = 86_400_000;

let dir: string;
export let db: StateDb;
export let metrics: MetricsService;
export let builder: RollupBuilder;

/** Call once at the top of a test file: a fresh, empty ledger for every test. */
export function freshLedgerPerTest(): void {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cm-rollup-"));
    db = new StateDb(dir);
    metrics = new MetricsService({ db, now: () => NOW, flushMs: 0 });
    builder = new RollupBuilder(db, () => NOW);
  });
  afterEach(async () => {
    metrics.dispose();
    db.close();
    await removeTemp(dir);
  });
}

/** Deterministic PRNG, so a failure reproduces. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A ledger shaped like the real one where it matters: several actors per
 * chat, overlapping spans of different keys inside one actor (parallel tool
 * calls), zero-length spans, spans crossing hour and day boundaries, a few
 * longer than SPAN_LONG_MS, some still open, NULLs in the dimension columns.
 */
export function seed(r: () => number): void {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const chats = ["c1", "c2", "c3"];
  const runs = [undefined, undefined, "r1", "r2"];
  const tools = ["Bash", "Read", "Edit", "mcp__x__y"];
  const durations = [0, 0, 1_000, 30_000, 4 * MIN, 25 * MIN, 70 * MIN, 3 * HOUR_MS, 7 * HOUR_MS];
  const spans: MetricSpanInput[] = [];
  for (let i = 0; i < 900; i++) {
    const chatId = pick(chats);
    const startTs = NOW - Math.floor(r() * 4 * DAY);
    const open = r() < 0.03;
    const dur = pick(durations);
    spans.push({
      state: pick(METRIC_STATES) as MetricState,
      identifier: pick(tools),
      chatId,
      runId: pick(runs),
      projectId: chatId === "c3" ? undefined : `p-${chatId}`,
      agent: r() < 0.3 ? undefined : pick(["a1", "a2"]),
      model: pick(["m1", "m2"]),
      startTs,
      endTs: open ? undefined : Math.min(startTs + dur, NOW),
      spanKey: `s${i}`,
    });
  }
  metrics.recordSpans(spans);
  const events: MetricInput[] = [];
  for (let i = 0; i < 1500; i++) {
    events.push({
      ts: NOW - Math.floor(r() * 4 * DAY),
      category: pick(["tool", "skill", "memory"] as const),
      identifier: pick(tools),
      chatId: r() < 0.1 ? undefined : pick(chats),
      projectId: r() < 0.2 ? undefined : pick(["p-c1", "p-c2"]),
      agent: r() < 0.3 ? undefined : pick(["a1", "a2"]),
      toolUseId: `e${i}`,
    });
  }
  metrics.recordMany(events);
  metrics.flush();
}

/** Every read the Metrics screen makes, over windows that exercise the raw
 * path, the mixed path, and both kinds of edge. */
export function snapshot(): unknown {
  const windows = [
    { from: NOW - 4 * DAY - 30 * MIN, to: NOW + 1 },
    { from: floorHour(NOW - 2 * DAY), to: NOW - 3 * HOUR_MS + 17 * MIN },
    { from: floorHour(NOW - 3 * DAY) + 1, to: floorHour(NOW - HOUR_MS) },
    { from: NOW - 20 * MIN, to: NOW + 1 },
  ];
  const out: unknown[] = [];
  for (const w of windows) {
    out.push(metrics.series({ ...w, bucket: "hour" }));
    out.push(metrics.series({ ...w, groupBy: "identifier", limit: 2, bucket: "day" }));
    out.push(metrics.series({ ...w, groupBy: "chatId", filter: { agent: ["a1", ""] } }));
    out.push(metrics.totals({ ...w, groupBy: "chatId", limit: 2 }));
    out.push(metrics.totals({ ...w, groupBy: "agent", filter: { category: ["tool"] } }));
    out.push(metrics.facets(w));
    out.push(metrics.facets({ ...w, filter: { identifier: ["Bash"], projectId: [""] } }));
    out.push(metrics.spanSeries({ ...w, groupBy: "state", bucket: "hour" }));
    out.push(metrics.spanSeries({ ...w, groupBy: "class", bucket: "day", limit: 2 }));
    out.push(metrics.spanSeries({ ...w, groupBy: "identifier", filter: { runId: [""] } }));
    for (const groupBy of ["state", "identifier", "chatId", "runId", "projectId"] as const) {
      out.push(metrics.spanTotals({ ...w, groupBy, limit: 2 }));
      out.push(metrics.spanTotals({ ...w, groupBy, limit: 8 }));
    }
    out.push(metrics.spanTotals({ ...w, groupBy: "identifier", filter: { state: ["tool", "shell"] } }));
    out.push(metrics.spanTotals({ ...w, groupBy: "class", filter: { agent: [""] } }));
    out.push(metrics.spanSummary(w));
    out.push(metrics.spanSummary({ ...w, filter: { chatId: ["c1"], runId: ["r1", ""] } }));
    out.push(metrics.spanFacets(w));
    out.push(metrics.spanFacets({ ...w, filter: { state: ["generating"] } }));
  }
  return out;
}

/** The same reads with the rollup switched off, for comparison. A version
 * mismatch is exactly what makes every read ignore it. */
export function rawSnapshot(): unknown {
  const v = readRollupState(db).version;
  db.prepare("UPDATE metric_rollup_state SET version = -1 WHERE id = 1").run();
  try {
    return snapshot();
  } finally {
    db.prepare("UPDATE metric_rollup_state SET version = ? WHERE id = 1").run(v);
  }
}

export function build(): void {
  for (let i = 0; i < 10_000 && builder.step(); i++);
}
