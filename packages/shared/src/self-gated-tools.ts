/** The tools whose whole call is a card of their own. */
import { managerToolQualifiedName, type ManagerToolName } from "./manager-tools.js";

/** Each call IS its card (which offers "deny"), so no tool-call prompt goes in front of it. */
export const SSH_SELF_GATED_TOOLS = ["ssh_key_request", "ssh_key_create"] as const;

/**
 * Tools that run their OWN human gate and must therefore not be prompted for at
 * the `canUseTool` layer as well (see `SessionBroker.handlePermission`).
 */
export const SELF_GATED_TOOLS: ReadonlySet<string> = new Set(
  (
    [
      "ask_user",
      "spawn_chat",
      // Same consent, same setting: a schedule is a chat spawned again and again.
      "schedule_write",
      // Its gate is UNCONDITIONAL — every call puts the exemption card in front of
      // the human and waits — so a generic canUseTool prompt would just be a second
      // dialog asking a weaker version of the same question, and the reflex it
      // trains ("approve the tool call, then read the real one") is the last habit
      // this particular gate can afford. Unlike `approve_pr`'s conditional override,
      // there is no path through this tool that DOESN'T ask.
      "request_exemption",
      // Every call raises the review card and waits on it; a tool-call prompt in
      // front of that would ask "may the agent ask for your review?" first.
      "request_human_review",
      // Same: the whole call is the takeover card.
      "request_browser_takeover",
      // Same: the whole call is the grant (or create-and-grant) card.
      ...SSH_SELF_GATED_TOOLS,
    ] as const satisfies readonly ManagerToolName[]
  ).map(managerToolQualifiedName),
);
