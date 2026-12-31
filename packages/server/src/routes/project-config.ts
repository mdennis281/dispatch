/**
 * REST for a project's self-contained `.dispatch/` config.
 *
 *   GET  /api/projects/:id/config          → { sourceDir, config, errors }
 *   PUT  /api/projects/:id/config/workflow  → save the workflow block (manifest or .data)
 *   PUT  /api/projects/:id/config/defaults  → patch `defaults.*` / `spawnChat.autoApprove` (manifest only)
 *   PUT  /api/projects/:id/config/retention → replace the `retention:` block (manifest only; null removes)
 *   PUT  /api/projects/:id/config/sidebar   → replace the `sidebar:` layout (manifest only; null removes)
 *   DELETE /api/projects/:id/config/item    → delete one config file (path-guarded)
 *   POST /api/projects/:id/config/reload    → re-read from disk (sync + emit)
 *   POST /api/projects/:id/config/scaffold  → derive a config dir from .data
 *   POST /api/projects/:id/config/location → move the config dir repo ⇄ external
 *   GET  /api/projects/:id/config/export    → the `.dispatch` zip (binary download)
 *   POST /api/projects/:id/config/import     → import an archive (base64 body) → reload
 *
 * `GET` returns the cached load if present, else loads fresh; `POST …/reload`
 * always re-reads disk, re-syncs the store, and broadcasts `project-config-update`.
 * A project with no config dir yields `{ sourceDir: null, config: null }`
 * (back-compat) rather than a 404. Export/import round-trip the portable `.dispatch`
 * format; scaffold writes a starter config from the project's `.data` record.
 *
 * `sourceDir` is the RESOLVED dir and may be outside the repo entirely, so a
 * client that wants to show or open a config file must read it from here rather
 * than composing `<repoPath>/.dispatch` for itself.
 */
import type { FastifyInstance } from "fastify";
import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import * as z from "zod";
import {
  HttpError,
  isGlobalProject,
  ProjectAgentContextSchema,
  ProjectConfigLocationSchema,
  ProjectRetentionSchema,
  readSidebarLayout,
  ShellTranscriptFilterSchema,
  WorkflowConfigSchema,
} from "@dispatch/shared";
import {
  ProjectDefaultsPatchSchema,
  saveProjectAgentContext,
  saveProjectDefaults,
  saveProjectRetention,
  saveProjectShellFilter,
  saveProjectSidebar,
  saveProjectWorkflow,
  type ProjectSettingSaveResult,
} from "../services/workflow-writer.js";
import { safeArchivePath } from "../services/project-config-archive.js";
import { ProjectConfigError } from "../services/project-config-errors.js";
import { fileFault } from "../services/git-errors.js";
import { projectOr404 } from "../http/lookups.js";
import { parseBody, parsePatch, parseQuery, requiredText, ValidationError } from "../http/validate.js";
import { requestRole } from "./role-gate.js";
import { redactConfigSecrets } from "../viewer-policy.js";

const ShellFilterBody = z.object({ shellFilter: ShellTranscriptFilterSchema.nullable() });
/** Stricter than the file is read: a request that is no layout is a mistake to hear about, not to repair. */
const SidebarBody = z
  .looseObject({ groups: z.array(z.looseObject({ id: requiredText })) })
  .transform((layout) => readSidebarLayout(layout)!);
const ItemQuery = z.object({ rel: requiredText });
const ScaffoldBody = z.object({ force: z.boolean().optional() });
const LocationBody = z.object({ location: ProjectConfigLocationSchema });
const ImportBody = z.object({ data: requiredText });

/**
 * Run one project-setting writer the way every `PUT …/config/<block>` route
 * does: 404 for an unknown project, a `project-update` on the bus so every open
 * client re-renders the saved state, and the save result.
 *
 * What a writer refuses is a `ProjectConfigError`, a 400 with the reason.
 */
export async function saveSetting(
  app: FastifyInstance,
  save: () => Promise<ProjectSettingSaveResult | null>,
): Promise<ProjectSettingSaveResult> {
  const out = found(await save());
  app.services.bus.publish({ type: "project-update", project: out.project });
  return out;
}

