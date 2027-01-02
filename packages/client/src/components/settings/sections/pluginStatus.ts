/** What the Plugins pane calls each status, and the dot beside it. */
import type { PluginApplyResult, PluginInfo, PluginStatus, PluginUsage } from "@dispatch/shared";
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
 * An enabled plugin that an unfinished uninstall stopped reports `disabled`; "Off"
 * beside a switch that is ON read as a contradiction, so the row says what starts it.
 */
export function statusOf(plugin: PluginInfo): { tone: DotTone; label: string } {
  return plugin.needsRestart && plugin.enabled && plugin.status === "disabled"
    ? { tone: "warn", label: "Restart to load" }
    : STATUS[plugin.status];
}

export const chatCount = (n: number): string => `${n} chat${n === 1 ? "" : "s"}`;

/** What came of Apply now, for a toast. `using` is what was shown before it, which has the titles. */
export function applied({ plugin, error, others, halted, notResumed }: PluginApplyResult, using: PluginUsage): { level: "info" | "warn"; text: string } {
  const title = (id: string): string => using.chats.find((c) => c.id === id)?.title ?? id;
  const left = notResumed.length ? ` Not continued, so send them a message: ${notResumed.map(title).join(", ")}.` : "";
  const down = others.map((o) => ` ${o.name} did not start: ${o.error}.`).join("");
  if (error) return { level: "warn", text: `The update of ${plugin.name} did not start: ${error}.${down}${left}` };
  const went = halted.length - notResumed.length;
  const text = `${plugin.name} is running ${plugin.version ? `v${plugin.version}` : "its new version"}.${went > 0 ? ` ${chatCount(went)} continued.` : ""}${down}${left}`;
  return { level: left || down ? "warn" : "info", text: `${text} ${afterInstall([plugin])}`.trim() };
}

/** What became of plugins that were just installed or updated, as the sentence after "Installed X." */
export function afterInstall(rows: ReadonlyArray<PluginInfo | undefined>): string {
  const plugins = rows.filter((p) => p !== undefined);
  const them = plugins.length === 1 ? "it" : "them";
  const down = plugins.find((p) => p.enabled && (p.status === "error" || p.status === "blocked"));
  if (down) return `${down.name} did not start${down.error ? `: ${down.error}` : "."}`;
  const undone = plugins.find((p) => p.updateError);
  if (undone) return `The new version of ${undone.name} did not start: ${undone.updateError}. The one before it is running again.`;
  if (plugins.some((p) => p.updateReady)) return "Something is using the old version, which keeps running until you press Apply now.";
  if (plugins.some((p) => p.needsRestart)) return `Switch ${them} off and on to load the new version.`;
  // A page loads plugins' browser halves once, when it opens.
  if (plugins.some((p) => p.status === "active" && p.clientUrl)) return `Reload this page to see what ${plugins.length === 1 ? "it adds" : "they add"} to it.`;
  return "";
}
