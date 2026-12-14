/**
 * The client half of `request_browser_takeover`: the agent asking the human to
 * drive its browser for a moment. Contract in `shared/src/browser-takeover.ts`.
 *
 * Pure, so the reducer wiring and the card's states are testable in the node
 * vitest environment, which renders no JSX.
 */
import {
  BROWSER_TAKEOVER_ANSWERS,
  parseBrowserTakeoverAnswer,
  readBrowserTakeover,
  type BrowserMcpServer,
  type BrowserTakeoverOutcome,
  type PermissionRequest,
  type PermissionRow,
} from "@dispatch/shared";

/**
 * The viewer prominence a pending card asks for, or null when the card is not
 * a takeover. Fed to `useBrowserPreview.requestControl`.
 */
export function takeoverControlRequest(
  req: Pick<PermissionRequest, "id" | "chatId" | "toolName" | "input">,
): { chatId: string; requestId: string; reason: string; server: BrowserMcpServer } | null {
  if (req.toolName !== "AskUserQuestion") return null;
  const t = readBrowserTakeover(req.input);
  return t ? { chatId: req.chatId, requestId: req.id, reason: t.reason, server: t.server } : null;
}

/** The `answer-question` payload for an outcome, note folded in server-side. */
export function takeoverAnswer(outcome: BrowserTakeoverOutcome, note?: string) {
  const label = BROWSER_TAKEOVER_ANSWERS[outcome];
  const trimmed = note?.trim();
  return { optionId: label, answer: label, ...(trimmed ? { notes: trimmed } : {}) };
}

export type TakeoverCardState =
  | { kind: "open" }
  | { kind: "resolved"; outcome: BrowserTakeoverOutcome; note?: string }
  /** Ended without an outcome: a stopped turn, an ended session, the human typing instead. */
  | { kind: "withdrawn"; why: string };

/**
 * What a takeover card shows, read off its row — the same answer live, after
 * a reload (the resolved row is persisted with the answer in `message`), and
 * for the in-memory row a teardown denies.
 */
export function takeoverCardState(row: Pick<PermissionRow, "decision" | "message">): TakeoverCardState {
  if (row.decision === "pending") return { kind: "open" };
  if (row.decision === "allow") {
    const parsed = parseBrowserTakeoverAnswer(row.message);
    if (parsed) return { kind: "resolved", ...parsed };
  }
  return { kind: "withdrawn", why: withdrawnWhy(row.message) };
}

/** A teardown's terse reason ("Interrupted.") as a sentence about the card. */
function withdrawnWhy(message: string | undefined): string {
  const m = message?.trim();
  if (!m || m === "Denied by user.") return "Withdrawn — the agent stopped waiting for you.";
  if (m === "Interrupted.") return "Withdrawn when the turn was stopped.";
  if (m === "Session stopped." || m === "Session ended.") return "Withdrawn when the session ended.";
  return `Withdrawn: ${m}`;
}

/** The footer sentence for a resolved card. */
export function takeoverResolvedText(outcome: BrowserTakeoverOutcome): string {
  return outcome === "done" ? "You handed the browser back" : "You said you couldn't do this";
}
