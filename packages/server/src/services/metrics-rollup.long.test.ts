import { describe, it, expect } from "vitest";
import { ROLLUP_VERSION, floorHour, readRollupState, rollupFrontier } from "./metrics-rollup.js";
import {
  DAY,
  NOW,
  build,
  db,
  freshLedgerPerTest,
  metrics,
  rawSnapshot,
  rng,
  seed,
  snapshot,
} from "./metrics-rollup.testkit.js";

/** Seeds for the equivalence sweep. Each is a different ledger; a failure
 * names its seed, so it reproduces exactly. Seed 42 is in the short file. */
const SEEDS = process.env.ROLLUP_SEEDS
  ? Array.from({ length: Number(process.env.ROLLUP_SEEDS) }, (_, i) => i + 1)
  : [1001, 2024];

freshLedgerPerTest();

describe("rollups — every read is exactly what the raw rows give", () => {
  it.each(SEEDS)("matches raw for every window, filter, group-by and fold (seed %i)", (n) => {
    seed(rng(n));
    const raw = rawSnapshot();
    expect(rollupFrontier(db)).toBe(0);
    build();
    // Built up to the last hour that has ended (plus grace), so the mixed path
    // is genuinely in play for every multi-hour window above.
    expect(rollupFrontier(db)).toBe(floorHour(NOW - 60_000));
    expect(snapshot()).toEqual(raw);
  });

  it("is thrown away by prune and rebuilt from what is left", () => {
    seed(rng(99));
    build();
    metrics.prune(NOW - 2 * DAY);
    expect(rollupFrontier(db)).toBe(0);
    build();
    expect(readRollupState(db).version).toBe(ROLLUP_VERSION);
    expect(rollupFrontier(db)).toBeGreaterThan(0);
    expect(snapshot()).toEqual(rawSnapshot());
  });

  it("discards a rollup built under another version before rebuilding", () => {
    seed(rng(3));
    build();
    db.prepare("UPDATE metric_rollup_state SET version = ? WHERE id = 1").run(ROLLUP_VERSION + 1);
    expect(rollupFrontier(db)).toBe(0);
    build();
    expect(readRollupState(db).version).toBe(ROLLUP_VERSION);
    expect(snapshot()).toEqual(rawSnapshot());
  });

  it("records only where a sealed hour changed, and nothing for unsealed ones", () => {
    seed(rng(5));
    build();
    const dirty = () => (db.prepare("SELECT COUNT(*) AS n FROM metric_rollup_dirty").get() as { n: number }).n;
    expect(dirty()).toBe(0);
    // Live recording lands past the frontier: no trigger work at all.
    metrics.record({ ts: NOW, category: "tool", identifier: "Bash", chatId: "c1", toolUseId: "now" });
    metrics.flush();
    expect(dirty()).toBe(0);
    metrics.record({ ts: NOW - DAY, category: "tool", identifier: "Bash", chatId: "c1", toolUseId: "old" });
    metrics.flush();
    expect(dirty()).toBe(1);
  });
});
