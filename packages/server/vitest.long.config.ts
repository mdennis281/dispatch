import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

/**
 * The long-running tests: `*.long.test.ts`, run by `nightly.yml` and by the
 * gate in `promote.yml`. One file while working on it:
 *
 *   pnpm --filter @dispatch/server test:long cold-start
 *
 * WHAT BELONGS HERE. A file that is slow because it is EXHAUSTIVE (every
 * combination, random seeds, real worker threads), whose everyday behaviour a
 * short test also covers. PRs merge themselves on green, so a break only a long
 * test can see reaches `main` and the unstable channel before anyone hears of
 * it. Access control, and anything that deletes a user's files, stays short
 * however slow it is.
 */
export default defineConfig({
  test: {
    // Spread, not `mergeConfig`: that joins arrays, which would keep the
    // `exclude` that hides these very files and find no tests.
    ...base.test,
    include: ["src/**/*.long.test.ts"],
    exclude: ["dist/**", "node_modules/**", "spikes/**"],
  },
});
