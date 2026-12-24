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
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as z from "zod";
import {
  LOG_LEVELS,
  LOG_OVERRIDE_DEFAULT_MS,
  LogLevelUpdateSchema,
  parseLogTime,
  type LogFilter,
} from "@dispatch/shared";
import { listLogFiles, readLogRecords, readLogSince } from "@dispatch/cli/core";
import { optionalText, parseBody, parseQuery, queryNumber } from "../http/validate.js";
import { logLevelState, setLogLevelOverride } from "../log.js";
import { requireRole } from "./role-gate.js";

const ownerOnly = (req: FastifyRequest): void => requireRole(req, "owner", {
  token: "Integration tokens cannot read the server log.",
  insufficient: "Only the owner can read the server log.",
});

const DEFAULT_RECORDS = 300;
const MAX_RECORDS = 2_000;
const MAX_TEXT = 200;

/** A moment, as `dispatch logs` takes one: how long ago, or a date. */
const logTime = optionalText.transform((raw, ctx): number | undefined => {
  if (raw === undefined) return undefined;
  const at = parseLogTime(raw);
  if (at !== null) return at;
  ctx.addIssue({ code: "custom", message: "must be a duration (1h, 30m) or a date" });
  return z.NEVER;
});

const LogQuery = z.object({
  level: optionalText.transform((v) => v?.toLowerCase()).pipe(z.enum(LOG_LEVELS).optional()),
  scope: optionalText,
  chat: optionalText,
  project: optionalText,
  req: optionalText,
  since: logTime,
  until: logTime,
  q: optionalText,
  limit: queryNumber({ min: 1, int: true }),
  after: optionalText,
});

function filterOf(q: z.output<typeof LogQuery>): LogFilter {
  const scopes = q.scope?.split(",").map((s) => s.trim()).filter(Boolean);
  return {
    level: q.level,
    scopes: scopes?.length ? scopes : undefined,
    chatId: q.chat,
    projectId: q.project,
    reqId: q.req,
    since: q.since,
    until: q.until,
    text: q.q?.slice(0, MAX_TEXT),
  };
}

export function registerLogRoutes(app: FastifyInstance): void {
  const dataDir = (): string => app.cm.config.dataDir;

  app.get("/api/logs", async (req) => {
    ownerOnly(req);
    const query = parseQuery(req, LogQuery);
    const filter = filterOf(query);
    if (query.after) return readLogSince(dataDir(), query.after, filter);
    const limit = Math.min(query.limit ?? DEFAULT_RECORDS, MAX_RECORDS);
    return { ...(await readLogRecords(dataDir(), { ...filter, limit })), dataDir: dataDir() };
  });

  app.get("/api/logs/files", async (req) => {
    ownerOnly(req);
    return listLogFiles(dataDir());
  });

  app.get("/api/logs/level", async (req) => {
    ownerOnly(req);
    return logLevelState();
  });

  app.put("/api/logs/level", async (req) => {
    ownerOnly(req);
    const { spec, forMs } = parseBody(req, LogLevelUpdateSchema);
    return setLogLevelOverride(dataDir(), spec, forMs ?? LOG_OVERRIDE_DEFAULT_MS);
  });
}
