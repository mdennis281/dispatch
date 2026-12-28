/** A watchdog that looked once and then got no more turns, like the main thread it was watching. */
import { performance } from "node:perf_hooks";
import { workerData } from "node:worker_threads";

new Float64Array(workerData.beats)[1] = performance.timeOrigin + performance.now();
setInterval(() => {}, 60_000);
