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
import {
  AuthoredKindSchema,
  AuthoredScopeSchema,
  type AuthoredKind,
} from "@dispatch/shared";
import { createAuthoringEditor } from "../services/mcp/authoring-editor.js";
import { parseFrontmatter } from "../services/project-config.js";
import { AuthoredConflictError } from "../services/authored-config.js";

interface WriteBody {
  body?: unknown;
  description?: unknown;
}

export function registerAuthoredRoutes(app: FastifyInstance): void {
  const editor = () => {
    const authored = app.services.authored;
    if (!authored) return null;
    return createAuthoringEditor({ authored, configPaths: null, getConfig: () => null });
  };
  const kindOf = (raw: string): AuthoredKind | null => {
    const parsed = AuthoredKindSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  };

  app.get<{ Params: { kind: string } }>("/api/authored/:kind", async (req, reply) => {
    const kind = kindOf(req.params.kind);
    if (!kind) return reply.code(400).send({ error: `Unknown kind "${req.params.kind}".` });
    const ed = editor();
    if (!ed) return [];
    return ed.list(kind);
  });

  app.get<{ Params: { kind: string; scope: string; name: string } }>(
    "/api/authored/:kind/:scope/:name",
    async (req, reply) => {
      const kind = kindOf(req.params.kind);
      const scope = AuthoredScopeSchema.safeParse(req.params.scope);
      if (!kind || !scope.success || scope.data === "project") {
        return reply.code(400).send({ error: "Unknown kind or scope." });
      }
      const found = await editor()?.read(kind, req.params.name, scope.data);
      if (!found) return reply.code(404).send({ error: `No ${scope.data} ${kind} named "${req.params.name}".` });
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
    },
  );

  app.put<{ Params: { kind: string; name: string }; Body: WriteBody }>(
    "/api/authored/:kind/:name",
    async (req, reply) => {
      const kind = kindOf(req.params.kind);
      if (!kind) return reply.code(400).send({ error: `Unknown kind "${req.params.kind}".` });
      const ed = editor();
      if (!ed) return reply.code(503).send({ error: "Authored config is unavailable on this server." });
      const { body, description } = req.body ?? {};
      if (typeof body !== "string" || !body.trim()) {
        return reply.code(400).send({ error: "body must be non-empty text." });
      }
      if (description !== undefined && typeof description !== "string") {
        return reply.code(400).send({ error: "description must be text." });
      }
      try {
        await ed.write({ kind, scope: "global", name: req.params.name, description, body });
      } catch (err) {
        // assertName's message is written for a human ("use lowercase letters…").
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
      const item = (await ed.list(kind)).find((i) => i.scope === "global" && i.name === req.params.name);
      return item ?? reply.code(500).send({ error: "Written, but not found on re-read." });
    },
  );

  // Customize: copy a shipped/plugin item into global, whole — see
  // AuthoredConfigService.customize for why this is not a PUT of the body.
  app.post<{ Params: { kind: string; name: string }; Body: { from?: unknown; plugin?: unknown } }>(
    "/api/authored/:kind/:name/customize",
    async (req, reply) => {
      const kind = kindOf(req.params.kind);
      const { from, plugin } = req.body ?? {};
      if (!kind || (from !== "shipped" && from !== "plugin")) {
        return reply.code(400).send({ error: "Customize needs a kind and from: shipped | plugin." });
      }
      const authored = app.services.authored;
      const source = (await authored.list(kind)).find(
        (i) =>
          i.scope === from &&
          i.name === req.params.name &&
          (from !== "plugin" || plugin === undefined || i.plugin === plugin),
      );
      if (!source) return reply.code(404).send({ error: `No ${from} ${kind} named "${req.params.name}".` });
      try {
        await authored.customize(kind, req.params.name, source.path);
      } catch (err) {
        const code = err instanceof AuthoredConflictError ? 409 : 400;
        return reply.code(code).send({ error: err instanceof Error ? err.message : String(err) });
      }
      const item = (await authored.list(kind)).find((i) => i.scope === "global" && i.name === req.params.name);
      return item ?? reply.code(500).send({ error: "Copied, but not found on re-read." });
    },
  );

  app.delete<{ Params: { kind: string; name: string } }>(
    "/api/authored/:kind/:name",
    async (req, reply) => {
      const kind = kindOf(req.params.kind);
      if (!kind) return reply.code(400).send({ error: `Unknown kind "${req.params.kind}".` });
      const ed = editor();
      if (!ed) return reply.code(404).send({ error: "Not found." });
      try {
        const removed = await ed.remove(kind, req.params.name, "global");
        return removed ? reply.code(204).send() : reply.code(404).send({ error: "Not found." });
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );
}
