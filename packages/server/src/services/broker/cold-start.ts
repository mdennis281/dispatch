/** Stopping a turn whose process is still being started, or is still opening its conversation. */
import type { Chat, ChatMessage } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { logger } from "../../log.js";
import type { LiveSession } from "./live-session.js";
import type { OpenCards } from "./open-cards.js";
import { cleanupSkills } from "./session-skills.js";
import type { SlotRules } from "./slot-rules.js";
import type { UsageLedger } from "./usage-ledger.js";

const log = logger("broker");

export interface StopStartDeps {
  bus: Pick<EventBus, "publish">;
  cards: Pick<OpenCards, "drainPendingPermissions">;
  slots: Pick<SlotRules, "holdsForPause">;
  usage: Pick<UsageLedger, "resetBaseline">;
  genId: () => string;
  now: () => number;
  emit: (message: ChatMessage) => Promise<void>;
  patchChat: (patch: Partial<Chat>) => Promise<void>;
  onTurnEnd: () => void;
  parkForPause: () => void;
}

/**
 * The runtime has what it needs to open its conversation, so the next start is
 * not to use it again. Kept until the runtime says it has: see {@link stopStart}.
 */
export function beginOpening(session: LiveSession): void {
  const { resumeSessionId, forkAtUuid, fork } = session;
  session.opening = { resumeSessionId, forkAtUuid, fork, sent: [] };
  session.resumeSessionId = undefined;
  session.forkAtUuid = undefined;
  session.fork = false;
}

/**
 * End a runtime that is still opening its conversation, and take back what it was
 * given. There is no turn to interrupt yet: Codex and Goose ignored a Stop here
 * and answered the message under a transcript that said "Interrupted."
 */
function retireOpening(session: LiveSession): void {
  const live = session.harnessSession;
  if (!live || !session.opening) return;
  const { sent, ...from } = session.opening;
  session.opening = undefined;
  Object.assign(session, from);
  session.outbox = [...sent, ...session.outbox];
  // First, so nothing it still has to say reaches the transcript.
  session.harnessSession = undefined;
  void live.dispose().catch(log.swallow("stopped runtime not disposed", { chatId: session.chatId }));
  session.abortController?.abort();
}

/**
 * Stop, pressed before there is a turn to interrupt. No turn-end event will
 * ever come for this turn, so it is settled here, as that event settles one that
 * was stopped: the same notice, transcript row, status and queue.
 *
 * Its messages are dropped, as `stop` drops them. Kept, they would be answered
 * along with whatever is sent next, which is what Stop was pressed to prevent.
 * A pause is the exception: it owes the chat the rest of its turn, and the
 * messages ARE the turn.
 *
 * Nothing is awaited. A message sent during a wait here would start the next
 * turn, and the settling below would then end that one.
 */
export function stopStart(session: LiveSession, deps: StopStartDeps): true {
  retireOpening(session);
  // The start sees this after its current wait, and removes the skills it copied.
  session.startToken = undefined;
  session.started = false;
  // The next start builds its tool catalogue from scratch, so none is stale.
  session.pendingPolicyRestart = false;
  session.managerGrant?.revoke();
  session.managerGrant = undefined;
  const held = deps.slots.holdsForPause(session, 0);
  const cleared = !held && session.outbox.some((item) => item.command?.kind === "clear");
  if (!held) session.outbox = [];
  deps.cards.drainPendingPermissions(session, "Interrupted.");
  deps.bus.publish({ type: "notice", chatId: session.chatId, level: "info", text: "Interrupted." });
  const at = deps.now();
  session.activity.turnEnd({}, at);
  void deps.emit({
    id: deps.genId(),
    chatId: session.chatId,
    ts: at,
    turn: session.turn,
    sessionId: session.sessionId,
    kind: "result",
    subtype: "interrupted",
    isError: false,
  });
  session.turn += 1;
  if (cleared) forgetConversation(session, deps);
  // It sends whatever was queued for after the turn. Unless a pause holds that back, it starts at once and takes
  // over the skills copied for this one: removed now, they went from under a start that had found them in place.
  const following = session.pendingSends.length > 0;
  deps.onTurnEnd();
  if (held) deps.parkForPause();
  if (held || !following) cleanupSkills(session);
  return true;
}

/**
 * Drop what a chat was still going to send, as its session ends. A runtime that
 * is still opening its conversation, or ended while it was, has not run what it
 * was given either.
 *
 * A session that had already ended keeps its messages for the next start. Not a
 * clear: a switch to another account and a shutdown both throw the session away.
 */
export function dropOutbox(session: LiveSession, deps: Pick<StopStartDeps, "usage" | "patchChat">): void {
  const cleared = [...(session.opening?.sent ?? []), ...session.outbox].some((item) => item.command?.kind === "clear");
  const ended = !session.started && (session.status === "done" || session.status === "error");
  if (cleared || !ended) session.outbox = [];
  if (cleared) forgetConversation(session, deps);
}

/**
 * A `/clear` dropped with the rest had already been announced in the transcript,
 * and the next message would have resumed everything it said was gone. With no
 * runtime to give it to, resuming nothing comes to the same.
 */
function forgetConversation(session: LiveSession, deps: Pick<StopStartDeps, "usage" | "patchChat">): void {
  session.sessionId = undefined;
  session.resumeSessionId = undefined;
  session.forkAtUuid = undefined;
  session.fork = false;
  deps.usage.resetBaseline(session);
  // Chained, for a shutdown to wait for: the next run resumes whatever the record names.
  session.writeChain = session.writeChain
    .catch(() => {})
    .then(() => deps.patchChat({ sessionId: undefined, costBaselineUsd: undefined, tokenBaseline: undefined }));
}
