/**
 * GitHub failures `exec-binary` cannot see.
 *
 * It logs a `gh` that never started, hung or was killed. In these the process ran fine and what
 * came back was not an answer: an HTML error page during a GitHub outage, or a GraphQL body made
 * of `errors` when the rate limit is spent. Every caller turns that into `null`, so the PR list
 * just stopped moving, and the log said each `gh` had finished normally.
 */
import { logger } from "../log.js";

export const githubLog = logger("github");

/** The sweep asks about every open PR every 90s, and an outage fails all of them alike. */
const EVERY_MS = 10 * 60_000;

/** `gh` answered, with something that is not JSON. Never logs the body: it can be anything. */
export function notJson(args: readonly string[]): void {
  const cmd = `gh ${args.slice(0, 2).join(" ")}`;
  githubLog.log("warn", "gh answered with something that is not JSON", { cmd }, { every: EVERY_MS, key: cmd });
}

/**
 * Whether a GraphQL body reports errors, which it does inside an otherwise normal answer. Throttled
 * per PR, so one PR that always errors cannot hide another's.
 */
export function graphqlFailed(
  raw: { errors?: unknown[] },
  what: string,
  pr: { repo: string; number: number },
): boolean {
  if (!raw.errors?.length) return false;
  const errors = raw.errors.slice(0, 3).map((e) =>
    String((e as { message?: unknown } | null)?.message ?? "unknown").slice(0, 200),
  );
  githubLog.log("warn", "GitHub answered a query with errors", { what, ...pr, errors },
    { every: EVERY_MS, key: `${what}|${pr.repo}#${pr.number}` });
  return true;
}
