/** `ctx.providers`: a record of what the plugin registered. */
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";

export function fakeProviders() {
  const providers: TestContext["providers"] = [];

  const api: NonNullable<PluginContext["providers"]> = {
    // The host's two refusals, so a plugin's test sees them before a real
    // host does: a mismatched id, and an id already taken.
    register: (harness, descriptor) => {
      if (harness.kind !== descriptor.id) {
        throw new Error(`harness kind "${harness.kind}" does not match descriptor id "${descriptor.id}"`);
      }
      if (descriptor.id === "claude" || providers.some((p) => p.descriptor.id === descriptor.id)) {
        throw new Error(`provider "${descriptor.id}" is already registered`);
      }
      providers.push({ harness, descriptor });
    },
  };

  return { api, providers };
}
