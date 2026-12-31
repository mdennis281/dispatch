/**
 * How a chat's last run ENDED, for a reader that only sees it come to rest.
 *
 * A status cannot say. A run that dies on a usage limit settles as `failed`, but
 * if failover then moves the chat, `setSubscription` registers a fresh session and
 * the chat is `idle`: the same status as one that finished its work. On 2026-12-24
 * that is how a parent chat was told that two children "finished a run and [are]
 * now idle" when both had stopped mid-task with PRs open.
 *
 * So this reads what the run wrote down: its `result` row, and the resume plan on
 * the chat record, and the wakes the chat queued for itself. All survive a restart, which an in-memory note would not.
 */
import { isLimitSentence, type ChatStatus, type ChatMessage, type ResultRow } from "@dispatch/shared";
import type { Store } from "../store/index.js";
import { readFault } from "../store/read-fault.js";
import { resumeStillDue } from "./limit-recovery.js";

export interface RunOutcome {
  ended: "ok" | "limit" | "error";
  /** The limit sentence as the provider wrote it. Only for `limit`. */
  reason?: string;
  /** When the chat continues by itself (epoch ms): an armed resume, or a wake it queued for itself. */
  resumesAt?: number;
}

/** How far back to look for the run's result. A run writes little after it. */
const TAIL_ROWS = 30;

/**
 * This run's result row, or undefined when it wrote none (a session that crashed or
 * was refused at the start). A user row after the last result opened a new run, so
 * whatever is above it describes an older one.
 */
function lastResult(rows: readonly ChatMessage[]): ResultRow | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.kind === "result") return row;
    if (row?.kind === "user") return undefined;
  }
  return undefined;
}

export async function readRunOutcome(
  store: Pick<Store, "readMessages" | "chatOrNull" | "listChatWakes">,
  chatId: string,
  status: ChatStatus,
): Promise<RunOutcome> {
  const [rows, chat, wakes] = await Promise.all([
    store.readMessages(chatId, { limit: TAIL_ROWS }).catch(readFault("transcript", { chatId }, [])),
    store.chatOrNull(chatId),
    store.listChatWakes(chatId).catch(readFault("queued wakes", { chatId }, [])),
  ]);
  // Only its own: a wake from another chat is new work, not the rest of this run's.
  const due = [resumeStillDue(chat)?.at, wakes.find((w) => w.fromChatId === chatId)?.at].filter((at) => at !== undefined);
  const resumesAt = due.length ? Math.min(...due) : undefined;
  const last = lastResult(rows);
  const failed = status === "failed" || status === "error" || !!last?.isError;
  if (last?.isError && (last.subtype === "usage_limit" || isLimitSentence(last.result))) {
    return { ended: "limit", reason: last.result, resumesAt };
  }
  return { ended: failed ? "error" : "ok", resumesAt };
}
