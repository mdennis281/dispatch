/**
 * "What happens if a chat in this mode calls this tool?", for the Permissions
 * page's "Check a tool".
 *
 * The parts Dispatch decides are not re-stated here: they come from the
 * functions the broker itself calls ({@link toolGateRule}, {@link autoAllowRule},
 * {@link SELF_GATED_TOOLS}, {@link NEVER_AUTO_ALLOW}), and
 * `server/src/services/broker/permission-check.test.ts` runs both over every
 * combination. An explanation that can disagree with the behaviour is worse
 * than none on a page about safety.
 *
 * What the RUNTIME decides (does this level ask about this kind of tool?) is
 * Claude's, and is described rather than computed; see `permission-levels.ts`
 * for how that was established.
 */
import type { PermissionMode } from "./common.js";
import type { ModeConfig } from "./domain.js";
import { autoAllowRule, NEVER_AUTO_ALLOW } from "./auto-allow.js";
import { isOnOnlyList, isServerAllowed, toolGateRule, type ToolGateRule } from "./global-chat.js";
import { isReservedServerName, parseMcpToolName } from "./manager-tools.js";
import { PERMISSION_LEVELS } from "./permission-levels.js";
import { SELF_GATED_TOOLS } from "./self-gated-tools.js";
import { toolKind } from "./tool-labels.js";

/** What a level does with a tool that neither a block nor a never-ask list settled. */
export type LevelAnswer =
  | "runs"
  | "asks"
  /** Runs inside the project folder, asks outside it. */
  | "asks-outside"
  | "refuses"
  | "refuses-outside"
  /** A second model decides. */
  | "judged"
  /** Plan: the agent is told not to, and nothing reliably stops it. */
  | "told-not-to";

export type ToolAnswer =
  /** Never runs: the mode's own lists say so. */
  | { outcome: "blocked"; by: ToolGateRule }
  /** Shows a card of its own on every call. */
  | { outcome: "own-card" }
  /** A question or a plan to approve, which no list may answer. */
  | { outcome: "decision" }
  /** Runs without asking because of a list entry. */
  | { outcome: "listed"; by: "app" | "mode"; entry: string }
  /** On the mode's "only these tools" list, which Claude also reads as "don't ask". */
  | { outcome: "listed"; by: "only-list" }
  | { outcome: "level"; level: PermissionMode; answer: LevelAnswer };

/**
 * What the second AI still judges at the `auto` level when a list allows it.
 * Claude drops a blanket allowance for these on entering that level, since one
 * would let anything through; every other allowed tool runs without the AI
 * being asked. Read out of the bundled 2.1.358 runtime (it logs "Ignoring
 * dangerous permission … (bypasses classifier)") and its permission-modes docs.
 */
const STILL_JUDGED = new Set(["Bash", "PowerShell", "Agent", "Task", "Monitor"]);

export function explainToolCall(
  tool: string,
  mode: Pick<ModeConfig, "permissionMode" | "allowedTools" | "disallowedTools" | "autoAllowTools">,
  /** `AppSettings.autoAllowTools`; undefined means the defaults. */
  app: readonly string[] | undefined,
): ToolAnswer {
  const level = mode.permissionMode;
  const gate = toolGateRule(tool, mode);
  if (gate) return { outcome: "blocked", by: gate };

  // The SDK option Dispatch passes this list as means "allow without asking",
  // so on Claude being on it settles the question at the levels that would ask.
  const onOnlyList = isOnOnlyList(tool, mode.allowedTools);

  // Decided before Dispatch hears about the call, so nothing below applies.
  if (level === "dontAsk") {
    return onOnlyList ? { outcome: "listed", by: "only-list" } : { outcome: "level", level, answer: levelAnswer(level, tool) };
  }
  if (SELF_GATED_TOOLS.has(tool)) return { outcome: "own-card" };
  if (NEVER_AUTO_ALLOW.includes(tool)) return { outcome: "decision" };
  if (level === "auto" && onOnlyList && !STILL_JUDGED.has(tool)) return { outcome: "listed", by: "only-list" };
  if (level === "bypassPermissions" || level === "auto") {
    return { outcome: "level", level, answer: levelAnswer(level, tool) };
  }
  const rule = autoAllowRule(tool, { app, mode: mode.autoAllowTools, planning: level === "plan" });
  if (rule) return { outcome: "listed", by: rule.layer, entry: rule.entry };
  if (onOnlyList && level !== "plan") return { outcome: "listed", by: "only-list" };
  return { outcome: "level", level, answer: levelAnswer(level, tool) };
}

type Limits = Pick<ModeConfig, "permissionMode" | "allowedTools" | "disallowedTools">;

/**
 * What a level does on the other providers, by provider id. goose has no veto
 * but its own question, so a mode that limits tools makes it ask about every
 * call (`toAcpMode`), at any level but plan, where it has no tools to ask about.
 */
export function levelElsewhere(level: PermissionMode, mode: Omit<Limits, "permissionMode">): Record<string, string> {
  const limits = mode.allowedTools !== undefined || !!mode.disallowedTools?.length;
  return {
    ...PERMISSION_LEVELS[level].elsewhere,
    ...(limits && level !== "plan" ? { goose: "Asks about every call that isn't on a never-ask list, because this mode limits tools." } : {}),
  };
}

/**
 * Where another provider would answer {@link explainToolCall}'s question
 * differently, by provider id.
 *
 * Codex has no hook before a call. A command it asks about is refused in time;
 * the rest, MCP tools included, Dispatch hears of as they start
 * (`guardStartedItem` in its plugin). What it never gets to call is what it was
 * never given: Dispatch's own tools and plugins' are left out of the lists they
 * are served from, and a server with nothing left to use isn't connected.
 *
 * goose holds a block by the tool's full name. Run against goose 1.51.0 on
 * 2026-12-24: the blocked tool of a connected server was refused, uncalled.
 */
export function explainElsewhere(tool: string, mode: Limits): Record<string, string> {
  const server = parseMcpToolName(tool)?.server;
  if (toolGateRule(tool, mode)) {
    const neverGiven = server !== undefined && (isReservedServerName(server) || !isServerAllowed(server, mode));
    return neverGiven ? {} : { codex: "A call can start before Dispatch sees it. The agent is stopped then, which may be too late." };
  }
  if (SELF_GATED_TOOLS.has(tool) || NEVER_AUTO_ALLOW.includes(tool)) return {};
  return {
    ...levelElsewhere(mode.permissionMode, mode),
    ...(server !== undefined ? { codex: "Its sandbox doesn't cover MCP tools, so this may run without asking." } : {}),
  };
}

function levelAnswer(level: PermissionMode, tool: string): LevelAnswer {
  const kind = toolKind(tool);
  // Before "internal": a subagent starts unasked elsewhere, but is judged here.
  if (level === "auto" && STILL_JUDGED.has(tool)) return "judged";
  if (level === "bypassPermissions" || kind === "internal") return "runs";
  switch (level) {
    case "auto":
      return kind === "read" ? "runs" : "judged";
    case "plan":
      return kind === "read" ? "runs" : "told-not-to";
    case "dontAsk":
      return kind === "read" ? "refuses-outside" : "refuses";
    case "acceptEdits":
      return kind === "read" || kind === "edit" ? "asks-outside" : "asks";
    default:
      return kind === "read" ? "asks-outside" : "asks";
  }
}
