import { defineConfig, type PlaywrightTestConfig } from "@playwright/test";
import { join } from "node:path";
import { clientRoot, localBaseline } from "./paths.js";

/**
 * The Playwright config of one recording suite (e2e/<suite>/<suite>.spec.ts says what it
 * is for and how to use it). Run nightly on Linux (.github/workflows/nightly.yml), which
 * compares the committed text only; not on PRs.
 *
 * Apart from playwright.config.ts because everything the other specs need, these do not,
 * and the other way round: no backend, committed text snapshots, screenshots kept outside
 * git. One Vite and ONE Chromium are started in `globalSetup` and shared by every worker:
 * a browser each would cost as many browsers as there are workers.
 */
export const recordingConfig = (
  suite: "composer" | "sidebar",
  more: Pick<PlaywrightTestConfig, "workers" | "projects">,
): PlaywrightTestConfig =>
  defineConfig({
    testDir: join(clientRoot, "e2e", suite),
    globalSetup: join(clientRoot, "e2e/recording/setup.ts"),
    fullyParallel: true,
    timeout: 120_000,
    snapshotPathTemplate: "{testDir}/recordings/{arg}{ext}",
    expect: {
      timeout: 15_000,
      toHaveScreenshot: { pathTemplate: `${localBaseline(suite).replace(/\\/g, "/")}/shots/{arg}{ext}` },
    },
    reporter: [["list"]],
    ...more,
  });
