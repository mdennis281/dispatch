import type { NoticeLevel } from "../stores/notices.js";
import { ApiError } from "./apiError.js";

/** Ready to push as a toast. */
export interface TakedownFailure {
  level: NoticeLevel;
  text: string;
  detail: string;
}

/**
 * What to say when a request that takes the server down fails.
 *
 * Two different things end up in the same `catch`. The server can say no, which is an
 * ApiError in its own words, and then nothing is going to happen. Or no reply comes at
 * all: the teardown can outrun its own answer on a slow box, and then the request probably
 * worked and the socket's `server-shutdown` will say so. Told apart nowhere, a refused
 * Restart read "the reply never arrived" and left you waiting for it.
 */
export function takedownFailure(verb: "Stop" | "Restart" | "Update", err: unknown): TakedownFailure {
  const detail = err instanceof Error ? err.message : String(err);
  return err instanceof ApiError
    ? { level: "error", text: `Couldn't ${verb.toLowerCase()} Dispatch`, detail }
    : { level: "warn", text: `${verb} requested, but the reply never arrived`, detail };
}
