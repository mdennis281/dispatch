/**
 * What a read-only VIEWER may reach. The gate in `app.ts` asks this module once
 * per request, after the session is resolved, and the WS and browser-preview
 * sockets ask it once per inbound frame.
 *
 * DEFAULT-DENY, deliberately. The server has a hundred-odd write routes and
 * gains more every week; a viewer check added route by route is one forgotten
 * `if` away from a viewer with a shell. So every non-GET request is refused
 * here unless it is on {@link SELF_SERVICE} — the handful a person needs to
 * look after their OWN account, and the report of a crash in their own browser —
 * and every socket action is refused unless
 * {@link WS_ACTION_ACCESS} marks it a read. A new route or action is therefore
 * closed to viewers until somebody decides otherwise.
 *
 * GETs are the opposite default, because reading is what a viewer is FOR. The
 * exceptions in {@link VIEWER_DENIED_GETS} are GETs that are not reads: they
 * spawn or start something, write state, call out on the owner's credentials,
 * or hand back a secret. Each was found by auditing every GET the server
 * registers; each carries the reason it is here.
 */
import { posix, win32 } from "node:path";
import type { WsClientActionType } from "@dispatch/shared";

export const READ_ONLY_MESSAGE = "Read-only access: your account can view but not change anything.";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Non-GET routes a viewer keeps. All act on the caller's own account or
 * session — the service layer scopes each to `identity.user.id` — so none can
 * touch anybody else's. `ws-ticket` is here because without it a viewer can
 * never open `/ws` and would see nothing live at all.
 *
 * `client-errors` acts on no account. It is here because a viewer's crash is worth
 * as much as anyone's, and theirs is the one nobody else can look at. All it can do
 * is add a line to the owner's log, and routes/client-errors.ts limits how many.
 */
const SELF_SERVICE: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/api\/auth\/logout$/ },
  { method: "POST", path: /^\/api\/auth\/refresh$/ },
  { method: "POST", path: /^\/api\/auth\/ws-ticket$/ },
  { method: "POST", path: /^\/api\/auth\/password$/ },
  { method: "POST", path: /^\/api\/auth\/totp\/(?:begin|confirm)$/ },
  { method: "DELETE", path: /^\/api\/auth\/totp$/ },
  { method: "POST", path: /^\/api\/auth\/passkeys\/register\/(?:options|verify)$/ },
  { method: "DELETE", path: /^\/api\/auth\/passkeys\/[^/]+$/ },
  { method: "DELETE", path: /^\/api\/auth\/sessions\/[^/]+$/ },
  { method: "POST", path: /^\/api\/client-errors$/ },
];

/**
 * GETs that are not reads, from an audit of every GET the server registers.
 * Matched against the path with no query string. Routes that are already
 * owner-only in their handler (accounts, tokens, OAuth grants, plugin catalogs
 * and updates, subscription sign-in) are not repeated here.
 */
const VIEWER_DENIED_GETS: ReadonlyArray<{ path: RegExp; why: string }> = [
  {
    path: /^\/api\/fs\//,
    why: "A browser over the WHOLE disk — `~/.ssh`, browser profiles, other repos. " +
      "Viewers browse projects through the routes scoped to them.",
  },
  {
    path: /^\/api\/ssh-keys(?:\/|$)/,
    why: "Which SSH keys exist and which projects and chats may use them — the " +
      "map of what reaches which machine. No viewer screen needs it.",
  },
  {
    path: /^\/api\/secrets$/,
    why: "The secret inventory and where each is wired. Names, not values, but " +
      "it is the map of what to go after and no viewer screen needs it.",
  },
  {
    path: /^\/api\/webhooks(?:\/|$)/,
    why: "Subscriber URLs routinely carry their credential in the query string, " +
      "and the delivery log echoes request bodies.",
  },
  {
    path: /^\/api\/projects\/[^/]+\/config\/export$/,
    why: "The raw `.dispatch/` files, MCP `env`/`headers` literals included. The " +
      "parsed config is served to viewers redacted instead.",
  },
  {
    path: /^\/api\/setup\/(?:runtimes|github)$/,
    why: "Spawn every runtime's login probe and `gh`, and the runtimes probe " +
      "writes the login cache. Setup is not a viewer's job.",
  },
  {
    path: /^\/api\/worktrees\/refresh$/,
    why: "Runs a detection pass that attaches and detaches worktrees on chats.",
  },
  {
    path: /^\/api\/worktrees\/cleanup$/,
    why: "`probe=1` costs ~35s of git PER TREE — a GET a viewer could loop. " +
      "Cleanup is a write flow anyway.",
  },
  {
    path: /^\/api\/plugins\/[^/]+\/.+/,
    why: "Plugin-authored handlers. A plugin's GET is arbitrary code with no " +
      "read-only contract, so it cannot be assumed to be one.",
  },
  {
    path: /^\/api\/logs(?:\/|$)/,
    why: "The server's own log: every chat's and project's ids, paths on the owner's " +
      "disk, which repos and remotes it touches. Instance diagnostics, not a view of " +
      "any project. The routes are owner-only in their handler too.",
  },
  {
    path: /^\/api\/debug\/trace(?:\/|$)/,
    why: "Client state dumps saved for debugging — drafts and payloads, not a " +
      "view of any project.",
  },
];

