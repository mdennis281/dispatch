/**
 * REST for the artifact viewer.
 *
 *   GET  /api/chats/:id/artifacts                 → ArtifactMeta[] (newest edit first)
 *   GET  /api/chats/:id/artifacts/:aid?version=n  → ArtifactContent (410 once expired)
 *   GET  /api/chats/:id/artifacts/:aid/head?version=n → ArtifactHead: newest version + n's errors, no content (410 once expired)
 *   POST /api/chats/:id/artifacts/:aid/errors     → record runtime errors the viewer caught
 *   GET  /api/chats/:id/artifacts/:aid/storage    → ArtifactStorage (the page's localStorage)
 *   PATCH /api/chats/:id/artifacts/:aid/storage   → apply { clear?, set } → { chars }
 *   GET  /api/chats/:id/artifact-blobs/:sha       → one asset's bytes, by content hash
 *
 * Content is returned as JSON, never served as a document. The client puts it in
 * an `<iframe sandbox="allow-scripts" srcdoc>` — an opaque origin — so
 * agent-written script can run without being able to read this origin's token
 * and drive the API. A route that served the HTML raw would be one "open in new
 * tab" away from running it same-origin.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import {
  ARTIFACT_ERROR_MAX_CHARS,
  ARTIFACT_MAX_ERRORS,
  ArtifactStoragePatchSchema,
  HttpError,
  latestArtifactVersion,
  resolveRetention,
  type ArtifactContent,
  type ArtifactHead,
} from "@dispatch/shared";
import { chatOr404 } from "../http/lookups.js";
import { parseBody, parseQuery, queryNumber } from "../http/validate.js";

const ErrorsBody = z.object({
  version: z.number().int().positive(),
  errors: z.array(z.string().max(ARTIFACT_ERROR_MAX_CHARS * 2)).max(ARTIFACT_MAX_ERRORS),
});

const VersionQuery = z.object({ version: queryNumber({ min: 1, int: true }) });

type ArtifactParams = { Params: { id: string; aid: string } };

export function registerArtifactRoutes(app: FastifyInstance): void {
  const { artifacts, store } = app.services;

  app.get<{ Params: { id: string } }>("/api/chats/:id/artifacts", async (req) => {
    await chatOr404(store, req.params.id);
    return artifacts.list(req.params.id);
  });

  app.get<ArtifactParams>("/api/chats/:id/artifacts/:aid", async (req, reply) => {
    const { version } = parseQuery(req, VersionQuery);
    await chatOr404(store, req.params.id);
    const got: ArtifactContent = await artifacts.read(req.params.id, req.params.aid, version);
    // Versions are immutable, so a pinned one can be cached; "latest" cannot.
    reply.header("cache-control", version !== undefined ? "private, max-age=3600" : "no-store");
    return got;
  });

  // The browser cache's first question: which version IS latest? Answered
  // from meta.json alone, so following "latest" costs a few hundred bytes when
  // the cache already holds that version instead of re-downloading up to 8 MB.
  app.get<ArtifactParams>("/api/chats/:id/artifacts/:aid/head", async (req, reply) => {
    const { version } = parseQuery(req, VersionQuery);
    const chat = await chatOr404(store, req.params.id);
    // 410 exactly like the content route, so the cache evicts on the cheap
    // call too — otherwise an expired artifact would keep rendering from IDB.
    const meta = await artifacts.liveMeta(req.params.id, req.params.aid);
    const latest = latestArtifactVersion(meta);
    const settings = await store.settingsOrNull();
    const head: ArtifactHead = {
      meta,
      version: latest,
      projectId: chat.projectId,
      expiresAt: meta.updatedAt + resolveRetention(settings?.retention).artifactMs,
      errors: artifacts.errorsFor(req.params.id, req.params.aid, version ?? latest),
    };
    reply.header("cache-control", "no-store");
    return head;
  });

  app.post<ArtifactParams>("/api/chats/:id/artifacts/:aid/errors", async (req, reply) => {
    const { version, errors } = parseBody(req, ErrorsBody);
    await chatOr404(store, req.params.id);
    artifacts.recordErrors(req.params.id, req.params.aid, version, errors);
    return reply.code(204).send();
  });

  // Storage is per ARTIFACT, not per version, and changes under the page's
  // feet — so it is never folded into the (cacheable) content response.
  app.get<ArtifactParams>("/api/chats/:id/artifacts/:aid/storage", async (req, reply) => {
    await chatOr404(store, req.params.id);
    reply.header("cache-control", "no-store");
    return artifacts.readStorage(req.params.id, req.params.aid);
  });

  // Asset bytes, named by hash — so immutable, and cacheable for as long as the
  // browser likes. Always `application/octet-stream` + nosniff + a sandbox CSP:
  // the frame gives each blob its real type itself, and an agent-written .html
  // asset opened straight from this URL must not run on Dispatch's origin.
  // Per chat, not per artifact: one blob may back several artifacts, and the
  // hash is unguessable without the bytes, which the chat already has.
  app.get<{ Params: { id: string; sha: string } }>("/api/chats/:id/artifact-blobs/:sha", async (req, reply) => {
    await chatOr404(store, req.params.id);
    const path = artifacts.blobPath(req.params.id, req.params.sha);
    if (!path) throw new HttpError(400, "not a blob id");
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new HttpError(404, "not found");
    reply
      .header("content-type", "application/octet-stream")
      .header("content-length", String(info.size))
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "sandbox; default-src 'none'")
      .header("cache-control", "private, max-age=31536000, immutable");
    return reply.send(createReadStream(path));
  });

  app.patch<ArtifactParams>(
    "/api/chats/:id/artifacts/:aid/storage",
    // A full 5M-character save is ~10 MB of JSON once escaped; Fastify's 1 MB
    // default would refuse a page that is well inside its own quota.
    { bodyLimit: 16 * 1024 * 1024 },
    async (req) => {
      const patch = parseBody(req, ArtifactStoragePatchSchema);
      await chatOr404(store, req.params.id);
      const { chars } = await artifacts.writeStorage(req.params.id, req.params.aid, patch);
      return { chars };
    },
  );
}
