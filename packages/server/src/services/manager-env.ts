/**
 * The environment a child of this server starts from: everything the server has,
 * minus the variables that say which Dispatch it is.
 */
import { envNames } from "../config.js";
import { isOwnerEnv } from "./owner-tags.js";

/**
 * Config suffixes that identify THIS manager process, stripped from every
 * subApp's inherited environment by {@link scrubManagerEnv}.
 *
 * WHY: the installed app is started by `tools/app/launch.py`, which exports
 * `DISPATCH_IPC=1`, `DISPATCH_PORT`, `DISPATCH_DATA_DIR` and
 * `DISPATCH_CONFIG_DIR` into the server's environment. Everything the server
 * spawns inherits them, so starting this repo's own `dev-server` subApp from the
 * Runner brought a SECOND Dispatch up on the INSTALLED instance's data dir —
 * confirmed from the dev server's own boot line. At the time, runner and
 * checkpoint state used whole-file read-modify-write maps with an in-process
 * mutex, so the two processes silently dropped each other's writes: state
 * corruption in the instance the user trusts with long runs, with no error
 * anywhere. The inherited `DISPATCH_IPC=1` was the
 * second half of it — the child read its launcher's closed stdin as a
 * `shutdown` (see `shutdown.ts`) and died the moment that pipe went away.
 *
 * The list is exactly the "Config (env)" table in RUNNING.md: everything
 * `loadConfig()` reads, plus the two lifecycle vars. Every one of them answers
 * "WHICH manager is this?", and none of them can be answered for a child by
 * copying the parent:
 *   - `DATA_DIR` / `CONFIG_DIR` — the state and config roots; the incident above.
 *   - `HOME` — the deployment root the other two are DERIVED from
 *     (`tools/app/paths.mjs`), so leaking it re-creates the same incident for
 *     anything that resolves its own paths rather than reading them.
 *   - `PORT` — a nested Dispatch would try to bind the port this one is already
 *     serving on. (The allocated port is injected as plain `PORT` below.)
 *   - `HOST` / `MAX_ACTIVE_SESSIONS` — this instance's bind address and
 *     concurrency policy, meaningless as a default for someone else's process.
 *   - `IPC` — turns "stdin closed" into "shut down"; see above.
 *
 * Deliberately NOT scrubbed, because they describe the MACHINE or the user and a
 * subApp has every right to inherit them: `DISPATCH_CLAUDE_PATH` /
 * `DISPATCH_CODEX_PATH` (where those CLIs live on this box), `DISPATCH_THEME` (a
 * UI preference), `DISPATCH_FAKE_SDK` (a harness switch that must reach nested
 * test runs). `DISPATCH_MANAGER_MCP_TOKEN` looks like it belongs here but does
 * not: it is minted per session directly into one child's env and is never set
 * on the manager's own environment, so there is nothing to inherit. And PATH,
 * the user's HOME, git/gh credentials and everything else pass through
 * untouched — this is a quarantine of a handful of names, not a sanitised env.
 */
export const MANAGER_ENV_SUFFIXES = [
  "DATA_DIR",
  "CONFIG_DIR",
  "HOME",
  "PORT",
  "HOST",
  "IPC",
  "MAX_ACTIVE_SESSIONS",
] as const;

/**
 * Both spellings of each suffix, derived from `config.ts`'s own prefix list so
 * the scrub can never drift from what `envVar()` actually reads. Scrubbing only
 * the `DISPATCH_*` names would leave `CM_DATA_DIR` — still set by start-menu
 * shortcuts created before the rename, and still honoured as a fallback — to
 * reproduce the incident above verbatim.
 */
export const MANAGER_ENV_VARS: readonly string[] =
  MANAGER_ENV_SUFFIXES.flatMap(envNames);

const MANAGER_ENV_KEYS = new Set(MANAGER_ENV_VARS.map((n) => n.toLowerCase()));

/**
 * Copy an environment, dropping the manager's own identity vars.
 *
 * Matched case-insensitively: Windows environment names are case-insensitive and
 * `process.env` reproduces that, but the plain object we build here does not — a
 * `cm_data_dir` left by an old shortcut would survive an exact-match scrub and
 * still be found by the child's `process.env.CM_DATA_DIR`.
 */
export function scrubManagerEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue; // an unset var, not an empty one
    if (MANAGER_ENV_KEYS.has(key.toLowerCase())) continue;
    if (isOwnerEnv(key)) continue; // a sub-app gets its own, for its own chat
    out[key] = value;
  }
  return out;
}
