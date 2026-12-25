/**
 * REST for the tracked-PR catalog.
 *   GET  /api/prs?scope=&projectId=&chatId=&q=&since=&limit= → PrRosterRow[]
 *   GET  /api/prs/checks?key=                                → CheckRun[]
 *   POST /api/prs/refresh {key}                              → PrRecord (poll now)
 *
 * The GET is a pure read of `.data/prs.json` — no GitHub call, ever. That is the
 * point of the catalog: the old project overlay ran `gh pr list` on every open
 * and so could not render until the network answered. Clients hydrate from this
 * ONCE and then follow `pr-record-update` on the socket.
 *
 * Filtering goes through the same `RegistryQuery` predicate as `/api/worktrees`
 * and `/api/terminals`, so what a human filters for in the Workspace view and
 * what a programmatic caller asks for are the same question.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HttpError, parseRegistryQuery, prRosterRow } from "@dispatch/shared";
import { parseBody, parseQuery, requiredText } from "../http/validate.js";

const OnePr = z.object({ key: requiredText });

export function registerPrRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { prRegistry } = app.services;

  app.get("/api/prs", async (req) =>
    (await prRegistry.list(parseRegistryQuery(req.query as Record<string, unknown>))).map(prRosterRow),
  );

  // What the roster leaves out of a settled PR: see pr-roster.ts.
  app.get("/api/prs/checks", async (req) => {
    const rec = await store.getPrRecord(parseQuery(req, OnePr).key);
    if (!rec) throw new HttpError(404, "PR not tracked");
    return rec.checks;
  });

  // Poll ONE row on demand — the catalog's per-row "check now". Without it the
  // only way to force a refresh is to wait out the adaptive cadence, which for a
  // parked PR is ten minutes; a roster you can't refresh is a roster you stop
  // trusting. A `gh` that fails is not an error here: the row says so itself,
  // in `pollError`.
  app.post("/api/prs/refresh", async (req) => {
    const rec = await prRegistry.refresh(parseBody(req, OnePr).key);
    if (!rec) throw new HttpError(404, "PR not tracked");
    return rec;
  });
}
