/** `ctx.oauth`: tokens by provider name. */
import type { PluginContext } from "../../index.js";

export function fakeOauth() {
  const oauthTokens = new Map<string, string>();

  const api: NonNullable<PluginContext["oauth"]> = {
    connectUrl: async (name) => `https://example.invalid/oauth/authorize?client=${encodeURIComponent(name)}`,
    token: async (name) => oauthTokens.get(name),
    disconnect: async (name) => {
      oauthTokens.delete(name);
    },
  };

  return { api, tokens: oauthTokens };
}
