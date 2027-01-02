/**
 * REST for the plugin host.
 *   GET  /api/plugins                  → PluginInfo[] (status, error, settings schema, client URL)
 *   GET  /api/plugins/instance         → PluginInstance — what `ctx.instance` is; the client loader hands it to `host.instance`
 *   PUT  /api/plugins/:id/enabled      → { enabled }  — targeted patch, not a settings-draft write (owner only)
 *   PUT  /api/plugins/:id/settings     → { settings } — whole-blob replace, schema-checked on the keys it changes (owner only)
 *   PATCH /api/plugins/:id/settings    → { patch } — merge patch (null removes a key); what the form and host.settings use (owner only)
 *   POST /api/plugins/:id/reveal       → open the plugin directory on the HOST machine (owner only)
 *   POST /api/plugins/inspect          → { url } → PluginInspection, or a PluginCollectionInspection when the URL holds several (owner only)
 *   POST /api/plugins/install          → { url, sha, replace?, subdir? } → install exactly that sha; subdir picks a collection member (owner only)
 *   POST /api/plugins/:id/check-update → PluginUpdateCheck — resolve the recorded source, diff the target (owner only)
 *   POST /api/plugins/:id/update       → { sha } → install the checked target (owner only)
 *   GET  /api/plugins/:id/update/usage → PluginUsage — who is using it, and what an update would cut short (owner only)
 *   POST /api/plugins/:id/update/apply → PluginApplyResult — start the update that is on disk, halting the chats at work with it (owner only)
 *   PUT  /api/plugins/:id/auto-update  → { policy } → off | notify | auto for the background check (owner only)
 *   GET  /api/plugins/updates          → PluginUpdateStatus — the background check's latest answers (owner only)
 *   GET  /api/plugins/:id/uninstall    → PluginUninstallPreview — what Uninstall would remove (owner only)
 *   POST /api/plugins/:id/uninstall    → { purge? } → PluginUninstallResult (owner only)
 *   *    /api/plugins/:id/*            → the plugin's own route table
 *
 * The wildcard is registered HERE, at build time, because Fastify cannot add a
 * route to a listening instance and plugins activate after listen. It is one
 * route for every plugin; `PluginService.handle` does the per-plugin lookup
 * and answers 503 while the plugin is activating, 404 when it is off.
 *
 * The static routes above it win over the wildcard for their exact paths
 * (find-my-way prefers static segments), which means a plugin cannot define
 * `PUT enabled`, `PUT settings`, `POST update`, `GET update/usage`,
 * `POST update/apply` or `* uninstall` under its own prefix. Acceptable: those names are the host's, and a plugin that wants them
 * has worse problems.
 */
import { spawn } from "node:child_process";
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as z from "zod";
import {
  HttpError,
  PluginAutoUpdateRequestSchema,
  PluginInspectRequestSchema,
  PluginInstallRequestSchema,
  PluginUninstallRequestSchema,
  PluginUpdateRequestSchema,
} from "@dispatch/shared";
import { parseBody, parseParams, requiredText } from "../http/validate.js";
import { PluginNotFound } from "../plugins/service.js";
import { requireRole } from "./role-gate.js";

const PluginParams = z.object({ id: requiredText });
const EnabledBody = z.object({ enabled: z.boolean() });
const SettingsBody = z.object({ settings: z.record(z.string(), z.unknown()) });
const SettingsPatchBody = z.object({ patch: z.record(z.string(), z.unknown()) });
const InstallBody = PluginInstallRequestSchema.extend({
  /** The owner confirmed replacing the installed copy ("Update to x.y.z"). */
  replace: z.boolean().optional(),
});

/**
 * Inspect and install are OWNER-only. Installing a plugin is installing code
 * that runs in-process with the server's privileges, and inspecting one makes
 * this server fetch from an arbitrary URL — neither belongs to an integration
 * token or a non-owner account. With auth off there is no identity and the
 * single local user is the owner, the same reading the plugin OAuth connect
 * route makes.
 */
const INSTALL_REFUSALS = {
  token: "Integration tokens cannot install plugins.",
  insufficient: "Only the owner can install, update or remove plugins.",
};

/**
 * Switching a plugin on, configuring one and opening its folder are the owner's
 * too. These four had no check while everything around them did, so any member
 * could start third-party code in this server, rewrite a running plugin's
 * settings, or open a window on the owner's desktop. Connecting a plugin to an
 * account is gated the same way, in routes/oauth.ts.
 */
const MANAGE_REFUSALS = {
  token: "Integration tokens cannot manage plugins.",
  insufficient: "Only the owner can manage plugins.",
};

const ownerInstalls = (req: FastifyRequest): void => requireRole(req, "owner", INSTALL_REFUSALS);
const ownerManages = (req: FastifyRequest): void => requireRole(req, "owner", MANAGE_REFUSALS);
/** `:id`, for the routes that act on one plugin. */
const pluginId = (req: FastifyRequest): string => parseParams(req, PluginParams).id;

/**
 * What a plugin's own route threw, as an answer. A plugin is handed Fastify's
 * request and reply and has no access to `HttpError`, so a refusal it throws the
 * Fastify way (`statusCode` on an Error) keeps its 4xx and its words. Anything
 * else is a fault in the plugin, and the answer says whose.
 */
