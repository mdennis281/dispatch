/**
 * Telling a `gh` or `git` that is not LOGGED IN from one that answered "no".
 *
 * Non-zero exits are logged at debug, because most of them are answers (see
 * `noteSpawn`). An expired `gh` login looks the same from there and is not one:
 * every PR poll, review watch and issue list fails with it, each caller turns that
 * into "nothing to report", and at the default level the log said nothing at all.
 *
 * Matched on what the program wrote to stderr, which is read here and not logged;
 * the caller keeps its first line, as it does for any other failure.
 */

/** One line an hour per cause (see {@link AuthFault.everywhere}), so `--since 1h --level warn` always has it and a day of polling is 24 lines. */
export const AUTH_FAULT_EVERY_MS = 60 * 60_000;

/** `gh`'s documented exit code for "requires authentication". */
const GH_EXIT_AUTH = 4;

const GH_REJECTED = /\bHTTP 401\b|\bbad credentials\b/i;
const GH_NO_ACCESS =
  /\bmissing required scopes?\b|\bgh auth refresh\b|\bSAML enforcement\b|\bnot accessible by (?:personal access token|integration)\b/i;
/**
 * An older gh says this with exit code 1. NOT the words "gh auth login", which gh also
 * suggests for a repository with no GitHub remote: every GitLab project would have been
 * reported as a missing login, and used up the hour a real one needs.
 */
const GH_LOGGED_OUT = /\bto get started with GitHub CLI\b/i;
const GIT_REFUSED =
  /\bauthentication failed for\b|\binvalid username or (?:password|token)\b|\bcould not read (?:username|password) for\b|\bpassword authentication (?:was|is not)\b|\bpermission denied \(publickey/i;

export interface AuthFault {
  why: string;
  /**
   * Whether every other directory fails the same way. `gh` has one login for the
   * machine, so one line covers all the projects polled with it. A git credential
   * belongs to a remote and an organisation's access rules to its repositories, and
   * there a second project's failure is news that the first must not hide.
   */
  everywhere: boolean;
}

/** Why this failed run was an authentication failure, or undefined when it was something else. */
export function authFault(
  file: string,
  args: readonly string[],
  run: { exitCode?: number; stderr?: unknown },
): AuthFault | undefined {
  // The setup card asks `gh auth status` whether anyone is logged in. "No" is the answer.
  if (file === "gh" && args[0] === "auth") return undefined;
  const said = typeof run.stderr === "string" ? run.stderr.slice(0, 4_000) : "";
  if (file === "gh") {
    if (GH_REJECTED.test(said)) return { why: "login rejected, it has expired or been revoked", everywhere: true };
    if (GH_NO_ACCESS.test(said)) return { why: "login lacks the access this needs", everywhere: false };
    if (run.exitCode === GH_EXIT_AUTH || GH_LOGGED_OUT.test(said)) return { why: "not logged in", everywhere: true };
  }
  if (file === "git" && GIT_REFUSED.test(said)) return { why: "remote refused the credentials", everywhere: false };
  return undefined;
}
