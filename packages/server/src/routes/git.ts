/**
 * REST for the Source Control UI. Every endpoint is scoped to ONE repo
 * directory passed as `repoPath` — the project checkout or any of its worktrees
 * — mirroring how `/api/worktrees/*` already takes `worktreePath`.
 *
 *   GET    /api/git/status?repoPath=                 → GitStatus
 *   GET    /api/git/branches?repoPath=               → GitBranch[]
 *   GET    /api/git/log?repoPath=&limit=&ref=        → GitCommit[]
 *   GET    /api/git/commit-files?repoPath=&rev=      → GitCommitFile[]
 *   GET    /api/git/stashes?repoPath=                → GitStash[]
 *   GET    /api/git/file?repoPath=&relPath=&rev=     → WorktreeFile (Monaco)
 *   POST   /api/git/stage        {repoPath, paths?|all}
 *   POST   /api/git/unstage      {repoPath, paths?|all}
 *   POST   /api/git/discard      {repoPath, paths?|all}   (destructive)
 *   POST   /api/git/commit       {repoPath, message, amend?}
 *   GET    /api/git/commit-message                    → can a draft be made, and on what
 *   POST   /api/git/commit-message {repoPath, hint?}      → AI-drafted message (409: no provider)
 *   POST   /api/git/checkout     {repoPath, branch, create?, from?}
 *   DELETE /api/git/branch       {repoPath, branch, force?}
 *   POST   /api/git/stash        {repoPath, message?, includeUntracked?}
 *   POST   /api/git/stash/apply  {repoPath, index, pop?}
 *   DELETE /api/git/stash        {repoPath, index}
 *   POST   /api/git/sync         {repoPath, op: fetch|pull|push, setUpstream?}
 *   POST   /api/git/reset-to-origin {repoPath, branch, dropLocalCommits?} (destructive)
 *
 * Every failure is thrown as a type that declares its status (services/git-errors.ts):
 * 400 for a bad request or a rejected path/ref, 502 for a git command that ran
 * and failed (the message is git's own stderr, which is what the user actually
 * needs to see — "your branch has no upstream", "please commit your changes
 * before switching").
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HttpError } from "@dispatch/shared";
import { optionalText, parseBody, parseQuery, queryNumber, requiredText } from "../http/validate.js";
import { GitInputError } from "../services/git-errors.js";
import { identifyMedia } from "../services/media-sniff.js";
import { mediaKind, mediaTypeFromName } from "../services/media-types.js";

/** What every request here carries, in the query of a read and the body of a write. */
const Repo = z.object({ repoPath: requiredText });
const FileQuery = Repo.extend({ relPath: requiredText, rev: optionalText });
/** `paths`, or `all`. Neither is refused by the service ("no paths given"). */
const PathsBody = Repo.extend({ paths: z.array(z.string()).optional(), all: z.boolean().optional() });

