/**
 * REST for global app settings (config.json: theme, default mode, webhook).
 *   GET /api/settings          → AppSettings
 *   PUT /api/settings          → validate (full replace) + persist
 *   GET /api/settings/defaults → the server-side defaults a field must NAME
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { DEFAULT_ATTENTION_FILTER, SendModeSchema } from "@dispatch/shared";
import { AppSettingsSchema, type AppSettings } from "../store/index.js";
import { requestRole } from "./role-gate.js";

/**
 * AppSettings as a viewer may see it. Three fields go:
 *
 * - `webhook.url` — an ntfy topic or Pushover endpoint, where the URL IS the
 *   credential: anyone holding it can post to the owner's phone.
 * - `plugins[id].settings` — plugin configuration is free-form and is where a
 *   plugin keeps its API key.
 * - `auth` — trusted proxies, the canonical URL and the rest of the sign-in
 *   configuration are an owner's business, and the viewer UI never shows them.
 */
export function redactSettingsForViewer(settings: AppSettings): AppSettings {
  const out: AppSettings = { ...settings };
  if (out.webhook) {
    const { url: _url, ...rest } = out.webhook;
    out.webhook = rest;
  }
  if (out.plugins) {
    out.plugins = Object.fromEntries(
      Object.entries(out.plugins).map(([id, entry]) => {
        const { settings: _settings, ...rest } = entry;
        return [id, rest];
      }),
    );
  }
  delete out.auth;
  return out;
}

