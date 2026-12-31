/**
 * The app settings registry: every section's settings, in rail order.
 *
 * A hook rather than a constant because two inputs move at runtime — plugins
 * register providers (each gets its own model/effort/reviewer settings) and
 * settings sections after first paint — and because each setting's definition
 * carries hook-backed bodies whose identity must stay stable across renders,
 * so the registry is memoised on exactly those two inputs.
 */
import { useMemo } from "react";
import { listProviders } from "@dispatch/shared";
import { PluginSlot } from "../../../plugins/PluginSlot.js";
import { useSlots, type Registered } from "../../../plugins/slots.js";
import type { ProviderDescriptor, SettingsSectionDef } from "@dispatch/shared";
import { custom, group, type SectionSettings } from "../schema/types.js";
import { agentContextSettings } from "./agentContext.js";
import { appearanceSettings } from "./appearance.js";
import { chatSettings } from "./chat.js";
import { keyboardSettings } from "./keyboard.js";
import {
  accountsSettings,
  authSettings,
  authoredSettings,
  integrationsSettings,
  logsSettings,
  permissionsSettings,
  pluginsSettings,
  sshKeysSettings,
  systemSettings,
  updatesSettings,
} from "./managed.js";
import { notificationSettings } from "./notifications.js";
import { retentionSettings } from "./retention.js";
import { reviewSettings } from "./review.js";
import { sessionsSettings } from "./sessions.js";
import { sidebarSettings } from "./sidebar.js";
import { storageSettings } from "./storage.js";

/**
 * A plugin's section as one bare setting. The host can't see inside a
 * plugin's render, so the search matches its label and blurb — which is all
 * the rail ever knew about it either.
 */
function pluginSettings(entry: Registered<SettingsSectionDef>): SectionSettings {
  return {
    section: entry.key,
    groups: [
      group(undefined, [
        custom({
          id: `${entry.key}.body`,
          label: entry.def.label,
          description: entry.def.blurb,
          scope: "instant",
          layout: "bare",
          Component: () => (
            <PluginSlot
              pluginId={entry.pluginId}
              slot={`settingsSection ${entry.def.id}`}
              render={entry.def.render}
              args={[]}
            />
          ),
        }),
      ]),
    ],
  };
}

/** Every section's settings, for a given set of providers and plugin sections. Pure, so it is testable. */
export function buildRegistry(
  providers: ProviderDescriptor[],
  plugins: Registered<SettingsSectionDef>[],
): Map<string, SectionSettings> {
  const list: SectionSettings[] = [
    appearanceSettings(),
    sidebarSettings(),
    keyboardSettings(),
    chatSettings(providers),
    reviewSettings(providers),
    permissionsSettings(),
    accountsSettings(providers),
    sessionsSettings(),
    retentionSettings(),
    storageSettings(),
    agentContextSettings(),
    authoredSettings(),
    notificationSettings(),
    pluginsSettings(),
    authSettings(),
    integrationsSettings(),
    sshKeysSettings(),
    updatesSettings(),
    systemSettings(),
    logsSettings(),
    ...plugins.map(pluginSettings),
  ];
  return new Map(list.map((s) => [s.section, s]));
}

export function useSettingsRegistry(): Map<string, SectionSettings> {
  const plugins = useSlots((s) => s.settingsSections);
  const providers = listProviders();
  // `providers` is a fresh array per call; its ids are what matter.
  const providerKey = providers.map((p) => p.id).join(",");
  return useMemo(() => buildRegistry(providers, plugins), [providerKey, plugins]);
}
