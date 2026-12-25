/**
 * Runs before every test file (`setupFiles` in vitest.config.ts): an app a test
 * builds gets providers that answer without starting anything, and a test that
 * reaches a real one anyway fails.
 */
import { afterAll, afterEach, vi } from "vitest";
import { installTripwire, takeReached } from "./real-providers.testkit.js";

// Loaded only by a test that builds an app, so no other test pays for it.
vi.mock("./harness/default-registry.js", async () => {
  const { QuietRegistry } = await import("./harness/registry.testkit.js");
  return { defaultRegistry: () => new QuietRegistry() };
});

installTripwire();

function failOnRealProvider(): void {
  const [first, ...more] = takeReached();
  if (!first) return;
  throw new Error(
    `This test reached a real provider: ${[first, ...more].map((e) => e.message).join("; ")}. ` +
      "Script it (harness/registry.testkit.ts), or call allowRealProviders() and say why.",
    { cause: first },
  );
}
afterEach(failOnRealProvider);
// What a closing app, or a probe nobody awaited, started after the last test.
afterAll(failOnRealProvider);
