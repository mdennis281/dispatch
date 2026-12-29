/**
 * How a failure becomes an HTTP answer.
 *
 * ── The convention ──────────────────────────────────────────────────────────
 * An error class a request can run into `extends HttpError` and passes its
 * status to `super`. That is all: a route lets it escape, and the server's one
 * error handler (`packages/server/src/http/error-path.ts`) answers it as
 * `{ error: message, ...detail, requestId }`.
 *
 * Before this there were about 36 error classes and ten per-file helpers
 * mapping them to statuses, so a new class meant editing every route file whose
 * service could throw it. Forgetting one sent Fastify's own envelope, whose
 * `error` is the status PHRASE, and the only field the client reads is `error`:
 * the person saw "Bad Request" instead of the reason.
 *
 * It is a class and not a `status` property on purpose. Plenty of errors that
 * are nobody's answer to a browser carry one: web-push's `statusCode` is what
 * Apple's push server said, and an HTTP client's `status` is the upstream's.
 * Only a class that says "this is what to answer" gets answered with.
 *
 * In shared because errors that live here (`RegistryQueryError`) reach routes
 * too, and because the client reads the same envelope.
 */

/** What a caught value says, whatever was thrown: `throw` takes strings and objects too. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The response header every reply carries, holding {@link ApiErrorBody.requestId}. */
export const REQUEST_ID_HEADER = "x-request-id";

/** The body of every non-2xx answer. A class's `detail` rides alongside at top level. */
export interface ApiErrorBody {
  /** What went wrong, in words meant for a person. */
  error: string;
  /**
   * The request's id, the `reqId` on its line in `server.log`:
   * `dispatch logs --req <id>` finds it. Absent on the integration API and the
   * OAuth exchange, whose bodies are public contracts. The header is on those too.
   */
  requestId?: string;
  [detail: string]: unknown;
}

export interface HttpErrorOptions {
  /** What this was thrown in place of. Logged, never sent. */
  cause?: unknown;
  /** Extra fields for the body, for a client that needs more than the words: a `code`, `expiredAt`, `errors`. */
  detail?: Record<string, unknown>;
  /**
   * What the server log keeps INSTEAD of `message`, for an error whose words
   * quote user content. git's failure message carries its whole command line,
   * and for `git commit -m` that is the commit message.
   */
  logMessage?: string;
}

export class HttpError extends Error {
  readonly detail?: Record<string, unknown>;
  readonly logMessage?: string;

  constructor(
    /** What the request is answered with, 400-599. */
    readonly status: number,
    message: string,
    options: HttpErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    // The subclass's own name without each one having to set it: it is what the
    // log line calls the failure, and half the classes never did.
    this.name = new.target.name;
    if (options.detail) this.detail = options.detail;
    if (options.logMessage !== undefined) this.logMessage = options.logMessage;
  }
}
