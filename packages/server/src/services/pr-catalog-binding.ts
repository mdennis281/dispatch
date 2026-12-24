/**
 * The one place a PR-catalog call made for an agent's tool can fail.
 *
 * The tools draw a card from the catalog and must work without it, so all 26 of their calls ended
 * in `.catch(() => null)`: a catalog that could not be read looked exactly like a PR nobody had
 * recorded. The fault is logged here instead, and the tools just call it.
 */
import type { ManagerMcpPrRegistry } from "./mcp/manager-mcp.js";
import { catalogFault } from "./pr-registry.js";

/** `catalog` with every method answering null, and logging why, instead of rejecting. */
export function recordingCatalog(catalog: ManagerMcpPrRegistry, chatId: string): ManagerMcpPrRegistry {
  const on = <T = null>(op: string, number?: number, repo?: string) =>
    catalogFault<T>(op, { chatId, number, repo });
  return {
    snapshot: (n, repo) => catalog.snapshot(n, repo).catch(on("snapshot", n, repo)),
    refresh: (n, repo) => catalog.refresh(n, repo).catch(on("refresh", n, repo)),
    reviewAgent: (n, repo) => catalog.reviewAgent(n, repo).catch(on("reviewer state", n, repo)),
    refreshByThread: (id) => catalog.refreshByThread(id).catch(on("refresh by thread")),
    snapshotByThread: (id) => catalog.snapshotByThread(id).catch(on("snapshot by thread")),
    noteWatched: (n, repo) => catalog.noteWatched(n, repo).catch(on<void>("watch note", n, repo)),
    noteReviewRequestError: (n, repo, failed) =>
      catalog.noteReviewRequestError(n, repo, failed).catch(on<void>("reviewer refusal note", n, repo)),
    notePostedReview: (n, repo, by) =>
      catalog.notePostedReview(n, repo, by).catch(on<void>("posted review note", n, repo)),
    raiseReviewRoundCap: async (n, repo, extra) =>
      catalog.raiseReviewRoundCap?.(n, repo, extra).catch(on<void>("round cap raise", n, repo)),
  };
}
