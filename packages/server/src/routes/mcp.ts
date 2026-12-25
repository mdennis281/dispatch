/**
 * MCP catalog endpoint — visualize every MCP tool a project's agents can call,
 * and switch any of them off.
 *
 *   GET /api/projects/:projectId/mcp[?fresh=1]        → McpCatalog
 *   PUT /api/projects/:projectId/mcp/:name/enabled    → McpCatalog
 *
 * The catalog returns the in-process "manager" server (its tools enumerated from
 * the same definitions the SDK registers), the BUNDLED servers Dispatch injects
 * on the project's behalf (the browser pair), and every external server on the
 * project's `mcpServers` config — each spawnable one probed over a short-timeout
 * `tools/list`. A bad server is reported `status:"error"`, never failing the
 * endpoint.
 *
 * How it is put together, and for how long it is remembered, is
 * services/mcp/project-mcp-catalog.ts; where a pin is kept is mcp-pins.ts there.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { optionalText, parseBody, parseQuery, queryFlag, requiredText } from "../http/validate.js";
import { ProjectMcpCatalog } from "../services/mcp/project-mcp-catalog.js";

const CatalogQuery = z.object({ fresh: queryFlag.default(false), harness: optionalText, model: optionalText });

/** `null`, or nothing, clears the pin. */
const pin = z.boolean({ error: "must be true, false or null" }).nullable().default(null);
/**
 * A runtime scope is meaningless without the runtime it pins, and a `model`
 * scope needs both halves — `goose/` would key a record nothing reads.
 */
const ToggleBody = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("app"), enabled: pin }),
  z.object({ scope: z.literal("project"), enabled: pin }),
  z.object({ scope: z.literal("harness"), enabled: pin, harness: requiredText, model: optionalText }),
  z.object({ scope: z.literal("model"), enabled: pin, harness: requiredText, model: requiredText }),
]);

type ProjectParams = { projectId: string };

export function registerMcpRoutes(app: FastifyInstance): void {
  const catalog = new ProjectMcpCatalog(app.services);

  app.get<{ Params: ProjectParams }>("/api/projects/:projectId/mcp", async (req) => {
    const { fresh, harness, model } = parseQuery(req, CatalogQuery);
    return catalog.read(req.params.projectId, harness ? { harness, ...(model ? { model } : {}) } : undefined, fresh);
  });

  /**
   * Pin one server on or off.
   *
   * Returns the freshly rebuilt catalog rather than an ack: the write changes
   * which servers get probed, so the client would have to re-fetch immediately
   * anyway — and a toggle that flips back on the next poll because the two
   * round-trips raced is exactly the bug this avoids.
   */
  app.put<{ Params: ProjectParams & { name: string } }>("/api/projects/:projectId/mcp/:name/enabled", async (req) =>
    catalog.pin(req.params.projectId, req.params.name, parseBody(req, ToggleBody)));
}
