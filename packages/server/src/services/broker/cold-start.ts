/** A turn whose process is still being started or still opening its conversation, and what the next start resumes. */
import { isConversationGone, type Chat, type ChatMessage, type HarnessEvent } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { logger } from "../../log.js";
import type { LiveSession, OutboxItem } from "./live-session.js";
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
  session.clearing = false;
  session.resumeSessionId = undefined;
  session.forkAtUuid = undefined;
  session.fork = false;
}

/** The outbox has gone to the runtime. Returns what a Stop can no longer take back. */
export function noteSent(session: LiveSession): OutboxItem[] {
  session.opening?.sent.push(...session.outbox);
  if (session.outbox.some((item) => item.command?.kind === "clear")) session.clearing = true;
  return session.opening ? [] : session.outbox;
}

/**
 * What an event says about the conversation. That it is open: but Goose reports
 * usage while it reloads one, and Claude fails the turn when it cannot open one,
 * then exits. And that a clear is done: it is a turn of its own, right after the
 * one it waited for, and Claude reports the new conversation's id within it.
 * Returns the messages that are the runtime's for good now that it is open.
 */
export function noteEvent(session: LiveSession, event: HarnessEvent): OutboxItem[] {
  if (event.type === "turn-end") session.clearing = false;
  const showsOpen = event.type !== "usage" && event.type !== "notice" && !(event.type === "turn-end" && !event.ok);
  if (!showsOpen || !session.opening) return [];
  const { sent } = session.opening;
  session.opening = undefined;
  return sent;
}

/**
 * The runtime is gone, by itself or because its session was ended. The next start
 * resumes what this one had open, or was to open: `beginOpening` took that off the
 * session and nothing put it back, so the message after a crash began a new
 * conversation, in a chat that looked the same as before.
 */
export function runtimeEnded(session: LiveSession, deps: StopStartDeps, err?: unknown): void {
  const { harnessSession: live, opening } = session;
  session.harnessSession = undefined;
  session.opening = undefined;
  // So is the catalogue it owed a refresh on.
  session.pendingPolicyRestart = false;
  if (!live) return;
  if (isConversationGone(err)) {
    forgetConversation(session, deps);
    return tell(session, deps, "warn", GONE);
  }
  if (!opening) {
    if (session.stopping) return; // `stop` and `fork` have said what comes next.
    if (session.clearing) return forgetConversation(session, deps);
    session.resumeSessionId = session.sessionId;
    return;
  }
  const { sent, ...from } = opening;
  // Also the way out for a conversation that can never be opened: without it, every message would fail.
  if (sent.some((item) => item.command?.kind === "clear")) return forgetConversation(session, deps);
  Object.assign(session, from);
  if (from.resumeSessionId && !session.stopping) tell(session, deps, "info", KEPT);
}

const GONE =
  "The agent's conversation for this chat no longer exists, so it could not be continued. Your next message starts a " +
  "new one. The transcript is still here, but the agent does not remember it.";
const KEPT =
  "The agent ended before it had opened this chat's conversation, so your message did not reach it. The chat has kept " +
  "its conversation: send the message again to continue it. If this keeps happening, \"Clear context\" starts a new one.";

function tell(session: LiveSession, deps: StopStartDeps, level: "info" | "warn", text: string): void {
  // After the error it explains, which is written later in this same tick.
  queueMicrotask(() => {
    void deps.emit({ kind: "notice", id: deps.genId(), chatId: session.chatId, ts: deps.now(), level, text });
  });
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
 * is still opening its conversation has not run what it was given either.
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
  session.opening = undefined; // Or the runtime's end would put it all back.
  deps.usage.resetBaseline(session);
  // Chained, for a shutdown to wait for: the next run resumes whatever the record names.
  session.writeChain = session.writeChain
    .catch(() => {})
    .then(() => deps.patchChat({ sessionId: undefined, costBaselineUsd: undefined, tokenBaseline: undefined }));
}
