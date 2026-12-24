/**
 * Dev entrypoint (`tsx watch src/dev.ts`, run by `pnpm dev`). Serves the SPA and
 * HMR via Vite middleware on the API port, so the whole app lives on one URL
 * (http://127.0.0.1:4319) — no separate client dev server.
 */
import { start } from "./start.js";
import { flushLogsSync, logger } from "./log.js";

start({ dev: true }).catch((err) => {
  // Through the logger, which `start()` configured as its first statement: the
  // reason lands in server.log as well as on stderr, where launch.py copies the
  // tail of boot-<port>.log into the failure report. Flushed by hand because
  // `process.exit` runs nothing async.
  logger("dispatch").error("failed to start", { err });
  flushLogsSync();
  process.exit(1);
});
