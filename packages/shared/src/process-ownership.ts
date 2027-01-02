/**
 * Every OS process Dispatch started, and the chat each was started for.
 *
 * One reading of the process table, attributed. The per-chat totals on the
 * Resources page (`resources.ts`) are sums over the same attribution.
 */
import type { MemoryKind, ProcessSample } from "./resources.js";

/**
 * What a process is part of.
 *
 * `runtime` is an agent runtime itself (claude, goose, the shared Codex
 * app-server). `terminal`, `subapp` and `mcp-server` cover everything running
 * inside one, named by {@link TrackedProcess.label}. `browser` is any browser
 * process, labelled by what it runs inside. `dispatch` is the server and its own
 * helpers. `other` is the rest, mostly commands a runtime ran.
 */
export type ProcessRole = "runtime" | "mcp-server" | "terminal" | "subapp" | "browser" | "dispatch" | "other";

/**
 * How a process was matched to its chat, strongest first.
 *
 * - `handle`: Dispatch started it and holds it.
 * - `tag`: its environment names the chat (`DISPATCH_OWNER_CHAT`), or names
 *   another Dispatch that the chat is running.
 * - `ancestor`: its nearest owned ancestor belongs to the chat.
 * - `remembered`: an earlier reading matched this same process, and what it was
 *   matched by has since exited.
 * - `browser-marker`: its command line names the chat's browser output folder.
 */
export type ProcessMatch = "handle" | "tag" | "ancestor" | "remembered" | "browser-marker";

/** Something Dispatch holds a live handle on, which a process was reached from. */
export type ProcessHolder = "session" | "terminal" | "subapp";

/** One process in Dispatch's tree, or started by something in it. */
export interface TrackedProcess extends ProcessSample {
  /**
   * `pid:startedAt`, stable for as long as the process lives. A pid alone is
   * handed to a stranger once its process exits. `startedAt` is missing from it
   * only where the platform does not report one.
   */
  id: string;
  /** Epoch ms. */
  startedAt?: number;
  role: ProcessRole;
  /** The MCP server, terminal or sub-app it is part of, by name. */
  label?: string;
  /** Has a window on screen. Absent when this platform cannot say. */
  windowed?: boolean;
}

/** A process that belongs to a chat. */
export interface OwnedProcess extends TrackedProcess {
  chatId: string;
  match: ProcessMatch;
  /**
   * What it was reached from. Absent for a process nothing live leads to, which
   * is a detached leftover. What a runtime that chats share started for this
   * chat counts as its session's.
   */
  heldBy?: ProcessHolder;
}

/**
 * A stdio MCP server an agent runtime loaded from its own settings, and how it
 * starts it. Only for telling which process that server is: `args` can hold a
 * token, so this stays in the server and never goes to a client or a log.
 */
export interface McpCommand {
  name: string;
  command: string;
  args: readonly string[];
}

/** One attributed reading. */
export interface ProcessOwnershipReading {
  /** When the table was read, epoch ms. */
  at: number;
  /** What every `memBytes` counts. */
  memory: MemoryKind;
  /** The interval every `cpuPct` covers, ms; 0 when none was measured. */
  windowMs: number;
  owned: OwnedProcess[];
  /** In Dispatch's own tree, and no chat's: the server, its helpers, shared runtimes, sub-apps nobody's chat started. */
  unowned: TrackedProcess[];
}
