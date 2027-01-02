/** The reader the short and the long worker-thread tests share. */
import { beforeEach, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../temp.testkit.js";
import { StateDb } from "../store/db.js";
import { MetricsService } from "./metrics.js";
import { TokenLedger } from "./metrics-tokens.js";
import { LimitLedger } from "./limit-ledger.js";
import { PrFlowLedger } from "./pr-flow-ledger.js";
import { MetricsReader } from "./metrics-reader.js";

let dir: string;
export let db: StateDb;
export let metrics: MetricsService;
export let limits: LimitLedger;
export let reader: MetricsReader;

export function makeReader(useWorker = true): MetricsReader {
  return new MetricsReader({
    db,
    metrics,
    tokens: new TokenLedger(db),
    limits,
    prFlow: new PrFlowLedger(db),
    useWorker,
    testHooks: true,
  });
}

/** Call once at the top of a test file: a fresh database and reader for every test. */
export function freshReaderPerTest(): void {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cm-reader-"));
    db = new StateDb(dir);
    metrics = new MetricsService({ db, flushMs: 0 });
    limits = new LimitLedger(db);
    reader = makeReader();
  });
  afterEach(async () => {
    await reader.dispose();
    metrics.dispose();
    db.close();
    await removeTemp(dir);
  });
}
