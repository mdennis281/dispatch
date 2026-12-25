/**
 * REST for the composer's file-path picker and the command palette's file search.
 *   GET /api/files?chatId=&q=&limit=    → { root, files: IndexedFile[] }
 *   GET /api/files?projectId=&q=&limit= → same, rooted at the project checkout
 *
 * A browser page can never learn a real filesystem path (the OS file dialog and
 * drag-and-drop both hand back a bare basename), so "insert the path to a file"
 * has to be answered by the server, which can actually see the disk.
 *
 * With `chatId` the search root is that chat's own working directory — its
 * worktree when it has one, else the project checkout — so the paths handed back
 * are the paths the agent for THAT chat will resolve.
 *
 * `projectId` exists for the command palette, which is reachable with no chat
 * open at all (and is the FIRST thing you touch after switching projects). It
 * searches the primary checkout, which is the only working directory a project
 * is guaranteed to have.
 *
 * Both go through the git-backed, cached {@link FileIndexService} rather than
 * the explorer's walker: this is a keystroke-latency path over a repo, which is
 * exactly what `git ls-files` plus a 10s cache is good at. `/api/fs/search` is
 * the one that can look outside a checkout.
 */
import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { HttpError, chatRoot } from "@dispatch/shared";
import { chatOr404, projectOr404 } from "../http/lookups.js";
import { optionalText, parseQuery, queryNumber, ValidationError } from "../http/validate.js";

// Moved to `@dispatch/shared` once the composer's picker needed to open at the
// same directory: two copies would be two chances for the picker to browse
// somewhere the agent isn't. Re-exported for the callers that already had it.
export { chatRoot };

const FilesQuery = z.object({
  chatId: optionalText,
  projectId: optionalText,
  q: z.string().default(""),
  limit: queryNumber({ min: 1 }),
});

export function registerFileRoutes(app: FastifyInstance): void {
  const { store } = app.cm;
  const { fileIndex } = app.services;

  /** The directory to search: the chat's own, else the project's checkout. */
  async function searchRoot(chatId: string | undefined, projectId: string | undefined): Promise<string> {
    if (chatId) {
      const chat = await chatOr404(store, chatId);
      return chatRoot(chat, await projectOr404(store, chat.projectId));
    }
    if (!projectId) throw new ValidationError("chatId or projectId required");
    const { repoPath } = await projectOr404(store, projectId);
    if (!repoPath) throw new HttpError(409, "project has no checkout to search");
    return repoPath;
  }

  app.get("/api/files", async (req) => {
    const { chatId, projectId, q, limit } = parseQuery(req, FilesQuery);
    const root = await searchRoot(chatId, projectId);
    return { root, files: await fileIndex.search(root, q, limit ?? 50) };
  });
}
