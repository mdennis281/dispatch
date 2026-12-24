/**
 * REST CRUD for mode configs (a named permission posture + instruction overlay).
 *   GET    /api/modes                 → ModeConfig[], what pickers choose from (`modesForProject`)
 *   GET    /api/mode-catalog          → ModeCatalogEntry[], every definition and where it lives
 *   POST   /api/modes                 → create (id defaulted; `scope: "project"` writes the project's file)
 *   GET    /api/modes/:id             → ModeConfig | 404
 *   PUT    /api/modes/:id[?project=]  → merge: absent = unchanged, null = cleared;
 *                                       409 when a changed field isn't what `was` says
 *   DELETE /api/modes/:id[?project=]  → 204
 *
 * `?project=` names the copy in that project's config; without it, this
 * machine's. The id alone can't: a project and the store may both define one.
 *
 * Any member may write these, as they always could: a member already has a
 * terminal. Viewers are refused by the global gate and tokens have no role.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { BUILTIN_MODE_CONFIGS, ModeConfigSchema, ModeEditSchema, isProtectedMode } from "@dispatch/shared";
import { optionalText, parseBody, parseParams, parseQuery, requiredText } from "../http/validate.js";
import { ModeCatalog, ModeError } from "../services/mode-catalog.js";
import { mergeById } from "../services/project-config.js";
import { requireRole } from "./role-gate.js";

const byId = z.object({ id: requiredText });
const inProject = z.object({ project: optionalText });
const newMode = ModeConfigSchema.omit({ pluginId: true })
  .extend({ id: optionalText, name: requiredText })
  .refine((m) => m.scope !== "project" || m.projectId, { path: ["projectId"], error: "required" });
const MAY_WRITE = {
  token: "An integration token can't change permission modes.",
  insufficient: "Your account can view permission modes but not change them.",
};

export function registerModeRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { projectConfig, plugins } = app.services;
  const catalog = new ModeCatalog({ store, projectConfig, pluginModes: () => plugins?.modes() ?? [] });

  /**
   * Protected built-ins are deliberately ABSENT rather than appended. Their
   * LABEL does not depend on being here: `modeLabel` already falls back to
   * `BUILTIN_MODE_CONFIGS`, which is the same record the broker resolves from,
   * so the composer's badge reads "Global" either way.
   *
   * Filtering authored copies out is the other half: the broker resolves a
   * protected id from the built-in record before it looks at either authored
   * layer, so returning one here would advertise a policy nothing enforces.
   */
  app.get("/api/modes", async () => {
    // Plugin modes go UNDER both authored layers: a project or store mode of
    // the same id shadows them, the same precedence the broker's `resolveMode`
    // applies. They ride in this list (rather than a separate one) because the
    // composer's picker is built from it — a plugin mode that is not here is a
    // mode nobody can pick.
    //
    // Every project's modes come along unmerged, so an id can repeat. A project
    // that redefined `auto` used to hide the app's own from every other project;
    // `modesForProject` picks per chat.
    const stored = await store.listModes();
    const everywhere = mergeById(stored.filter((m) => !m.projectId), plugins?.modes() ?? []);
    return [...projectConfig.configModes(), ...stored.filter((m) => m.projectId), ...everywhere].filter((m) => !isProtectedMode(m.id));
  });

  app.get("/api/mode-catalog", () => catalog.list());

  app.post("/api/modes", async (req, reply) => {
    requireRole(req, "member", MAY_WRITE);
    const { scope, projectId, ...mode } = parseBody(req, newMode);
    return reply.code(201).send(await catalog.create(scope === "project" ? { ...mode, projectId } : mode));
  });

  app.get("/api/modes/:id", async (req) => {
    const { id } = parseParams(req, byId);
    const builtin = BUILTIN_MODE_CONFIGS[id];
    if (isProtectedMode(id) && builtin) return builtin;
    const mode = await store.getMode(id);
    if (!mode) throw new ModeError(404, "not found");
    return mode;
  });

  app.put("/api/modes/:id", async (req) => {
    requireRole(req, "member", MAY_WRITE);
    return catalog.update(parseParams(req, byId).id, parseBody(req, ModeEditSchema), parseQuery(req, inProject).project);
  });

  app.delete("/api/modes/:id", async (req, reply) => {
    requireRole(req, "member", MAY_WRITE);
    await catalog.remove(parseParams(req, byId).id, parseQuery(req, inProject).project);
    return reply.code(204).send();
  });
}
