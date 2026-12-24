/**
 * REST for the plugin host.
 *   GET  /api/plugins                  → PluginInfo[] (status, error, settings schema, client URL)
 *   GET  /api/plugins/instance         → PluginInstance — what `ctx.instance` is; the client loader hands it to `host.instance`
 *   PUT  /api/plugins/:id/enabled      → { enabled }  — targeted patch, not a settings-draft write
 *   PUT  /api/plugins/:id/settings     → { settings } — whole-blob replace, schema-checked on the keys it changes
 *   PATCH /api/plugins/:id/settings    → { patch } — merge patch (null removes a key); what the form and host.settings use
 *   POST /api/plugins/:id/reveal       → open the plugin directory on the HOST machine
 *   POST /api/plugins/inspect          → { url } → PluginInspection, or a PluginCollectionInspection when the URL holds several (owner only)
 *   POST /api/plugins/install          → { url, sha, replace?, subdir? } → install exactly that sha; subdir picks a collection member (owner only)
 *   POST /api/plugins/:id/check-update → PluginUpdateCheck — resolve the recorded source, diff the target (owner only)
 *   POST /api/plugins/:id/update       → { sha } → install the checked target (owner only)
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
 * `PUT enabled`, `PUT settings`, `POST update` or `* uninstall` under its own
 * prefix. Acceptable: those names are the host's, and a plugin that wants them
 * has worse problems.
 */
import { spawn } from "node:child_process";
import type { FastifyInstance, FastifyReply } from "fastify";
import * as z from "zod";
import {
  HttpError,
  PluginAutoUpdateRequestSchema,
  PluginInspectRequestSchema,
  PluginInstallRequestSchema,
  PluginUninstallRequestSchema,
  PluginUpdateRequestSchema,
} from "@dispatch/shared";
import { PluginLifecycleError, PluginNotFound, PluginSettingsInvalid } from "../plugins/service.js";
import { refuseBelowRole } from "./role-gate.js";
import { PluginInspectError } from "../plugins/inspect/index.js";

const EnabledBody = z.object({ enabled: z.boolean() });
const SettingsBody = z.object({ settings: z.record(z.string(), z.unknown()) });
const SettingsPatchBody = z.object({ patch: z.record(z.string(), z.unknown()) });

/** A settings write's failure as a status: 404 for an unknown plugin, 400 with every schema reason. */
function settingsFailure(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PluginNotFound) return reply.code(404).send({ error: err.message });
  if (err instanceof PluginSettingsInvalid) return reply.code(400).send({ error: err.message, errors: err.errors });
  throw err;
}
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

function inspectFailure(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PluginInspectError || err instanceof PluginLifecycleError) {
    return reply.code(err.status).send({ error: err.message });
  }
  if (err instanceof PluginNotFound) return reply.code(404).send({ error: err.message });
  throw err;
}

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
  const { plugins } = app.services;

  app.get("/api/plugins", async () => plugins.list());

  app.get("/api/plugins/instance", async (_req, reply) => {
    const instance = plugins.instance();
    return instance ?? reply.code(404).send({ error: "this instance has no identity (see the server log)" });
  });

  app.put<{ Params: { id: string } }>("/api/plugins/:id/enabled", async (req, reply) => {
    const parsed = EnabledBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    try {
      return await plugins.setEnabled(req.params.id, parsed.data.enabled);
    } catch (err) {
      if (err instanceof PluginNotFound) return reply.code(404).send({ error: err.message });
      // Switching off something still starting, or something a starting plugin needs.
      if (err instanceof PluginLifecycleError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });

  app.put<{ Params: { id: string } }>("/api/plugins/:id/settings", async (req, reply) => {
    const parsed = SettingsBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    try {
      return await plugins.setSettings(req.params.id, parsed.data.settings);
    } catch (err) {
      return settingsFailure(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>("/api/plugins/:id/settings", async (req, reply) => {
    const parsed = SettingsPatchBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    try {
      return await plugins.patchSettings(req.params.id, parsed.data.patch);
    } catch (err) {
      return settingsFailure(reply, err);
    }
  });

  // Owner-only: the policy decides whether code gets installed unattended.
  app.put<{ Params: { id: string } }>("/api/plugins/:id/auto-update", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    const parsed = PluginAutoUpdateRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "policy must be off, notify or auto" });
    try {
      return await plugins.setAutoUpdate(req.params.id, parsed.data.policy);
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  app.get("/api/plugins/updates", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    return app.services.pluginUpdates.status();
  });

  app.post<{ Params: { id: string } }>("/api/plugins/:id/reveal", async (req, reply) => {
    const info = plugins.get(req.params.id);
    if (!info) return reply.code(404).send({ error: `no plugin "${req.params.id}"` });
    revealDirectory(info.dir);
    return { ok: true, dir: info.dir };
  });

  app.post("/api/plugins/inspect", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    const parsed = PluginInspectRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "url is required" });
    try {
      return await app.services.pluginInspector.inspect(parsed.data.url);
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  app.post("/api/plugins/install", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    const parsed = InstallBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    }
    try {
      const { url, sha, replace, subdir, allowBreaking } = parsed.data;
      return await app.services.pluginInspector.install(url, sha, !!replace, subdir, !!allowBreaking);
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  // Owner-only for the same reason as inspect: a check makes this server
  // fetch from the recorded remote, and an update installs code.
  app.post<{ Params: { id: string } }>("/api/plugins/:id/check-update", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    try {
      return await app.services.pluginInspector.checkUpdate(req.params.id);
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/api/plugins/:id/update", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    const parsed = PluginUpdateRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join("; ") });
    try {
      return await app.services.pluginInspector.update(req.params.id, parsed.data.sha, !!parsed.data.allowBreaking);
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/api/plugins/:id/uninstall", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    try {
      return await plugins.uninstallPreview(req.params.id);
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/api/plugins/:id/uninstall", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    const parsed = PluginUninstallRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "purge must be a boolean" });
    try {
      return await plugins.uninstall(req.params.id, { purge: !!parsed.data.purge });
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  // Failed per-chat cleanups (`PluginInfo.pendingCleanups`): run them now, or
  // forget them once the owner has cleaned up by hand. Owner-only, like
  // uninstall — discarding is how an orphaned container stops being tracked.
  app.post<{ Params: { id: string } }>("/api/plugins/:id/cleanups/retry", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    try {
      // Answers at once; the retry runs on (see `retryCleanups`).
      return reply.code(202).send(plugins.retryCleanups(req.params.id).info);
    } catch (err) {
      return inspectFailure(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/plugins/:id/cleanups", async (req, reply) => {
    const refused = refuseBelowRole(req, reply, "owner", INSTALL_REFUSALS);
    if (refused) return refused;
    try {
      return await plugins.discardCleanups(req.params.id);
    } catch (err) {
      return inspectFailure(reply, err);
    }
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
