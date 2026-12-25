/**
 * The server log over HTTP, for Settings → Server log. Owner only on the
 * server (routes/logs.ts); everyone else gets a 403 the section explains.
 *
 * Its own object rather than a group in `lib/api`: it was written while that
 * was one file past the size ratchet. Same `request`, so the same session and
 * the same `ApiError`.
 */
import type { LogFileInfo, LogLevelState, LogLevelUpdate, LogPage, LogTail } from "@dispatch/shared";
import { request } from "./api.js";

/** The filters `/api/logs` takes, as the viewer holds them. Empty means "any". */
export interface LogQuery {
  level?: string;
  /** Comma-separated; a scope covers its dotted children. */
  scope?: string;
  chat?: string;
  project?: string;
  /** A request id, as shown beside an error. */
  req?: string;
  /** `15m`, `1h`, `2d`, or an ISO time. */
  since?: string;
  q?: string;
  limit?: number;
}

/** A page as the route sends it: the reader's page plus which instance's data dir it read. */
export type LogPageResponse = LogPage & { dataDir: string };

function query(params: LogQuery & { after?: string }): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const logsApi = {
  /** The newest matches, oldest first. */
  page: (q: LogQuery, signal?: AbortSignal) =>
    request<LogPageResponse>("GET", `/api/logs${query(q)}`, undefined, { signal }),
  /** What was appended after `cursor` that matches the same filters. */
  tail: (cursor: string, q: LogQuery, signal?: AbortSignal) =>
    request<LogTail>("GET", `/api/logs${query({ ...q, limit: undefined, after: cursor })}`, undefined, { signal }),
  files: () => request<LogFileInfo[]>("GET", "/api/logs/files"),
  level: () => request<LogLevelState>("GET", "/api/logs/level"),
  /** Raise (or with `spec: null`, drop) the runtime override. It lapses on its own after `forMs`. */
  setLevel: (body: LogLevelUpdate) => request<LogLevelState>("PUT", "/api/logs/level", body),
};
