/**
 * Tells the server when this page breaks, so that it is in the server log under the
 * scope `client` (see the route, routes/client-errors.ts, for who may post and why).
 *
 * Three sources: the browser's `error` and `unhandledrejection` events, and the React
 * boundaries (components/ErrorBoundary.tsx), whose catch keeps an error from ever
 * reaching the first two. A fourth is not a failure yet: a response that does not
 * match its schema (api/check.ts).
 *
 * What it must not do is make things worse. A component that throws on every render
 * reports as fast as it can draw, so one failure is sent once per
 * {@link REPEAT_WINDOW_MS} with a count, and a page has a budget it cannot exceed
 * whatever is wrong with it. And nothing in here may throw or reject: that would be a
 * fresh error event, reported in turn.
 *
 * Reasons go out raw but short, and the server decides what the log may keep
 * (client-error-record.ts). A failed request is the exception: its message is the
 * server's own words, so only the id of the request is sent.
 */
import { CLIENT_ERROR_LIMITS, CLIENT_ERROR_PATH, type ClientErrorReport } from "@dispatch/shared";
import { sessionFetch, useAuth } from "../stores/auth.js";
import { ApiError } from "./apiError.js";

export const REPEAT_WINDOW_MS = 10 * 60_000;
export const PER_MINUTE = 5;
export const PER_PAGE = 50;
/** Reports kept back until somebody is signed in: a crash on the way to the sign-in page. */
const MAX_HELD = 10;

type Report = Partial<ClientErrorReport> & Pick<ClientErrorReport, "kind" | "name" | "message">;
type Reason = Pick<Report, "name" | "message" | "stack" | "requestId" | "status">;
type Caught = Pick<Report, "where" | "componentStack">;

/** Where the page was. Asked at the moment of the failure. */
export type PageContext = () => Pick<Report, "build" | "view" | "chatId">;

/** The lines of a stack that name a place, which leaves out the message above them. */
function places(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  return stack.split("\n").filter((l) => /:\d{1,7}:\d{1,7}\)?$/.test(l)).join("\n") || undefined;
}

function describe(reason: unknown): Reason {
  if (reason instanceof ApiError) {
    return { name: "ApiError", message: "", stack: places(reason.stack), requestId: reason.requestId, status: reason.status };
  }
  // By shape and not `instanceof Error`: one thrown in a frame is another realm's Error.
  if (typeof reason === "object" && reason !== null && typeof (reason as Error).message === "string") {
    const { name, message, stack } = reason as Error;
    return { name: typeof name === "string" ? name : "Error", message, stack: places(stack) };
  }
  // A thrown string can be anything at all, so only the fact is reported.
  return { name: "NonError", message: `a value of type ${typeof reason} was thrown` };
}

/** Not failures: a request the app itself cancelled, a layout notice, and a script that may not be read. */
function isNoise({ name, message }: Reason): boolean {
  return name === "AbortError" || message.startsWith("ResizeObserver loop") || message === "Script error.";
}

const firstLine = (stack: string | undefined) => stack?.split("\n")[0];

function sameFault(a: Reason, b: Reason): boolean {
  return a.name === b.name && a.message === b.message && firstLine(a.stack) === firstLine(b.stack);
}

export interface ReporterDeps {
  context: PageContext;
  send: (report: Report) => void;
  now?: () => number;
  /** Run once the current task is over. */
  later?: (fn: () => void) => void;
}

/** False when the budget is spent, so nothing about this failure was kept. */
export type Capture = (kind: Report["kind"], reason: unknown, caught?: Caught) => boolean;

export function createReporter({ context, send, now = Date.now, later = (fn) => setTimeout(fn, 0) }: ReporterDeps): Capture {
  const seen = new Map<string, { at: number; repeats: number }>();
  const waiting = new Map<string, Report>();
  let recent: number[] = [];
  let total = 0;

  return (kind, reason, caught) => {
    try {
      const what = describe(reason);
      if (isNoise(what)) return true;
      // The whole stack: every failed request is thrown by the same helper, so by its
      // first line one 500 stood for all of them, and their ids were lost.
      const key = [what.name, what.status, what.message, what.stack].join("|");
      const at = now();
      if (kind === "render") {
        // React's development build throws a render error twice, to `window` first and to
        // the boundary after, as two errors whose stacks differ below the first line. The
        // boundary's account is the better one: it names the component.
        const twin = [...waiting].find(([, r]) => r.kind === "error" && sameFault(r, what));
        if (twin) {
          Object.assign(twin[1], { kind, ...caught });
          seen.set(key, seen.get(twin[0]) ?? { at, repeats: 0 });
          return true;
        }
      }
      const before = seen.get(key);
      if (before && at - before.at < REPEAT_WINDOW_MS) {
        before.repeats++;
        return true;
      }
      recent = recent.filter((t) => at - t < 60_000);
      if (total >= PER_PAGE || recent.length >= PER_MINUTE) return false;
      total++;
      recent.push(at);
      seen.set(key, { at, repeats: 0 });

      const report: Report = {
        kind,
        ...what,
        message: what.message.slice(0, CLIENT_ERROR_LIMITS.message),
        stack: what.stack?.slice(0, CLIENT_ERROR_LIMITS.stack),
        ...context(),
        ...caught,
        ...(before?.repeats ? { repeats: before.repeats } : {}),
      };
      waiting.set(key, report);
      later(() => {
        waiting.delete(key);
        send({ ...report, componentStack: report.componentStack?.slice(0, CLIENT_ERROR_LIMITS.componentStack) });
      });
      return true;
    } catch {
      /* the failure is already on the screen or in the console; a second one helps nobody */
      return true;
    }
  };
}

/* --------------------------------------------------------------- the page's */

let capture: Capture | null = null;
/**
 * Mismatched responses have a budget of their own. They come several at a time, when
 * a page loads, and out of one budget they would use up the report of the crash they
 * are about to cause.
 */
let captureResponse: Capture | null = null;

/** For the error boundaries. Does nothing in a page that never installed reporting. */
export function reportRenderError(error: unknown, caught: Caught): void {
  capture?.("render", error, caught);
}

/** For api/check.ts. False when it was not kept and is worth trying again. */
export function reportUnexpectedResponse(message: string): boolean {
  return captureResponse?.("response", { name: "UnexpectedResponse", message }) ?? true;
}

function maySend(): boolean {
  const { status, user } = useAuth.getState();
  return status !== null && (!status.enabled || user !== null);
}

export function installClientErrorReporting(context: PageContext): void {
  const held: Report[] = [];
  const post = (report: Report): void => {
    // `keepalive`: the usual next step after a crash is a reload, which would cancel it.
    void sessionFetch(CLIENT_ERROR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
      keepalive: true,
    }).catch(() => {
      // The server is unreachable, which the connection banner already says.
    });
  };
  const send = (report: Report): void => {
    if (maySend()) post(report);
    else if (held.length < MAX_HELD) held.push(report);
  };
  capture = createReporter({ context, send });
  captureResponse = createReporter({ context, send });
  useAuth.subscribe(() => {
    if (held.length && maySend()) held.splice(0).forEach(post);
  });
  window.addEventListener("error", (e) => {
    // No `error` on the event for some engines' own faults: the event still says where.
    capture?.("error", e.error ?? { name: "Error", message: e.message, stack: `    at ${e.filename}:${e.lineno}:${e.colno}` });
  });
  window.addEventListener("unhandledrejection", (e) => capture?.("unhandledrejection", e.reason));
}
