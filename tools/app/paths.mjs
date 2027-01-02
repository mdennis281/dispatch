/**
 * Canonical on-disk layout for the installed deployment.
 *
 * MIRROR: `tools/app/launch.py` computes the same thing for the launcher. Keep
 * the two in sync — they are intentionally small.
 *
 *   <root>/
 *     app/          payload: the built server + client, a real git checkout
 *     data/         DISPATCH_DATA_DIR  — chats, checkpoints, runners (per-instance)
 *     config/       DISPATCH_CONFIG_DIR — settings, projects, agents, modes (shared)
 *     backups/      pre-update / pre-migration copies
 *
 * `%LOCALAPPDATA%`, never `%APPDATA%`: the state dir is already ~500 MB of chat
 * transcripts and has no business in a roaming profile.
 *
 * There is no `shell/` any more. Dispatch used to ship a branded Electron
 * runtime here — ~270 MB copied per version and stamped with rcedit, purely so
 * Windows would pin the right icon. As an installed PWA the browser provides
 * that identity itself, so the whole directory and the tooling that filled it
 * are gone.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Forget which chat this was started from. An update run from inside one carries
 * that chat's owner tags; passed on, they would make the detached half of the
 * update, and the server it starts, count as that chat's and die with its Kill.
 */
export function dropOwnerTags(env = process.env) {
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith("DISPATCH_OWNER_")) delete env[name];
  }
}

/** The per-user directory the install root lives in. */
export function localDataDir(env = process.env) {
  return (
    env.LOCALAPPDATA ??
    env.XDG_DATA_HOME ??
    join(homedir(), process.platform === "darwin" ? "Library/Application Support" : ".local/share")
  );
}

/** The addresses Node reads as "every interface" — mirrors WILDCARD in packages/server/src/start.ts. */
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "::0"]);

/**
 * Where THIS machine reaches the installed server. MIRROR of `local_host()` in
 * launch.py, which binds `DISPATCH_HOST` (default every interface). Loopback
 * under a wildcard bind; under a specific address nothing may be listening on
 * 127.0.0.1 at all, and a probe there reads a healthy server as dead — which
 * after a swap is a rollback of a good upgrade.
 */
export function localHost(env = process.env) {
  const host = env.DISPATCH_HOST || "0.0.0.0";
  return WILDCARD_HOSTS.has(host) ? "127.0.0.1" : host;
}

/** `http://<localHost>:<port>`, bracketing an IPv6 address. MIRROR of `local_url()` in launch.py. */
export function localOrigin(port, env = process.env) {
  const host = localHost(env);
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** Root of the installed deployment. `DISPATCH_HOME` overrides for testing. */
export function desktopRoot(env = process.env) {
  if (env.DISPATCH_HOME) return resolve(env.DISPATCH_HOME);
  const local = localDataDir(env);
  return join(local, "dispatch");
}

/** Every path the desktop deployment cares about, derived from one root. */
export function desktopPaths(env = process.env) {
  const root = desktopRoot(env);
  return {
    root,
    app: join(root, "app"),
    dataDir: join(root, "data"),
    configDir: join(root, "config"),
    backups: join(root, "backups"),
    stamp: join(root, "current.json"),
    runtime: join(root, "runtime.json"),
  };
}

/**
 * How a single-root `.data` dir splits across the two roots. Anything NOT named
 * here is treated as unknown state and copied to `data/` rather than dropped —
 * losing an unrecognised file is strictly worse than misfiling it.
 */
export const CONFIG_ENTRIES = ["config.json", "projects", "agents", "modes"];

/**
 * The JSON/JSONL state that `state.db` replaced, in the order the migration
 * reports them. Still part of STATE_ENTRIES below because `app:migrate` must
 * keep moving them: the tree stays on disk as the rollback path until
 * `app:migrate-store --prune` removes it.
 *
 * MIRROR: `LEGACY_STATE_ENTRIES` in packages/server/src/store/db.ts, which the
 * server's startup guard reads. Same reason this file already mirrors
 * `launch.py` — one is a `.mjs` tool, the other is bundled TypeScript.
 */
export const LEGACY_STATE_ENTRIES = [
  "runners.json",
  "mcp-ports.json",
  "worktrees.json",
  "terminals.json",
  "terminals",
  "prs.json",
  "checkpoints.json",
];

/**
 * Every top-level name a state root is expected to hold. This list is the ONLY
 * thing that keeps `migrate-data.mjs` from reporting a real, known file as an
 * "unrecognised entry" — it still copies an unlisted one to `data/` (misfiled
 * beats lost), but a migration that narrates five false alarms teaches you to
 * skim the one that matters. Add the name when you add the file.
 */
export const STATE_ENTRIES = [
  "chats",
  // The SQLite state database and its WAL sidecars. All three, because moving
  // `state.db` without `-wal` silently drops every commit still in the log.
  "state.db",
  "state.db-wal",
  "state.db-shm",
  ...LEGACY_STATE_ENTRIES,
  // Owned by AuthService, not the Store's tables — still per-instance state.
  "auth-sessions.json",
  "auth-recovery.lock",
  // `<dataDir>/crash.log`, plus the one rotated generation — see crash-log.ts.
  "crash.log",
  "crash.log.1",
  // `ctx.instance`'s record (services/instance.ts). Safe to carry anywhere: a
  // copy is recognised at boot and given its own id, so the far side never
  // answers to the original's.
  "instance.json",
];
