/**
 * Resource routes — what Dispatch is costing, at three levels of detail.
 *
 * SPLIT INTO THREE ENDPOINTS ON PURPOSE, because they cost wildly different
 * amounts and the client polls them at wildly different rates:
 *
 *   GET /api/resources/system   ~0.2 ms  — no subprocess at all. The header
 *                                          widget, every few seconds.
 *   GET /api/resources           ~50 ms  — needs the process table (shared and
 *                                          cached, so usually free). The
 *                                          Resources page, while it is open.
 *   GET /api/resources/chat/:id            — the per-process drill-down, only
 *                                          when a row is expanded.
 *   GET /api/resources/processes           — every process Dispatch started,
 *                                          with its chat or with none.
 *   GET /api/resources/history             — any of it over time, from what was
 *                                          recorded. Read on a worker thread.
 *   POST /api/resources/processes/stop     — stop single processes by id.
 *
 * Folding the first into the second would make the cheap glance pay the
 * expensive scan's price, which is the specific mistake this feature exists to
 * avoid: a resource monitor must not be a meaningful consumer of resources.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { MAX_USAGE_BUCKETS, USAGE_GROUP_BY, type UsageQuery } from "@dispatch/shared";
import { optionalText, parseBody, parseQuery, queryFlag, queryNumber, requiredText } from "../http/validate.js";
import { MetricsReadAborted } from "../services/metrics-reader.js";

const SnapshotQuery = z.object({ fresh: queryFlag.default(false) });

const time = queryNumber({ min: 0 }).pipe(z.number({ error: "required" }));
const HistoryQuery = z.object({
  from: time,
  to: time,
  projectId: optionalText,
  // `?chatIds=a&chatIds=b` and `?chatIds=a,b` both read naturally, and an id has no comma.
  chatIds: z.union([z.string(), z.array(z.string())]).optional()
    .transform((v) => v === undefined ? undefined : [v].flat().flatMap((s) => s.split(",")).filter(Boolean)),
  groupBy: z.enum(USAGE_GROUP_BY, { error: `must be one of ${USAGE_GROUP_BY.join(", ")}` }),
  buckets: queryNumber({ min: 1, max: MAX_USAGE_BUCKETS, int: true }),
}).refine((q) => q.to > q.from, { path: ["to"], error: "must be after from" });

/** A page of processes at most; nobody picks more by hand. */
const StopBody = z.object({ ids: z.array(requiredText).min(1, "required").max(500) });

export function registerResourceRoutes(app: FastifyInstance): void {
  const { resources, resourceHistory, chatProcesses } = app.services;

  // The whole machine. Deliberately reads NOTHING from the process table, so
  // it is safe to poll on a human-visible cadence.
  app.get("/api/resources/system", async () => resources.system());

  // System + Dispatch's tree + every chat.
  //
  // `?fresh=1` forces a new process-table scan rather than serving the shared
  // cache. The Reload button on the Resources page sends it — without it a
  // click inside the 10 s TTL returns a byte-identical answer, which reads as
  // a broken button. The automatic poll deliberately does NOT send it.
  app.get("/api/resources", async (req) => resources.snapshot(parseQuery(req, SnapshotQuery).fresh));

  // The same sweep as the snapshot, one entry per process.
  app.get("/api/resources/processes", async (req) => resources.processes(parseQuery(req, SnapshotQuery).fresh));

  // What was recorded over a window, added up per project, chat, role or process.
  app.get("/api/resources/history", async (req, reply) => {
    const query: UsageQuery = parseQuery(req, HistoryQuery);
    const gone = new AbortController();
    reply.raw.once("close", () => gone.abort());
    try {
      return await resourceHistory.report(query, gone.signal);
    } catch (err) {
      if (!(err instanceof MetricsReadAborted)) throw err;
      return reply.hijack(); // Nobody is left to answer.
    }
  });

  // For a person picking out one process. Everything a chat holds is the kill
  // button's job, and that one stops its session properly first.
  app.post("/api/resources/processes/stop", async (req) => chatProcesses.stopProcesses(parseBody(req, StopBody).ids));

  // Every process one chat holds. Separate from the snapshot because it is
  // per-row detail nobody needs until they open a row, and returning it for
  // every chat would mean shipping the whole process table to the browser.
  app.get<{ Params: { id: string } }>(
    "/api/resources/chat/:id",
    async (req) => resources.chatDetail(req.params.id),
  );
}
