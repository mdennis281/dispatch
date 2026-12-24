/**
 * REST for git worktrees.
 *   GET    /api/worktrees?scope=&projectId=&chatId=&q= → WorktreeInfo[] (catalog)
 *   GET    /api/branches?projectId=               → BranchInfo[] (launch picker)
 *   POST   /api/worktrees {projectId,branch,chatId?} → create
 *   DELETE /api/worktrees {worktreePath,chatId?,force?} → remove
 *   GET    /api/worktrees/diff?worktreePath=&base= → WorktreeDiff
 *   GET    /api/worktrees/file?worktreePath=&relPath=&ref= → WorktreeFile (Monaco)
 *   GET    /api/worktrees/image?worktreePath=&relPath= → raw image preview (25 MiB cap)
 *   PUT    /api/worktrees/file {worktreePath,relPath,content} → write (Monaco save)
 *   GET    /api/worktrees/refresh?projectId=      → force a detection pass
 *   GET    /api/worktrees/cleanup?projectId=&probe= → ReapPlan (what's stale)
 *   POST   /api/worktrees/cleanup {paths,deleteBranch?} → ReapResult (remove them)
 * Mutations run through the same service the WS `create-worktree`/`remove-worktree`
 * actions use (publishing `worktree-update` / `chat-update` / `notice`).
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HttpError, parseRegistryQuery, realProjects, type Project } from "@dispatch/shared";
import { optionalText, parseBody, parseQuery, queryFlag, requiredText } from "../http/validate.js";
import {
  isDenied,
  openFsAsset,
  resolveFsAsset,
  type FsAssetDenial,
} from "../services/fs-assets.js";

/** Worktree images are served raw up to this limit; code/diffs stay at 2 MiB. */
export const IMAGE_PREVIEW_LIMIT_BYTES = 25 * 1024 * 1024;

const IMAGE_DENIAL_STATUS: Record<FsAssetDenial, number> = {
  "not-found": 404,
  forbidden: 403,
  "too-large": 413,
  "not-media": 415,
};

const ProjectQuery = z.object({ projectId: requiredText });
const CreateBody = z.object({ projectId: requiredText, branch: requiredText, chatId: optionalText, base: optionalText });
const RemoveBody = z.object({ worktreePath: requiredText, chatId: optionalText, force: z.boolean().optional() });
const FileQuery = z.object({
  worktreePath: requiredText,
  relPath: requiredText,
  ref: optionalText,
  // Opt-in, not the default: this reads the base side of a BRANCH diff, where
  // the merge-base is what the file list already used, but a caller asking for
  // an exact rev must still get that exact rev.
  mergeBase: queryFlag.optional(),
});
const ImageQuery = z.object({ worktreePath: requiredText, relPath: requiredText });
const WriteBody = z.object({ worktreePath: requiredText, relPath: requiredText, content: z.string() });
const CleanupQuery = z.object({ projectId: optionalText, probe: queryFlag.optional() });
const CleanupBody = z.object({ paths: z.array(z.string()).min(1), deleteBranch: z.boolean().optional() });
const DiffQuery = z.object({ worktreePath: requiredText, base: optionalText });

