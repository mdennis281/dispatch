/**
 * REST for "is this path any good?" — the two questions the new-project form has
 * to ask the disk before it can let you press a button.
 *
 *   GET /api/fs/roots        → { home, projectsRoot, sep, … }; `?quick=true` skips worktrees
 *   GET /api/fs/probe?path=  → { path, exists, isDirectory, isGit, empty }
 *
 * A browser page cannot see a filesystem. It can't tell you that the directory
 * you typed already holds a git repo, or that it doesn't exist yet, or where you
 * usually keep your projects — and a setup form that can't say any of that makes
 * you find out by pressing Create and reading an error. So the server answers.
 *
 * Read-only and deliberately shallow: this reports on a path, it never creates
 * one. Directory creation belongs to project create (`initRepo`), where it's the
 * consequence of a decision the human explicitly made, not of a keystroke in a
 * text field.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { FsMutationSchema, FsSelectKindSchema } from "@dispatch/shared";
import { parseBody, parseQuery, queryFlag, queryNumber, trimmedText } from "../http/validate.js";
import { fsRoots } from "../services/fs-roots.js";
import { probePath } from "../services/path-probe.js";

/** `?ext=png,jpg` or `?ext=.PNG` → `["png","jpg"]`. */
const extList = z.string().optional().transform((v) => {
  const parts = (v ?? "")
    .split(",")
    .map((e) => e.trim().replace(/^\./, "").toLowerCase())
    .filter(Boolean);
  return parts.length ? parts : undefined;
});

const RootsQuery = z.object({ quick: queryFlag.default(false) });
const PathQuery = z.object({ path: trimmedText });
const ListQuery = PathQuery.extend({ limit: queryNumber({ min: 1 }) });
const SearchQuery = z.object({
  root: trimmedText,
  q: z.string().default(""),
  limit: queryNumber({ min: 1 }),
  select: FsSelectKindSchema.default("any"),
  ext: extList,
  showHidden: queryFlag.default(false),
  includeIgnored: queryFlag.default(false),
});

export function registerFsRoutes(app: FastifyInstance): void {
  const { fsExplorer } = app.services;

  /**
   * Everywhere worth starting from.
   *
   * `home`/`projectsRoot`/`sep` are the original three fields, still here
   * because the new-project form reads them; `platform` and `roots` are
   * additive. Keeping the old keys means this endpoint didn't need a version.
   */
  app.get("/api/fs/roots", (req) => fsRoots(app.services, parseQuery(req, RootsQuery)));

  app.get("/api/fs/probe", async (req) => probePath(parseQuery(req, PathQuery).path));

  app.get("/api/fs/list", async (req) => {
    const { path, limit } = parseQuery(req, ListQuery);
    return fsExplorer.list(path, { limit });
  });

  app.get("/api/fs/details", async (req) => fsExplorer.details(parseQuery(req, PathQuery).path));

  app.get("/api/fs/search", async (req, reply) => {
    const { root, q, limit, select, ext, showHidden, includeIgnored } = parseQuery(req, SearchQuery);
    // Each pause in typing starts a search and abandons the last one. Without
    // this the abandoned walks kept running and slowed the one being waited on.
    const abort = new AbortController();
    reply.raw.once("close", () => abort.abort());
    const results = await fsExplorer.search(root, q, {
      signal: abort.signal,
      limit,
      includeIgnored,
      filter: { select, extensions: ext, showHidden },
    });
    return { root, results };
  });

  /**
   * Every write, behind one route.
   *
   * A discriminated union rather than six endpoints because these all share the
   * same result shape (partial success, per-path errors) and the same guards,
   * and because the UI dispatches them from one place — an undo stack that had
   * to know which URL each operation lived at would be six times the wiring for
   * no extra clarity.
   */
  // 200 even for a failed mutation: the body carries per-path errors, and a
  // non-2xx would collapse "two of five files were locked" into "the request
  // failed", which is exactly the distinction the caller needs.
  app.post("/api/fs/mutate", async (req) => fsExplorer.mutate(parseBody(req, FsMutationSchema)));
}
