/** The words core uses about a terminal, in its transcript, in notices and in results. */
import type { TerminalExitReason, TerminalLocation } from "@dispatch/shared";
import type { Terminal } from "./state.js";

/** Shorten a command for a one-line error message. */
export function truncate(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** First letter up — reasons are phrased to sit mid-sentence elsewhere. */
/**
 * Start a reason as a sentence — unless it starts with a backend's label,
 * which is a name: a host called `cvx-mac` was being printed as "Cvx-mac".
 */
export function capitalize(s: string): string {
  return s.startsWith("the ") ? `T${s.slice(1)}` : s;
}

/** What core's own lines call the place a shell runs. */
export function labelOf(term: Terminal): string {
  return term.location?.label ?? "this machine";
}

/** How a shell ended, to sit after "This shell …" / "the one before it …". */
export function endedPhrase(term: Terminal, reason: TerminalExitReason): string {
  const detail = reason.detail ? ` (${reason.detail})` : "";
  if (reason.kind === "transport-lost") return `lost its connection to ${labelOf(term)}${detail}`;
  if (reason.kind === "killed") return `was stopped on ${labelOf(term)}${detail}`;
  return `exited${detail}`;
}

/**
 * The error for a command whose shell ended under it with a reason that
 * matters. "Outcome unknown" is the whole point for a lost transport: the
 * command may have finished, half-finished or still be running over there,
 * and an agent told nothing re-runs a migration twice.
 */
export function lostRunText(term: Terminal, reason: TerminalExitReason): string {
  if (reason.kind === "transport-lost") {
    return (
      `This shell ${endedPhrase(term, reason)} while the command was running. Whether it finished — ` +
      `and what it changed there — is unknown: check before repeating anything that is not safe to ` +
      `run twice. The next command starts a new shell.`
    );
  }
  return (
    `This shell ${endedPhrase(term, reason)} while the command was running, so the command did not ` +
    `finish. The next command starts a new shell.`
  );
}

/** Core's line for a run that waited out a stalled transport. */
export function stallNotice(term: Terminal, ms: number, capped: boolean): string {
  return (
    `The connection to ${labelOf(term)} stalled for ${seconds(ms)} during this command; its timeout was paused meanwhile` +
    (capped ? ` — up to the limit, after which the clock ran again.` : `.`)
  );
}

export function seconds(ms: number): string {
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

/** A location with its stall cleared — back to `ready`. */
export function unstalled(loc: TerminalLocation): TerminalLocation {
  return {
    backend: loc.backend,
    label: loc.label,
    state: loc.state === "stalled" ? "ready" : loc.state,
    ...(loc.fallback ? { fallback: loc.fallback } : {}),
  };
}
