/** The wire events about plugins. Members of `WsServerEventSchema` (wire.ts). */
import { z } from "zod";

/**
 * A plugin's own event, published by `ctx.emit` on the server and consumed by
 * that plugin's client half (`host.events.onPlugin`, workstream E).
 *
 * ONE generic member instead of a schema per plugin keeps the wire closed and
 * typed — every frame still parses against `WsServerEventSchema` — while
 * leaving `payload` as the plugin's own contract with itself. `plugin` is the
 * discriminator a client host routes on; `chatId` lets the usual per-chat
 * tagging apply when the event is about one chat.
 */
export const PluginEventSchema = z.object({
  type: z.literal("plugin-event"),
  plugin: z.string(),
  chatId: z.string().optional(),
  payload: z.unknown(),
});

/**
 * A plugin's stored settings changed — saved from the Settings pane, written
 * by the plugin itself (`ctx.settings.set` / `host.settings.set`), or noticed
 * on disk after the OTHER instance wrote them (both share config/). Carries
 * the whole blob, which every signed-in client can already read from
 * `GET /api/plugins`; it is how `host.settings.get()` stays current without a
 * poll, and how an open Settings pane sees a key the plugin just wrote.
 */
export const PluginSettingsEventSchema = z.object({
  type: z.literal("plugin-settings"),
  plugin: z.string(),
  settings: z.record(z.string(), z.unknown()),
});

/**
 * Plugins were installed, removed, switched or updated, and that is over: no plugin is
 * half way. Carries nothing. An open tab reads `GET /api/plugins` again, and loads and
 * unloads browser halves until it has what a tab opened now would have.
 */
export const PluginsChangedEventSchema = z.object({ type: z.literal("plugins-changed") });
