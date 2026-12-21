/**
 * WS route — the single multiplexed event stream + inbound action sink.
 *
 * On connect we send a `hello`, then subscribe the socket to the bus and forward
 * EVERY `WsServerEvent` (tagged by chatId) as JSON — one socket sees all chats so
 * the client keeps live status for unfocused chats. Inbound frames are parsed +
 * validated with `WsClientActionSchema` and handed to `dispatchClientAction`,
 * which routes them to the services. Malformed frames get an `error` reply; the
 * bus subscription is torn down on close.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { WsClientActionSchema, type WsServerEvent } from "@dispatch/shared";
import { readInstalledRelease } from "../services/release.js";
import { dispatchClientAction } from "./dispatch.js";
import type { PermissionActor } from "../services/session-broker.js";
import { READ_ONLY_MESSAGE, viewerMaySend } from "../viewer-policy.js";
import { watchSocketIdentity } from "./socket-identity.js";

/** ws readyState OPEN (avoids importing the `ws` package for a constant). */
const WS_OPEN = 1;

/**
 * The build stamp this payload was published as, resolved once.
 *
 * Three states, not two — the same reason `health.ts`'s `payloadSha` keeps them
 * apart: `undefined` is "not looked up yet", `null` is "looked up, and there is
 * no answer". A source checkout has no `release-manifest.json` and never will,
 * and collapsing the two would re-stat the payload directory on every socket.
 *
 * Absent is the honest answer for a checkout, and the client is written to skip
 * the staleness comparison rather than guess when it gets nothing.
 */
let cachedVersion: string | null | undefined;
function payloadVersion(): string | undefined {
  if (cachedVersion === undefined) {
    try {
      cachedVersion = readInstalledRelease()?.version ?? null;
    } catch {
      cachedVersion = null;
    }
  }
  return cachedVersion ?? undefined;
}

/** Minimal structural view of the socket we depend on (ws WebSocket satisfies it). */
interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  /** Optional in the structural type so a test double needn't implement it. */
  ping?(): void;
}

/**
 * Idle-connection keepalive: traffic on a socket that would otherwise go quiet
 * for minutes at a time, so an idle-timing proxy or NAT table doesn't reap it.
 *
 * This is NOT dead-connection detection — nothing tracks the pongs, and a socket
 * that stops answering keeps its timer until the transport notices. That's the
 * intended scope: the client already reconnects on close, and the point of this
 * change is that a reconnect no longer costs the reader their place.
 */
const PING_MS = 30_000;

/**
 * Who answers cards from a socket, for the one card that asks: a plugin's
 * approval request, which only the owner may answer.
 *
 * - A person's session: owner iff their account is the owner.
 * - No identity at all: the gate only lets a socket through without one when
 *   sign-in is OFF, and then there are no accounts — whoever reaches the app
 *   IS the owner. The identity poll in the route closes such a socket the
 *   moment sign-in is turned on, so it cannot outlive that assumption.
 * - Anything else (an integration identity, should one ever reach here):
 *   not the owner.
 */
export function socketActor(identity: FastifyRequest["authIdentity"]): PermissionActor {
  if (!identity) return { owner: true };
  if (identity.kind !== "user") return { owner: false };
  return {
    owner: identity.user.owner === true && identity.user.disabled !== true,
    name: identity.user.displayName || identity.user.username,
  };
}

export function registerWsRoutes(app: FastifyInstance): void {
  app.get("/ws", { websocket: true }, (rawSocket, req) => {
    const socket = rawSocket as unknown as SocketLike;
    const { bus } = app.services;

    const send = (evt: WsServerEvent): void => {
      if (socket.readyState !== WS_OPEN) return;
      try {
        socket.send(JSON.stringify(evt));
      } catch {
        /* a broken pipe is handled by the close listener */
      }
    };

    const version = payloadVersion();
    send({ type: "hello", serverTime: Date.now(), ...(version ? { version } : {}) });

    // Fan every bus event out to this socket (multiplexed, client routes by chatId).
    const unsub = bus.subscribe((evt) => send(evt));
    // A socket is only ever a person's: tickets are JWTs the gate resolves to a
    // session, and an integration token cannot mint one (routes/auth.ts).
    const sessionIdentity = req.authIdentity?.kind === "user" ? req.authIdentity : undefined;
    const actor = socketActor(req.authIdentity);
    // Fixed for the socket's life, like `actor`: the identity watch below closes
    // the socket if the account's role changes, so a demoted viewer reconnects
    // as one rather than keeping the rights they had when they connected.
    const readOnly = sessionIdentity?.user.role === "viewer";
    // Closes the socket on sign-out, credential reset, deletion, a role change,
    // or sign-in being turned on under an auth-off socket. See socket-identity.ts.
    const stopIdentityWatch = watchSocketIdentity(app.auth, sessionIdentity, (code, reason) => socket.close(code, reason));
    const pingTimer = setInterval(() => {
      if (socket.readyState !== WS_OPEN) return;
      try {
        socket.ping?.();
      } catch {
        /* the close listener owns teardown */
      }
    }, PING_MS);
    const cleanup = () => {
      unsub(); stopIdentityWatch();
      clearInterval(pingTimer);
    };

    socket.on("message", (raw: unknown) => {
      let json: unknown;
      try {
        json = JSON.parse(String(raw));
      } catch {
        send({ type: "error", message: "invalid JSON frame" });
        return;
      }
      const parsed = WsClientActionSchema.safeParse(json);
      if (!parsed.success) {
        send({
          type: "error",
          message: "invalid client action",
          detail: parsed.error.message,
        });
        return;
      }
      // Answered HERE rather than in `dispatchClientAction`, which routes to the
      // services and has no handle on the socket that asked. A pong is about
      // this one connection, not about any chat.
      if (parsed.data.type === "ping") {
        send({ type: "pong", nonce: parsed.data.nonce });
        return;
      }
      // Checked after parsing so a viewer's malformed frame still gets the
      // same "invalid" answer as anyone's, and before dispatch so a refused
      // action never reaches a service. Default-deny: see viewer-policy.ts.
      if (readOnly && !viewerMaySend(parsed.data.type)) {
        send({ type: "error", code: "read-only", message: READ_ONLY_MESSAGE, detail: `refused: ${parsed.data.type}` });
        return;
      }
      void dispatchClientAction(app.services, parsed.data, actor);
    });

    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });
}
