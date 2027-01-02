/** That the worker boots and answers. How it behaves when busy, aborted or killed: metrics-reader.long.test.ts. */
import { describe, it, expect } from "vitest";
import { db, freshReaderPerTest, makeReader, metrics, reader } from "./metrics-reader.testkit.js";
import { ResourceLedger } from "./resource-history/ledger.js";
import { Minutes } from "./resource-history/minutes.js";

freshReaderPerTest();

describe("MetricsReader — the metrics worker thread", () => {
  it("answers on a worker thread, and sees rows still in the main thread's buffer", async () => {
    reader.start();
    expect(reader.onWorker).toBe(true);
    // Buffered, NOT flushed: the worker's own connection can only see it
    // because the reader flushes before it sends the request.
    metrics.record({ ts: Date.now() - 1_000, category: "tool", identifier: "Bash", chatId: "c1", toolUseId: "t1" });
    const totals = await reader.call("totals", { groupBy: "identifier" });
    expect(totals.total).toBe(1);
    expect(totals.totals[0]?.key).toBe("Bash");
    // Same answer the in-process read gives, across the structured clone.
    expect(await reader.call("totals", { groupBy: "identifier" })).toEqual(
      metrics.totals({ groupBy: "identifier" }),
    );
  });

  it("runs the same table in-process when told not to use a worker", async () => {
    const inProcess = makeReader(false);
    inProcess.start();
    expect(inProcess.onWorker).toBe(false);
    metrics.record({ ts: Date.now() - 1_000, category: "tool", identifier: "Read", chatId: "c1", toolUseId: "t2" });
    expect((await inProcess.call("totals", { groupBy: "identifier" })).total).toBe(1);
    await inProcess.dispose();
  });
});

it("answers resource history from the worker, saved and still in memory alike", async () => {
  const from = Date.UTC(2027, 0, 1, 12);
  const minute = (coreMs: number): Minutes => {
    const minutes = new Minutes();
    minutes.add(0, { from: 0, to: 60_000, coreMs, parkedMs: 0, memBytes: 1024, procs: 1 });
    return minutes;
  };
  const machine = { projectId: "", chatId: "", role: "machine" as const };
  const chat = { projectId: "p", chatId: "c", role: "runtime" as const };
  new ResourceLedger(db).finish(from, new Map([
    ["machine", { key: machine, minutes: minute(90_000) }],
    ["chat", { key: chat, minutes: minute(30_000) }],
  ]));
  const next = from + 3_600_000;
  const report = await reader.call("resourceHistory", {
    query: { from, to: next + 60_000, groupBy: "chat", buckets: 61 },
    now: next + 60_000,
    memory: "private",
    held: [],
    open: [{ hour: next, keys: [{ key: machine, minutes: minute(60_000).encode() }, { key: chat, minutes: minute(6_000).encode() }] }],
  });
  const cores = (points: { cores: number | null }[]) => points.map((p) => p.cores).filter((c) => c !== null);
  expect(cores(report.machine)).toEqual([1.5, 1]);
  expect(report.groups).toHaveLength(1);
  expect(report.groups[0]).toMatchObject({ chatId: "c", projectId: "p", totals: { coreMs: 36_000 } });
  expect(cores(report.groups[0]!.series)).toEqual([0.5, 0.1]);
});
