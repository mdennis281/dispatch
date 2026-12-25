/**
 * `@dispatch/plugin-sdk/testing` — a fake `PluginContext` so a server plugin's
 * `activate` runs in a unit test with no Dispatch server.
 *
 * Every member the real context has is here, in memory: `kv` is a Map, the bus
 * is a listener list you `publish` into, routes are a table you `call`,
 * settings are a value you `set` to fire `onChange`, sends and asks are
 * recorded. The shape is the SDK's {@link PluginContext}, so a plugin written
 * against it needs no test-only seam — and a test that passes here has
 * exercised the same code the host will call.
 *
 * What it does NOT do: enforce the 30 s activate budget or persist anything.
 * Those are the host's job and its test suite's. Two plugins that depend on
 * each other run together under {@link createTestHost}. Verify against a real
 * instance before shipping (docs/plugins.md → "Testing").
 *
 * The code is in `testing/`. Each name a plugin may import is listed here by
 * hand, because those modules also export helpers to each other and a plugin
 * must not come to depend on one. A module there never imports this file: that
 * is a cycle.
 */
export type { TestContextOptions } from "./testing/options.js";
export type {
  TestRouteCall,
  TestRouteResult,
  TestLogLine,
  TestContext,
} from "./testing/context.js";
export { type TestSharedStore, createTestSharedStore, TEST_INSTANCE } from "./testing/instances.js";
export type { TestMcpProcess, TestMcpProcessEvent } from "./testing/terminals.js";
export { createTestContext } from "./testing/create-context.js";
export { type TestHostPlugin, type TestHost, createTestHost } from "./testing/host.js";