function pluginRouteFailure(id: string, err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const { statusCode, status = statusCode } = (err ?? {}) as { statusCode?: unknown; status?: unknown };
  if (err instanceof Error && typeof status === "number" && status >= 400 && status <= 499) {
    return new HttpError(status, err.message, { cause: err });
  }
  return new HttpError(500, `The plugin "${id}" failed to answer. The server log has the details.`, { cause: err });
}

/**
 * Open a directory in the host OS's file manager. Fire-and-forget: the
 * process is detached and its exit is nobody's concern. This opens a window
 * on the machine Dispatch RUNS on, which is the owner's own box — the one
 * place a plugin directory exists.
 */
function revealDirectory(dir: string): void {
  const [cmd, args] =
    process.platform === "win32"
      ? ["explorer.exe", [dir]]
      : process.platform === "darwin"
        ? ["open", [dir]]
        : ["xdg-open", [dir]];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export function registerPluginRoutes(app: FastifyInstance): void {
  const { plugins, pluginApply, pluginInspector, pluginUpdates } = app.services;

  app.get("/api/plugins", async () => plugins.list());

  app.get("/api/plugins/instance", async () => {
    const instance = plugins.instance();
    if (!instance) throw new HttpError(404, "this instance has no identity (see the server log)");
    return instance;
  });

  app.put("/api/plugins/:id/enabled", async (req) => {
    ownerManages(req);
    return plugins.setEnabled(pluginId(req), parseBody(req, EnabledBody).enabled);
  });

  app.put("/api/plugins/:id/settings", async (req) => {
    ownerManages(req);
    return plugins.setSettings(pluginId(req), parseBody(req, SettingsBody).settings);
  });

  app.patch("/api/plugins/:id/settings", async (req) => {
    ownerManages(req);
    return plugins.patchSettings(pluginId(req), parseBody(req, SettingsPatchBody).patch);
  });

  // Owner-only: the policy decides whether code gets installed unattended.
  app.put("/api/plugins/:id/auto-update", async (req) => {
    ownerInstalls(req);
    return plugins.setAutoUpdate(pluginId(req), parseBody(req, PluginAutoUpdateRequestSchema).policy);
  });

  app.get("/api/plugins/updates", async (req) => {
    ownerInstalls(req);
    return pluginUpdates.status();
  });

  app.post("/api/plugins/:id/reveal", async (req) => {
    ownerManages(req);
    const id = pluginId(req);
    const info = plugins.get(id);
    if (!info) throw new PluginNotFound(id);
    revealDirectory(info.dir);
    return { ok: true, dir: info.dir };
  });

  app.post("/api/plugins/inspect", async (req) => {
    ownerInstalls(req);
    return pluginInspector.inspect(parseBody(req, PluginInspectRequestSchema).url);
  });

  app.post("/api/plugins/install", async (req) => {
    ownerInstalls(req);
    const { url, sha, replace, subdir, allowBreaking } = parseBody(req, InstallBody);
    return pluginInspector.install(url, sha, !!replace, subdir, !!allowBreaking);
  });

  // Owner-only for the same reason as inspect: a check makes this server
  // fetch from the recorded remote, and an update installs code.
  app.post("/api/plugins/:id/check-update", async (req) => {
    ownerInstalls(req);
    return pluginInspector.checkUpdate(pluginId(req));
  });

  app.post("/api/plugins/:id/update", async (req) => {
    ownerInstalls(req);
    const { sha, allowBreaking } = parseBody(req, PluginUpdateRequestSchema);
    return pluginInspector.update(pluginId(req), sha, !!allowBreaking);
  });

  // Owner-only: it names every chat that uses the plugin, whoever started it.
  app.get("/api/plugins/:id/update/usage", async (req) => {
    ownerInstalls(req);
    return pluginApply.usage(pluginId(req));
  });

  app.post("/api/plugins/:id/update/apply", async (req) => {
    ownerInstalls(req);
    return pluginApply.apply(pluginId(req));
  });

  app.get("/api/plugins/:id/uninstall", async (req) => {
    ownerInstalls(req);
    return plugins.uninstallPreview(pluginId(req));
  });

  app.post("/api/plugins/:id/uninstall", async (req) => {
    ownerInstalls(req);
    return plugins.uninstall(pluginId(req), { purge: !!parseBody(req, PluginUninstallRequestSchema).purge });
  });

  // Failed per-chat cleanups (`PluginInfo.pendingCleanups`): run them now, or
  // forget them once the owner has cleaned up by hand. Owner-only, like
  // uninstall — discarding is how an orphaned container stops being tracked.
  app.post("/api/plugins/:id/cleanups/retry", async (req, reply) => {
    ownerInstalls(req);
    // Answers at once; the retry runs on (see `retryCleanups`).
    return reply.code(202).send(plugins.retryCleanups(pluginId(req)).info);
  });

  app.delete("/api/plugins/:id/cleanups", async (req) => {
    ownerInstalls(req);
    return plugins.discardCleanups(pluginId(req));
  });

  app.all<{ Params: { id: string; "*": string } }>("/api/plugins/:id/*", async (req, reply) => {
    const { id } = req.params;
    try {
      return await plugins.handle(id, req.params["*"] ?? "", req, reply);
    } catch (err) {
      throw pluginRouteFailure(id, err);
    }
  });
}
