/**
 * For a read that decides what a session may do, or that is used once and then discarded.
 *
 * A mode or an agent carries the tools a chat is NOT allowed to use. Read as "no such mode" after
 * a fault, a chat in a read-only mode started its turn with no restrictions at all. And the
 * transcript handed to a new provider is dropped once that session starts, so a failed read of it
 * lost the conversation for good. Both now stop, with a message that says to try again.
 */
import { logger, type LogFields } from "../log.js";
import { InvalidEntityIdError } from "./entity-id.js";

const log = logger("store");

/**
 * A `.catch` handler that logs the fault and throws a readable error in its place.
 *
 * Except for an id that could never name a record, which answers null: nothing is unreadable, there
 * is no such thing. A project manifest that names a mode by its title ("Read Only") is one, and
 * telling that chat to try again would stop it for good.
 */
export function unreadable(what: string, fields: LogFields): (err: unknown) => null {
  return (err) => {
    if (err instanceof InvalidEntityIdError) return null;
    log.warn("read failed, so the action was stopped", { what, ...fields, err });
    throw new Error(`${what} could not be read. Nothing was changed or started; try again.`, { cause: err });
  };
}
