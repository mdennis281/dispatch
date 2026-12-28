/**
 * GitHub failures `exec-binary` cannot see.
 *
 * It logs a `gh` that never started, hung or was killed. In these the process ran fine and what
 * came back was not an answer: an HTML error page during a GitHub outage, or a GraphQL body made
 * of `errors` when the rate limit is spent. Every caller turns that into `null`, so the PR list
 * just stopped moving, and the log said each `gh` had finished normally.
 */
import { HttpError } from "@dispatch/shared";
import { logger } from "../log.js";

export const githubLog = logger("github");

/** The sweep asks about every open PR every 90s, and an outage fails all of them alike. */
const EVERY_MS = 10 * 60_000;

/** `gh`, or GitHub behind it, said no. A 502 in its own words, which are what the person needs. */
export class GhError extends HttpError {
  /** @param logMessage what to log instead, when `message` holds the arguments: a PR's body is one. */
  constructor(message: string, logMessage?: string) {
    super(502, message, { logMessage });
  }
}

/** GitHub was never asked: a repo, a workflow or an id that our own guards refused. */
export class GhInputError extends HttpError {
  constructor(message: string) {
    super(400, message);
  }
}

/**
 * The project's folder has no remote on GitHub, so there is nothing to ask it about. A normal
 * state: as a `GhError` it was two 502s, each logged as a fault, every time one was opened.
 */
export class NoGithubRemoteError extends HttpError {
  constructor() {
    super(409, "This project has no GitHub remote");
  }
}

/** How `gh repo view` says so: no remote at all, only remotes elsewhere, or not a git folder. */
const NO_REMOTE =
  /no git remotes found|none of the git remotes configured for this repository point to|fatal: not a git repository/;

/** What a failed `gh repo view` means. `gh` looks at the sign-in first, so that is never read as this. */
export function repoViewFailure(err: unknown): never {
  if (err instanceof GhError && NO_REMOTE.test(err.message)) throw new NoGithubRemoteError();
  throw err;
}

/** What a runner hands back. No exit code means it hung, was killed, or never ran. */
interface Ran {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  signal?: string;
  code?: string;
}

/**
 * The end of "`gh pr list` ...", which used to read "failed (exit undefined)"
 * for all of those. "Could not be started" is said only of what never ran: a
 * ship command killed after its push must not read as safe to run again.
 */
export function howItFailed(res: Ran): string {
  if (typeof res.exitCode === "number") return `failed (exit ${res.exitCode})`;
  if (res.timedOut) return "did not answer in time";
  if (res.signal) return `was killed (${res.signal})`;
  return res.code === "ENOENT" || res.code === "EACCES" ? "could not be started" : "ended without an exit code";
}

export function ghFailure(args: readonly string[], res: Ran): GhError {
  const detail = (res.stderr || res.stdout || "").trim();
  const how = howItFailed(res);
  return new GhError(
    `gh ${args.join(" ")} ${how}${detail ? `: ${detail}` : ""}`,
    `gh ${args.slice(0, 2).join(" ")} ${how}: ${detail.split("\n")[0]}`,
  );
}

/** What `cmd` printed, as JSON. Never logs the body: it can be anything. */
export function parseGhJson<T>(cmd: string, out: string): T {
  try {
    return JSON.parse(out) as T;
  } catch (e) {
    githubLog.log("warn", "gh answered with something that is not JSON", { cmd }, { every: EVERY_MS, key: cmd });
    throw new GhError(`${cmd}: invalid JSON (${String(e)})`, `${cmd}: invalid JSON`);
  }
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
