/**
 * Browser live preview routes. Protocol: `packages/shared/src/browser-preview.ts`.
 *
 *   GET /api/chats/:id/browser                               → BrowserPreviewStatus
 *   WS  /api/chats/:id/browser/:server/:targetId/stream?ticket=…
 *
 * The client never reaches the browser's CDP port itself — it is loopback-only
 * and the PWA is often used remotely — so every pixel and every click goes
 * through here, behind Dispatch's own auth. The stream authenticates with a
 * `/ws` ticket because a browser WebSocket cannot carry an Authorization
 * header; `app.ts`'s gate routes {@link isBrowserPreviewStreamPath} to the
 * ticket check for that reason.
 */
import type { FastifyInstance } from "fastify";
import {
  BROWSER_PREVIEW_CLOSE,
  BrowserPreviewClientMessageSchema,
  type BrowserPreviewServerMessage,
} from "@dispatch/shared";
import { isBrowserMcpServer } from "../services/mcp/browser-mcp.js";
import type { PreviewViewerHandle } from "../services/browser-preview.js";
import { READ_ONLY_MESSAGE, viewerMayDrivePreview } from "../viewer-policy.js";
import { watchSocketIdentity } from "./socket-identity.js";

const STREAM_PATH = /^\/api\/chats\/[^/]+\/browser\/[^/]+\/[^/]+\/stream$/;

/** Whether `path` (no query) is a preview stream — a ticket-authenticated socket. */
export function isBrowserPreviewStreamPath(path: string): boolean {
  return STREAM_PATH.test(path);
}

/** ws readyState OPEN. */
const WS_OPEN = 1;

/** The slice of a `ws` socket this route uses. */
interface StreamSocket {
  readyState: number;
  send(data: string | Uint8Array, opts?: { binary?: boolean }, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export function registerBrowserPreviewRoutes(app: FastifyInstance): void {
  app.get<{ Params: { id: string } }>("/api/chats/:id/browser", async (req, reply) => {
    const chat = await app.services.store.getChat(req.params.id);
    if (!chat) return reply.code(404).send({ error: "chat not found" });
    return app.services.browserPreview.status(chat.id);
  });

  app.get<{ Params: { id: string; server: string; targetId: string } }>(
    "/api/chats/:id/browser/:server/:targetId/stream",
    { websocket: true },
    (rawSocket, req) => {
      const socket = rawSocket as unknown as StreamSocket;
      const { id: chatId, server, targetId } = req.params;
      let handle: PreviewViewerHandle | null = null;
      let closed = false;

      const sendJson = (msg: BrowserPreviewServerMessage): void => {
        if (socket.readyState !== WS_OPEN) return;
        try {
          socket.send(JSON.stringify(msg));
        } catch {
          /* the close listener owns teardown */
        }
      };

      const sessionIdentity = req.authIdentity?.kind === "user" ? req.authIdentity : undefined;
      // A viewer may watch the screencast and nothing more: every input frame
      // would drive the agent's browser, which is acting on the owner's behalf.
      const readOnly = sessionIdentity?.user.role === "viewer";
      // A signed-out session must not keep a socket that can drive a browser,
      // and neither may one whose role has since dropped to viewer: `readOnly`
      // above is fixed at connect, so the socket has to close when that stops
      // being true. Same watch as `/ws` — see socket-identity.ts.
      const stopIdentityWatch = watchSocketIdentity(app.auth, sessionIdentity, (code, reason) => socket.close(code, reason));

      const teardown = (): void => {
        if (closed) return;
        closed = true;
        stopIdentityWatch();
        handle?.detach();
      };
      socket.on("close", teardown);
      socket.on("error", teardown);

      // Messages that arrive while the attachment is still connecting are
      // dropped; the client is told `ready` before it may act.
      socket.on("message", (raw: unknown, isBinary: unknown) => {
        if (!handle || isBinary) return;
        let json: unknown;
        try {
          json = JSON.parse(String(raw));
        } catch {
          sendJson({ type: "error", message: "invalid JSON frame" });
          return;
        }
        const parsed = BrowserPreviewClientMessageSchema.safeParse(json);
        if (!parsed.success) {
          sendJson({ type: "error", message: "invalid preview message" });
          return;
        }
        if (readOnly && !viewerMayDrivePreview(parsed.data)) {
          sendJson({ type: "error", message: READ_ONLY_MESSAGE });
          return;
        }
        handle.receive(parsed.data);
      });

      void (async () => {
        const chat = isBrowserMcpServer(server) ? await app.services.store.getChat(chatId).catch(() => null) : null;
        const attached =
          chat && isBrowserMcpServer(server)
            ? await app.services.browserPreview
                .attach(chat.id, server, targetId, {
                  sendJson,
                  sendFrame: (frame, drained) => {
                    if (socket.readyState !== WS_OPEN) return drained();
                    // The write callback is the drain signal the screencast's
                    // ack waits on — see `Attachment.onFrame`.
                    socket.send(frame, { binary: true }, () => drained());
                  },
                  close: (code, reason) => socket.close(code, reason),
                })
                .catch(() => null)
            : null;
        if (closed) {
          attached?.detach();
          return;
        }
        if (!attached) {
          sendJson({ type: "closed", reason: "no live browser page for this chat" });
          socket.close(BROWSER_PREVIEW_CLOSE.notFound, "not found");
          return;
        }
        handle = attached;
      })();
    },
  );
}
