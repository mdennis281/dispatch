/**
 * Small pure readings of a session's mode and tools: a built-in mode's
 * permission posture, a tool policy's comparable key, the status and target a
 * tool call shows, the statuses a runtime may be retired from, and how an MCP
 * config connects.
 */
import type { ChatStatus } from "@dispatch/shared";
import { chatStatusForActivity, classifyActivity } from "../metrics-activity.js";

/* -------------------------------------------------------- mode / effort maps */

/**
 * A comparable stand-in for a session's tool policy, so `setMode` can tell
 * whether a switch actually moved it and only pay for a runtime restart when
 * it did.
 *
 * JSON rather than a join, because `undefined` and `[]` must compare DIFFERENT
 * — one means "every tool", the other means "none" (see `isToolAllowed`), and
 * any encoding that flattens them would skip the restart on the single most
 * consequential change this can make.
 */
export function toolPolicyKey(s: { allowedTools?: string[]; deniedTools?: string[] }): string {
  return JSON.stringify([s.allowedTools ?? null, s.deniedTools ?? null]);
}

/** Built-in mode-id → SDK permissionMode fallback (used when no ModeConfig). */
export { BUILTIN_MODE_PERMISSION } from "@dispatch/shared";

/**
 * Tools whose call blocks the main agent on work happening elsewhere. Keeping
 * this as a real chat status (rather than a client-only color guess) makes the
 * blue waiting state survive reloads and server restarts.
 *
 * Now one line over {@link classifyActivity}, which the runtime ledger also
 * reads — so the dot and the chart cannot disagree about what "waiting" means.
 * They did while this was its own list of tool names: `watch_pr` and `ask_user`
 * could block for ten minutes under a "running" dot, because neither was a
 * terminal or a subagent.
 */
export function statusForTool(name: string, input?: Record<string, unknown>): ChatStatus {
  return chatStatusForActivity(classifyActivity(name, input));
}

/**
 * Statuses a session may be RETIRED from — a turn has settled and the runtime is
 * just sitting there. Also the statuses `idleSince` is stamped on, since a state
 * the sweep can't act on has no deadline worth keeping.
 */
export const RETIRABLE_STATUS: ReadonlySet<ChatStatus> = new Set(["idle", "failed"]);

/** Best-effort "what is the tool acting on" for the working-state label. */
export function deriveTarget(input: Record<string, unknown>): string | undefined {
  const fp = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof fp === "string") return fp;
  const cmd = input.command;
  if (typeof cmd === "string") return cmd.length > 48 ? `${cmd.slice(0, 48)}…` : cmd;
  return undefined;
}

/**
 * How an MCP server config connects, for the sent-context disclosure. An SDK
 * in-process server carries an `instance` and no `type` the wire would mean
 * anything by; a config with neither `type` nor `url` is the stdio default.
 */
export function mcpTransportOf(cfg: unknown): string {
  const c = (cfg ?? {}) as { type?: unknown; instance?: unknown; url?: unknown };
  if (c.type === "sdk" || c.instance) return "in-process";
  if (typeof c.type === "string") return c.type;
  return typeof c.url === "string" ? "http" : "stdio";
}
