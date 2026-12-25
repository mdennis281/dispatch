/**
 * A failure in the browser, as the app reports it to `POST /api/client-errors`,
 * where it becomes a line in the server log under the scope `client`.
 *
 * Before this the server knew nothing of what broke on a screen. A blank window on
 * a phone left its only trace in a console nobody can open there, and a report of it
 * began with "can you reproduce it?".
 *
 * Over-long text is cut and an id that does not look like one is dropped, neither is
 * refused: the crash being described has already happened, and a 400 would lose it.
 */
import * as z from "zod";

export const CLIENT_ERROR_PATH = "/api/client-errors";

/** What the browser sends at most, in characters. The server keeps a good deal less of it. */
export const CLIENT_ERROR_LIMITS = { message: 500, stack: 6_000, componentStack: 3_000 } as const;

/** The route's own body cap: the limits above in three-byte characters, and room for the rest. */
export const CLIENT_ERROR_MAX_BYTES = 32 * 1024;

const cut = (max: number) => z.string().transform((s) => s.slice(0, max));
/** A machine-made name: a view, a build, a chat id. Never free text. */
const label = (max: number) => z.string().max(max).regex(/^[\w.:+-]+$/).optional().catch(undefined);

export const ClientErrorReportSchema = z.object({
  /**
   * `render`: a React boundary caught it. `response`: nothing broke yet, but a response
   * did not match its schema. The other two are the browser's own events.
   */
  kind: z.enum(["error", "unhandledrejection", "render", "response"]),
  name: cut(60).default("Error"),
  message: cut(CLIENT_ERROR_LIMITS.message).default(""),
  stack: cut(CLIENT_ERROR_LIMITS.stack).optional(),
  componentStack: cut(CLIENT_ERROR_LIMITS.componentStack).optional(),
  /** Which boundary caught it: `app`, `row <id>`, `plugin <id> · <slot>`. */
  where: cut(80).optional(),
  build: label(60),
  /** The page that was open: `chat`, `git`, `app-settings:plugins`. */
  view: label(80),
  chatId: label(64),
  /** The request whose failure this was, so its own line and this one are found together. */
  requestId: label(64),
  /** That request's HTTP status. */
  status: z.number().int().min(100).max(599).optional().catch(undefined),
  /** How often the same failure has happened on that page since it was last reported. */
  repeats: z.number().int().min(1).max(1_000_000).optional().catch(undefined),
});

export type ClientErrorReport = z.output<typeof ClientErrorReportSchema>;
