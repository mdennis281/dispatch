/**
 * Who is using a plugin right now, and what came of applying its update: what the
 * Apply now dialog shows, and the answer to it.
 */
import * as z from "zod";
import { PluginInfoSchema } from "./plugin-manifest.js";

/** How a chat uses a plugin: it runs on its provider, has a shell on its machine, and so on. */
export const PluginUseKindSchema = z.enum(["provider", "terminal", "tool", "mcp", "other"]);
export type PluginUseKind = z.infer<typeof PluginUseKindSchema>;

export const PluginChatUseSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string(),
  uses: z.array(PluginUseKindSchema),
  /** It has a turn under way, which is halted for the update and continued after it. */
  working: z.boolean(),
  /** Something of its own ends with the plugin and does not come back: its shells, or what the plugin says it holds for it. */
  loses: z.array(z.string()),
});
export type PluginChatUse = z.infer<typeof PluginChatUseSchema>;

/** `GET /api/plugins/:id/update/usage` */
export const PluginUsageSchema = z.object({
  chats: z.array(PluginChatUseSchema),
  /** What the plugin says it is doing that belongs to no chat, in its own words. */
  other: z.array(z.string()),
  /** Plugins with code running that do not say what they are doing (`inUse`), by name. */
  silent: z.array(z.string()),
  /** Plugins that restart with it, by name: those that depend on it, and those whose waiting update it needs. */
  restarts: z.array(z.string()),
});
export type PluginUsage = z.infer<typeof PluginUsageSchema>;

/** Nothing would be cut short or lost, as far as anybody can tell. A plugin that does not say is not idle. */
export function pluginIdle(usage: PluginUsage): boolean {
  return !usage.other.length && !usage.silent.length && !usage.chats.some((c) => c.working || c.loses.length);
}

/** `POST /api/plugins/:id/update/apply` */
export const PluginApplyResultSchema = z.object({
  plugin: PluginInfoSchema,
  /** Why the new version did not start. `plugin` is then the old one, running again, if that could be done. */
  error: z.string().optional(),
  /** Plugins that restarted with it and did not start again, or not in the version they had waiting. */
  others: z.array(z.object({ name: z.string(), error: z.string() })).default([]),
  /** Chats that were halted for it, and those of them that could not be continued. */
  halted: z.array(z.string()),
  notResumed: z.array(z.string()),
});
export type PluginApplyResult = z.infer<typeof PluginApplyResultSchema>;
