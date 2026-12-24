/**
 * App-level authored guidance over HTTP — the Settings → "Skills & personas"
 * page.
 *
 * Global skills, personas and instructions already existed: the broker injects
 * them and `mcp__dispatch-config__config_write` writes them. What didn't exist
 * was any way for the HUMAN to reach them. A project's settings listed global
 * personas read-only (editable only by spawning an agent), and global skills
 * appeared nowhere in the UI at all — so "edit my own global skill" meant
 * finding `<configDir>/global/skills/<name>/SKILL.md` on disk by hand.
 *
 *   GET    /api/authored/:kind                   → AuthoredItem[] (shipped, plugin, global)
 *   GET    /api/authored/:kind/:scope/:name      → { scope, path, description?, body }
 *   PUT    /api/authored/:kind/:name  { body, description? } → AuthoredItem (global)
 *   POST   /api/authored/:kind/:name/customize { from, plugin? } → AuthoredItem | 409
 *   DELETE /api/authored/:kind/:name             → 204 | 404 (global)
 *
 * Writes go through the SAME `createAuthoringEditor` binding the config tools
 * use, with no project — so an item written here and one written by an agent
 * land in the same file in the same format, and there is one place that knows
 * the layout. Only `global` is writable here: `project` has its own page, and
 * `shipped`/`plugin` are refused for the reason the tools refuse them (the next
 * upgrade or reinstall overwrites the file).
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { AuthoredKindSchema, AuthoredScopeSchema, HttpError } from "@dispatch/shared";
import { optionalText, parseBody, parseParams, requiredText } from "../http/validate.js";
import { createAuthoringEditor } from "../services/mcp/authoring-editor.js";
import { fileFault } from "../services/git-errors.js";
import { parseFrontmatter } from "../services/project-config.js";

const KindPath = z.object({ kind: AuthoredKindSchema });
const ItemPath = KindPath.extend({ name: z.string() });
// A project's own files have their own page, and its own routes.
const ScopedPath = ItemPath.extend({ scope: AuthoredScopeSchema.exclude(["project"]) });

const WriteBody = z.object({ body: requiredText, description: z.string().optional() });
const CustomizeBody = z.object({ from: z.enum(["shipped", "plugin"]), plugin: optionalText });

export function registerAuthoredRoutes(app: FastifyInstance): void {
  const { authored } = app.services;
  const editor = createAuthoringEditor({ authored, configPaths: null, getConfig: () => null });

  app.get("/api/authored/:kind", async (req) => editor.list(parseParams(req, KindPath).kind));

  app.get("/api/authored/:kind/:scope/:name", async (req) => {
    const { kind, scope, name } = parseParams(req, ScopedPath);
    const found = await editor.read(kind, name, scope);
    if (!found) throw noneNamed(scope, kind, name);
    // A skill's file is frontmatter + body, and the frontmatter is
    // REGENERATED on write (renderSkill). Handing the raw file to an editor
    // would have the save nest a second frontmatter block inside the body.
    if (kind === "skill") {
      let description: string | undefined;
      let body = found.text;
      try {
        const fm = parseFrontmatter(found.text);
        body = fm.body;
        if (typeof fm.data.description === "string") description = fm.data.description;
      } catch {
        /* malformed frontmatter: show the raw file rather than nothing */
      }
      return { scope: found.scope, path: found.path, description, body };
    }
    return { scope: found.scope, path: found.path, body: found.text };
  });

  app.put("/api/authored/:kind/:name", async (req) => {
    const { kind, name } = parseParams(req, ItemPath);
    const { body, description } = parseBody(req, WriteBody);
    await editor.write({ kind, scope: "global", name, description, body }).catch(faultOn("save", name));
    const item = (await editor.list(kind)).find((i) => i.scope === "global" && i.name === name);
    if (!item) throw new HttpError(500, "Written, but not found on re-read.");
    return item;
  });

  // Customize: copy a shipped/plugin item into global, whole — see
  // AuthoredConfigService.customize for why this is not a PUT of the body.
  app.post("/api/authored/:kind/:name/customize", async (req) => {
    const { kind, name } = parseParams(req, ItemPath);
    const { from, plugin } = parseBody(req, CustomizeBody);
    const source = (await authored.list(kind)).find(
      (i) => i.scope === from && i.name === name && (from !== "plugin" || !plugin || i.plugin === plugin),
    );
    if (!source) throw noneNamed(from, kind, name);
    await authored.customize(kind, name, source.path).catch(faultOn("save", name));
    const item = (await authored.list(kind)).find((i) => i.scope === "global" && i.name === name);
    if (!item) throw new HttpError(500, "Copied, but not found on re-read.");
    return item;
  });

  app.delete("/api/authored/:kind/:name", async (req, reply) => {
    const { kind, name } = parseParams(req, ItemPath);
    if (!(await editor.remove(kind, name, "global").catch(faultOn("delete", name)))) {
      throw noneNamed("global", kind, name);
    }
    return reply.code(204).send();
  });
}

const noneNamed = (scope: string, kind: string, name: string): HttpError =>
  new HttpError(404, `No ${scope} ${kind} named "${name}".`);

/** For a `catch`: what the OS refused to do with the item's file, in words. */
const faultOn = (verb: "save" | "delete", name: string) => (err: unknown): never => {
  throw fileFault(verb, name, err);
};
