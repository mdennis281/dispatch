/**
 * What the homepage's ONE list carries besides the chat itself — the worktree a
 * chat is standing in and the pull request it opened — as pure functions over
 * what the client stores already hold.
 *
 * NOTHING HERE FETCHES, and that is the point of the module existing at all.
 * Both lists are already resident and already LIVE: the listed chats are in
 * `stores/chats` and follow `chat-update`, their PRs, the open ones and those with
 * no chat are in `stores/prs` and follow `pr-record-update`. Adding them to `GET /api/home`
 * would have bought a second copy of facts the page is already subscribed to —
 * one that goes stale behind a TTL and cannot show a worktree appearing while
 * you look at it. So the server side of this rework is unchanged, and the rows
 * below are a fold over memory.
 *
 * Pure (and tested) rather than inlined into the components because the
 * interesting part of all of it is the JOIN, not the markup: a live worktree
 * path has no branch on it, a PR has to survive the chat that opened it being
 * deleted, and a PR's whole state has to fold into one word and one colour.
 */
import type { Chat, PrRosterRow } from "@dispatch/shared";
import { worktreeKey } from "@dispatch/shared";
import type { DotTone } from "../ui/StatusDot.js";
import { summarizeChecks } from "../pr/checks.js";
import { reviewVerdict } from "../pr/reviewDecision.js";

/* ------------------------------------------------------------- worktrees */

/** One live worktree, with the branch and the chat it belongs to. */
export interface HomeWorktreeRow {
  /** `worktreeKey(path)` — identity across git's and `join()`'s spellings. */
  key: string;
  path: string;
  /** The branch git gave it, or "" when no history record names one. */
  branch: string;
  chatId: string;
  chatTitle: string;
  projectId: string;
  /** When this tree was first seen as the chat's. Falls back to the chat's own. */
  createdAt: number;
}

/**
 * Every worktree that exists RIGHT NOW, newest first.
 *
 * Read off `Chat.worktrees` — the set the detector rewrites to the live truth
 * on every reconcile — and joined to `Chat.worktreeHistory` for the branch,
 * because the live array is paths only. That join is the whole reason the
 * history field exists: the flattened directory leaf (`feat-a-b`) cannot be
 * read back to `feat/a-b` vs `feat/a/b` without guessing, and guessing is what
 * the record replaced (see `shared/worktree-history.ts`).
 *
 * LIVE ONLY, deliberately. The history is append-only and keeps a record long
 * after the reaper takes the directory, which is right for attributing an
 * orphaned PR and wrong for a list whose heading says "worktrees" — on a
 * months-old install that list is hundreds of directories that are not there.
 *
 * Deduped on the key: two chats can both claim a path (one cut it, another was
 * pointed at it), and a list that shows the directory twice reads as two trees.
 * The newer claim wins, since that is the one a reconcile wrote most recently.
 */
