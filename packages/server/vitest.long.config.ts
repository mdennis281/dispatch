import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

/**
 * The long-running tests: `*.long.test.ts`, run by `nightly.yml` and by the
 * gate in `promote.yml`. One file while working on it:
 *
 *   pnpm --filter @dispatch/server test:long metrics-rollup
 *
 * WHAT BELONGS HERE. Cases that are slow because they are EXHAUSTIVE (more
 * seeds, every combination) or have to wait on real time. Leave the everyday
 * behaviour in a short `*.test.ts` beside them, sharing a `*.testkit.ts`: PRs
 * merge themselves on green, so a break only a long test can see reaches `main`
 * and the unstable channel first. Access control, sessions, and anything that
 * deletes a user's files stay short however slow they are.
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
