/**
 * Persistent named shells: the live view, the persisted record, and their
 * output lines.
 */
import * as z from "zod";
import { TerminalExitReasonSchema, TerminalLocationSchema } from "../terminal-backend.js";

/** Lifecycle of a persistent named shell managed by TerminalService. */
export const TerminalStatusSchema = z.enum(["live", "exited"]);
export type TerminalStatus = z.infer<typeof TerminalStatusSchema>;

/** Who opened a shell — an agent via `mcp__dispatch-workspace__terminal`, or a human. */
export const TerminalOriginSchema = z.enum(["agent", "ui"]);
export type TerminalOrigin = z.infer<typeof TerminalOriginSchema>;

/** One retained output line of a terminal transcript. */
export const TerminalLineSchema = z.object({
  /** `command` is the echoed input; the piped shell doesn't echo it itself. */
  stream: z.enum(["command", "stdout", "stderr"]),
  chunk: z.string(),
  ts: z.number().int(),
});
export type TerminalLineRecord = z.infer<typeof TerminalLineSchema>;

/**
 * A persistent, named shell whose cwd/env survive across commands — the agent's
 * `mcp__dispatch-workspace__terminal` sessions, visualized read-only in the UI. Keyed by
 * `${chatId}::${name}`.
 */
export const TerminalInfoSchema = z.object({
  id: z.string(),
  chatId: z.string(),
  /** Agent-chosen terminal name (e.g. "build", "server"). */
  name: z.string(),
  /** Live working directory (tracked after every command). */
  cwd: z.string(),
  status: TerminalStatusSchema,
  /** True while a command is executing in this shell. */
  busy: z.boolean().optional(),
  /** The most recent command run in this shell (header display). */
  lastCommand: z.string().optional(),
  /** Exit code of the most recent command (null = cmdlet / no native exit). */
  lastExitCode: z.number().int().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int().optional(),
  /**
   * Set while a BACKGROUND command holds this shell — a dev server, a watcher.
   * The distinction matters to a human reading the Terminals tab: a shell that
   * has been `busy` for two hours is either wedged or is deliberately hosting a
   * long-lived process, and only this field tells them which.
   */
  background: z
    .object({ command: z.string(), since: z.number().int() })
    .optional(),
  /** OS pid of the shell process (absent in tests / after exit). */
  pid: z.number().int().optional(),
  /**
   * Project the owning chat belongs to. A terminal has always BEEN in a project
   * — its cwd is a worktree of one — but it never said so, which made "every
   * shell in this project" a question the app could not answer.
   */
  projectId: z.string().optional(),
  /** Who opened it: an agent through the MCP tool, or a human in the UI. */
  origin: TerminalOriginSchema.optional(),
  /** Last time output or a command touched this shell (drives `since` filters). */
  lastActivityAt: z.number().int().optional(),
  /** Retained line count / byte size of this shell's transcript. */
  lines: z.number().int().optional(),
  bytes: z.number().int().optional(),
  /**
   * True when the shell is only a RECORD — its transcript survived, but the
   * process did not (a server restart, or a sweep that outlived the shell). You
   * can still read it; you cannot run in it.
   */
  archived: z.boolean().optional(),
  /**
   * Where this shell runs when a plugin terminal backend is involved — the
   * backend asked for, and whether it is up, connecting, or fell back to a
   * local shell (with the reason). Absent: a local shell chosen as local,
   * which is every terminal on an install with no backend plugin.
   */
  location: TerminalLocationSchema.optional(),
  /**
   * Why an exited shell ended, when its backend said: a lost connection reads
   * very differently from a shell that ran `exit`. Absent for a local shell.
   */
  exitReason: TerminalExitReasonSchema.optional(),
});
export type TerminalInfo = z.infer<typeof TerminalInfoSchema>;

/**
 * The persisted half of a terminal.
 *
 * Terminals used to live entirely in a `Map` — a restart lost every shell AND
 * every transcript, so "what did that build actually print?" was answerable only
 * while the process that ran it was still up. This is the row that outlives it;
 * the output itself goes to `terminals/<logId>.jsonl`.
 */
export const TerminalRecordSchema = z.object({
  /** `${chatId}::${name}` — the same key the live map uses. */
  id: z.string(),
  /**
   * Filename-safe id for this terminal's JSONL transcript. Separate from `id`
   * because `id` embeds an agent-chosen name that may contain anything at all,
   * and `::` is not a legal Windows filename to begin with.
   */
  logId: z.string(),
  chatId: z.string(),
  projectId: z.string().optional(),
  name: z.string(),
  cwd: z.string(),
  origin: TerminalOriginSchema,
  lastCommand: z.string().optional(),
  lastExitCode: z.number().int().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  lastActivityAt: z.number().int(),
  lines: z.number().int().default(0),
  bytes: z.number().int().default(0),
});
export type TerminalRecord = z.infer<typeof TerminalRecordSchema>;
