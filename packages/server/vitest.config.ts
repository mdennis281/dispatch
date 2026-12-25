import { defineConfig } from "vitest/config";

/**
 * A shell that Dispatch itself opened carries the running instance's environment,
 * `DISPATCH_CONFIG_DIR` included. Most route tests build their config with
 * `loadConfig()` and replace only `dataDir`, so under an agent they handed the
 * REAL config directory to the secret store, the plugin host and the SSH keys.
 * Dropped here, before any worker starts, because a test that forgets to pin it
 * looks exactly like one that did.
 */
for (const name of Object.keys(process.env)) {
  if (/^(DISPATCH|CM)_/.test(name)) delete process.env[name];
}

/**
 * Scope test discovery to the TypeScript SOURCES only.
 *
 * The build compiles `src/**` (including `*.test.ts`) into `dist/`, so Vitest's
 * default glob would ALSO pick up the compiled `dist/**\/*.test.js` — double-
 * running every suite against a STALE build artifact. That made `vitest run`
 * non-deterministic: a fix in `src/` passed while its stale `dist/` twin still
 * flaked (e.g. an unhandled rejection from the pre-fix `bus.js`). Restricting
 * discovery to `src/` makes the run reproducible regardless of dist's state.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // `*.long.test.ts` runs nightly and before a promotion, not on every PR.
    // See vitest.long.config.ts for what belongs there.
    exclude: ["dist/**", "node_modules/**", "spikes/**", "src/**/*.long.test.ts"],
    // On a person's machine, leave most of the cores alone. Vitest's default is
    // one worker per core, and with several agents testing at once that held a
    // 16-core box at 100%. CI has nobody else to be polite to.
    maxWorkers: process.env.CI ? undefined : "25%",
    // No test starts a real `claude` or `codex` unless it says so.
    setupFiles: ["src/real-providers.setup.ts"],
    /**
     * A large slice of this suite drives REAL git repos in temp dirs (worktrees,
     * checkpoints, memory commits, trunk sync). Each of those cases is several
     * `git` subprocesses, and the files run in parallel — so on Windows a case
     * that takes ~600ms alone can take many seconds under full-suite load, and
     * the 5s default fails tests that are merely slow rather than broken. Every
     * one of these suites passes in isolation; the timeout was the only thing
     * they were failing.
     *
     * RAISED 30s -> 60s when CI was added, on a measurement rather than a hunch.
     * The slowest single case on the author's box is
     * `app.test.ts > buildApp > registers plugins and serves a green
     * GET /api/health` at 8.5s (the next, "reports 503 + degraded when the SPA
     * shell is missing", is 8.0s) — so 30s was ~3.5x headroom, not the ~7x the
     * old "(~4s)" note here implied. That is thin on a shared `windows-latest`
     * runner, which is slower than this box and contended besides. A flaky gate
     * is worse than no gate: it teaches everyone to ignore the badge. 60s still
     * catches a genuine hang well inside the job's 30-minute cap.
     *
     * If you raise this again, measure first and update the number above —
     * `npx vitest run src/app.test.ts --reporter=verbose` prints per-test ms.
     */
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
