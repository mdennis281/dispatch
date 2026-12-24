/**
 * What a failed request becomes here, and how its id gets to the screen.
 *
 * The server puts a request id on every reply, the same id as that request's
 * line in `server.log`. It used to stop at `fetch`: seven modules each read
 * `{ error }` off a failed response, threw the words, and dropped the rest, so
 * "Something went wrong, the server log has the details" named no line to read.
 */
import { REQUEST_ID_HEADER } from "@dispatch/shared";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public detail?: unknown,
    /** The `reqId` of its line in the server log: `dispatch logs --req <id>`. */
    public requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** A non-2xx response as an {@link ApiError}, in the server's words when it sent some. */
export async function failureOf(
  res: Response,
  opts: {
    /** The request's method, GET when absent: it decides whether the id leads anywhere. */
    method?: string;
    /** Said when the server gave no reason. */
    fallback?: string;
    /** Said whatever the server gave: for a caller whose own words are the better ones. */
    message?: string;
  } = {},
): Promise<ApiError> {
  let detail: unknown;
  try {
    detail = await res.json();
  } catch {
    /* non-JSON error body */
  }
  const body = (detail && typeof detail === "object" ? detail : {}) as { error?: unknown; requestId?: unknown };
  const message = opts.message ??
    ((body.error ? String(body.error) : opts.fallback || res.statusText) || `HTTP ${res.status}`);
  const requestId = typeof body.requestId === "string"
    ? body.requestId
    : res.headers.get(REQUEST_ID_HEADER) ?? undefined;
  remember(message, res.status, opts.method ?? "GET", requestId);
  return new ApiError(res.status, message, detail, requestId);
}

/* ------------------------------------------------- from words back to an id */

/**
 * The id behind each failure's words, for the last few failures.
 *
 * By the words because the words are what the screens keep: every toast and
 * inline error is handed a string, some eighty call sites of `e.message`. Two
 * requests that fail with the same words share the newer id, and either one's
 * line explains them.
 */
const recent = new Map<string, string>();
const RECENT_MAX = 50;

/**
 * Whether an id is worth showing. Only when the log has a line for it at the
 * default level (request-log.ts: every 5xx, and a refused write), and not for a
 * 400: that is about what was just typed, and the words are the whole answer.
 */
function leadsSomewhere(status: number, method: string): boolean {
  return status >= 500 || (method !== "GET" && status > 401);
}

function remember(message: string, status: number, method: string, requestId: string | undefined): void {
  // Deleted first either way: re-adding keeps the map in age order, and these
  // words must not keep an id that belongs to an earlier failure.
  recent.delete(message);
  if (!requestId || !leadsSomewhere(status, method)) return;
  recent.set(message, requestId);
  if (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
}

/** The request behind an error on screen, whether `text` is its words or ends in them ("Test failed: …"). */
export function requestIdFor(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const exact = recent.get(text);
  if (exact) return exact;
  for (const [message, id] of [...recent].reverse()) {
    if (text.endsWith(`: ${message}`)) return id;
  }
  return undefined;
}