export function registerSettingsRoutes(app: FastifyInstance): void {
  const { store, config, bus } = app.cm;
  const { broker, push } = app.services;

  // Redacted, not refused, for a viewer: the SPA reads settings on every boot
  // (theme, send mode, attention filter), so a 403 would break the viewer's
  // whole shell rather than just a settings screen.
  app.get("/api/settings", async (req) => {
    const settings = await store.getSettings();
    return requestRole(req.authIdentity) === "viewer" ? redactSettingsForViewer(settings) : settings;
  });

  /**
   * What a CLEARED optional setting falls back to — a fact about how this server
   * was started, not a stored preference.
   *
   * `maxActiveSessions` is the case that forced this. The setting is optional and
   * a blank box means "whatever this server was started with", which is
   * `DISPATCH_MAX_ACTIVE_SESSIONS` when one is set and only otherwise the shared
   * constant. The field printed the constant, so an install running the env var at
   * 12 was told `blank = 6` — the one place the feature misreported its own state.
   *
   * Deliberately NOT folded into `GET /api/settings`: that body round-trips
   * straight back into the full-replace PUT above, so a server fact mixed into it
   * becomes a field the client sends back as though it owned it.
   */
  app.get("/api/settings/defaults", async () => ({
    maxActiveSessions: config.maxActiveSessions,
    idleSessionMinutes: config.idleSessionMinutes,
  }));

  app.put("/api/settings", async (req, reply) => {
    // PUT = full replace, NOT a shallow merge. The sole caller always sends a
    // complete AppSettings draft, so validating the body directly lets an omitted
    // optional actually clear (a merge stranded cleared fields — e.g. picking
    // "Auto (SDK default)" could never unset a previously-saved defaultModeId).
    // The schema still supplies the `theme` default for a sparse body.
    const parsed = AppSettingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.message });
    }
    // Auth has its own transactional endpoints because toggling it also revokes
    // sessions. Older clients know nothing about the field and send a full PUT;
    // preserving it here prevents a routine preference save from disabling auth.
    //
    // `updateChannel` is preserved for exactly the same reason and it matters
    // more than it looks: the channel is owned by PUT /api/update/channel, so a
    // full-replace save from anywhere else in Settings — picking a theme — would
    // otherwise silently unsubscribe you from unstable back to stable.
    //
    // Every preserved key below is copied UNCONDITIONALLY — absence included.
    // These spreads used to be guarded on the stored value existing, which is
    // only safe while no client sends the key: the moment a draft round-trips
    // one (as Settings does with `plugins` and the MCP pins), clearing it at its
    // owning route leaves the stored value undefined, the guard skips it, and
    // the stale draft writes the cleared pin straight back. The owning route is
    // the only side that can't be stale, so its answer wins even when the
    // answer is "nothing".
    const current = await store.getSettings();
    const saved = await store.saveSettings({
      ...parsed.data,
      auth: current.auth,
      updateChannel: current.updateChannel,
      // And `setup`, for the third time and the same reason. It is owned by
      // POST /api/setup/complete, and no client sends it — so a full-replace
      // save from Settings would drop it, which on the next load reads as "this
      // install has never been set up" and puts the wizard back over a working
      // app. Changing your theme must not un-install you.
      setup: current.setup,
      // And the account list, owned by PUT /api/subscriptions — a draft loaded
      // before an account was added must not delete it on save.
      subscriptions: current.subscriptions,
      // And the composer's send-mode default, owned by the endpoint below. It has
      // no row in the Settings modal at all — the dropup beside Send is the whole
      // UI — so nothing that PUTs here has ever heard of it, and not preserving it
      // would mean picking a theme silently put your Send key back to steering.
      defaultSendMode: current.defaultSendMode,
      // And the auto-allow list, owned by the endpoint below AND written by the
      // permission card's "Always allow" from any chat at any moment. A draft
      // loaded before that click would otherwise put the prompt straight back.
      autoAllowTools: current.autoAllowTools,
      // And the plugin map, owned by the targeted PUT /api/plugins/:id/* routes.
      // Settings → Plugins never writes through the draft, so a draft that
      // predates a toggle or a plugin's own settings save would otherwise undo
      // it the next time anyone picked a theme.
      plugins: current.plugins,
      // And the catalog list, owned by /api/plugin-catalogs — same reason.
      pluginCatalogs: current.pluginCatalogs,
      // And the MCP pins, owned by the toggle in routes/mcp.ts — the same
      // arrangement as `plugins`. Their only guard used to be that the Settings
      // draft happened to round-trip them, and it didn't: the draft never named
      // either key, so any Settings save turned every app-level pin back on.
      mcpEnabled: current.mcpEnabled,
      mcpEnabledFor: current.mcpEnabledFor,
      // Every key of AppSettingsSchema must be either preserved here or carried
      // by the client's draft — see APP_SETTINGS_SERVER_KEPT_KEYS in shared,
      // which routes/settings.test.ts holds this block to.
    });
    // The concurrency cap is held by the LIVE broker, not re-read per turn, so a
    // save has to hand it over or the new number means nothing until a restart —
    // and raising it drains whatever is already parked in `queued`. Off the
    // saved object rather than `parsed.data` so it can never disagree with what
    // was written (the preserved-field spread above sits between the two).
    broker.setCap(saved.maxActiveSessions);
    broker.setReviewersSkipCap(saved.reviewersSkipCap);
    // Same reason: the idle window lives on the live broker's sweep timer.
    broker.setIdleTimeout(saved.idleSessionMinutes);
    // The Attention Queue filter has two live readers that are NOT this request:
    // the push service (which must not ring a phone about a kind the queue is
    // hiding), and every other open window. The filter is app-wide by design —
    // two windows disagreeing about how many chats are waiting is the thing it
    // exists to prevent — so it is broadcast rather than left for each client to
    // discover on its next startup fetch.
    const filter = saved.attentionQueue ?? DEFAULT_ATTENTION_FILTER;
    push.setQueueFilter(filter);
    bus.publish({ type: "attention-filter", filter });
    return saved;
  });

  /**
   * The composer's send-mode default, on its own endpoint for the same reason
   * `PUT /api/update/channel` has one: the caller is the dropup beside Send,
   * which holds ONE value and not a complete settings draft — sending a partial
   * body to the full-replace PUT above would clear every field it didn't know.
   *
   * `null` clears the pin back to `DEFAULT_SEND_MODE`.
   */
  /**
   * The prompt-free tool list. Its own endpoint for the reason above: the
   * permission card writes it too, so the Settings pane saves just this field
   * instead of a whole draft that may predate the last "Always allow".
   *
   * `null` resets to the shared defaults. Read live by the broker on every
   * prompt, so nothing needs restarting.
   */
  app.put("/api/settings/auto-allow", async (req, reply) => {
    const parsed = z
      .object({ tools: z.array(z.string()).nullable() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.message });
    }
    const tools = parsed.data.tools
      ? [...new Set(parsed.data.tools.map((t) => t.trim()).filter(Boolean))]
      : undefined;
    return store.updateSettings((current) => ({ ...current, autoAllowTools: tools }));
  });

  app.put("/api/settings/send-mode", async (req, reply) => {
    const parsed = z
      .object({ mode: SendModeSchema.nullable() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.message });
    }
    const current = await store.getSettings();
    return store.saveSettings({
      ...current,
      defaultSendMode: parsed.data.mode ?? undefined,
    });
  });
}
