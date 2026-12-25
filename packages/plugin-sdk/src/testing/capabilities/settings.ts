/** `ctx.settings`: what is stored, and who is told when it changes. */
import { applySettingsPatch, checkPluginSettings, compilePluginSettingsSchema, sameSettingsValue } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";
import type { TestContextOptions } from "../options.js";

export function fakeSettings(opts: TestContextOptions, id: string) {
  let settings: Record<string, unknown> = { ...(opts.settings ?? {}) };
  const settingsListeners = new Set<(next: unknown) => void>();
  const settingsCheck = opts.settingsSchema === undefined ? undefined : compilePluginSettingsSchema(opts.settingsSchema);

  const api: PluginContext["settings"] = {
    get: <T = Record<string, unknown>>() => settings as T,
    onChange: (fn) => {
      settingsListeners.add(fn);
      return () => settingsListeners.delete(fn);
    },
    // The host's rule: a top-level merge patch, the schema judged only on
    // the keys it changes, listeners told only when something changed.
    set: async (patch) => {
      const next = applySettingsPatch(settings, patch);
      const { refused } = checkPluginSettings(settingsCheck, settings, next);
      if (refused.length) throw new Error(`settings for "${id}" do not match its schema — ${refused.join("; ")}`);
      if (!sameSettingsValue(settings, next)) {
        settings = next;
        for (const fn of [...settingsListeners]) fn(settings);
      }
      return settings;
    },
  };

  const test: TestContext["settings"] = {
    set: (next) => {
      settings = { ...next };
      for (const fn of [...settingsListeners]) fn(settings);
    },
    get: () => settings,
  };

  return { api, test };
}
