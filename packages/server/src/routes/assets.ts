/**
 * REST for chat assets (images and files the composer pastes/drops/attaches,
 * and sprites the agent produces). Uploads are base64 / data-URL JSON (no multipart dependency); the
 * bytes are persisted under the chat's assets/ dir and an `ImageRef` is returned
 * that `send-message` can carry straight to the SDK.
 *   POST /api/chats/:id/assets  { data, mimeType?, alt?, width?, height?, filename? } → ImageRef
 *   GET  /api/chats/:id/assets/:name → the raw image bytes (inline display);
 *                                      410 once retention has expired it
 */
import type { FastifyInstance } from "fastify";
import { tmpdir } from "node:os";
import * as z from "zod";
import { HttpError, chatRoot } from "@dispatch/shared";
import { chatOr404, projectOr404 } from "../http/lookups.js";
import { sendRanged } from "../http/ranged.js";
import { parseBody, parseQuery, requiredText, trimmedText } from "../http/validate.js";
import { chatMedia, storeUpload } from "../services/chat-assets.js";
import { FsAssetRefused, isDenied, openFsAsset, resolveFsAsset } from "../services/fs-assets.js";
import { mediaTypeFromName } from "../services/media-types.js";

const UploadBody = z.object({
  /** Base64, or a data: URL. */
  data: requiredText,
  mimeType: z.string().optional(),
  alt: z.string().optional(),
  filename: z.string().optional(),
  // Not checked here: a size nobody could measure is dropped (`posInt`), and is
  // no reason to refuse the picture.
  width: z.unknown().optional(),
  height: z.unknown().optional(),
});
const FsAssetQuery = z.object({ path: trimmedText });

export function registerAssetRoutes(app: FastifyInstance): void {
  const { store } = app.cm;

  app.post<{ Params: { id: string } }>(
    "/api/chats/:id/assets",
    async (req, reply) => {
      const body = parseBody(req, UploadBody);
      await chatOr404(store, req.params.id);

      return reply.code(201).send(await storeUpload(store, req.params.id, body));
    },
  );

  app.get<{ Params: { id: string; name: string } }>(
    "/api/chats/:id/assets/:name",
    async (req, reply) => {
      // Size first, bytes second. An asset can now be a referenced video of a
      // few hundred MB, so reading the whole file to slice four bytes out of it
      // would spike memory per request — and undo the point of range support.
      const info = await store.statChatAsset(req.params.id, req.params.name);
      if (!info) {
        // 410, not 404, for an image retention deleted: the transcript still
        // names it and always will, and the client draws "image expired" for a
        // 410 where a 404 can only be a broken picture.
        const expiredAt = await store.chatAssetExpiredAt(req.params.id, req.params.name);
        if (expiredAt !== null) throw new HttpError(410, "expired", { detail: { expiredAt } });
        throw new HttpError(404, "not found");
      }
      return sendRanged(reply, req.headers.range, info.size, (range) => {
        const stream = store.openChatAsset(req.params.id, req.params.name, range);
        // Raced with a delete between the stat and the open. Before the headers
        // below: they made this answer an image, which a JSON error cannot be, so
        // it came out a 500 that the browser was told to keep for a year.
        if (!stream) throw new HttpError(404, "not found");
        reply.header("content-type", mediaTypeFromName(req.params.name));
        reply.header("cache-control", "private, max-age=31536000, immutable");
        return stream;
      });
    },
  );

  /**
   * Every image in the chat, in transcript order — the viewer's gallery.
   *
   *   GET /api/chats/:id/media → { items: [{ asset, rowId }] }
   *
   * WHY THE SERVER ANSWERS THIS: the client's transcript is a 150-row WINDOW,
   * and a real session runs to hundreds of rows. Building the gallery from the
   * rows that happen to be loaded meant a chat with eleven screenshots offered
   * five, reported "1/5", and let the arrows reach only the recent tail — a
   * total that was really a measure of how far the human had scrolled.
   *
   * Only the whole transcript can answer it, and only the server has that
   * without paging the client through every row it has no other reason to hold.
   */
  app.get<{ Params: { id: string } }>("/api/chats/:id/media", async (req) => {
    await chatOr404(store, req.params.id);

    return { items: await chatMedia(store, req.params.id) };
  });

  /**
   * A file the AGENT wrote, served as a renderable asset.
   *
   *   GET /api/chats/:id/fs-asset?path=out/chart.png
   *
   * The commonest way an image reaches a human is that a script wrote it and
   * the agent named the path — no MCP block, no bytes on the wire, nothing for
   * the asset pipeline to catch. Without this the markdown `![](out/chart.png)`
   * resolves against the SPA origin and 404s into the broken-image glyph.
   *
   * Relative paths resolve against the chat's worktree, because that is where
   * the agent that wrote them was standing. Confinement, type-sniffing and the
   * size cap all live in `resolveFsAsset` — see there for why each is load-
   * bearing.
   */
  app.get<{ Params: { id: string } }>(
    "/api/chats/:id/fs-asset",
    async (req, reply) => {
      const { path: wanted } = parseQuery(req, FsAssetQuery);
      const chat = await chatOr404(store, req.params.id);
      const project = await projectOr404(store, chat.projectId);

      // Order matters: the chat's own worktree is roots[0] and therefore the
      // base a relative path resolves against. The project checkout is included
      // because plenty of output lands there, and tmp because that is where
      // capture tools stage a file before naming it.
      const roots = [chatRoot(chat, project), project.repoPath, tmpdir()].filter(Boolean);
      const found = await resolveFsAsset(wanted, roots);
      if (isDenied(found)) throw new FsAssetRefused(found.denied);

      reply.header("content-type", found.mimeType);
      // `nosniff` so a browser can never re-interpret these bytes as something
      // more privileged than the type we sniffed them to be.
      reply.header("x-content-type-options", "nosniff");
      // An SVG rendered through `<img>` cannot run script, but a human who opens
      // this URL in a tab renders it as a DOCUMENT, where it can. The sandbox
      // CSP closes that without blocking the picture.
      if (found.mimeType === "image/svg+xml") {
        reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'");
      }
      // Deliberately NOT `immutable` like the chat-asset route: that one serves
      // content-addressed names that can never change, while this serves a live
      // working-tree path whose bytes are rewritten every time the agent re-runs
      // its script. Caching it hard would pin the FIRST chart forever.
      reply.header("cache-control", "private, no-cache");
      return sendRanged(reply, req.headers.range, found.size, (range) => openFsAsset(found.path, range));
    },
  );
}
