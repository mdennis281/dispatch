/** Stopping a turn whose process is still being started. */
import type { ChatMessage } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import type { LiveSession } from "./live-session.js";
import type { OpenCards } from "./open-cards.js";
import type { SlotRules } from "./slot-rules.js";

export interface StopStartDeps {
  bus: Pick<EventBus, "publish">;
  cards: Pick<OpenCards, "drainPendingPermissions">;
  slots: Pick<SlotRules, "holdsForPause">;
  genId: () => string;
  now: () => number;
  emit: (message: ChatMessage) => Promise<void>;
  onTurnEnd: () => void;
  parkForPause: () => void;
}

/**
 * Stop, pressed before there is a runtime to interrupt. No turn-end event will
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
  // The start sees this after its current wait, and removes the skills it copied.
  session.startToken = undefined;
  session.started = false;
  // The next start builds its tool catalogue from scratch, so none is stale.
  session.pendingPolicyRestart = false;
  session.managerGrant?.revoke();
  session.managerGrant = undefined;
  const held = deps.slots.holdsForPause(session, 0);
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
  deps.onTurnEnd();
  if (held) deps.parkForPause();
  return true;
}
