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

/** One line an hour per cause, so `--since 1h --level warn` always has it and a day of polling is 24 lines. */
export const AUTH_FAULT_EVERY_MS = 60 * 60_000;

/** `gh`'s documented exit code for "requires authentication". */
const GH_EXIT_AUTH = 4;

const GH_REJECTED = /\bHTTP 401\b|\bbad credentials\b/i;
const GH_NO_ACCESS =
  /\bmissing required scopes?\b|\bgh auth refresh\b|\bSAML enforcement\b|\bnot accessible by (?:personal access token|integration)\b/i;
const GH_LOGGED_OUT = /\bgh auth login\b/i;
const GIT_REFUSED =
  /\bauthentication failed for\b|\binvalid username or (?:password|token)\b|\bcould not read (?:username|password) for\b|\bpassword authentication (?:was|is not)\b|\bpermission denied \(publickey/i;

/** Why this failed run was an authentication failure, or undefined when it was something else. */
export function authFault(
  file: string,
  args: readonly string[],
  run: { exitCode?: number; stderr?: unknown },
): string | undefined {
  // The setup card asks `gh auth status` whether anyone is logged in. "No" is the answer.
  if (file === "gh" && args[0] === "auth") return undefined;
  const said = typeof run.stderr === "string" ? run.stderr.slice(0, 4_000) : "";
  if (file === "gh") {
    // Rejected before logged out: a 401 also ends with "Try authenticating with: gh auth login".
    if (GH_REJECTED.test(said)) return "login rejected, it has expired or been revoked";
    if (GH_NO_ACCESS.test(said)) return "login lacks the access this needs";
    if (run.exitCode === GH_EXIT_AUTH || GH_LOGGED_OUT.test(said)) return "not logged in";
  }
  if (file === "git" && GIT_REFUSED.test(said)) return "remote refused the credentials";
  return undefined;
}
