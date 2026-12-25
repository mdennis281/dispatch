import { defineConfig } from "vitest/config";

// Sources only: the build emits into `server/`, and a stale compiled copy must
// never run as a second, outdated suite.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["server/**", "node_modules/**"],
    // removeTemp waits up to 20 seconds for Windows to let go of a folder, then names it. The
    // default of 10 would end the hook first, with no word of which folder it was.
    hookTimeout: 30_000,
  },
});
