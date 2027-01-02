/**
 * Which chat a process belongs to, decided over one reading of the table.
 *
 * ORDER, strongest first: a handle Dispatch holds; this instance's own tag in
 * the environment; the nearest owned ancestor; what an earlier reading knew
 * about the same process; the browser shim's command-line marker. Ancestry alone
 * (what this used to be) loses every process whose parent has exited, and never
 * knew about sub-apps at all.
 *
 * ANOTHER INSTANCE'S TAG IS NOT AN OWNER, so the walk carries on upward. An
 * agent in a stable chat runs `pnpm dev` and that server starts chats of its
 * own: stable credits all of it to the agent's chat, dev credits its chats to
 * itself, and both are right. What such a server's chats leave behind has no
 * parent to walk up through, so it is credited by which Dispatch it names
 * (`nestedInstances`), or a kill of the agent's chat would stop that server and
 * strand its leftovers with nobody left to stop them.
 *
 * SOME PROCESSES ARE NEVER ANYONE'S, whatever their tag or ancestry says: this
 * server, what started it, its helpers, and a runtime that chats share. Nor is
 * an installed Dispatch that `launch.py` started, or an update run from a dev
 * chat would leave the whole stable server looking like that chat's.
 */
import type { McpCommand, ProcessHolder, ProcessMatch, ProcessRole } from "@dispatch/shared";
import { configuredMcpName, guessedMcpName } from "./mcp-process-name.js";
import type { ProcRow } from "./processes.js";

/** A process Dispatch started and still holds. No `chatId` when it was for no chat. */
export interface ProcessRoot {
  pid: number;
  chatId?: string;
  kind: ProcessHolder;
  /** The terminal's or sub-app's name. */
  label?: string;
}

/** What is known about one process. Owned when `chatId` is there, and then `match` is too. */
export interface Attribution {
  chatId?: string;
  match?: ProcessMatch;
  heldBy?: ProcessHolder;
  role: ProcessRole;
  label?: string;
  /** Started by the chat's runtime, as opposed to its terminals and sub-apps. */
  bySession?: boolean;
}

export interface AttributionInput {
  rows: readonly ProcRow[];
  byPid: ReadonlyMap<number, ProcRow>;
  roots: readonly ProcessRoot[];
  /** This instance's id. Undefined means no tag can be trusted. */
  instanceId?: string;
  serverPid: number;
  /** Dispatch's own helpers: the table reader, the exec host. */
  infraPids: Iterable<number | undefined>;
  /** Is this chat one of this instance's? Gates the browser marker. */
  ownsChat: (chatId: string) => boolean;
  /** MCP servers the chat's runtime loaded from the user's own settings. */
  mcpCommands?: (chatId: string) => readonly McpCommand[];
  /** What the previous reading said about this same process, if it was there. */
  remembered: (row: ProcRow) => Attribution | undefined;
}

/**
 * The server, and what started it. Compared by identity: a helper's children are
 * Dispatch's too, but an unclaimed child of the server itself is a leak to show.
 */
const SERVER: Attribution = { role: "dispatch" };
const HELPER: Attribution = { role: "dispatch" };
const NOBODY: Attribution = { role: "other" };
/** The runtime chats share. Nobody's, but what it starts for a chat is that chat's session. */
const SHARED: Attribution = { role: "runtime" };

