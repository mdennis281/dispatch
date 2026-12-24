/**
 * The server log over HTTP, for the in-app viewer. OWNER ONLY.
 *
 *   GET /api/logs?level=&scope=&chat=&project=&req=&since=&until=&q=&limit=
 *       → { records, truncated, cursor, dataDir }      the newest matches, oldest first
 *   GET /api/logs?after=<cursor>&…filters              → { records, cursor, reset? }   the live tail
 *   GET /api/logs/files                                → LogFileInfo[]
 *   GET /api/logs/level                                → LogLevelState
 *   PUT /api/logs/level  { spec | null, forMs? }       → LogLevelState
 *
 * Owner only, not merely signed-in: the log is the instance's own diagnostics —
 * every chat's and project's ids, paths on the owner's disk, which repos and
 * remotes the server touches — not a view of any one project, which is what a
 * viewer or member account is scoped to. Viewers are also refused by the
 * global gate (viewer-policy.ts lists these GETs) so a role check forgotten
 * here would still not open it to them; integration tokens never reach any
 * route outside `/api/integration/` at all.
 *
 * Reads the FILES, via the same reader as `dispatch logs`, so the viewer and
 * the CLI cannot disagree about what the log says.
 */
import type { FastifyInstance } from "fastify";
import {
  LOG_OVERRIDE_DEFAULT_MS,
  LogLevelUpdateSchema,
  isLogLevel,
  parseLogTime,
  type LogFilter,
} from "@dispatch/shared";
import { listLogFiles, readLogRecords, readLogSince } from "@dispatch/cli/core";
import { InvalidLevelSpecError, logLevelState, setLogLevelOverride } from "../log.js";
import { refuseBelowRole } from "./role-gate.js";

const LOG_REFUSALS = {
  token: "Integration tokens cannot read the server log.",
  insufficient: "Only the owner can read the server log.",
};

interface LogQuery {
  level?: string;
  scope?: string;
  chat?: string;
  project?: string;
  req?: string;
  since?: string;
  until?: string;
  q?: string;
  limit?: string;
  after?: string;
}

/** The query string as a filter, or the reason it isn't one. */
function filterOf(q: LogQuery): LogFilter | { error: string } {
  const filter: LogFilter = {};
  if (q.level) {
    const level = q.level.toLowerCase();
    if (!isLogLevel(level)) return { error: `level must be debug, info, warn or error` };
    filter.level = level;
  }
  if (q.scope) {
    const scopes = q.scope.split(",").map((s) => s.trim()).filter(Boolean);
    if (scopes.length) filter.scopes = scopes;
  }
  if (q.chat) filter.chatId = q.chat;
  if (q.project) filter.projectId = q.project;
  if (q.req) filter.reqId = q.req;
  for (const key of ["since", "until"] as const) {
    const raw = q[key];
    if (!raw) continue;
    const t = parseLogTime(raw);
    if (t === null) return { error: `${key} must be a duration (1h, 30m) or a date` };
    filter[key] = t;
  }
  if (q.q) filter.text = q.q.slice(0, 200);
  return filter;
}

export function registerLogRoutes(app: FastifyInstance): void {
  const dataDir = (): string => app.cm.config.dataDir;

  app.get<{ Querystring: LogQuery }>("/api/logs", async (req, reply) => {
    if (refuseBelowRole(req, reply, "owner", LOG_REFUSALS)) return reply;
    const filter = filterOf(req.query ?? {});
    if ("error" in filter) return reply.code(400).send({ error: filter.error });
    if (req.query.after) {
      return readLogSince(dataDir(), req.query.after, filter);
    }
    const limit = Number.parseInt(req.query.limit ?? "", 10);
    const result = await readLogRecords(dataDir(), {
      ...filter,
      limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 2_000) : 300,
    });
    return { ...result, dataDir: dataDir() };
  });

  app.get("/api/logs/files", async (req, reply) => {
    if (refuseBelowRole(req, reply, "owner", LOG_REFUSALS)) return reply;
    return listLogFiles(dataDir());
  });

  app.get("/api/logs/level", async (req, reply) => {
    if (refuseBelowRole(req, reply, "owner", LOG_REFUSALS)) return reply;
    return logLevelState();
  });

  app.put("/api/logs/level", async (req, reply) => {
    if (refuseBelowRole(req, reply, "owner", LOG_REFUSALS)) return reply;
    const parsed = LogLevelUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "expected { spec, forMs? }" });
    try {
      return await setLogLevelOverride(dataDir(), parsed.data.spec, parsed.data.forMs ?? LOG_OVERRIDE_DEFAULT_MS);
    } catch (err) {
      if (err instanceof InvalidLevelSpecError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });
}
