/**
 * Deleting a chat, completely — the ONE path both `DELETE /api/chats/:id` and
 * the retention sweep go through.
 *
 * It lives outside the route because `store.deleteChat` on its own is a trap:
 * it removes the record and the transcript and leaves behind a live
 * subprocess, its shells, any browser shim it launched, attention items
 * pointing at a chat that no longer exists, checkpoint refs pinning commits in
 * the user's repository forever, and every other connected client still
 * showing the row. Each step below exists because one of those happened.
 */
import type { Services } from "./container.js";
import type { ReleaseScope } from "./chat-processes.js";
import { logger } from "../log.js";

/** What deleting a chat reaches into. */
export type ChatDeletionDeps = Pick<
  Services,
  | "store"
  | "bus"
  | "broker"
  | "attention"
  | "terminals"
  | "chatProcesses"
  | "checkpoints"
> &
  // Optional so the callers and tests that predate terminal backends keep
  // compiling; absent is "no backend could own anything for this chat".
  Partial<Pick<Services, "terminalBackends">>;

/**
 * Stop, reap and forget a chat, then delete it and tell every client.
 *
 * `scope` is how far the reap goes: `everything` when a person asked, since no
 * row is left afterwards to kill a leftover from, and no further than it ever
 * did for the retention sweep.
 */
export async function deleteChat(deps: ChatDeletionDeps, id: string, scope: ReleaseScope = "attached"): Promise<void> {
  const { store, bus, broker, attention, checkpoints } = deps;
  const existing = await store.getChat(id);
  // Read strictly, and before anything is torn down. `forget` below needs the project's
  // checkout once the chat's own worktrees are gone. Reading a fault as "no project" left
  // the refs in place and then dropped the rows, the only record that they exist. Failing
  // here costs a retry instead.
  const owner = existing?.projectId ? await store.getProject(existing.projectId) : null;
  // Tear the subprocess down, THEN forget the session so it can't leak. The
  // shared reap: stop the session, kill the shells (awaited), and kill what
  // outlived both — a browser shim can outlive the provider that launched it,
  // and after deletion the UI has no row from which a human could recover the
  // orphan. Its own `stop` sees the session still registered; `drop` follows.
  await deps.chatProcesses.release([id], (chatId) => broker.stop(chatId), scope).catch(logger("chat-deletion").swallow("processes of a deleted chat not released", { chatId: id }));
  // After the shells are killed, so a backend destroying the machine they ran
  // on is not racing its own live channels. Not awaited: a hypervisor that
  // takes a minute to destroy a container must not hold the delete open. Not
  // forgotten either — the registry awaits each hook, and a failure becomes a
  // `plugin_cleanup` row retried until it succeeds (plugins/cleanup.ts).
  void deps.terminalBackends?.chatDeleted({ chatId: id, projectId: existing?.projectId })
    .catch(logger("terminals").swallow("terminal backend cleanup for a deleted chat failed", { chatId: id }));
  broker.drop(id);
  // Authoritatively resolve every attention item this chat published — incl.
  // the "Session ended" one `stop()`→`onDone` just emitted — so no connected
  // client strands a phantom entry pointing at a now-deleted chat.
  for (const attId of attention.clearChat(id)) {
    bus.publish({ type: "attention-resolve", id: attId, chatId: id });
  }
  // BEFORE `deleteChat`, which drops the checkpoint rows — and those rows are
  // the only record of which worktrees this chat's refs live in. Without this
  // the refs (and the commits + trees they pin) stay in the user's repository
  // permanently: unreachable from any branch, but still referenced, so `git
  // gc` packs them instead of pruning and nothing ever reports them.
  //
  // The project's PRIMARY checkout is passed as the fallback and is not
  // optional: WorktreeReaper removes the worktree of a chat whose branch has
  // landed and leaves the chat behind, so for any chat deleted a while after
  // its work merged, every path its rows name is already gone. Refs are
  // shared repo-wide, so the primary checkout can always delete them.
  await checkpoints.forget(id, owner?.repoPath).catch(logger("chat-deletion").swallow("checkpoint refs of a deleted chat not removed", { chatId: id }));
  await store.deleteChat(id);
  await store.deleteChatWakes(id).catch(logger("chat-deletion").swallow("queued wakes of a deleted chat not removed", { chatId: id }));
  // Swept AGAIN, after the rows are gone. `forget` takes the per-chat lock,
  // so the first call already waited out any auto-checkpoint snapshot that
  // was mid-flight — but one that acquired the lock only after that call
  // released it writes its ref into a chat whose rows `deleteChat` has just
  // dropped, which is exactly the orphan nothing else can ever collect. The
  // second sweep costs one `for-each-ref` and finds nothing in the normal
  // case; it works off `repoPath` because the rows that named the worktrees
  // no longer exist.
  await checkpoints.forget(id, owner?.repoPath).catch(logger("chat-deletion").swallow("checkpoint refs of a deleted chat not removed", { chatId: id }));
  // Broadcast the deletion so EVERY client drops the chat (a second tab has no
  // other signal; the initiator's local purge only cleans itself).
  bus.publish({ type: "chat-deleted", chatId: id, projectId: existing?.projectId });
}