export function registerGitRoutes(app: FastifyInstance): void {
  const { git, commitMessage } = app.services;

  /** `repoPath`, once git agrees it is a repository. */
  async function repo(repoPath: string): Promise<string> {
    try {
      await git.repoRoot(repoPath);
    } catch {
      throw new GitInputError(`not a git repository: ${repoPath}`);
    }
    return repoPath;
  }

  /* ------------------------------------------------------------- reading */

  app.get("/api/git/status", async (req) => git.status(await repo(parseQuery(req, Repo).repoPath)));

  app.get("/api/git/branches", async (req) => git.branches(await repo(parseQuery(req, Repo).repoPath)));

  app.get("/api/git/log", async (req) => {
    const { repoPath, limit, ref } = parseQuery(req, Repo.extend({ limit: queryNumber({ min: 1 }), ref: optionalText }));
    return git.log(await repo(repoPath), { limit, ref });
  });

  app.get("/api/git/commit-files", async (req) => {
    const { repoPath, rev } = parseQuery(req, Repo.extend({ rev: requiredText }));
    return git.commitFiles(await repo(repoPath), rev);
  });

  app.get("/api/git/stashes", async (req) => git.stashes(await repo(parseQuery(req, Repo).repoPath)));

  app.get("/api/git/file/raw", async (req, reply) => {
    const { repoPath, relPath, rev } = parseQuery(req, FileQuery);
    const file = await git.readRawFile(await repo(repoPath), relPath, rev);
    if (!file.exists) throw new HttpError(404, "file not found");
    const media = identifyMedia(file.content, mediaTypeFromName(file.path));
    if (mediaKind(media.mimeType) !== "image") throw new HttpError(415, "file is not a supported image");
    reply.header("content-type", media.mimeType);
    reply.header("content-length", String(file.content.length));
    reply.header("cache-control", "private, no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header(
      "x-dispatch-binary",
      file.content.subarray(0, 8192).includes(0) ? "true" : "false",
    );
    // SVG is safe in an <img>, but pinning its own resource policy closes
    // the door if this endpoint is ever navigated to directly.
    if (media.mimeType === "image/svg+xml") {
      reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'");
    }
    return reply.send(file.content);
  });

  app.get("/api/git/file", async (req) => {
    const { repoPath, relPath, rev } = parseQuery(req, FileQuery);
    return git.readFile(await repo(repoPath), relPath, rev);
  });

  /* ------------------------------------------------------------ mutating */

  app.post("/api/git/stage", async (req) => {
    const body = parseBody(req, PathsBody);
    const cwd = await repo(body.repoPath);
    if (body.all) await git.stageAll(cwd);
    else await git.stage(cwd, body.paths ?? []);
    return git.status(cwd);
  });

  app.post("/api/git/unstage", async (req) => {
    const body = parseBody(req, PathsBody);
    const cwd = await repo(body.repoPath);
    if (body.all) await git.unstageAll(cwd);
    else await git.unstage(cwd, body.paths ?? []);
    return git.status(cwd);
  });

  // DESTRUCTIVE: throws away working-tree edits and deletes untracked files.
  // The client confirms before calling; there is no undo on the server side.
  app.post("/api/git/discard", async (req) => {
    const body = parseBody(req, PathsBody);
    const cwd = await repo(body.repoPath);
    if (body.all) await git.discardAll(cwd);
    else await git.discard(cwd, body.paths ?? []);
    return git.status(cwd);
  });

  app.post("/api/git/commit", async (req) => {
    const body = parseBody(req, Repo.extend({ message: z.string().optional(), amend: z.boolean().optional() }));
    const cwd = await repo(body.repoPath);
    const commit = await git.commit(cwd, body.message ?? "", { amend: body.amend });
    return { commit, status: await git.status(cwd) };
  });

  // Whether the draft button can work at all — read when the view opens, so a
  // machine with no usable default provider shows the button disabled with the
  // reason, instead of a button that fails on every click.
  app.get("/api/git/commit-message", async () => commitMessage.availability());

  app.post("/api/git/commit-message", async (req) => {
    const body = parseBody(req, Repo.extend({ hint: z.string().optional() }));
    return { message: await commitMessage.generate(await repo(body.repoPath), { hint: body.hint }) };
  });

  app.post("/api/git/checkout", async (req) => {
    const body = parseBody(req, Repo.extend({
      branch: requiredText, create: z.boolean().optional(), from: optionalText,
    }));
    const cwd = await repo(body.repoPath);
    await git.checkout(cwd, body.branch, { create: body.create, from: body.from });
    return git.status(cwd);
  });

  app.delete("/api/git/branch", async (req) => {
    const body = parseBody(req, Repo.extend({ branch: requiredText, force: z.boolean().optional() }));
    const cwd = await repo(body.repoPath);
    await git.deleteBranch(cwd, body.branch, { force: body.force });
    return git.branches(cwd);
  });

  app.post("/api/git/stash", async (req) => {
    const body = parseBody(req, Repo.extend({
      message: z.string().optional(), includeUntracked: z.boolean().optional(),
    }));
    const cwd = await repo(body.repoPath);
    const message = await git.stashPush(cwd, { message: body.message, includeUntracked: body.includeUntracked });
    return { message, stashes: await git.stashes(cwd), status: await git.status(cwd) };
  });

  app.post("/api/git/stash/apply", async (req) => {
    const body = parseBody(req, Repo.extend({ index: z.number(), pop: z.boolean().optional() }));
    const cwd = await repo(body.repoPath);
    const message = await git.stashApply(cwd, body.index, { pop: body.pop });
    return { message, stashes: await git.stashes(cwd), status: await git.status(cwd) };
  });

  app.delete("/api/git/stash", async (req) => {
    const body = parseBody(req, Repo.extend({ index: z.number() }));
    const cwd = await repo(body.repoPath);
    const message = await git.stashDrop(cwd, body.index);
    return { message, stashes: await git.stashes(cwd) };
  });

  app.post("/api/git/sync", async (req) => {
    const body = parseBody(req, Repo.extend({
      op: z.enum(["fetch", "pull", "push"]), setUpstream: z.boolean().optional(),
      branch: optionalText, remote: optionalText,
    }));
    const cwd = await repo(body.repoPath);
    const message = await git.sync(cwd, body.op, {
      setUpstream: body.setUpstream,
      branch: body.branch,
      remote: body.remote,
    });
    return { message, status: await git.status(cwd) };
  });

  // DESTRUCTIVE: drops every uncommitted change in the checkout and (with
  // `dropLocalCommits`) every commit origin doesn't have. The client shows the
  // counts and confirms before calling.
  app.post("/api/git/reset-to-origin", async (req) => {
    const body = parseBody(req, Repo.extend({ branch: requiredText, dropLocalCommits: z.boolean().optional() }));
    const cwd = await repo(body.repoPath);
    const summary = await git.resetToOrigin(cwd, body.branch, { dropLocalCommits: body.dropLocalCommits });
    return { summary, status: await git.status(cwd) };
  });
}
