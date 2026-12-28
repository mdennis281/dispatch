/**
 * Who looks after a WebSocket's TCP connection until the handshake is done.
 *
 * Node takes its own `error` listener off a socket the moment it hands it over
 * with `upgrade`, and the WebSocket library puts one on when it completes the
 * handshake. Between the two is our gate, which awaits (settings, the session
 * file), and for a REFUSED upgrade the second half never comes. Two faults:
 *
 *  - A client that reset the connection in that window emitted `error` at
 *    nobody: 387 `uncaughtException: read ECONNRESET` rows in crash.log between
 *    2026-08 and 2026-12, one frame each, with nothing to say what they were.
 *  - `@fastify/websocket` closes a refused connection only if its own
 *    `onRequest` hook has marked the request, and the gate refuses before that
 *    hook runs. So a refused connection stayed open until the client dropped
 *    it. That is the long version of the window above, and since
 *    `closeAllConnections()` does not count upgraded sockets, one of them held a
 *    shutdown until the grace timer ended the process.
 *
 * A refused or lost connection writes one row, throttled per route and reason: a
 * client that cannot get in tries again every few seconds for as long as its
 * tab is open. Never the URL as sent. Its query holds the ticket.
 */
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { canonicalRequestPath } from "./request-path.js";
import { logger } from "./log.js";

const log = logger("ws");

/**
 * One row a minute for the same reason; the next one says how many it stands
 * for. Never keyed on the path as sent: the caller picks that, and a new path
 * each time would write a row each time and push the useful ones out of the log.
 */
const REPEAT_MS = 60_000;
/** Enough of a path to know it by. A caller can send 16 kB of one. */
const PATH_MAX = 200;

interface Upgrade {
  socket: Socket;
  path: string;
  at: number;
}

const refusals = new WeakMap<FastifyRequest, string>();
/** Handed over by Node, and neither opened, refused nor lost yet. */
const waiting = new WeakMap<IncomingMessage, Upgrade>();

/** Say why the gate is about to refuse `req`. Read only if it is an upgrade. Never pass a credential. */
export function noteUpgradeRefusal(req: FastifyRequest, why: string): void {
  refusals.set(req, why);
}

/** `req` has been answered with an HTTP status. If it asked for a WebSocket, that is a refusal: say so and close. */
export function hangUpRefused(req: FastifyRequest, status: number, why: string): void {
  const upgrade = waiting.get(req.raw);
  if (!upgrade) return;
  waiting.delete(req.raw);
  const route = req.routeOptions?.url ?? "unmatched";
  log.log("warn", "connection refused",
    { path: upgrade.path, status, why, ms: Date.now() - upgrade.at, reqId: req.id },
    { every: REPEAT_MS, key: `refused|${route}|${why}` });
  // After what was written has gone out, or the client loses the answer as well.
  upgrade.socket.destroySoon();
}

/** Call once `@fastify/websocket` is registered: it reads that plugin's server. */
export function watchUpgradeSockets(app: FastifyInstance): void {
  const onUpgrade = (raw: IncomingMessage, stream: unknown): void => {
    // `injectWS` in tests emits this with a Duplexify pair, which is not a Socket.
    const socket = stream as Socket;
    const upgrade: Upgrade = { socket, path: canonicalRequestPath(raw.url ?? "/").slice(0, PATH_MAX), at: Date.now() };
    waiting.set(raw, upgrade);
    // Stays on for the connection's life. After the handshake the WebSocket
    // library has its own, and a reset is just how a laptop lid closes.
    socket.on("error", (err: NodeJS.ErrnoException) => {
      if (!waiting.delete(raw)) return;
      const why = err.code ?? err.name;
      log.log("warn", "connection lost before it was answered",
        { path: upgrade.path, why, ms: Date.now() - upgrade.at },
        { every: REPEAT_MS, key: `lost|${why}` });
    });
  };
  app.server.on("upgrade", onUpgrade);
  app.websocketServer.on("connection", (_ws: unknown, raw: IncomingMessage) => { waiting.delete(raw); });

  // Runs only for an upgrade that got an HTTP answer, which means it was refused:
  // an accepted one is hijacked and never finishes a response.
  app.addHook("onResponse", async (req, reply) => {
    hangUpRefused(req, reply.statusCode,
      refusals.get(req) ?? (reply.statusCode === 404 ? "no such path" : "refused by the route"));
  });

  // The plugin takes its own listener off here. With only ours left, Node would
  // still hand over a late upgrade, and nobody would answer or close it.
  app.addHook("preClose", async () => { app.server.off("upgrade", onUpgrade); });
}
