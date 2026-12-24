/**
 * What each permission level does, in the words the UI uses for it.
 *
 * WHERE THE WORDS COME FROM. Claude: the Agent SDK's own `PermissionMode` docs,
 * then checked on 2026-12-24 by asking a real session at each level to write a
 * file and run a command (SDK 0.3.222 and Claude Code 2.1.358). Codex and
 * goose: `toCodexPosture` and `toAcpMode` in their plugins, whose tests hold
 * the notes below to the mapping.
 *
 * Three results that the names do not suggest, and that the copy has to say:
 *
 *   - `plan` is an instruction, not a lock. Dispatch launches Claude able to
 *     switch to bypass mid-session, and Claude Code treats "plan, with bypass
 *     available" as not needing to ask: a command the agent ran anyway raised
 *     no card.
 *   - `dontAsk` never consults a never-ask list. The runtime refuses the call
 *     before Dispatch is asked about it.
 *   - `auto` is decided by a second model, also before Dispatch is asked.
 *
 * NO LEVEL IS LABELLED "AUTO". The seeded mode called Auto runs at
 * `acceptEdits`, and the owner's own Auto runs at `bypassPermissions`; a level
 * of the same name made "Auto" mean three things on one screen.
 */
import type { PermissionMode } from "./common.js";

export interface PermissionLevelInfo {
  /** Short enough for a select. */
  label: string;
  /** One plain sentence or two, true of a Claude chat. */
  does: string;
  /** Where another provider differs, by provider id. */
  elsewhere: Record<string, string>;
}

const CODEX_ASKS_TO_LEAVE = "Works inside the project folder without asking, and asks to go beyond it.";
const GOOSE_JUDGES = "Asks only about steps it judges sensitive.";

export const PERMISSION_LEVELS: Record<PermissionMode, PermissionLevelInfo> = {
  default: {
    label: "Ask first",
    does: "Asks before editing a file, running a command or using an outside tool. Reading files in the project doesn't ask.",
    elsewhere: { codex: CODEX_ASKS_TO_LEAVE, goose: GOOSE_JUDGES },
  },
  acceptEdits: {
    label: "Edit without asking",
    does: "Edits files in the project without asking. Still asks before running commands or using outside tools.",
    elsewhere: { codex: CODEX_ASKS_TO_LEAVE, goose: GOOSE_JUDGES },
  },
  plan: {
    label: "Plan first",
    does: "The agent is told to look around and write a plan, and waits for you to approve it. This is an instruction, not a lock: a command it runs anyway may not ask.",
    elsewhere: { codex: "Can read but not write; its sandbox enforces that.", goose: "Can only chat. It gets no tools at all." },
  },
  auto: {
    label: "AI checks each step",
    does: "A second AI approves or refuses each action, so you are rarely asked. It decides even for tools on a never-ask list.",
    elsewhere: { codex: CODEX_ASKS_TO_LEAVE, goose: GOOSE_JUDGES },
  },
  dontAsk: {
    label: "Refuse instead of asking",
    does: "Never asks. Anything that would have asked is refused, even tools on a never-ask list.",
    elsewhere: {
      codex: "Never asks, and can only write inside the project folder.",
      goose: "The opposite: it runs everything without asking.",
    },
  },
  bypassPermissions: {
    label: "Never ask",
    does: "Runs everything without asking. Only blocked tools and the project's workflow rules stop it.",
    elsewhere: { codex: "Runs everything without asking, with no sandbox.", goose: "Runs everything without asking." },
  },
};

/** Least to most freedom, which is the order to offer them in. */
export const PERMISSION_LEVEL_ORDER: readonly PermissionMode[] = [
  "plan", "dontAsk", "default", "acceptEdits", "auto", "bypassPermissions",
];

export const permissionLevelLabel = (level: PermissionMode): string => PERMISSION_LEVELS[level].label;
