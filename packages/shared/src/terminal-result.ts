/**
 * What a `terminal` tool result says about its run, written by the server and
 * read back by the transcript. The result is text for the agent, and that text
 * is all a stored chat keeps, so the writer and the reader live side by side.
 */
import { z } from "zod";
import { isManagerServerOrLegacy, parseMcpToolName } from "./manager-tools.js";
import { LOCAL_TERMINAL_BACKEND } from "./terminal-backend.js";

export const TerminalRunHostSchema = z.object({
  /** The terminal backend, or `local` for the Dispatch host itself. */
  id: z.string(),
  label: z.string(),
  /** The backend it was meant for, when it fell back to this one. */
  fallbackFrom: z.string().optional(),
});
export type TerminalRunHost = z.infer<typeof TerminalRunHostSchema>;

/** A command that ran on the Dispatch host. */
export const LOCAL_RUN_HOST: TerminalRunHost = { id: LOCAL_TERMINAL_BACKEND, label: "this machine" };

/** " on <where>" in a result's first line: the agent's record of where a command ran. */
export function terminalHostText(host: TerminalRunHost): string {
  const fell = host.fallbackFrom ? `, FELL BACK from ${host.fallbackFrom}` : "";
  return ` on ${host.label} (\`${host.id}\`${fell})`;
}

const WHERE = String.raw`(?: on (?<label>[^\n]+?) \(\`(?<id>[^\`\n]+)\`(?:, FELL BACK from (?<fell>[^\n]+?))?\))?`;
const RAN = new RegExp(String.raw`^\[[^\]\n]+\]${WHERE} cwd=[^\n]* exit=(?<exit>-?\d+|n/a)[ \t]*\r?$`, "m");
const REFUSED = new RegExp(String.raw`^\[[^\]\n]+\]${WHERE} cwd=[^\n]*? (?=NOT RUN: )`, "m");
const STARTED = new RegExp(String.raw`^\[[^\]\n]+\] (?=started in the background)started in the background${WHERE}`, "m");

export interface TerminalResultParts {
  /** Where it ran. Absent when the result does not say, as for a shell that never started. */
  host?: TerminalRunHost;
  /** What was said before the run's own line: where the shell is, or why it is not where it was asked to be. */
  notice: string;
  /** What the command printed, and what was said after it. */
  body: string;
}

/** Take a `terminal` result apart, or null when it has no such line (an old or clipped one). */
export function readTerminalResult(text: string): TerminalResultParts | null {
  // The first of the three in the text: a command may print another's line.
  const [match] = [RAN, REFUSED, STARTED]
    .map((re) => re.exec(text))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((a, b) => a.index - b.index);
  if (!match) return null;
  const { label, id, fell, exit } = match.groups ?? {};
  const host: TerminalRunHost | undefined =
    label && id
      ? { id, label, ...(fell ? { fallbackFrom: fell } : {}) }
      // Nothing is said on an install with no backend, where only this machine is
      // possible. A missing exit code may mean that it ran nowhere at all.
      : exit === "n/a" ? undefined : LOCAL_RUN_HOST;
  const rest = text.slice(match.index + match[0].length);
  return {
    ...(host ? { host } : {}),
    notice: text.slice(0, match.index).trim(),
    body: (match[0].includes("started in the background") ? `Started in the background${rest}` : rest).trim(),
  };
}

/** Whether a tool call is Dispatch's `terminal`. */
export function isTerminalTool(name: string | undefined): boolean {
  const parsed = name ? parseMcpToolName(name) : null;
  return parsed?.tool === "terminal" && isManagerServerOrLegacy(parsed.server);
}
