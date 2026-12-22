/**
 * `GET /api/integration/chats/:id/stream` — Server-Sent Events for ONE chat:
 * text as it is generated, rows as they land, status, and turn end. What goes
 * down the socket is `services/chat-stream.ts`; this file is the socket.
 *
 * Plain HTTP, not a WebSocket, for the caller it is built for: a server-side
 * `fetch` behind a token. SSE is a GET with a bearer header — no ticket
 * exchange (a WS ticket is a browser session's, and refused to tokens), no
 * upgrade a reverse proxy has to be configured for — and `Last-Event-ID` is
 * resume built into the protocol.
 *
 * RATE LIMIT. The gate counts a request on the way in, so an open stream is one
 * request against the token's 60 a minute however long it runs. That is the
 * point of the route. What bounds it instead is a concurrent cap per caller
 * (INTEGRATION_STREAM_MAX_PER_TOKEN) and a maximum age.
 *
 * AUTH is re-checked on every heartbeat — the token, its `chats:read` scope and
 * its project allowlist. The gate authenticates once, and a stream that
 * outlived its token's revocation (or narrowing) would be a reader nobody can
 * evict short of a restart.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import {
  ChatMessageSchema,
  INTEGRATION_STREAM_DEFAULT_KINDS,
  INTEGRATION_STREAM_HEARTBEAT_MS,
  INTEGRATION_STREAM_MAX_AGE_MS,
  INTEGRATION_STREAM_MAX_PER_TOKEN,
  INTEGRATION_STREAM_RETRY_MS,
  type ChatMessageKind,
  type IntegrationStreamEvents,
} from "@dispatch/shared";
import { ScopeFailure, projectAllowed, requireScope, sendScopeFailure } from "../services/integration-tokens.js";
import { ChatStreamConnection, parseStreamKinds } from "../services/chat-stream.js";

const ROW_KINDS = ChatMessageSchema.options.map((o) => o.shape.kind.value) as ChatMessageKind[];

/**
 * Bytes queued on a socket the client is not reading before the stream is cut.
 * The caller resumes from its cursor and loses nothing; the server does not
 * hold a slow reader's backlog in memory indefinitely.
 */
const MAX_UNREAD_BYTES = 4 * 1024 * 1024;

const queryBool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

const StreamQuery = z.object({
  /** Replay rows after this one — for a caller that has just read `GET …/messages`. */
  after: z.string().min(1).optional(),
  /** A cursor (a frame's `id`) for a client that cannot set `Last-Event-ID`. */
  cursor: z.string().min(1).optional(),
  kinds: z.string().optional(),
  thinking: queryBool.optional(),
});

/**
 * Read per connection, so a test can shorten them without fake timers — which
 * would also freeze the real socket the test is reading.
 */
export const streamTimings = {
  heartbeatMs: INTEGRATION_STREAM_HEARTBEAT_MS,
  maxAgeMs: INTEGRATION_STREAM_MAX_AGE_MS,
};