export function attribute(input: AttributionInput): Map<number, Attribution> {
  const { rows, byPid, instanceId } = input;
  const roots = new Map(input.roots.map((r) => [r.pid, r]));
  const ours = new Map<number, Attribution>([[input.serverPid, SERVER]]);
  for (let up = parentOf(byPid.get(input.serverPid), byPid); up && !ours.has(up.pid); up = parentOf(up, byPid)) {
    ours.set(up.pid, SERVER);
  }
  for (const pid of input.infraPids) if (pid !== undefined) ours.set(pid, HELPER);

  const out = new Map<number, Attribution>();
  // The shared runtime and everything under it that is no chat's.
  const underShared = new Set<number>();
  let nested: ReadonlyMap<string, NestedInstance> = new Map();
  const visit = (row: ProcRow): Attribution => {
    const done = out.get(row.pid);
    if (done) return done;
    // Stands in while its ancestors are worked out, so a pid-reuse cycle ends.
    out.set(row.pid, NOBODY);
    const parent = parentOf(row, byPid);
    const above = parent ? visit(parent) : NOBODY;
    const answer = named(row, above, decide(row, parent?.pid, above));
    out.set(row.pid, answer);
    if (answer === SHARED || (parent && answer.chatId === undefined && underShared.has(parent.pid))) {
      underShared.add(row.pid);
    }
    return answer;
  };

  const decide = (row: ProcRow, parentPid: number | undefined, up: Attribution): Attribution => {
    const mine = ours.get(row.pid);
    if (mine) return mine;
    if (isLauncher(row)) return NOBODY;
    const root = roots.get(row.pid);
    // Held by Dispatch directly, which is what tells the shared one from a
    // `codex app-server` somebody ran in a terminal. An npm install is several
    // processes deep (a shell, `codex.js`, the real binary), all of them it.
    if (!root && (parentPid === input.serverPid || up === SHARED) && isSharedRuntime(row)) return SHARED;

    const tag = row.owner && instanceId && row.owner.instanceId === instanceId ? row.owner : undefined;
    const origin = tag ? parseOrigin(tag.origin) : undefined;
    const part = partOf(row, root, origin, up);

    if (root) {
      if (root.chatId === undefined) return part;
      const inSession = up.chatId === root.chatId && up.heldBy === "session";
      const heldBy = inSession ? "session" : root.kind;
      return { ...part, chatId: root.chatId, match: "handle", heldBy, bySession: heldBy === "session" };
    }
    const named = browserMcpOwner(row.commandLine);
    const marker = named !== undefined && input.ownsChat(named) ? named : undefined;
    if (tag) {
      // Codex starts each chat's MCP servers under the app-server they all share,
      // which is nobody's. Left unheld they would pass for leftovers, and an
      // automatic release would never stop them.
      const fromShared = parentPid !== undefined && underShared.has(parentPid);
      const heldBy = up.chatId === tag.chatId ? up.heldBy : fromShared || marker === tag.chatId ? "session" : undefined;
      // Terminals and sub-apps always say so; the runtime's own tag has no origin.
      const bySession = heldBy ? heldBy === "session" : !origin || origin.role === "mcp-server";
      return { ...part, chatId: tag.chatId, match: "tag", heldBy, bySession };
    }
    if (up.chatId !== undefined) {
      return { ...part, chatId: up.chatId, match: "ancestor", heldBy: up.heldBy, bySession: up.bySession };
    }
    const names = row.owner?.instanceId;
    const host = names === undefined ? undefined : nested.get(names);
    if (host && row.startedAt !== undefined && row.startedAt >= host.since) {
      const { role, label } = partOf(row, undefined, host.part, up);
      return { role, label, chatId: host.chatId, match: "tag", bySession: host.part.bySession };
    }
    const was = input.remembered(row);
    if (was?.chatId !== undefined) {
      const { chatId, role, label, bySession } = was;
      const heldBy = marker === chatId ? ("session" as const) : undefined;
      return { chatId, role, label, bySession, match: "remembered", heldBy };
    }
    if (marker !== undefined) {
      return { ...part, role: part.role === "browser" ? "browser" : "mcp-server", chatId: marker, match: "browser-marker", heldBy: "session", bySession: true };
    }
    return part;
  };

  /** Gives an MCP server the runtime loaded by itself its role and name. Its children take them from it. */
  const named = (row: ProcRow, up: Attribution, it: Attribution): Attribution => {
    if (it.chatId === undefined || it.role !== "other" || !it.bySession || CONSOLE_HOST.test(row.name ?? "")) return it;
    const direct = up.role === "runtime" && up.chatId === it.chatId;
    const label =
      configuredMcpName(row.commandLine, input.mcpCommands?.(it.chatId) ?? []) ??
      (direct ? guessedMcpName(row.commandLine) : undefined);
    return label === undefined ? it : { ...it, role: "mcp-server", label };
  };

  for (const row of rows) visit(row);
  nested = nestedInstances(rows, byPid, out, instanceId);
  if (nested.size > 0) {
    out.clear();
    underShared.clear();
    for (const row of rows) visit(row);
  }
  return out;
}

/** Windows' console host: a child of whatever it draws for, and never a server. */
const CONSOLE_HOST = /^(?:conhost|openconsole)(?:\.exe)?$/i;

/** Another Dispatch running inside one of this one's chats. */
interface NestedInstance {
  chatId: string;
  part: Attribution;
  /** When its server started. What names it and is older came from an earlier run, maybe not this chat's. */
  since: number;
}

/**
 * The Dispatches now running inside a chat, by instance id. Found through what
 * they started and still hold: a process naming another instance, somewhere under
 * the chat. The first thing above it that does not name that instance is its
 * server, which has to be there and be the chat's. A leftover has none, and what
 * hangs off one says nothing about where that instance runs now.
 */
