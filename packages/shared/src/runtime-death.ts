/**
 * What a harness session's `events` throws when its runtime dies (see
 * `HarnessSession.events`), and how it says the one thing the host has to know
 * about it: that the conversation it was told to resume no longer exists.
 *
 * Without that the host cannot tell it from any other death. After any other,
 * the next message resumes the conversation. Here that would fail every time.
 */

const CONVERSATION_GONE = "conversation-gone";

/** The death as an error. `gone` matches the provider's own words for a conversation it does not have. */
export function runtimeDeath(message: string, gone: RegExp): Error {
  return gone.test(message) ? Object.assign(new Error(message), { code: CONVERSATION_GONE }) : new Error(message);
}

/** By code and not by class: an installed provider plugin carries its own copy of this package. */
export function isConversationGone(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === CONVERSATION_GONE;
}
