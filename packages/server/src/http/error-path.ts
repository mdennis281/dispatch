/**
 * The one place a failure becomes an HTTP answer.
 *
 *  - `HttpError` (packages/shared/src/http-error.ts) carries its own status, so
 *    a route throws, or lets its service throw, and writes no catch.
 *  - Fastify's own refusals (a body over the limit, a content type nothing
 *    parses, a malformed URL) keep their 4xx and their sentence.
 *  - Everything else is a fault: 500, a fixed sentence and the request's id.
 *    The stack goes to `server.log` under `http`, on the line with that id.
 *
 * ── What this replaced ──────────────────────────────────────────────────────
 * There was no error handler, so an escaped error got Fastify's envelope,
 * `{ statusCode, error: "Bad Request", message }`. The client reads `.error`,
 * so a person saw the status phrase and never the reason. To avoid it, routes
 * caught everything themselves, and a handler that catches and sends its own
 * 500 leaves no stack anywhere: that is how "unable to complete request" could
 * be reported by a person and have no trace on the server.
 *
 * ── The request id ──────────────────────────────────────────────────────────
 * Fastify numbered requests `req-1`, `req-2`, … from every boot, so the same id
 * named a different request after each restart, in a log that outlives restarts.
 * {@link newRequestId} is random instead. It is the `reqId` in the log, the
 * `x-request-id` header on every reply, and `requestId` in an error body.
 */
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { HttpError, REQUEST_ID_HEADER, type ApiErrorBody } from "@dispatch/shared";
import { noteRequestError } from "../request-log.js";
import { hangUpRefused } from "../upgrade-sockets.js";

/** What a person is told about a fault. The id beside it is what finds the reason. */
export const UNEXPECTED_ERROR_MESSAGE = "Something went wrong inside Dispatch. The server log has the details.";

/**
 * Ten hex digits: unique across restarts, and short enough to read off a phone
 * and type. A client cannot choose it (Fastify's `requestIdHeader` stays off),
 * or one caller could file its requests under another's id.
 */
export function newRequestId(): string {
  return randomBytes(5).toString("hex");
}

/**
 * A 4xx that the framework raised, or null.
 *
 * Fastify and its plugins name theirs `FST_…`. `@fastify/static` also passes on
 * errors from `send` (an unsatisfiable range, a failed precondition), which
 * follow the http-errors convention: `expose` is true only on the ones meant
 * for the client. A bare `status`/`statusCode` is NOT enough, see http-error.ts.
 */
function frameworkRefusal(err: unknown): { status: number; error: string } | null {
  if (!(err instanceof Error)) return null;
  const { code, statusCode, expose } = err as { code?: unknown; statusCode?: unknown; expose?: unknown };
  if (typeof statusCode !== "number" || statusCode < 400 || statusCode > 499) return null;
  const known = (typeof code === "string" && code.startsWith("FST_")) || expose === true;
  return known ? { status: statusCode, error: err.message } : null;
}

/** The status and body for anything a request can throw. */
export function answerFor(err: unknown): { status: number; body: ApiErrorBody } {
  if (err instanceof HttpError && err.status >= 400 && err.status <= 599) {
    // `error` first, as every hand-written reply had it, and still the message
    // if a class ever names its own `error` in the detail.
    return { status: err.status, body: Object.assign({ error: "" }, err.detail, { error: err.message }) };
  }
  const refused = frameworkRefusal(err);
  if (refused) return { status: refused.status, body: { error: refused.error } };
  return { status: 500, body: { error: UNEXPECTED_ERROR_MESSAGE } };
}

function sendFailure(err: unknown, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  // Fastify's `onError` hook does not run for a handler that sends a body of its
  // own, so the request log is handed the error here. Without this every 500
  // would be logged with its status and no stack.
  noteRequestError(req, err);
  const { status, body } = answerFor(err);
  return reply.code(status).send(body);
}

/** Add the id to an error body that lacks one; anything else is returned untouched. */
function withRequestId(payload: unknown, id: string): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const body = payload as Record<string, unknown>;
  if (typeof body.error !== "string" || body.requestId !== undefined) return payload;
  return { ...body, requestId: id };
}

/**
 * `frameworkErrors` for the Fastify constructor: a URL that cannot be decoded,
 * or a path segment over the router's limit. These never reach a route, so no
 * hook runs for them and the header and the id are written by hand.
 */
export function frameworkErrorReply(err: Error, req: FastifyRequest, reply: FastifyReply): void {
  const { status, body } = answerFor(err);
  // By hand for the same reason: a WebSocket asked for at such a URL is refused
  // here, and the hook that hangs up on a refused one never runs.
  reply.raw.once("finish", () => hangUpRefused(req, status, "not a usable address"));
  void reply.header(REQUEST_ID_HEADER, req.id).code(status).send({ ...body, requestId: req.id });
}

/**
 * Install the error path. Call before anything else that adds hooks: the id has
 * to be on a reply that the auth gate sends, too.
 *
 * `isContractPath` names the paths whose error BODIES are somebody else's
 * contract (the integration API, the OAuth exchange). They get the header only.
 */
export function registerErrorPath(
  app: FastifyInstance,
  opts: { isContractPath: (rawUrl: string) => boolean; ownsNotFound: boolean },
): void {
  app.addHook("onRequest", (req, reply, done) => {
    reply.header(REQUEST_ID_HEADER, req.id);
    done();
  });

  // A hook and not part of `sendFailure`, because most failures are still
  // `reply.code(4xx).send({ error })` written in a handler, and the id is as
  // useful on those.
  app.addHook("preSerialization", (req, reply, payload, done) => {
    done(null, reply.statusCode < 400 || opts.isContractPath(req.url)
      ? payload
      : withRequestId(payload, req.id));
  });

  app.setErrorHandler(sendFailure);

  // Under `pnpm dev` the not-found handler is the SPA fallback (dev-vite.ts),
  // and Fastify refuses a second one.
  if (opts.ownsNotFound) {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "Not found" }));
  }
}
