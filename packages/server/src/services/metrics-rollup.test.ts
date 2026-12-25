/** The rollup's everyday behaviour. More seeds and rebuilds: metrics-rollup.long.test.ts. */
import { describe, it, expect } from "vitest";
import { HOUR_MS, floorHour, rollSpans, rollupFrontier, type RawSpan } from "./metrics-rollup.js";
import {
  DAY,
  MIN,
  NOW,
  build,
  builder,
  db,
  freshLedgerPerTest,
  metrics,
  rawSnapshot,
  rng,
  seed,
  snapshot,
} from "./metrics-rollup.testkit.js";

freshLedgerPerTest();

describe("rollSpans", () => {
  const base = (over: Partial<RawSpan>): RawSpan => ({
    chat_id: "c",
    run_id: null,
    state: "tool",
    identifier: "Bash",
    detail: null,
    project_id: null,
    agent: null,
    subagent: null,
    model: null,
    harness: null,
    source: "live",
    start_ts: 0,
    end_ts: 0,
    ...over,
  });

  it("slices a span at hour boundaries and counts it once, in the hour it starts", () => {
    const h = 10 * HOUR_MS;
    const { rows } = rollSpans([base({ start_ts: h + 30 * MIN, end_ts: h + 2 * HOUR_MS + 15 * MIN })], 0, 100 * HOUR_MS);
    expect(rows.map((r) => [r.hour - h, r.ms, r.n, r.last - h])).toEqual([
      [0, 30 * MIN, 1, HOUR_MS],
      [HOUR_MS, HOUR_MS, 0, 2 * HOUR_MS],
      [2 * HOUR_MS, 15 * MIN, 0, 2 * HOUR_MS + 15 * MIN],
    ]);
  });

  it("stores overlapping rows as segments whose sums give every selection's union", () => {
    // Bash [0, 40m) and Read [20m, 60m): union 60m, Bash alone 40m, Read 40m.
    const { rows, segs } = rollSpans(
      [
        base({ identifier: "Bash", start_ts: 0, end_ts: 40 * MIN }),
        base({ identifier: "Read", start_ts: 20 * MIN, end_ts: 60 * MIN }),
      ],
      0,
      HOUR_MS,
    );
    const busy = (pick: (id: string) => boolean) =>
      segs
        .filter((s) => s.members.some((m) => pick(rows[m]!.identifier)))
        .reduce((a, s) => a + s.dur, 0);
    expect(busy(() => true)).toBe(60 * MIN);
    expect(busy((id) => id === "Bash")).toBe(40 * MIN);
    expect(busy((id) => id === "Read")).toBe(40 * MIN);
  });

  it("keeps a zero-length span countable without giving it any busy time", () => {
    const { rows, segs } = rollSpans([base({ start_ts: 5 * HOUR_MS, end_ts: 5 * HOUR_MS })], 0, 10 * HOUR_MS);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ hour: 5 * HOUR_MS, ms: 0, n: 1 });
    expect(segs).toHaveLength(0);
  });
});

describe("rollups — every read is exactly what the raw rows give", () => {
  it("matches raw for every window, filter, group-by and fold", () => {
    seed(rng(42));
    const raw = rawSnapshot();
    expect(rollupFrontier(db)).toBe(0);
    build();
    // Built up to the last hour that has ended (plus grace), so the mixed path
    // is genuinely in play for every multi-hour window above.
    expect(rollupFrontier(db)).toBe(floorHour(NOW - 60_000));
    expect(snapshot()).toEqual(raw);
  });

  it("stays exact through late writes into sealed hours, and recovers the rollup", () => {
    seed(rng(7));
    build();
    // A span closing late (its hours were sealed while it was open), a span
    // imported into the past, an event backfilled into a sealed hour.
    const open = db.prepare("SELECT span_key AS k FROM metric_span WHERE end_ts IS NULL LIMIT 1").get() as
      | { k: string }
      | undefined;
    expect(open).toBeDefined();
    metrics.closeSpan(open!.k, NOW - 5 * MIN);
    metrics.recordSpans([
      { state: "tool", identifier: "Bash", chatId: "c2", startTs: NOW - 2 * DAY, endTs: NOW - 2 * DAY + 95 * MIN, spanKey: "late" },
    ]);
    metrics.record({ ts: NOW - 3 * DAY, category: "tool", identifier: "Edit", chatId: "c1", toolUseId: "late-e" });
    metrics.flush();

    // Dirty below the frontier: reads refuse the rollup outright…
    expect(rollupFrontier(db)).toBe(0);
    expect(snapshot()).toEqual(rawSnapshot());
    // …until the worker's step recomputes those hours.
    while (builder.processDirty());
    expect(rollupFrontier(db)).toBeGreaterThan(0);
    expect(snapshot()).toEqual(rawSnapshot());
  });
});
