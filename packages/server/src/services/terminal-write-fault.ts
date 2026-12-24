/**
 * What the log keeps when a terminal's output or its row could not be written.
 *
 * Neither is worth failing a command over, so the writers swallow it, and they used
 * to swallow it in silence. The output is gone for good at that point: it has left
 * the write-behind buffer, and `terminal_output` later reads back a transcript with a
 * hole in it and nothing to say why. Beside terminal.ts and not in it, because that
 * file is held to its size.
 */
import { logger } from "../log.js";

const log = logger("terminals");

/** A server that prints all day flushes several times a second, and a full disk fails every one. */
const EVERY_MS = 60_000;

interface Shell {
  id: string;
  chatId: string;
}

/**
 * A `.catch` for a batch that will never reach the transcript. Its size only: what a
 * shell printed is not ours to log.
 */
export function outputLost(term: Shell, lines: number): (err: unknown) => undefined {
  return log.swallow("terminal output lost, transcript not written", { chatId: term.chatId, terminalId: term.id, lines },
    { every: EVERY_MS, key: `lines|${term.id}` });
}

/** A `.catch` for the shell's own record (name, cwd, last exit code), which the next write replaces. */
export function rowNotSaved(term: Shell): (err: unknown) => undefined {
  return log.swallow("terminal record not saved", { chatId: term.chatId, terminalId: term.id }, { every: EVERY_MS, key: `row|${term.id}` });
}