function nestedInstances(
  rows: readonly ProcRow[],
  byPid: ReadonlyMap<number, ProcRow>,
  known: ReadonlyMap<number, Attribution>,
  instanceId: string | undefined,
): Map<string, NestedInstance> {
  const found = new Map<string, NestedInstance>();
  if (!instanceId) return found;
  for (const row of rows) {
    const id = row.owner?.instanceId;
    if (id === undefined || id === instanceId || found.has(id)) continue;
    const part = known.get(row.pid);
    if (part?.chatId === undefined || part.match !== "ancestor") continue;
    let server = parentOf(row, byPid);
    while (server?.owner?.instanceId === id) server = parentOf(server, byPid);
    if (server?.startedAt === undefined || known.get(server.pid)?.chatId !== part.chatId) continue;
    found.set(id, { chatId: part.chatId, part, since: server.startedAt });
  }
  return found;
}

/** Role and label: what this process is, or what it is running inside. */
function partOf(
  row: ProcRow,
  root: ProcessRoot | undefined,
  origin: Pick<Attribution, "role" | "label"> | undefined,
  up: Attribution,
): Attribution {
  const inside: Pick<Attribution, "role" | "label"> = root
    ? { role: root.kind === "session" ? "runtime" : root.kind, label: root.label }
    : (origin ?? { role: up.role === "runtime" || up === SERVER ? "other" : up.role, label: up.label });
  const role = BROWSER.test(row.name ?? "") ? "browser" : inside.role;
  return { role, ...(inside.label !== undefined && { label: inside.label }) };
}

const BROWSER = /(?:^|[\\/])(?:chrome|chromium|chrome-headless-shell|headless_shell|google chrome.*|msedge|firefox|webkit|playwright)(?:\.exe)?$/i;

/** `terminal:web` → a terminal called web. Anything else says nothing. */
function parseOrigin(origin: string | undefined): Pick<Attribution, "role" | "label"> | undefined {
  const m = /^(terminal|subapp|mcp):(.+)$/s.exec(origin ?? "");
  if (!m) return undefined;
  return { role: m[1] === "mcp" ? "mcp-server" : (m[1] as "terminal" | "subapp"), label: m[2]! };
}

/**
 * The parent, if it really is one. Windows never clears a dead parent's pid from
 * its children and hands that number out again, so a "parent" that started after
 * its child is a stranger.
 */
export function parentOf(row: ProcRow | undefined, byPid: ReadonlyMap<number, ProcRow>): ProcRow | undefined {
  if (!row || row.ppid === row.pid) return undefined;
  const parent = byPid.get(row.ppid);
  return parent && couldBeParent(parent, row) ? parent : undefined;
}

/** POSIX start times are whole seconds worked out from `etime`, so they can be a little out of order. */
const PARENT_SLACK_MS = process.platform === "win32" ? 0 : 2_000;

export function couldBeParent(parent: ProcRow, child: ProcRow): boolean {
  if (parent.startedAt === undefined || child.startedAt === undefined) return true;
  return parent.startedAt <= child.startedAt + PARENT_SLACK_MS;
}

/** Chat id embedded by `lazy-browser-shim` in its per-chat owner directory. */
export function browserMcpOwner(commandLine: string | undefined): string | undefined {
  if (!commandLine) return undefined;
  const normalized = commandLine.replace(/\\/g, "/");
  return /(?:^|\/)dispatch-browser-mcp\/([^/\s"']+)/i.exec(normalized)?.[1];
}

/** The Codex app-server: one process hosting every Codex chat. */
function isSharedRuntime(row: ProcRow): boolean {
  return /codex/i.test(`${row.name} ${row.commandLine}`) && /\sapp-server(?:\s|$)/.test(row.commandLine ?? "");
}

/** The installed app's supervisor. What it runs is a Dispatch, not a chat's work. */
function isLauncher(row: ProcRow): boolean {
  return /python/i.test(row.name ?? "") && /(?:^|[\\/\s"'])tools[\\/]app[\\/]launch\.py\b/i.test(row.commandLine ?? "");
}

/**
 * Dispatch's updater or installer. A kill that stopped one would leave a
 * half-swapped install. The installer is matched by where it runs from (a
 * `dispatch-update-*` folder from Settings, a `dispatch-installer*` file from
 * `install.ps1` and `install.sh`), because plenty of projects have an
 * `install.mjs` of their own.
 */
export function isUpdater(row: ProcRow): boolean {
  return (
    /node/i.test(row.name ?? "") &&
    UPDATER.test(row.commandLine ?? "")
  );
}

const UPDATER =
  /(?:^|[\\/\s"'])(?:tools[\\/](?:app[\\/](?:upgrade|publish|migrate-home)|install)|dispatch-update-[^\\/\s"']+[\\/]install|dispatch-installer[-.][\w-]+)\.mjs(?:["'\s]|$)/i;
