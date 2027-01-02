/** Chats whose provider cannot run them: it was gone when their turn came, or it was switched off under them. */
import type { HarnessKind, ProviderUnavailable } from "@dispatch/shared";
import { ProviderUnavailableError, type HarnessRegistry } from "../../harness/index.js";
import { logger } from "../../log.js";
import { dropOutbox, type StopStartDeps } from "./cold-start.js";
import type { LiveSession } from "./live-session.js";
import type { SlotRules } from "./slot-rules.js";

const log = logger("broker");

/**
 * A turn reached its start and the provider cannot run it.
 *
 * Settles as an error does (status `error`, a notice on the transcript, the `error` event tagged
 * `provider-unavailable`) because that is what is PERSISTED and therefore what a reload shows. What it must never do is
 * touch `chat.harness`: the chat stays on its provider, and the next send after the provider is back simply works.
 */
export function refuseTurn(
  session: LiveSession,
  unavailable: ProviderUnavailable,
  deps: Pick<StopStartDeps, "usage" | "patchChat">,
  onError: (err: Error) => void,
): void {
  session.abortController = undefined;
  // The message that asked for this turn is dropped, not kept for later. Delivering it whenever the provider happens
  // to return (maybe tomorrow, into a conversation that has moved on) would be a turn nobody asked for at that moment.
  // Its row stays in the transcript beside the notice.
  dropOutbox(session, deps);
  onError(new ProviderUnavailableError(unavailable));
}

export interface SwitchedOffDeps {
  sessions: ReadonlyMap<string, LiveSession>;
  slots: Pick<SlotRules, "isTurnLive">;
  harnesses: Pick<HarnessRegistry, "resolve"> | undefined;
  /** Its plugin is being updated, and brings it back in a moment. */
  restarting?: boolean;
  stop: (chatId: string) => Promise<void>;
  stopKeepingQueued: (chatId: string) => Promise<void>;
}

/**
 * A provider's plugin was switched off. No runtime of its outlives it: Codex's lost their shared server with it and
 * never heard, so a chat that was being answered said "running" for good, and one at rest failed on its next message
 * even with the provider back.
 *
 * A chat with a turn ends with the reason. One at rest loses its runtime as the idle sweep takes it, without a word.
 * Every one of them goes on with its conversation once the provider is back.
 */
export async function providerSwitchedOff(kind: HarnessKind, deps: SwitchedOffDeps): Promise<void> {
  const resolved = deps.harnesses?.resolve(kind);
  if (!resolved || resolved.ok) return;
  const why = new ProviderUnavailableError(resolved.unavailable);
  // A start with no runtime yet is waiting for the provider to be back: ended here, its message would be lost.
  const waits = (s: LiveSession): boolean => !!deps.restarting && !s.harnessSession;
  const onIt = [...deps.sessions.values()].filter((s) => s.harnessKind === kind && s.started && !waits(s));
  await Promise.all(onIt.map((session) => {
    const { chatId } = session;
    const working = deps.slots.isTurnLive(session);
    if (working) session.endingWith = why;
    else session.switching = true;
    return (working ? deps.stop(chatId) : deps.stopKeepingQueued(chatId))
      .catch(log.swallow("chat of a switched-off provider not stopped", { chatId }));
  }));
}
