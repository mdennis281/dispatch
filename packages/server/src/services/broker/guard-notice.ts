import type { HarnessGuardBlockedEvent } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { backgroundShellRefusal } from "../shell-guard.js";

/**
 * Toast a guard refusal, and return the text for its transcript row.
 *
 * The background-shell refusal gets the row but no toast: agents reach for
 * `run_in_background` constantly and recover on their own, so it was popping up
 * all day over something nobody has to act on.
 */
export function announceGuardBlock(
  bus: EventBus,
  chatId: string,
  event: HarnessGuardBlockedEvent,
): string {
  const text = `Blocked: ${event.reason}`;
  if (event.reason !== backgroundShellRefusal()) {
    bus.publish({ type: "notice", chatId, level: "warn", text });
  }
  return text;
}
