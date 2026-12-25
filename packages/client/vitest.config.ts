import { defineConfig } from "vitest/config";

/**
 * Minimal node-environment runner for the client's PURE logic — the Zustand
 * message store and the todo-fold. These suites render no JSX, so we deliberately
 * skip `vite.config.ts` (react/tailwind plugins) and stay in the fast, dep-light
 * node environment. Type-only `@dispatch/shared` imports are erased at transform, so no
 * DOM or workspace-build is required to run them.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
    // On a person's machine, leave most of the cores alone. Vitest's default is
    // one worker per core, and with several agents testing at once that held a
    // 16-core box at 100%. CI has nobody else to be polite to.
    maxWorkers: process.env.CI ? undefined : "25%",
  },
});
