import { recordingConfig } from "./e2e/recording/config.js";

export default recordingConfig("composer", {
  // A scenario is mostly waiting for the composer's own timers, so six at a time cost
  // little more than one.
  workers: 6,
  // Split so the cost run is never timed against five other pages.
  projects: [
    { name: "behaviour", testMatch: "composer.spec.ts" },
    { name: "cost", testMatch: "typing-cost.spec.ts" },
  ],
});
