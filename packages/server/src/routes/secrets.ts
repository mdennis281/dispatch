/**
 * REST for the secret store.
 *
 *   GET    /api/secrets[?projectId]  → { secrets: (SecretSummary & { usedBy })[], missing }
 *   PUT    /api/secrets              → SecretPut → { secret: SecretSummary, refresh }
 *   DELETE /api/secrets              → SecretDelete → { deleted, refresh }
 *
 * WRITE-ONLY. A value goes in on a PUT and nothing ever returns it — not this
 * route, not the MCP tools — so a hijacked browser session can replace a key but
 * never read one it didn't already have. Same stance as `/api/reviewer`.
 *
 * A save or delete REFRESHES before answering, so the report the caller gets is
 * what actually happened, and a `secret_request` card that saved through here
 * can hand the agent the same report (see `SecretRefresher.lastReport`).
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import {
  SecretDeleteSchema,
  SecretPutSchema,
  type SecretSummary,
} from "@dispatch/shared";
import { optionalText, parseBody, parseQuery, ValidationError } from "../http/validate.js";
import type { SecretKey } from "../services/secrets.js";

const ListQuery = z.object({ projectId: optionalText });

function keyOf(body: { name: string; scope: "project" | "global"; projectId?: string }): SecretKey {
  if (body.scope === "global") return { name: body.name, scope: "global" };
  if (!body.projectId) throw new ValidationError("projectId is required for a project secret");
  return { name: body.name, scope: "project", projectId: body.projectId };
}

export function registerSecretRoutes(app: FastifyInstance): void {
  const { secrets, secretRefresher, projectConfig } = app.services;

  app.get("/api/secrets", async (req) => {
    const { projectId } = parseQuery(req, ListQuery);
    const rows = await secrets.list(projectId);
    // Usage is per project; without one, attribute across every loaded project.
    const usedBy = (s: SecretSummary): string[] => {
      const projects = s.scope === "project" ? [s.projectId!] : projectId ? [projectId] : projectConfig.projectsReferencingSecret(s.name);
      return projects.flatMap((p) => projectConfig.secretConsumers(p, s.name).map((c) => `${p}:${c}`));
    };
    const have = new Set(rows.map((r) => r.name));
    const refs = projectId ? projectConfig.secretReferences(projectId) : {};
    return {
      secrets: rows.map((r) => ({ ...r, usedBy: usedBy(r) })),
      missing: Object.entries(refs)
        .filter(([name]) => !have.has(name))
        .map(([name, consumers]) => ({ name, usedBy: consumers.map((c) => `${projectId}:${c}`) })),
    };
  });

  app.put("/api/secrets", async (req) => {
    const body = parseBody(req, SecretPutSchema);
    const key = keyOf(body);
    const secret = await secrets.set(key, body.value);
    const refresh = await secretRefresher.refresh([key]);
    return { secret, refresh };
  });

  app.delete("/api/secrets", async (req) => {
    const key = keyOf(parseBody(req, SecretDeleteSchema));
    const deleted = await secrets.delete(key);
    const refresh = deleted ? await secretRefresher.refresh([key]) : null;
    return { deleted, refresh };
  });
}
