/**
 * REST for plugin catalogs (plugin-catalog.ts) — Settings → Plugins' browse list.
 *   GET    /api/plugin-catalogs                       → PluginCatalogsStatus, from cache (installed state is live)
 *   POST   /api/plugin-catalogs                       → { url, label? } → read it, then add it (owner only)
 *   POST   /api/plugin-catalogs/refresh               → re-read every enabled catalog (owner only)
 *   POST   /api/plugin-catalogs/:id/refresh           → re-read one (owner only)
 *   PUT    /api/plugin-catalogs/:id/enabled           → { enabled } (owner only)
 *   DELETE /api/plugin-catalogs/:id                   → remove an added catalog; the built-in one is refused (owner only)
 *   GET    /api/plugin-catalogs/:id/plugin?subdir=…   → one member's full PluginInspection (owner only)
 *
 * Its own prefix, not `/api/plugins/catalogs`: everything under
 * `/api/plugins/:id/*` is a plugin's own route table, and a plugin with the id
 * `catalogs` would be shadowed by — or shadow — these.
 *
 * Owner-only for the reasons inspect is: a refresh makes this server fetch
 * from whatever URL the list holds, and the list decides what code is offered
 * for install. Reading it is owner-only too, since member reports describe
 * what is installed here.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as z from "zod";
import { PluginCatalogAddRequestSchema, PluginCatalogEnabledRequestSchema } from "@dispatch/shared";
import { parseBody, parseQuery } from "../http/validate.js";
import { requireRole } from "./role-gate.js";

const MemberQuery = z.object({ subdir: z.string().max(1024).default("") });

const ownerOnly = (req: FastifyRequest): void => requireRole(req, "owner", {
  token: "Integration tokens cannot manage plugin catalogs.",
  insufficient: "Only the owner can manage plugin catalogs.",
});

type CatalogParams = { Params: { id: string } };

export function registerPluginCatalogRoutes(app: FastifyInstance): void {
  const catalogs = () => app.services.pluginCatalogs;

  app.get("/api/plugin-catalogs", async (req) => {
    ownerOnly(req);
    return catalogs().status();
  });

  app.post("/api/plugin-catalogs", async (req) => {
    ownerOnly(req);
    const { url, label } = parseBody(req, PluginCatalogAddRequestSchema);
    return catalogs().add(url, label);
  });

  app.post("/api/plugin-catalogs/refresh", async (req) => {
    ownerOnly(req);
    return catalogs().refreshAll();
  });

  app.post<CatalogParams>("/api/plugin-catalogs/:id/refresh", async (req) => {
    ownerOnly(req);
    return catalogs().refresh(req.params.id);
  });

  app.put<CatalogParams>("/api/plugin-catalogs/:id/enabled", async (req) => {
    ownerOnly(req);
    const { enabled } = parseBody(req, PluginCatalogEnabledRequestSchema);
    return catalogs().setEnabled(req.params.id, enabled);
  });

  app.delete<CatalogParams>("/api/plugin-catalogs/:id", async (req) => {
    ownerOnly(req);
    await catalogs().remove(req.params.id);
    return { ok: true };
  });

  app.get<CatalogParams>("/api/plugin-catalogs/:id/plugin", async (req) => {
    ownerOnly(req);
    const { subdir } = parseQuery(req, MemberQuery);
    return catalogs().member(req.params.id, subdir);
  });
}