export function registerIntegrationStreamRoute(app: FastifyInstance): void {
  const { chatStream, store } = app.services;
  /** Every open stream's "end it now", for a graceful `end: shutdown`. */
  const open = new Set<(reason: IntegrationStreamEvents["end"]["reason"]) => void>();

  // preClose, not onClose: by onClose the server has force-closed every
  // connection, and the caller would see a reset socket instead of a reason.
  app.addHook("preClose", (done) => {
    for (const end of [...open]) end("shutdown");
    done();
  });

  app.get<{ Params: { id: string } }>("/api/integration/chats/:id/stream", async (req, reply) => {
    try {
      requireScope(req, "chats:read");
    } catch (error) {
      if (error instanceof ScopeFailure) return sendScopeFailure(reply, error);
      throw error;
    }
    const parsed = StreamQuery.safeParse(req.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const q = parsed.data;
    const kinds = parseStreamKinds(q.kinds, ROW_KINDS, INTEGRATION_STREAM_DEFAULT_KINDS);
    if ("unknown" in kinds) {
      return reply.code(400).send({ error: `Unknown row kind(s): ${kinds.unknown.join(", ")}. Valid: ${ROW_KINDS.join(", ")}.` });
    }
    const chat = await store.getChat(req.params.id).catch(() => null);
    if (!chat || !projectAllowed(req, chat.projectId)) return reply.code(404).send({ error: "No such chat." });
    const projectId = chat.projectId;

    const identity = req.authIdentity;
    const header = req.headers.authorization;
    const bearer = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    // No identity is an install with sign-in off, which serves only this
    // computer; one bucket for all of it.
    const key =
      identity?.kind === "integration" ? `token:${identity.tokenId}` : identity?.kind === "user" ? `user:${identity.user.id}` : "local";

    let ended = false;
    let release: (() => void) | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let maxAge: NodeJS.Timeout | undefined;
    let connection: ChatStreamConnection | undefined;
    const res = reply.raw;

    const write = (chunk: string): void => {
      if (ended) return;
      res.write(chunk);
      if (res.writableLength > MAX_UNREAD_BYTES) end("slow-consumer");
    };

    const end = (reason?: IntegrationStreamEvents["end"]["reason"]): void => {
      if (ended) return;
      // Set BEFORE the farewell frame, which goes straight to `res.write`: sent
      // through `write`, a backlog still over the cap re-entered `end` from the
      // cap check, recursed until a RangeError (swallowed by the fan-out), and
      // the stream never closed or released its slot.
      ended = true;
      // No farewell for a slow consumer — it is not reading what is already queued.
      if (reason && reason !== "slow-consumer" && connection && !res.writableEnded) {
        // The connection's cursor, so a caller can resume from the farewell itself.
        res.write(`id: ${connection.cursor()}\nevent: end\ndata: ${JSON.stringify({ reason })}\n\n`);
      }
      clearInterval(heartbeat);
      clearTimeout(maxAge);
      connection?.close();
      release?.();
      open.delete(end);
      // `end()` would wait to flush the backlog a slow reader is not draining —
      // the very memory the cut exists to free.
      if (reason === "slow-consumer") res.destroy();
      else res.end();
    };

    const admitted = chatStream.admit(key, chat.id, INTEGRATION_STREAM_MAX_PER_TOKEN, () => end("superseded"));
    if (!admitted) {
      return reply
        .code(429)
        .header("retry-after", "30")
        .send({
          error: `This caller already has ${INTEGRATION_STREAM_MAX_PER_TOKEN} open streams. Close one first.`,
          limit: INTEGRATION_STREAM_MAX_PER_TOKEN,
        });
    }
    release = admitted.release;
    open.add(end);

    // Fastify stops managing the response here; every byte below is ours.
    reply.hijack();
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      // `no-transform` is what keeps a compressing proxy (HAProxy's
      // `compression` included) from buffering the stream to compress it.
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      // nginx's switch for the same thing. HAProxy in `mode http` does not
      // buffer responses, so this costs nothing behind it.
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();
    res.socket?.setNoDelay(true);
    write(`retry: ${INTEGRATION_STREAM_RETRY_MS}\n\n`);

    // The RESPONSE's close, not the request's: since Node 16 a request emits
    // `close` once its body is consumed, which for a GET can be long before the
    // caller hangs up — the stream would be torn down by its own opening.
    res.on("close", () => end());
    res.on("error", () => end());

    connection = new ChatStreamConnection(chatStream, {
      chatId: chat.id,
      fallbackStatus: chat.status ?? "idle",
      thinking: q.thinking === true,
      kinds: kinds.kinds,
      send: (event, data, id) => write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      onEnd: () => end(),
    });

    heartbeat = setInterval(() => {
      write(`: heartbeat\n\n`);
      void stillAuthorized().then((ok) => {
        if (!ok) end("unauthorized");
      });
    }, streamTimings.heartbeatMs);
    heartbeat.unref?.();
    maxAge = setTimeout(() => end("max-age"), streamTimings.maxAgeMs);
    maxAge.unref?.();

    async function stillAuthorized(): Promise<boolean> {
      if (!identity) return true;
      if (identity.kind !== "integration") return (await app.auth.authenticateAccess(bearer).catch(() => null)) !== null;
      const found = await app.auth.authenticateIntegration(bearer).catch(() => null);
      if (!found) return false;
      // A token's scopes and projects are editable in place, so "still the
      // same token" is not "still allowed to read this chat": an owner who
      // unticked chats:read, or took this project off the list, would
      // otherwise watch the stream they just closed keep running for its
      // whole max age.
      if (!found.scopes.includes("chats:read")) return false;
      return !found.projectIds || (projectId !== undefined && found.projectIds.includes(projectId));
    }

    const lastEventId = req.headers["last-event-id"];
    const cursor = (Array.isArray(lastEventId) ? lastEventId[0] : lastEventId) || q.cursor;
    try {
      await connection.open(cursor ? { cursor } : q.after ? { afterRowId: q.after } : undefined);
    } catch (err) {
      req.log.error({ err }, "integration stream failed to open");
      end();
    }
  });
}
