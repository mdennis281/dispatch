/**
 * Says so when a response is not the shape the client was written for.
 *
 * `request` casts what the server sent, so a server change that broke a shape
 * used to surface as "cannot read properties of undefined" in some component far
 * from the cause. This compares the response with its schema and reports a
 * mismatch to the server log (scope `client`), and does nothing else: the caller
 * gets the response untouched, defaults not filled in and unknown keys kept.
 * Most mismatches harm nobody, and throwing would break a screen that worked.
 *
 * A call is checked when `@dispatch/shared` has a schema for its response, except
 * four lists that are read on every connect and grow with the install. The first
 * check of each held up the page for this long (December 2026, the owner's install):
 * `chats.list` 25 ms for 1,218 chats, `prs.list` 19 ms for 3,556 PRs, `runners.list`
 * 19 ms for 2,565 runners, `terminals.list` 6 ms for 811 terminals. A transcript page
 * of 700 KB takes 5 ms the first time and 0.3 ms after that.
 */
import { reportUnexpectedResponse } from "../clientErrors.js";

interface Issue {
  code?: string;
  path: readonly PropertyKey[];
}

/** As much of a zod schema as is needed here; the client has no dependency on zod itself. */
export interface ResponseSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: readonly Issue[] } };
}

const MAX_LISTED = 5;
const NAME = /^[A-Za-z_$][\w$]{0,39}$/;

/** `[].prs[].state: invalid_type`. Never a value; a record's key only where it reads as a name. */
function describe(issue: Issue): string {
  const path = issue.path
    .map((key) => (typeof key === "number" ? "[]" : NAME.test(String(key)) ? `.${String(key)}` : ".*"))
    .join("")
    .replace(/^\./, "");
  return `${path || "(all of it)"}: ${issue.code ?? "invalid"}`;
}

/** Endpoints already reported by this page. They are not checked again. */
const reported = new Set<string>();

export function checkResponse<T>(endpoint: string, schema: ResponseSchema<T>, value: unknown): void {
  if (reported.has(endpoint)) return;
  try {
    const result = schema.safeParse(value);
    if (result.success) return;
    // One wrong field in a list of 200 chats is one fault, not 200.
    const faults = [...new Set(result.error.issues.map(describe))];
    const more = faults.length > MAX_LISTED ? `, and ${faults.length - MAX_LISTED} more` : "";
    // Refused when a minute's worth has gone out already; the next call to it tries again.
    if (reportUnexpectedResponse(`${endpoint} ${faults.slice(0, MAX_LISTED).join(", ")}${more}`)) reported.add(endpoint);
  } catch {
    // A check that fails must cost the caller nothing: the response itself is fine to use.
  }
}
