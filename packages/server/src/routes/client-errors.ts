/**
 * `POST /api/client-errors`: the browser says it broke, and the log keeps it under
 * the scope `client` (`dispatch logs --scope client`, or the scope box in Settings →
 * Server log).
 *
 * WHO MAY POST: anybody signed in, viewers included (viewer-policy.ts). A viewer's
 * crash is worth as much as the owner's, and the owner cannot see their screen. Nobody
 * else. A visitor who has not signed in is refused by the gate in app.ts, since on an
 * exposed install that would be an open door into the owner's disk; the browser holds a
 * crash on the sign-in page back until somebody has signed in. Integration tokens never
 * reach a route outside their own surface.
 *
 * HOW MUCH: see {@link ReportBudget}. A component that throws on every render reports as
 * fast as it can draw, and the log's rotation would let it push out the lines that say
 * why. The browser holds itself to less than this; the limit here is for one that does not.
 * Responses of an unexpected shape are counted apart from failures, as in the browser: a
 * page load sends several at once, and they must not cost the crash one of them causes.
 */
import type { FastifyInstance } from "fastify";
import { CLIENT_ERROR_MAX_BYTES, CLIENT_ERROR_PATH, ClientErrorReportSchema } from "@dispatch/shared";
import { parseBody } from "../http/validate.js";
import { recordClientError } from "../client-error-record.js";
import { requestRole } from "./role-gate.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const REPORTS_PER_MINUTE = 10;
export const REPORTS_PER_HOUR = 60;
/** All people together, per budget. A record is about 3 KB at most, so the two are near 1 MB an hour. */
export const REPORTS_PER_HOUR_IN_ALL = 200;

/** How many reports each person, and everybody together, may still have written down. */
export class ReportBudget {
  private readonly people = new Map<string, { kept: number[]; dropped: number }>();

  /** Whether to write this one, and how many of this person's were dropped since the last. */
  admit(person: string, now: number): { ok: boolean; dropped: number } {
    let all = 0;
    for (const [id, one] of this.people) {
      one.kept = one.kept.filter((at) => now - at < HOUR);
      all += one.kept.length;
      if (!one.kept.length && !one.dropped) this.people.delete(id);
    }
    const mine = this.people.get(person) ?? { kept: [], dropped: 0 };
    this.people.set(person, mine);
    const lately = mine.kept.filter((at) => now - at < MINUTE).length;
    if (lately >= REPORTS_PER_MINUTE || mine.kept.length >= REPORTS_PER_HOUR || all >= REPORTS_PER_HOUR_IN_ALL) {
      mine.dropped++;
      return { ok: false, dropped: mine.dropped };
    }
    const dropped = mine.dropped;
    mine.dropped = 0;
    mine.kept.push(now);
    return { ok: true, dropped };
  }
}

export function registerClientErrorRoutes(app: FastifyInstance): void {
  const failures = new ReportBudget();
  const responses = new ReportBudget();
  app.post(CLIENT_ERROR_PATH, { bodyLimit: CLIENT_ERROR_MAX_BYTES }, async (req, reply) => {
    const report = parseBody(req, ClientErrorReportSchema);
    const person = req.authIdentity?.kind === "user" ? req.authIdentity.user.id : "local";
    const { ok, dropped } = (report.kind === "response" ? responses : failures).admit(person, Date.now());
    if (ok) {
      recordClientError(report, {
        role: requestRole(req.authIdentity),
        browser: req.headers["user-agent"]?.slice(0, 200),
        ...(dropped ? { dropped } : {}),
      });
    }
    // The same answer over the limit. A 429 is a refused write, which request-log.ts
    // gives a line of its own: the flood this stops, under another scope.
    return reply.code(204).send();
  });
}
