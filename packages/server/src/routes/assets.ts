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
import { basename, extname } from "node:path";
import { tmpdir } from "node:os";
import { nanoid } from "nanoid";
import {
  ImageRefSchema,
  MEDIA_ROW_KINDS,
  chatRoot,
  collectChatMedia,
  type MediaScanRow,
} from "@dispatch/shared";
import {
  extFromMediaType,
  mediaKind,
  mediaTypeFromName,
  mediaTypeFromPath,
} from "../services/media-types.js";
import { identifyMedia, sniffMediaType } from "../services/media-sniff.js";
import {
  isDenied,
  openFsAsset,
  resolveFsAsset,
  type FsAssetDenial,
} from "../services/fs-assets.js";

/** Cap a single upload so a runaway paste can't fill the disk / RAM. */
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

/**
 * Parse a single-range `Range: bytes=…` header against a known size.
 *
 * `<video>` will not let you SEEK unless the server answers 206 — without this
 * a chat recording plays from the start and nowhere else. Only the single-range
 * form is honored; a multi-range request falls back to the whole file, which is
 * a legal (if unhelpful) response and far simpler than multipart/byteranges.
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;
  let start: number;
  let end: number;
  if (rawStart === "") {
    // `bytes=-N` — the LAST n bytes, not a range starting at zero.
    const n = Number(rawEnd);
    if (n <= 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

/**
 * Is this upload a picture? The bytes decide first; failing that a declared
 * `image/*` type; failing that the filename. A declared NON-image type is never
 * trusted on its own: browsers report a TypeScript `.ts` as `video/mp2t`.
 */
function isImageUpload(buf: Buffer, declared: string | undefined, filename: string | undefined): boolean {
  const sniffed = sniffMediaType(buf);
  if (sniffed) return mediaKind(sniffed) === "image";
  if (declared?.startsWith("image/")) return true;
  if (filename) return mediaKind(mediaTypeFromPath(filename)) === "image";
  // No name, no type, no recognisable bytes: the composer's paste path, where
  // an image is the overwhelmingly likely truth (and the historic default).
  return !declared;
}

/**
 * The on-disk name for an uploaded file: an id (so two `notes.txt` uploads
 * never collide) plus the original name made safe, so the path the agent is
 * handed still says what it is.
 */
function storedFileName(
  filename: string | undefined,
  declared: string | undefined,
): { name: string; display: string; mimeType: (buf: Buffer) => string } {
  const display = basename((filename ?? "").replace(/\\/g, "/")).trim() || "file";
  let safe = display
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(-80);
  if (!safe) safe = "file";
  if (!extname(safe)) {
    const ext = extFromMediaType(declared, "");
    if (/^\.[a-z0-9]+$/.test(ext)) safe += ext;
  }
  return {
    name: `${nanoid(8)}-${safe}`,
    display,
    // Name before declared type, for the same `.ts` → `video/mp2t` reason.
    mimeType: (buf) =>
      sniffMediaType(buf) ??
      mediaTypeFromPath(safe) ??
      (declared && !declared.startsWith("video/") ? declared : undefined) ??
      "application/octet-stream",
  };
}

/** Only keep a positive integer dimension (ImageRefSchema is strict). */
function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

