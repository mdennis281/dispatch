/** What a tab sends about its connection itself, handled in the server's routes/ws.ts. */
import * as z from "zod";

/** Liveness probe. The server answers with `pong` carrying the same nonce. */
export const PingActionSchema = z.object({
  type: z.literal("ping"),
  nonce: z.string(),
});

/**
 * How a tab's previous connection ended, told on the next one.
 *
 * Only the browser knows most of this. When a phone suspends the app or leaves
 * the wifi, the server sees nothing at all, or a bare close minutes later, and
 * "it keeps going back to the connecting screen" could not be explained from the
 * log. A fixed set of words and numbers, no free text: it goes into the log.
 */
export const ConnectionLostActionSchema = z.object({
  type: z.literal("connection-lost"),
  /**
   * - `closed`: the other end or the network closed it, see `code`
   * - `no-pong`: the server did not answer a heartbeat in time
   * - `suspended`: nothing ran for so long that the page must have been asleep
   * - `unwritable`: a send on it threw
   * - `retry`: the person pressed the button
   */
  cause: z.enum(["closed", "no-pong", "suspended", "unwritable", "retry"]),
  code: z.number().int().min(0).max(4999),
  /** Where the page was: in front, in the background, or just brought back. */
  page: z.enum(["visible", "hidden", "returned"]),
  /** How long that connection had lasted. */
  upMs: z.number().int().nonnegative(),
  /** How long nothing had been heard on it when it was given up. */
  quietMs: z.number().int().nonnegative(),
  /** From giving it up to the handshake of this one. */
  downMs: z.number().int().nonnegative(),
  /** How many tries this one took. */
  attempts: z.number().int().nonnegative(),
});
export type ConnectionLostAction = z.infer<typeof ConnectionLostActionSchema>;
