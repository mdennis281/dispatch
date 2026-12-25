/** That the worker boots and answers. How it behaves when busy, aborted or killed: metrics-reader.long.test.ts. */
import { describe, it, expect } from "vitest";
import { freshReaderPerTest, makeReader, metrics, reader } from "./metrics-reader.testkit.js";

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