/** What a service hands back for a project that exists. */
function found<T>(out: T | null): T {
  if (out === null) throw new HttpError(404, "project not found");
  return out;
}

/** A whole block to store, or null to remove it: what a `null` body, or none, means. */
function blockOrNull<S extends z.ZodType>(req: { body: unknown }, schema: S): z.output<S> | null {
  return req.body == null ? null : parseBody(req, schema);
}

type ProjectParams = { Params: { id: string } };

export function registerProjectConfigRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { projectConfig, projectConfigArchive } = app.services;

  /**
   * The reserved pseudo-project has no config, and must not acquire one.
   *
   * `store.getProject` SYNTHESIZES a record for it, so every route in this
   * file passed its "does the project exist" check and treated it as ordinary.
   * `scaffold` and `import` would then create
   * `<configDir>/projects/__global__/project.yaml`, a reload would cache its
   * instructions, skills and — the part that matters — its MCP servers, and
   * the broker would attach those to global sessions. Their tool names are
   * arbitrary, so the fixed denylist cannot cover them: that is write-capable
   * tooling re-entering the project-less chat through its own config.
   *
   * A HOOK, not a check in eleven handlers, because the failure mode is a
   * twelfth route added later without one. Matched on the route PATTERN, so it
   * cannot widen to anything else in the app.
   *
   * Refuses READS too, which is the part worth justifying: `GET …/config`
   * loads the config when nothing is cached, so leaving it open leaves the
   * load path — and therefore the MCP attachment — reachable. A global chat
   * has no config surface in the UI to break, and `GET /api/projects/:id`
   * still answers for chat rendering.
   */
  app.addHook("preHandler", async (req) => {
    const pattern = req.routeOptions?.url;
    if (!pattern?.startsWith("/api/projects/:id/config")) return;
    const id = (req.params as { id?: string } | undefined)?.id;
    if (isGlobalProject(id)) throw new HttpError(400, `"${id}" is the global chat and has no project config`);
  });

  app.get<ProjectParams>("/api/projects/:id/config", async (req) => {
    await projectOr404(store, req.params.id);
    const result = projectConfig.get(req.params.id) ?? (await projectConfig.reload(req.params.id));
    // Served redacted rather than refused to a viewer: the chat view reads it
    // (sub-apps, posture, injected context), but MCP `env`/`headers` and
    // sub-app `env` are where a literal API key ends up.
    return requestRole(req.authIdentity) === "viewer" ? redactConfigSecrets(result) : result;
  });

  // Save the project's workflow block. Routed to the manifest when the repo has
  // one (else `.data`) — see workflow-writer: writing a manifest-backed project
  // to `.data` reverts on the next config reload, which reads as "it didn't save".
  app.put<ProjectParams>("/api/projects/:id/config/workflow", async (req) => {
    const workflow = parsePatch(req, WorkflowConfigSchema);
    return saveSetting(app, () => saveProjectWorkflow({ store, projectConfig }, req.params.id, workflow));
  });

  // `shellFilter` has to be there: null means inherit, and leaving it out means nothing.
  app.put<ProjectParams>("/api/projects/:id/config/shell-filter", async (req) => {
    const { shellFilter } = parseBody(req, ShellFilterBody);
    return saveSetting(app, () =>
      saveProjectShellFilter({ store, projectConfig }, req.params.id, shellFilter ?? undefined));
  });

  // The project layer of every layered setting — `defaults.{harness,mode,effort,
  // model,showInjectedContext,shellFilter}` and `spawnChat.autoApprove` — as one
  // patch. `null` per key removes it (inherit from the app). Manifest-only: see
  // `saveProjectDefaults` for why there is no `.data` fallback here.
  app.put<ProjectParams>("/api/projects/:id/config/defaults", async (req) => {
    const patch = parsePatch(req, ProjectDefaultsPatchSchema);
    return saveSetting(app, () => saveProjectDefaults({ store, projectConfig }, req.params.id, patch));
  });

  // This repo's overrides for what rides on every turn — the house-rules cap and
  // mode, and the memory-surfacing budget. Whole-block replace; a `null` body
  // removes the block (inherit the app settings for everything).
  app.put<ProjectParams>("/api/projects/:id/config/agent-context", async (req) => {
    const block = blockOrNull(req, ProjectAgentContextSchema);
    return saveSetting(app, () => saveProjectAgentContext({ store, projectConfig }, req.params.id, block));
  });

  // This repo's load cap and browser artifact-cache budgets. Whole-block
  // replace; a `null` body removes the block (inherit the app values).
  app.put<ProjectParams>("/api/projects/:id/config/retention", async (req) => {
    const block = blockOrNull(req, ProjectRetentionSchema);
    return saveSetting(app, () => saveProjectRetention({ store, projectConfig }, req.params.id, block));
  });

  // This project's sidebar layout, whole. A `null` body removes it, and the app's applies again.
  app.put<ProjectParams>("/api/projects/:id/config/sidebar", async (req) => {
    const layout = blockOrNull(req, SidebarBody);
    return saveSetting(app, () => saveProjectSidebar({ store, projectConfig }, req.params.id, layout));
  });

  // Delete one file (or skill directory) from the project's config dir. `rel` is
  // relative to that dir and traversal-guarded, so this endpoint can only ever
  // reach inside `.dispatch/` — never the rest of the repo.
  app.delete<ProjectParams>("/api/projects/:id/config/item", async (req) => {
    const rel = safeArchivePath(parseQuery(req, ItemQuery).rel);
    if (!rel) throw new ValidationError("invalid path");
    await projectOr404(store, req.params.id);
    const sourceDir = projectConfig.get(req.params.id)?.sourceDir;
    if (!sourceDir) throw new ProjectConfigError("project has no config dir");
    // The manifest is the config — deleting it orphans everything else. Edit it
    // (or remove the whole dir) instead.
    if (rel === "project.yaml") throw new ProjectConfigError("refusing to delete project.yaml");
    // `safeArchivePath` already keeps `rel` inside. Checked again on the finished
    // path because CodeQL follows this form and not that one, and this is a
    // recursive delete of a path the caller named.
    const base = resolve(sourceDir);
    const target = resolve(base, rel);
    if (!target.startsWith(base + sep)) throw new ValidationError("invalid path");
    await rm(target, { recursive: true, force: true }).catch((err: unknown) => {
      throw fileFault("delete", rel, err);
    });
    return projectConfig.reload(req.params.id);
  });

  app.post<ProjectParams>("/api/projects/:id/config/reload", async (req) => {
    await projectOr404(store, req.params.id);
    return projectConfig.reload(req.params.id);
  });

  // Scaffold a `.dispatch/` from the project's `.data` record. `force`
  // rewrites an existing one; otherwise an existing dir is left untouched
  // (`created: false`) and just reloaded.
  app.post<ProjectParams>("/api/projects/:id/config/scaffold", async (req) => {
    const { force } = parseBody(req, ScaffoldBody);
    return found(await projectConfigArchive.scaffold(req.params.id, { force: force === true }));
  });

  // Move the config dir between the repo and the install's own config root,
  // copying the tree across so nothing is stranded. Idempotent: asking for the
  // location a project is already pinned to just reloads.
  app.post<ProjectParams>("/api/projects/:id/config/location", async (req) => {
    const { location } = parseBody(req, LocationBody);
    return found(await projectConfigArchive.relocate(req.params.id, location));
  });

  // Export the project's `.dispatch/` as a `.dispatch` zip (binary download).
  app.get<ProjectParams>("/api/projects/:id/config/export", async (req, reply) => {
    const out = found(await projectConfigArchive.exportArchive(req.params.id));
    reply.header("content-type", "application/zip");
    reply.header("content-disposition", `attachment; filename="${out.filename}"`);
    return reply.send(out.buffer);
  });

  // Import an archive (base64 in the JSON body) into the project's
  // `.dispatch/`, then reload. Overlays existing files; path-guarded.
  app.post<ProjectParams>("/api/projects/:id/config/import", async (req) => {
    const { data } = parseBody(req, ImportBody);
    const buffer = Buffer.from(/^data:[^;,]*;base64,(.*)$/s.exec(data)?.[1] ?? data, "base64");
    if (!buffer.length) throw new ValidationError("empty archive");
    return found(await projectConfigArchive.importArchive(req.params.id, buffer));
  });
}
