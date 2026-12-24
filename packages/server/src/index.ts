/**
 * Production entrypoint (`node dist/index.js`). Serves the prebuilt SPA from
 * ../client/dist. For the single-port dev server with HMR, see dev.ts.
 */
import { start } from "./start.js";
import { flushLogsSync, logger } from "./log.js";

start().catch((err) => {
  // Through the logger, which `start()` configured as its first statement: the
  // reason lands in server.log as well as on stderr, where launch.py copies the
  // tail of boot-<port>.log into the failure report. Flushed by hand because
  // `process.exit` runs nothing async.
  logger("dispatch").error("failed to start", { err });
  flushLogsSync();
  process.exit(1);
});
