import { isProtectedMode, providerFor } from "@dispatch/shared";
import type { Harness } from "../../harness/index.js";
import type { LiveSession } from "./live-session.js";

/**
 * A posture whose entire point is its denylist needs TWO things from a
 * runtime, and they fail independently:
 *
 *   - `preToolGuard` — refuse BEFORE the call. Codex can only catch a
 *     violation on sighting, which is an acceptable degradation for the
 *     workflow guard (an interrupted `git push` has still been seen) and
 *     not for this: by the time a `worktree` call is sighted, the
 *     worktree exists.
 *   - `guardsMcpToolNames` — see the call under its qualified
 *     `mcp__server__tool` name. ACP vetoes in time but its permission
 *     requests carry no server, so `mcp__dispatch-workspace__worktree`
 *     never matches and the call becomes a prompt a human can approve.
 *     Nearly everything this posture denies is namespaced.
 *
 * Either missing and the posture is decoration, so refuse loudly and
 * name the fix rather than run a project-less chat under a rule that
 * isn't holding.
 */
export function assertModeEnforceable(
  session: Pick<LiveSession, "modeId" | "modeName">,
  harness: Harness,
  installed: readonly Harness[],
): void {
  const caps = harness.capabilities;
  if (isProtectedMode(session.modeId) && !(caps.preToolGuard && caps.guardsMcpToolNames)) {
    // Name the runtimes that CAN hold it, from what is actually installed —
    // not "Claude", which may not be installed, logged in or wanted here
    // (#422: Dispatch has to be usable with no Claude at all).
    const able = installed
      .filter(
        (h) =>
          h.kind !== harness.kind &&
          h.capabilities.preToolGuard &&
          h.capabilities.guardsMcpToolNames &&
          h.runtime().available,
      )
      .map((h) => providerFor(h.kind).label);
    throw new Error(
      `${session.modeName ?? session.modeId} mode cannot run on ${providerFor(harness.kind).label}: ` +
        (caps.preToolGuard
          ? "that runtime cannot tell which MCP tool a call is for until after it runs, " +
            "and almost everything this posture denies is an MCP tool."
          : "that runtime cannot refuse a tool call before it runs, and this posture is " +
            "nothing but a list of calls to refuse.") +
        (able.length
          ? ` Switch this chat to a runtime that can (${able.join(", ")}) from the ` +
            "composer's provider picker."
          : " No runtime installed here can enforce it: one has to refuse a call before it " +
            "runs and see which MCP tool the call is for."),
    );
  }
}