/**
 * GET routes that take a filesystem path in the query and trust it to be a
 * repo — any repo. `repoPath=C:\Users\me\dotfiles` reads a checkout that
 * was never added to Dispatch. For a member that is no new power (they have a
 * terminal); for a viewer it is a way off the projects they were shown, so the
 * gate confines the parameter to a registered project's checkout or its
 * worktree root. See {@link viewerPathParams}.
 */
const PATH_SCOPED_GETS: ReadonlyArray<{ path: RegExp; param: string }> = [
  { path: /^\/api\/git\//, param: "repoPath" },
  { path: /^\/api\/worktrees\/(?:file|image|diff)$/, param: "worktreePath" },
];

/**
 * The repo paths in this GET that the gate must confine for a viewer, or an
 * empty list. A route that requires the parameter and finds it missing answers
 * 400 by itself, so absence is not refused here.
 */
export function viewerPathParams(path: string, query: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const rule of PATH_SCOPED_GETS) {
    if (!rule.path.test(path)) continue;
    const value = query[rule.param];
    if (typeof value === "string" && value) out.push(value);
    // A repeated parameter arrives as an array; refuse rather than guess which
    // one the route will read.
    else if (Array.isArray(value)) out.push("<repeated parameter>");
  }
  return out;
}

/**
 * Whether `candidate` is `root` or inside it, after resolving `..`. On Windows
 * `path.win32.relative` compares case-insensitively, which matters: `C:\Users`
 * and `c:\users` are one directory, and a hand-rolled prefix check misses
 * whichever spelling it did not think of.
 */
export function isWithin(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const lib = platform === "win32" ? win32 : posix;
  const rel = lib.relative(lib.resolve(root), lib.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !lib.isAbsolute(rel));
}

/**
 * Blank the values of every `env` and `headers` map in a config tree. Those
 * are the two places a project's config can hold a literal credential (an MCP
 * server's API key, a sub-app's token); everything else in it is shape.
 * Keys are kept so a viewer still sees WHICH variables a server takes.
 */
export function redactConfigSecrets<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if ((k === "env" || k === "headers") && child && typeof child === "object" && !Array.isArray(child)) {
        out[k] = Object.fromEntries(Object.keys(child as Record<string, unknown>).map((key) => [key, REDACTED]));
      } else {
        out[k] = walk(child);
      }
    }
    return out;
  };
  return walk(value) as T;
}

export const REDACTED = "[redacted]";

/**
 * Why a viewer may not make this request, or null if they may. `path` must
 * already have its query string stripped.
 */
export function viewerRefusal(method: string, path: string): string | null {
  const verb = method.toUpperCase();
  if (SAFE_METHODS.has(verb)) {
    return VIEWER_DENIED_GETS.some((rule) => rule.path.test(path)) ? READ_ONLY_MESSAGE : null;
  }
  if (SELF_SERVICE.some((rule) => rule.method === verb && rule.path.test(path))) return null;
  return READ_ONLY_MESSAGE;
}

/**
 * Every socket action, classified. A `Record` over the action union rather than
 * a set of allowed names so that adding an action to `WsClientActionSchema`
 * FAILS TO COMPILE until someone writes down whether a viewer may send it.
 *
 * Only subscription bookkeeping, the keepalive and the report of a lost
 * connection (a line in the log, like `/api/client-errors`) are reads. `question-activity`
 * looks harmless but extends an agent's question timeout; `gh-action: refresh`
 * spends the owner's GitHub quota — both are writes in the sense that matters.
 */
const WS_ACTION_ACCESS = {
  ping: "read",
  "connection-lost": "read",
  subscribe: "read",
  unsubscribe: "read",
  "create-chat": "write",
  "send-message": "write",
  steer: "write",
  "answer-permission": "write",
  "answer-question": "write",
  "question-activity": "write",
  "decline-question": "write",
  "set-mode": "write",
  "set-agent": "write",
  "set-effort": "write",
  "set-model": "write",
  "set-harness": "write",
  "set-subscription": "write",
  "regenerate-title": "write",
  "set-title": "write",
  interrupt: "write",
  "compact-context": "write",
  "clear-context": "write",
  "clear-error": "write",
  rollback: "write",
  "start-runner": "write",
  "stop-runner": "write",
  "create-worktree": "write",
  "remove-worktree": "write",
  "detach-worktree": "write",
  "gh-action": "write",
} as const satisfies Record<WsClientActionType, "read" | "write">;

/**
 * Whether a viewer's socket may send `type`. Takes a plain string, not the
 * union, so an action this build has never heard of is refused rather than
 * waved through by a lookup that happened to miss.
 */
export function viewerMaySend(type: string): boolean {
  return Object.hasOwn(WS_ACTION_ACCESS, type) &&
    WS_ACTION_ACCESS[type as WsClientActionType] === "read";
}

/**
 * Browser-preview frames a viewer may send. Watching needs no input at all;
 * `control` with `on: false` is let through only because it asks for less, and
 * refusing it would turn a no-op into an error. Mouse, key, text and taking
 * control all drive the agent's browser.
 */
export function viewerMayDrivePreview(msg: { type: string; on?: boolean }): boolean {
  return msg.type === "control" && msg.on === false;
}
