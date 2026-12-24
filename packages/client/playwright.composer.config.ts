import { defineConfig } from "@playwright/test";
import { localBaseline } from "./e2e/composer/paths.js";

/**
 * The composer characterisation run (e2e/composer/composer.spec.ts, which says what
 * it is for and how to use it). Not run in CI.
 *
 * A config of its own because everything the other specs need, it does not, and the
 * other way round: no backend, committed text snapshots, screenshots kept outside
 * git. One Vite and ONE Chromium are started in `globalSetup` and shared by every
 * worker. A scenario is mostly waiting for the composer's own timers, so six at a
 * time cost little more than one, where a browser each would cost six.
 */
export default defineConfig({
  testDir: "./e2e/composer",
  globalSetup: "./e2e/composer/setup.ts",
  fullyParallel: true,
  workers: 6,
  timeout: 120_000,
  snapshotPathTemplate: "{testDir}/recordings/{arg}{ext}",
  expect: {
    timeout: 15_000,
    toHaveScreenshot: { pathTemplate: `${localBaseline.replace(/\\/g, "/")}/shots/{arg}{ext}` },
  },
  reporter: [["list"]],
  // Split so the cost run is never timed against five other pages.
  projects: [
    { name: "behaviour", testMatch: "composer.spec.ts" },
    { name: "cost", testMatch: "typing-cost.spec.ts" },
  ],
});
