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

/**
 * A non-2xx response as an {@link ApiError}, in the server's words when it sent
 * some, ending in the request id when that leads anywhere ({@link splitRequestId}).
 */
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
  const words = opts.message ??
    ((body.error ? String(body.error) : opts.fallback || res.statusText) || `HTTP ${res.status}`);
  const requestId = typeof body.requestId === "string"
    ? body.requestId
    : res.headers.get(REQUEST_ID_HEADER) ?? undefined;
  const shown = requestId && leadsSomewhere(res.status, opts.method ?? "GET");
  return new ApiError(res.status, shown ? `${words} (request ${requestId})` : words, detail, requestId);
}

/* ------------------------------------------------- the id, inside the words */

/**
 * Whether an id is worth showing. Only when the log has a line for it at the
 * default level (request-log.ts: every 5xx, and a refused write), and not for a
 * 400: that is about what was just typed, and the words are the whole answer.
 */
function leadsSomewhere(status: number, method: string): boolean {
  return status >= 500 || (method !== "GET" && status > 401);
}

const ID_AT_END = / \(request ([\w-]{6,64})\)$/;

/**
 * An error's text as a screen should show it: the words, and the request id apart.
 *
 * The id travels IN the message because the message is what the screens keep:
 * every toast and inline error is handed a string, some eighty call sites of
 * `e.message`. Looking the id up by the words instead mixed failures up. Every
 * unexpected 500 says the same thing, so an older error showed a newer one's id.
 * It also means a place that prints the message plainly still shows the id.
 */
export function splitRequestId(message: string): { text: string; requestId?: string };
export function splitRequestId(message: string | undefined): { text?: string; requestId?: string };
export function splitRequestId(message: string | undefined): { text?: string; requestId?: string } {
  const m = message ? ID_AT_END.exec(message) : null;
  return m ? { text: message!.slice(0, m.index), requestId: m[1] } : { text: message };
}