export function worktreeRows(chats: readonly Chat[]): HomeWorktreeRow[] {
  const byKey = new Map<string, HomeWorktreeRow>();
  for (const chat of chats) {
    if (chat.archived) continue;
    const history = new Map(
      (chat.worktreeHistory ?? []).map((r) => [worktreeKey(r.path), r]),
    );
    for (const path of chat.worktrees) {
      const key = worktreeKey(path);
      const record = history.get(key);
      const row: HomeWorktreeRow = {
        key,
        path,
        branch: record?.branch ?? "",
        chatId: chat.id,
        chatTitle: chat.title,
        projectId: chat.projectId,
        createdAt: record?.createdAt ?? chat.createdAt,
      };
      const held = byKey.get(key);
      if (!held || row.createdAt > held.createdAt) byKey.set(key, row);
    }
  }
  return [...byKey.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/* ------------------------------------------------------------------- prs */

/**
 * The pull requests each chat opened, newest-and-most-live first.
 *
 * Keyed off `PrRecord.chatId` — the registry's own attribution — rather than
 * `Chat.prs`, which holds the same edge from the other side. One direction has
 * to win or the two can disagree, and the registry's is the one that survives a
 * chat being rewritten: it is also what `buildChatTree` already follows to file
 * a reviewer under the chat that opened the change it is reading.
 *
 * Open first, because a row has space for ONE mark and an open PR is the one
 * still worth a glance; within each half, most recently changed.
 */
export function prsByChat(prs: readonly PrRosterRow[]): Map<string, PrRosterRow[]> {
  const by = new Map<string, PrRosterRow[]>();
  for (const pr of prs) {
    if (!pr.chatId) continue;
    const list = by.get(pr.chatId);
    if (list) list.push(pr);
    else by.set(pr.chatId, [pr]);
  }
  const rank = (p: PrRosterRow) => (p.state === "open" ? 0 : 1);
  for (const list of by.values()) {
    list.sort((a, b) => rank(a) - rank(b) || b.lastChangedAt - a.lastChangedAt);
  }
  return by;
}

/** The live worktrees each chat owns, newest first. See {@link worktreeRows}. */
export function worktreesByChat(rows: readonly HomeWorktreeRow[]): Map<string, HomeWorktreeRow[]> {
  const by = new Map<string, HomeWorktreeRow[]>();
  for (const row of rows) {
    const list = by.get(row.chatId);
    if (list) list.push(row);
    else by.set(row.chatId, [row]);
  }
  return by;
}

/**
 * The pull requests that no chat row on this page can carry — open first.
 *
 * `noChat`: the ones Dispatch never opened (dependabot's, a human's, anything pushed
 * from a terminal), which have no `chatId` at all.
 *
 * `elsewhere`: the OPEN ones whose chat is not on the page, because it is past the
 * load cap, archived or deleted. The header counts them, and an open PR nobody is
 * driving is exactly the one worth noticing. The settled ones of such chats are as
 * much history as the chats are, and the Workspace view has them.
 *
 * They were one list, "with no chat", and on the install with 3,650 PRs that said
 * 2,793 where 28 had none: the rest had a chat this page had not loaded.
 *
 * They get the same treatment as the never-started chats: one muted line at the
 * foot of the list, which opens.
 */
export function orphanPrs(
  prs: readonly PrRosterRow[],
  onPage: ReadonlySet<string>,
): { noChat: PrRosterRow[]; elsewhere: PrRosterRow[] } {
  const rank = (p: PrRosterRow) => (p.state === "open" ? 0 : 1);
  const sorted = [...prs].sort((a, b) => rank(a) - rank(b) || b.lastChangedAt - a.lastChangedAt);
  return {
    noChat: sorted.filter((pr) => !pr.chatId),
    elsewhere: sorted.filter((pr) => pr.chatId && !onPage.has(pr.chatId) && pr.state === "open"),
  };
}

/** The line those fold into. */
export function orphanLabel(noChat: number, elsewhere: number): string {
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  if (noChat === 0) return `${count(elsewhere, "open pull request")} in chats not listed here`;
  return `${count(noChat, "pull request")} with no chat${elsewhere > 0 ? ` · ${elsewhere} open in chats not listed here` : ""}`;
}

/**
 * A pull request folded into the ONE mark a chat row has room for: a tone and a
 * word.
 *
 * The order of the tests is the order of what stops a merge. A draft is not
 * waiting on anything; a hold was parked deliberately; failing CI and requested
 * changes are both work somebody has to do, and of those the human one is the
 * one that stalls — so it wins. Everything else on an open PR is just "open".
 *
 * Settled PRs keep a tone and lose the detail: a merged PR's last check run is
 * a fact about history, and this is a four-character column.
 */
export function prMark(pr: PrRosterRow): { tone: DotTone; label: string } {
  if (pr.state === "merged") return { tone: "success", label: "merged" };
  if (pr.state === "closed") return { tone: "muted", label: "closed" };
  if (pr.isDraft) return { tone: "muted", label: "draft" };
  if (pr.hold) return { tone: "warn", label: "on hold" };

  // Tone AND wording from the shared mapping, never spelled again here: this
  // function previously called requested changes `warn` where `reviewVerdict`
  // (and therefore the PRs panel, the Workspace roster and the transcript) call
  // it `danger`, which is exactly the drift `pr/reviewDecision.ts` was extracted
  // to prevent. Only the PRECEDENCE below is this surface's own.
  const review = reviewVerdict(pr.reviewDecision, true);
  const checks = summarizeChecks(pr.checks ?? []);

  // THE PRECEDENCE, stated once. Requested changes outranks a red run: both are
  // work somebody has to do, and the human one is the one that stalls — CI
  // reruns itself on a push, a reviewer does not.
  // `review` is non-null for an open PR by construction, and the guards say so
  // rather than asserting it: a `!` here would be claiming something about
  // another module's branches that only holds until someone edits them.
  if (review && pr.reviewDecision === "changes_requested") return review;
  if (checks.failed > 0) return { tone: "danger", label: "CI failing" };
  if (checks.pending > 0) return { tone: "info", label: "CI running" };
  if (review && pr.reviewDecision === "approved") return review;

  // `review_required` and "no decision yet" deliberately read as plain `open`.
  // They are the DEFAULT state of an open pull request — on a repo whose policy
  // requires a review, every PR has one of them for most of its life — and a
  // mark that fires on everything carries no information at the glance this
  // column exists for. The full phrase is still in the tooltip and the
  // accessible name, which is where a reader who wants it looks.
  return { tone: "accent", label: "open" };
}