export function registerAssetRoutes(app: FastifyInstance): void {
  const { store } = app.cm;

  app.post<{ Params: { id: string } }>(
    "/api/chats/:id/assets",
    async (req, reply) => {
      const chat = await store.getChat(req.params.id);
      if (!chat) return reply.code(404).send({ error: "chat not found" });

      const body = (req.body ?? {}) as {
        data?: string;
        mimeType?: string;
        alt?: string;
        width?: number;
        height?: number;
        filename?: string;
      };
      if (typeof body.data !== "string" || body.data.length === 0) {
        return reply
          .code(400)
          .send({ error: "data (base64 or data URL) required" });
      }

      let mime = body.mimeType;
      let b64 = body.data;
      const dataUrl = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(body.data);
      if (dataUrl) {
        mime = mime ?? dataUrl[1] ?? undefined;
        b64 = dataUrl[3]!;
      }

      let buf: Buffer;
      try {
        buf = Buffer.from(b64, "base64");
      } catch {
        return reply.code(400).send({ error: "invalid base64 payload" });
      }
      if (buf.length === 0) return reply.code(400).send({ error: "empty file" });
      if (buf.length > MAX_UPLOAD_BYTES) {
        return reply
          .code(413)
          .send({ error: `file too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB)` });
      }

      // Anything that isn't a picture is a FILE the agent will read by path.
      // Decided before the image path below, which would otherwise name a
      // `notes.md` with no declared type `<id>.png`.
      const filename = typeof body.filename === "string" ? body.filename : undefined;
      if (!isImageUpload(buf, mime, filename)) {
        const file = storedFileName(filename, mime);
        const relPath = await store.writeChatAsset(req.params.id, file.name, buf);
        const parsed = ImageRefSchema.safeParse({
          id: nanoid(),
          path: relPath,
          mimeType: file.mimeType(buf),
          // The original name, which is what the chip shows and what the
          // model is told — the stored name carries an id prefix.
          alt: typeof body.alt === "string" ? body.alt : file.display,
        });
        if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
        return reply.code(201).send(parsed.data);
      }

      // Prefer the declared type's canonical extension; fall back to the
      // uploaded filename's, then to .png (this route is the composer's paste
      // path, so an image is the overwhelmingly likely truth).
      const ext = extFromMediaType(
        mime,
        body.filename ? extname(body.filename).toLowerCase() : ".png",
      );
      const safeExt = /^\.[a-z0-9]+$/.test(ext) ? ext : ".png";
      mime = mime ?? mediaTypeFromName(safeExt);

      // The bytes get the final say on type and size. A composer paste carries
      // whatever the OS clipboard claimed, and a drop carries whatever the
      // filename implied — both are routinely wrong, and a wrong content-type
      // is a picture the browser refuses to paint.
      const sniffed = identifyMedia(buf, mime);
      const realExt = extFromMediaType(sniffed.mimeType, safeExt);
      const name = `${nanoid()}${/^\.[a-z0-9]+$/.test(realExt) ? realExt : safeExt}`;
      const relPath = await store.writeChatAsset(req.params.id, name, buf);

      const parsed = ImageRefSchema.safeParse({
        id: nanoid(),
        path: relPath,
        mimeType: sniffed.mimeType,
        alt: typeof body.alt === "string" ? body.alt : undefined,
        // A caller-supplied dimension wins: the composer measures the decoded
        // image, which is authoritative for formats this can't parse.
        width: posInt(body.width) ?? sniffed.width,
        height: posInt(body.height) ?? sniffed.height,
      });
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.message });
      }
      return reply.code(201).send(parsed.data);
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
        if (expiredAt !== null) return reply.code(410).send({ error: "expired", expiredAt });
        return reply.code(404).send({ error: "not found" });
      }
      reply.header("content-type", mediaTypeFromName(req.params.name));
      reply.header("cache-control", "private, max-age=31536000, immutable");
      // Advertised unconditionally: a browser decides whether to seek by looking
      // for this on the FIRST (rangeless) response, so omitting it here means it
      // never asks for a range at all.
      reply.header("accept-ranges", "bytes");

      const range = parseByteRange(req.headers.range, info.size);
      if (range === "unsatisfiable") {
        reply.header("content-range", `bytes */${info.size}`);
        return reply.code(416).send();
      }
      const stream = store.openChatAsset(
        req.params.id,
        req.params.name,
        range ?? undefined,
      );
      // Raced with a delete between the stat and the open.
      if (!stream) return reply.code(404).send({ error: "not found" });
      if (range) {
        reply.header("content-range", `bytes ${range.start}-${range.end}/${info.size}`);
        reply.header("content-length", String(range.end - range.start + 1));
        return reply.code(206).send(stream);
      }
      reply.header("content-length", String(info.size));
      return reply.send(stream);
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
  app.get<{ Params: { id: string } }>("/api/chats/:id/media", async (req, reply) => {
    const chat = await store.getChat(req.params.id);
    if (!chat) return reply.code(404).send({ error: "chat not found" });

    // `scanMessages`, NOT `readMessages`: the gallery is the WHOLE transcript,
    // and zod is 77% of the cost of reading one (343ms of validation on an
    // 8,235-row chat, on the main thread). This reads six fields per row and
    // `collectChatMedia` narrows every one of them itself, so validating the
    // discriminated union first would buy nothing and stall the event loop —
    // the same trade the WorktreeDetector already made.
    //
    // Filtering by kind first means the heavy rows a transcript is mostly made
    // of (assistant prose, system payloads) are skipped without being touched.
    const rows: MediaScanRow[] = [];
    await store.scanMessages(req.params.id, (row) => {
      if (MEDIA_ROW_KINDS.has(String(row.kind))) rows.push(row);
    });
    // The same function the client runs over its window, so the two cannot
    // disagree about what counts as an image.
    return { items: collectChatMedia(rows) };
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
  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    "/api/chats/:id/fs-asset",
    async (req, reply) => {
      const wanted = (req.query.path ?? "").trim();
      if (!wanted) return reply.code(400).send({ error: "path required" });

      const chat = await store.getChat(req.params.id);
      if (!chat) return reply.code(404).send({ error: "chat not found" });
      const project = await store.getProject(chat.projectId);
      if (!project) return reply.code(404).send({ error: "project not found" });

      // Order matters: the chat's own worktree is roots[0] and therefore the
      // base a relative path resolves against. The project checkout is included
      // because plenty of output lands there, and tmp because that is where
      // capture tools stage a file before naming it.
      const roots = [chatRoot(chat, project), project.repoPath, tmpdir()].filter(Boolean);
      const found = await resolveFsAsset(wanted, roots);
      if (isDenied(found)) {
        return reply.code(DENIAL_STATUS[found.denied]).send({ error: found.denied });
      }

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
      reply.header("accept-ranges", "bytes");

      const range = parseByteRange(req.headers.range, found.size);
      if (range === "unsatisfiable") {
        reply.header("content-range", `bytes */${found.size}`);
        return reply.code(416).send();
      }
      if (range) {
        reply.header("content-range", `bytes ${range.start}-${range.end}/${found.size}`);
        reply.header("content-length", String(range.end - range.start + 1));
        return reply.code(206).send(openFsAsset(found.path, range));
      }
      reply.header("content-length", String(found.size));
      return reply.send(openFsAsset(found.path));
    },
  );
}

/**
 * Denials map to distinct statuses so the client can tell "typo" from "not
 * allowed" from "that isn't a picture" — a single 404 for all three makes a
 * confinement rejection indistinguishable from a missing file when debugging.
 */
const DENIAL_STATUS: Record<FsAssetDenial, number> = {
  "not-found": 404,
  forbidden: 403,
  "too-large": 413,
  "not-media": 415,
};
