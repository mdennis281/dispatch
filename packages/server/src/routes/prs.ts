/**
 * REST for the tracked-PR catalog.
 *   GET  /api/prs?scope=&projectId=&chatId=&q=&since=&limit= → PrRosterRow[]
 *   GET  /api/prs/listed?projectId=&all=                     → PrRosterRow[]
 *   GET  /api/prs/rows?keys=a,b                              → PrRosterRow[]
 *   GET  /api/prs/checks?key=                                → CheckRun[]
 *   POST /api/prs/refresh {key}                              → PrRecord (poll now)
 *
 * Every GET is a pure read of the server's own table — no GitHub call, ever. That
 * is the point of the catalog: the old project overlay ran `gh pr list` on every
 * open and so could not render until the network answered. A client reads `listed`
 * on each connect, follows `pr-record-update` on the socket, and reads what
 * `listed` leaves out when something shows it.
 *
 * Filtering goes through the same `RegistryQuery` predicate as `/api/worktrees`
 * and `/api/terminals`, so what a human filters for in the Workspace view and
 * what a programmatic caller asks for are the same question.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HttpError, parseRegistryQuery, PR_ROWS_MAX, prRosterRow } from "@dispatch/shared";
import { parseBody, parseQuery, requiredText } from "../http/validate.js";
import { listCappedChats, loadCapDeps } from "../services/chat-load-cap.js";
import { prsBesideChats } from "../services/listed-prs.js";
import { ChatListQuery } from "./chats.js";

const OnePr = z.object({ key: requiredText });
const SomePrs = z.object({
  keys: requiredText
    .transform((raw) => raw.split(","))
    .refine((keys) => keys.length <= PR_ROWS_MAX, { error: `must name at most ${PR_ROWS_MAX} PRs` }),
});

export function registerPrRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { prRegistry } = app.services;

  app.get("/api/prs", async (req) =>
    (await prRegistry.list(parseRegistryQuery(req.query as Record<string, unknown>))).map(prRosterRow),
  );

  // The PRs that go with `GET /api/chats` asked the same way.
  const capDeps = loadCapDeps(app.services);
  app.get("/api/prs/listed", async (req) => {
    const [records, chats] = await Promise.all([
      prRegistry.list(),
      listCappedChats(store, capDeps, parseQuery(req, ChatListQuery)),
    ]);
    return prsBesideChats(records, chats).map(prRosterRow);
  });

  // By key, for what a screen shows and `listed` left out. One the catalog does not
  // have is absent from the answer, which is how a client learns that.
  app.get("/api/prs/rows", async (req) => {
    const records = await Promise.all(parseQuery(req, SomePrs).keys.map((key) => store.getPrRecord(key)));
    return records.flatMap((record) => (record ? [prRosterRow(record)] : []));
  });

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
