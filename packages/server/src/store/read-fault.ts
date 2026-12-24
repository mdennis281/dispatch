/**
 * The one place a failed store read is turned into `null`, and recorded.
 *
 * `getChat` and `getProject` already answer `null` for a record that does not
 * exist. So the ~150 call sites that wrote `store.getChat(id).catch(() => null)`
 * were never handling "not found"; all the catch did was report a FAULT (a file
 * another process holds locked, a corrupt record, a schema failure) as "does
 * not exist", with nothing written anywhere. It is the mistake request-log.ts
 * was built after: a locked `messages.jsonl` rendered as "No messages yet" and
 * took days to explain.
 *
 * Which read to call:
 *
 *  - `chatOrNull` / `projectOrNull` / `settingsOrNull`: the caller can carry on
 *    without the record (a title, a default, a pass that simply does nothing).
 *    The fault is logged here and the caller sees `null`.
 *  - `getChat` / `getProject` / `getSettings`: absence DECIDES something. If
 *    `null` leads to deleting, releasing or overwriting, a fault must not read
 *    as `null`. Let it throw, and skip the work until the record reads again.
 */
import { logger, type LogFields } from "../log.js";
import { InvalidEntityIdError } from "./entity-id.js";

const log = logger("store");

/**
 * One line per record per this long, carrying `suppressed: N` for the rest.
 *
 * Some of these reads sit on timers: the worktree detector re-reads every active
 * chat every 4s, so one corrupt record would write 21,600 lines a day and rotate
 * everything else out of the log. No `key` is passed, on purpose. The throttle
 * then keys on the chatId/projectId in the fields, while the logger's flood guard
 * still sees ONE message for them all, so a data dir that goes away entirely is
 * capped at 60 lines a minute instead of one per chat.
 */
export const READ_FAULT_EVERY_MS = 10 * 60_000;

/**
 * A `.catch` handler that records the fault against the record it hit, then answers `value`:
 * `null` for one record, `[]` for a list. For lists the fallback hides more, since one locked
 * directory turns a whole sweep over every project into a pass that found nothing to do.
 */
export function readFault<T = null>(
  entity: string,
  ids: LogFields = {},
  value: T = null as T,
): (err: unknown) => T {
  return (err) => {
    // An id that could never name a record is the caller's mistake, not the
    // store's: `null` is simply the truth, and a client probing `/api/chats/..%2f`
    // must not be able to fill the log at the default level.
    const level = err instanceof InvalidEntityIdError ? "debug" : "warn";
    log.log(level, `${entity} read failed`, { ...ids, err }, { every: READ_FAULT_EVERY_MS });
    return value;
  };
}
