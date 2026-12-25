/**
 * Looking at terminals without touching them: the lists, the filters, what one
 * printed, and which processes they are.
 */
import { applyRegistryQuery, type RegistryQuery, type TerminalInfo, type TerminalRecord } from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import { terminalKey, type Terminal } from "./state.js";
import type { TerminalLine } from "./types.js";

/** What looking needs of the service. */
export interface CatalogDeps {
  terminals: ReadonlyMap<string, Terminal>;
  archived: ReadonlyMap<string, TerminalRecord>;
  /** Where an archived terminal's output is read from. */
  store?: Store;
  scrollbackCap: number;
}

export class TerminalCatalog {
  constructor(private readonly deps: CatalogDeps) {}

  /** Shells this process owns. Live-only — `catalog()` is the fuller view. */
  list(): TerminalInfo[] {
    return [...this.deps.terminals.values()].map((t) => this.view(t));
  }

  listChat(chatId: string): TerminalInfo[] {
    return this.list().filter((t) => t.chatId === chatId);
  }

  /**
   * The CATALOG: this process's shells plus every archived row, filtered by the
   * shared registry predicate — the same one the REST route parses and the
   * Workspace view drives its controls from, so "what the modal shows" and "what
   * an agent's `list` returns" cannot disagree.
   *
   * Ordering is the query's now (default: most-recently-active first) rather
   * than a `.sort()` bolted on here, so the caller can ask for something else
   * and get it.
   */
  catalog(query: RegistryQuery): TerminalInfo[] {
    const all = [
      ...this.list(),
      ...[...this.deps.archived.values()]
        .filter((r) => !this.deps.terminals.has(r.id))
        .map((r) => this.archivedView(r)),
    ];
    return applyRegistryQuery(all, query, {
      text: (t) => [t.name, t.cwd, t.lastCommand],
      touchedAt: (t) => t.lastActivityAt ?? t.updatedAt ?? t.createdAt,
      createdAt: (t) => t.createdAt,
      name: (t) => t.name,
      origin: (t) => t.origin,
      facets: {
        // Deliberately the same bar as `isActiveTerminal` in
        // packages/client/src/stores/terminals.ts, and narrower than "live":
        // a shell stays live for the rest of the chat after its one `npm
        // install` finished, so filtering on liveness returns mostly idle
        // prompts. If that definition changes, change it in both places.
        active: (t) => t.status === "live" && Boolean(t.busy || t.background),
        archived: (t) => Boolean(t.archived),
      },
    });
  }

  /**
   * Retained scrollback for a terminal (reconnect hydration).
   *
   * In-memory for a live shell — that buffer is the freshest and is capped for a
   * reason. For an archived one it comes off disk, which is the whole point of
   * persisting it: a shell whose process is long gone can still be read.
   */
  async scrollback(
    terminalId: string,
    opts: { tail?: number; since?: number; q?: string; stream?: TerminalLine["stream"] } = {},
  ): Promise<TerminalLine[]> {
    const live = this.deps.terminals.get(terminalId);
    if (live) return filterLines(live.scrollback, opts);
    const rec = this.deps.archived.get(terminalId);
    if (!rec || !this.deps.store) return [];
    try {
      return await this.deps.store.readTerminalLines(rec.logId, opts);
    } catch {
      return [];
    }
  }

  /**
   * The last `lines` of a named shell's output — how the agent reads a command
   * it backgrounded. Without this a background start would be write-only: the
   * output goes to the Terminals tab, which the agent cannot see.
   *
   * `grep`/`since`/`stream` exist because a watcher's tail is mostly noise: the
   * question is almost always "did it print an error since I last looked", and
   * answering it by returning 50 lines and hoping wastes a turn.
   */
  async tail(
    chatId: string,
    name: string,
    lines = 50,
    opts: { q?: string; since?: number; stream?: TerminalLine["stream"] } = {},
  ): Promise<{ output: string; found: boolean }> {
    const id = terminalKey(chatId, name.trim() || "main");
    if (!this.deps.terminals.has(id) && !this.deps.archived.has(id)) {
      return { output: "", found: false };
    }
    const n = Math.max(1, Math.min(lines, this.deps.scrollbackCap));
    // Window AFTER dropping the echoed commands, so `lines: 50` means fifty
    // lines of OUTPUT rather than fifty rows of which some are the input.
    const rows = (await this.scrollback(id, opts)).filter((l) => l.stream !== "command");
    return {
      output: rows.slice(-n).map((l) => l.chunk).join("\n"),
      found: true,
    };
  }

