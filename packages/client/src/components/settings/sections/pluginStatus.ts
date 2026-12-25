/** What the Plugins pane calls each status, and the dot beside it. */
import type { PluginInfo, PluginStatus } from "@dispatch/shared";
import type { DotTone } from "../../ui/StatusDot.js";

const STATUS: Record<PluginStatus, { tone: DotTone; label: string }> = {
  active: { tone: "success", label: "Active" },
  disabled: { tone: "muted", label: "Off" },
  error: { tone: "danger", label: "Failed to start" },
  invalid: { tone: "danger", label: "Invalid manifest" },
  incompatible: { tone: "warn", label: "Incompatible" },
  // A dependency it needs is missing, off or broken; the row's error says which.
  blocked: { tone: "warn", label: "Blocked" },
  // Its files are gone, something it left behind is not; the row's error says why.
  uninstalled: { tone: "warn", label: "Uninstall unfinished" },
};

/**
 * An enabled plugin the host has not loaded yet (installed or switched on
 * since boot) reports `disabled`; "Off" beside a switch that is ON read as a
 * contradiction, so the row names what is actually pending.
 */
export function statusOf(plugin: PluginInfo): { tone: DotTone; label: string } {
  return plugin.needsRestart && plugin.enabled && plugin.status === "disabled"
    ? { tone: "warn", label: "Restart to load" }
    : STATUS[plugin.status];
}
