/** Which machine a shell row in the transcript ran on, and in which shell. */
import {
  isManagerServerOrLegacy,
  LOCAL_RUN_HOST,
  LOCAL_TERMINAL_BACKEND,
  readTerminalResult,
  type TerminalBackendInfo,
  type TerminalInfo,
  type TerminalRunHost,
  type ToolResultRow,
  type ToolUseRow,
} from "@dispatch/shared";
import { parseMcpName } from "./format.js";
import { displayResultText, resultText, stringArg, type ShellLanguage } from "./toolPresentations.js";

/** The name of the managed terminal a call ran in, or undefined for the agent's own shell. */
export function managedTerminalOf(use: ToolUseRow): string | undefined {
  const mcp = parseMcpName(use.name);
  return isManagerServerOrLegacy(mcp?.server) && mcp?.tool === "terminal" ? stringArg(use, "name") : undefined;
}

function liveHost(terminal: TerminalInfo | undefined): TerminalRunHost | undefined {
  const at = terminal?.location;
  // An archived record does not say where its shell ran.
  if (!at) return terminal && !terminal.archived ? LOCAL_RUN_HOST : undefined;
  return at.state === "fallback" ? { ...LOCAL_RUN_HOST, fallbackFrom: at.label } : { id: at.backend, label: at.label };
}

/**
 * Where one call ran. The agent's own Bash and PowerShell always run on the
 * Dispatch host. A managed terminal's result says where; while it is still
 * running, only the live terminal knows. Undefined is "not known", never a guess.
 */
export function shellHostOf(
  use: ToolUseRow,
  result: ToolResultRow | undefined,
  terminal: TerminalInfo | undefined,
): TerminalRunHost | undefined {
  if (!managedTerminalOf(use)) return LOCAL_RUN_HOST;
  if (!result) return liveHost(terminal);
  return runOf(result)?.host ?? result.ranOn;
}

/**
 * A whole result, taken apart. A clipped one is not: the server took it apart
 * and sent only what the command printed, where a line like a result's own
 * could be read as where THIS command ran.
 */
function runOf(result: ToolResultRow) {
  return result.contentOmitted ? null : readTerminalResult(resultText(result.content));
}

export function isRemoteHost(host: TerminalRunHost | undefined): boolean {
  return !!host && host.id !== LOCAL_TERMINAL_BACKEND;
}

/** What the card's key calls a machine. The Dispatch host is `local`, as in the Terminals panel. */
export function hostName(host: TerminalRunHost | undefined): string {
  if (!host) return "unknown";
  return isRemoteHost(host) ? host.label : "local";
}

export type HostTone = "accent" | "info" | "agent" | "success" | "muted";

const REMOTE_TONES: readonly HostTone[] = ["info", "agent", "success"];

/**
 * A machine's colour. It goes by the machine's place among the paired ones, not
 * by which ran first in a card, so one machine is one colour in every card.
 */
export function hostTone(host: TerminalRunHost | undefined, backends: readonly TerminalBackendInfo[]): HostTone {
  if (!host) return "muted";
  if (!isRemoteHost(host)) return "accent";
  const at = backends.findIndex((b) => b.id === host.id);
  // One that is no longer paired takes the next colour after those that are.
  return REMOTE_TONES[(at < 0 ? backends.length : at) % REMOTE_TONES.length]!;
}

/**
 * The shell a command was written for. The guess from a tool's name is only
 * good on the Dispatch host: every command on a paired Mac was labelled `ps`.
 */
export function shellLanguageOn(
  host: TerminalRunHost | undefined,
  guessed: ShellLanguage,
  backends: readonly TerminalBackendInfo[],
): ShellLanguage {
  return host && isRemoteHost(host) ? (backends.find((b) => b.id === host.id)?.shell ?? "bash") : guessed;
}

/** What the command printed, without the lines about where its shell is. */
export function shellOutput(use: ToolUseRow, result: ToolResultRow): string {
  if (!managedTerminalOf(use)) return displayResultText(result.content);
  return runOf(result)?.body ?? resultText(result.content).trim();
}