  /**
   * Live shell pids, with the chat that owns them — the roots `ProcessService`
   * walks DOWN from to attribute a listener on any port to a chat. A shell whose
   * spawn never got a pid is simply absent (nothing to attribute through).
   */
  livePids(): { chatId: string; name: string; terminalId: string; pid: number }[] {
    const out: { chatId: string; name: string; terminalId: string; pid: number }[] = [];
    for (const t of this.deps.terminals.values()) {
      const pid = t.proc.pid;
      if (t.status === "live" && typeof pid === "number" && pid > 0) {
        out.push({ chatId: t.chatId, name: t.name, terminalId: t.id, pid });
      }
    }
    return out;
  }

  view(t: Terminal): TerminalInfo {
    return {
      id: t.id,
      chatId: t.chatId,
      projectId: t.projectId,
      origin: t.origin,
      name: t.name,
      cwd: t.cwd,
      status: t.status,
      busy: t.busy,
      lastCommand: t.lastCommand,
      lastExitCode: t.lastExitCode,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      lastActivityAt: t.lastActivityAt,
      lines: t.lines,
      bytes: t.bytes,
      ...(t.background ? { background: t.background } : {}),
      ...(typeof t.proc.pid === "number" ? { pid: t.proc.pid } : {}),
      ...(t.location ? { location: t.location } : {}),
      ...(t.exitReason ? { exitReason: t.exitReason } : {}),
    };
  }

  /** A row with no process behind it: readable, marked, never `busy`. */
  private archivedView(r: TerminalRecord): TerminalInfo {
    return {
      id: r.id,
      chatId: r.chatId,
      projectId: r.projectId,
      origin: r.origin,
      name: r.name,
      cwd: r.cwd,
      status: "exited",
      archived: true,
      lastCommand: r.lastCommand,
      lastExitCode: r.lastExitCode,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastActivityAt: r.lastActivityAt,
      lines: r.lines,
      bytes: r.bytes,
    };
  }

  /**
   * Live shells sitting at an empty prompt since before `cutoff`: nothing
   * running in them (not `busy`, not holding a `background` command, no run in
   * flight), and no output or command since.
   *
   * CANDIDATES, not a verdict. A shell can be idle by this definition while a
   * process it started with `Start-Process` or `&` still runs under it — the
   * reaper checks the process tree before it kills anything.
   */
  idleShells(cutoff: number): { terminalId: string; chatId: string; name: string; pid: number }[] {
    const out: { terminalId: string; chatId: string; name: string; pid: number }[] = [];
    for (const t of this.deps.terminals.values()) {
      const pid = t.proc.pid;
      if (t.status !== "live" || t.busy || t.background || t.pending) continue;
      if (typeof pid !== "number" || pid <= 0) continue;
      if (t.lastActivityAt >= cutoff) continue;
      out.push({ terminalId: t.id, chatId: t.chatId, name: t.name, pid });
    }
    return out;
  }
}

/** Apply the same line filters in memory that the store applies on disk. */
function filterLines(
  lines: TerminalLine[],
  opts: { tail?: number; since?: number; q?: string; stream?: TerminalLine["stream"] },
): TerminalLine[] {
  let out = lines;
  if (opts.since !== undefined) out = out.filter((l) => l.ts >= opts.since!);
  if (opts.stream) out = out.filter((l) => l.stream === opts.stream);
  if (opts.q) {
    const needle = opts.q.toLowerCase();
    out = out.filter((l) => l.chunk.toLowerCase().includes(needle));
  }
  return opts.tail && opts.tail > 0 ? out.slice(-opts.tail) : out.slice();
}

