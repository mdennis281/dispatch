/**
 * REST for outbound webhook subscriptions.
 *
 *   GET    /api/webhooks                              → subscriptions (secret stripped)
 *   POST   /api/webhooks                              → create; the ONE response that carries the secret
 *   PUT    /api/webhooks/:id                          → partial update; echoes a rotated secret
 *   DELETE /api/webhooks/:id                          → remove the subscription and its delivery log
 *   POST   /api/webhooks/:id/test                     → fire a synthetic delivery, return it after attempt 1
 *   GET    /api/webhooks/:id/deliveries?limit         → newest-first delivery log
 *   POST   /api/webhooks/:id/deliveries/:d/redeliver  → send a settled delivery again
 *
 * The caller is read off `req.authIdentity`. A browser session may do
 * anything; an integration token (workstream B) needs `webhooks:manage`, is
 * bounded by its other scopes, and sees only subscriptions it created — all of
 * which `services/webhook-policy.ts` decides. The bodies are read in the
 * service, not here: what a caller may set depends on who it is.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as z from "zod";
import { parseQuery, queryNumber } from "../http/validate.js";
import { callerFromIdentity } from "../services/webhook-policy.js";

const DeliveriesQuery = z.object({ limit: queryNumber({ min: 1, int: true }) });

export function registerWebhookRoutes(app: FastifyInstance): void {
  const { webhooks } = app.services;
  const caller = (req: FastifyRequest) => callerFromIdentity(req.authIdentity);

  app.get("/api/webhooks", async (req) => webhooks.list(caller(req)));

  app.post("/api/webhooks", async (req, reply) => reply.code(201).send(await webhooks.create(caller(req), req.body)));

  app.put<{ Params: { id: string } }>("/api/webhooks/:id", async (req) =>
    webhooks.update(caller(req), req.params.id, req.body));

  app.delete<{ Params: { id: string } }>("/api/webhooks/:id", async (req, reply) => {
    await webhooks.remove(caller(req), req.params.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/webhooks/:id/test", async (req) =>
    webhooks.test(caller(req), req.params.id));

  app.get<{ Params: { id: string } }>("/api/webhooks/:id/deliveries", async (req) => {
    const { limit } = parseQuery(req, DeliveriesQuery);
    return webhooks.deliveries(caller(req), req.params.id, limit ?? 100);
  });

  app.post<{ Params: { id: string; d: string } }>("/api/webhooks/:id/deliveries/:d/redeliver", async (req) =>
    webhooks.redeliver(caller(req), req.params.id, req.params.d));
}
