/**
 * REST CRUD for agent configs (custom instructions + permission profile).
 *   GET    /api/agents        → AgentConfig[]
 *   POST   /api/agents        → create (id defaulted)
 *   GET    /api/agents/:id     → AgentConfig | 404
 *   PUT    /api/agents/:id     → merge
 *   DELETE /api/agents/:id     → 204
 */
import type { FastifyInstance } from "fastify";
import { nanoid } from "nanoid";
import { AgentConfigSchema, HttpError } from "@dispatch/shared";
import { AnyFields, optionalText, parseBody, parseMerged } from "../http/validate.js";
import { mergeById } from "../services/project-config.js";

const NewAgent = AgentConfigSchema.extend({ id: optionalText });

export function registerAgentRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { projectConfig } = app.services;

  // Merge config-sourced agents (from any project's `.dispatch/agents/`)
  // OVER the `.data` store — the repo config wins on id collision — so the
  // composer's agent picker (and the broker) see the config-authored ones.
  app.get("/api/agents", async () =>
    mergeById(projectConfig.configAgents(), await store.listAgents()),
  );

  app.post("/api/agents", async (req, reply) => {
    const { id = nanoid(), createdAt = Date.now(), ...agent } = parseBody(req, NewAgent);
    return reply.code(201).send(await store.saveAgent({ ...agent, id, createdAt }));
  });

  app.get<{ Params: { id: string } }>("/api/agents/:id", async (req) => {
    const agent = await store.getAgent(req.params.id);
    if (!agent) throw new HttpError(404, "agent not found");
    return agent;
  });

  app.put<{ Params: { id: string } }>("/api/agents/:id", async (req) => {
    const fields = parseBody(req, AnyFields);
    const existing = await store.getAgent(req.params.id);
    return store.saveAgent(parseMerged({ ...existing, ...fields, id: req.params.id }, AgentConfigSchema));
  });

  app.delete<{ Params: { id: string } }>(
    "/api/agents/:id",
    async (req, reply) => {
      await store.deleteAgent(req.params.id);
      return reply.code(204).send();
    },
  );
}