export function registerWorktreeRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { worktrees, worktreeDetector, worktreeReaper } = app.services;

  async function projectOf(projectId: string): Promise<Project> {
    const project = await store.getProject(projectId);
    if (!project) throw new HttpError(404, "project not found");
    return project;
  }

  // The catalog read. `?projectId=` keeps its old meaning (one project's trees);
  // with no projectId it sweeps every project, which is the app-wide scope the
  // Workspace view and the `worktree` MCP tool both ask for. `scope`/`chatId`/`q`
  // narrow it through the same predicate the client filters with.
  app.get("/api/worktrees", async (req) => {
    const query = parseRegistryQuery(req.query as Record<string, unknown>);
    if (query.scope === "project" || query.projectId) {
      if (!query.projectId) return [];
      return worktrees.listAll([await projectOf(query.projectId)], query);
    }
    return worktrees.listAll(realProjects(await store.listProjects()), query);
  });

  app.get("/api/branches", async (req) =>
    worktrees.listBranches(await projectOf(parseQuery(req, ProjectQuery).projectId)));

  app.post("/api/worktrees", async (req, reply) => {
    const { projectId, branch, chatId, base } = parseBody(req, CreateBody);
    const info = await worktrees.create(await projectOf(projectId), branch, { chatId, base });
    return reply.code(201).send(info);
  });

  app.delete("/api/worktrees", async (req, reply) => {
    const { worktreePath, chatId, force } = parseBody(req, RemoveBody);
    await worktrees.remove(worktreePath, { force, chatId });
    return reply.code(204).send();
  });

  app.get("/api/worktrees/file", async (req) => {
    const { worktreePath, relPath, ref, mergeBase } = parseQuery(req, FileQuery);
    return worktrees.readFile(worktreePath, relPath, { ref, mergeBase: mergeBase === true });
  });

  /**
   * Serve an image preview without turning 25 MiB of bytes into a ~33 MiB
   * base64 JSON string. The client owns the resulting Blob URL and revokes it
   * when the preview closes.
   */
  app.get("/api/worktrees/image", async (req, reply) => {
    const { worktreePath, relPath } = parseQuery(req, ImageQuery);

    // Never trust the caller to define a filesystem root. Re-read the canonical
    // path from Dispatch's worktree registry before resolving the relative file.
    const record = await store.getWorktreeRecord(worktreePath);
    if (!record) throw new HttpError(403, "unknown-worktree");

    const found = await resolveFsAsset(relPath, [record.path]);
    if (isDenied(found)) throw new HttpError(IMAGE_DENIAL_STATUS[found.denied], found.denied);

    // SVG and text-shaped image filenames (notably Git-LFS pointers) belong in
    // Monaco so their source/diff remains available. Only actual binary image
    // content takes the larger visual-preview path.
    if (!found.binary || !found.mimeType.startsWith("image/")) throw new HttpError(415, "not-image");

    const served = Math.min(found.size, IMAGE_PREVIEW_LIMIT_BYTES);
    reply.header("content-type", found.mimeType);
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "private, no-store");
    reply.header("content-length", String(served));
    reply.header("x-dispatch-file-size", String(found.size));
    reply.header("x-dispatch-preview-limit", String(IMAGE_PREVIEW_LIMIT_BYTES));
    reply.header(
      "x-dispatch-truncated",
      found.size > IMAGE_PREVIEW_LIMIT_BYTES ? "1" : "0",
    );
    return reply.send(
      openFsAsset(
        found.path,
        found.size > served ? { start: 0, end: served - 1 } : undefined,
      ),
    );
  });

  // Save edited file content back to the working tree (editable Monaco config
  // editor). Path-guarded inside the service; the fs watcher on `.dispatch/`
  // picks up a project.yaml edit and re-syncs the project without a manual reload.
  app.put("/api/worktrees/file", async (req) => {
    const { worktreePath, relPath, content } = parseBody(req, WriteBody);
    return worktrees.writeFile(worktreePath, relPath, content);
  });

  // Force a detection pass for a project (client "Refresh" button). Runs the same
  // attribution the poll/turn-complete triggers use, so a just-created worktree
  // shows up on demand without waiting for the ~4s poll or the turn to end.
  app.get("/api/worktrees/refresh", async (req) => {
    const project = await projectOf(parseQuery(req, ProjectQuery).projectId);
    const results = await worktreeDetector.refreshProject(project.id);
    return {
      projectId: project.id,
      attached: results.flatMap((r) => r.attached),
      removed: results.flatMap((r) => r.removed),
    };
  });

  /**
   * What the cleanup panel opens with.
   *
   * `probe=0` (the default) returns the CHEAP verdict for every tree — every
   * gate but "is the working tree dirty", answered from batched git and
   * in-memory state. That comes back in one round trip even for ninety trees.
   * `probe=1` then runs the real cleanliness probe over the survivors, which
   * costs ~35s PER TREE on this repo and is why it is a second, explicit call
   * the client makes behind a progress indicator rather than something baked
   * into the first paint.
   */
  app.get("/api/worktrees/cleanup", async (req) => {
    const { projectId, probe } = parseQuery(req, CleanupQuery);
    return worktreeReaper.plan({
      projectId,
      cheapOnly: !probe,
      // A human is watching this one, so it gets the complete answer rather
      // than the unattended sweep's deliberately small budget.
      probeCap: Infinity,
    });
  });

  /**
   * Remove the approved trees. Every path is RE-JUDGED at full depth first
   * (`reap` does it unless told not to): minutes pass between a human reading
   * the list and pressing the button, and a tree can go dirty in that window.
   * A path that no longer qualifies comes back as a failed outcome with its
   * blockers, not as a silent skip.
   */
  app.post("/api/worktrees/cleanup", async (req) => {
    const { paths, deleteBranch } = parseBody(req, CleanupBody);
    return worktreeReaper.reap(paths, { deleteBranch: deleteBranch ?? false });
  });

  app.get("/api/worktrees/diff", async (req) => {
    const { worktreePath, base } = parseQuery(req, DiffQuery);
    return worktrees.diffVsMain(worktreePath, base ?? "main");
  });
}
