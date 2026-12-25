/** Reading and editing one mode, without the React. */
import {
  DEFAULT_MODE_ID, GLOBAL_MODE_ID, isBlockPattern, isEditableHome, isServerAllowed, isToolAllowed, modeInEffect, onlyListEntryFault, partialRuleTool,
  permissionLevelLabel, toolServerLabel, wholeServerEntry, type ModeCatalogEntry, type ModeConfig, type ModeEdit, type ModePatch, type PermissionMode, type ToolAnswer,
} from "@dispatch/shared";
import { modeLabel, OFFERED_BUILTIN_IDS } from "../../chat/ModeControl.js";
import { setTool, type Access } from "./accessModel.js";

export const modeKey = (e: ModeCatalogEntry) => `${e.home}:${e.mode.projectId ?? ""}:${e.mode.id}`;

/** A bare built-in's record is named after its id; the picker's name is the one people know. */
export const modeTitle = (e: ModeCatalogEntry) => (e.home === "builtin" ? modeLabel([], e.mode.id) : e.mode.name);

/**
 * The modes worth listing. The built-ins include spellings nobody is offered
 * (`yolo`, `ask`) and ones a stored mode replaced; a replaced mode of the
 * user's own stays, because "why does editing this do nothing" is the question.
 */
export const listedModes = (all: ModeCatalogEntry[]) =>
  all.filter((e) => e.home !== "builtin" || (!e.shadowed && [...OFFERED_BUILTIN_IDS, GLOBAL_MODE_ID].includes(e.mode.id)));

/** What a new chat starts in, by the same fallback `resolveChatPosture` uses. */
export const isDefaultMode = (e: ModeCatalogEntry, defaultModeId: string | undefined) =>
  !e.shadowed && e.mode.id === (defaultModeId || DEFAULT_MODE_ID);

export function modeSections(all: ModeCatalogEntry[]): { title: string; entries: ModeCatalogEntry[] }[] {
  const listed = listedModes(all);
  const sections = [
    { title: "In every project", entries: listed.filter((e) => e.home === "machine" && !e.mode.projectId) },
    // By id: two projects can share a name.
    ...[...new Set(listed.flatMap((e) => e.mode.projectId ?? []))].map((id) => {
      const entries = listed.filter((e) => e.mode.projectId === id);
      return { title: `Only in ${entries[0]!.projectName}`, entries };
    }),
    { title: "From plugins", entries: listed.filter((e) => e.home === "plugin") },
    { title: "Built in", entries: listed.filter((e) => e.home === "builtin") },
  ];
  return sections.filter((s) => s.entries.length > 0);
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "proxmox, github, and 3 tools", as long as it stays a phrase. */
function named(entries: readonly string[]): string {
  const servers = [...new Set(entries.flatMap((e) => wholeServerEntry(e) ?? []))].map(toolServerLabel);
  // A pattern, or `Bash(rm:*)`: how many tools it comes to can't be said.
  const rules = entries.filter((e) => isBlockPattern(e) || partialRuleTool(e) !== null).length;
  const tools = entries.filter((e) => wholeServerEntry(e) === null).length - rules;
  return new Intl.ListFormat("en").format([
    ...(servers.length > 3 ? [`${servers.length} servers`] : servers),
    ...(tools ? [count(tools, "tool")] : []),
    ...(rules ? [`what ${rules === 1 ? "1 rule turns" : `${rules} rules turn`} off`] : []),
  ]);
}

const restricts = (m: ModeConfig) => !!m.disallowedTools?.length || !!m.allowedTools;

/**
 * What it can use at all. Said even when that is everything: with only the
 * level on the row, a list of modes that block nothing read as "modes have no
 * control over what can run".
 */
export function canUse(m: ModeConfig): string {
  if (m.allowedTools) {
    const left = m.allowedTools.filter((e) => {
      const server = wholeServerEntry(e);
      return !onlyListEntryFault(e) && (server ? isServerAllowed(server, m) : isToolAllowed(e, m));
    });
    return left.length ? `Can use only ${named(left)}` : "Can't use any tool";
  }
  return restricts(m) ? `Can use everything except ${named(m.disallowedTools ?? [])}` : "Can use every tool";
}

/** The row's second line: what it can use, when it asks, and its own never-ask list if it has one. */
export function modeSummary(m: ModeConfig): string {
  const more = m.autoAllowTools?.length;
  return [canUse(m), permissionLevelLabel(m.permissionMode), more ? `${more} more never ask` : ""].filter(Boolean).join(" · ");
}

/** Which of the person's own modes differ only in when they ask, and that this is theirs to change. */
export function unrestrictedNote(all: ModeCatalogEntry[]): string | null {
  const names = all.filter((e) => isEditableHome(e.home) && !e.shadowed && !restricts(e.mode)).map(modeTitle);
  if (names.length === 0) return null;
  const who = names.length > 4 ? `${names.length} of your modes` : new Intl.ListFormat("en").format(names);
  return names.length === 1
    ? `${who} can use every tool, so it only decides when to ask. Open it to turn some off.`
    : `${who} can use every tool, so they only differ in when they ask. Open one to turn some off.`;
}

const WHOSE = { machine: "this machine's mode", plugin: "a plugin's mode", builtin: "the built-in mode" };

/**
 * Deleting a mode does not stop the chats on it: they go to the next definition
 * of the same id, which may allow far more, or to asking when there is none.
 */
export function afterDelete(all: ModeCatalogEntry[], gone: ModeCatalogEntry): string {
  if (gone.shadowed) return "No chat uses this copy, so nothing changes for any of them.";
  const next = modeInEffect(all.filter((e) => modeKey(e) !== modeKey(gone)), gone.mode.id, gone.mode.projectId);
  if (!next) return `Chats on it can use every tool, and go to “${permissionLevelLabel("default")}”.`;
  const whose = next.projectName ? `${next.projectName}'s mode` : next.home === "project" ? "another project's mode" : WHOSE[next.home];
  return `Chats on it go to ${whose} of the same name: ${modeSummary(next.mode)}.`;
}

export function readOnlyReason(e: ModeCatalogEntry): string | null {
  if (isEditableHome(e.home)) return null;
  if (e.home === "plugin") return `This mode comes from the ${e.mode.pluginId ?? "installed"} plugin, which would overwrite a change. Make a copy to change it.`;
  return e.mode.id === GLOBAL_MODE_ID
    ? "The global chat's own mode is built in and locked, so no project can loosen it. You can make a copy, and choose what the global chat uses in Settings → Chat."
    : "This mode is built into Dispatch. Make a copy to change it.";
}

/** Whether the never-ask lists are consulted at this level at all. */
export const NEVER_ASK_MOOT: Partial<Record<PermissionMode, string>> = {
  bypassPermissions: "Nothing asks at this level, so this list has no effect.",
  dontAsk: "This level refuses instead of asking, so this list has no effect on Claude.",
  auto: "A second AI decides at this level, so this list rarely has an effect.",
};

const FIELDS = ["name", "description", "permissionMode", "allowedTools", "disallowedTools", "autoAllowTools", "instructions"] as const;
/** On the restriction, `[]` is "no tools" and must reach the server as `[]`. On the others it says nothing. */
const blank = (key: (typeof FIELDS)[number], v: unknown) =>
  v === undefined || v === "" || (key !== "allowedTools" && Array.isArray(v) && v.length === 0);

/**
 * Only what changed, with `null` for what was cleared. The save sends this and
 * never the whole form, so a list the editor doesn't show can't be emptied by it.
 */
export function modePatch(before: ModeConfig, after: ModeConfig): ModePatch {
  const patch: Record<string, unknown> = {};
  for (const key of FIELDS) {
    const [a, b] = [before[key], after[key]];
    if ((blank(key, a) && blank(key, b)) || JSON.stringify(a) === JSON.stringify(b)) continue;
    patch[key] = blank(key, b) ? null : b;
  }
  return patch as ModePatch;
}

/** The patch as sent: with what it replaces, so the server can refuse to undo someone else's change. */
export const modeEdit = (before: ModeConfig, patch: ModePatch): ModeEdit => ({
  ...patch,
  was: Object.fromEntries((Object.keys(patch) as (keyof ModePatch)[]).map((k) => [k, before[k] ?? null])),
});

/** Tools that can change files whatever else is blocked, as named in a sentence. */
const SHELL_NAMES: Record<string, string> = {
  Bash: "Bash", PowerShell: "PowerShell", Monitor: "Monitor", "mcp__dispatch-workspace__terminal": "Dispatch's terminal",
};
export const shellNames = (shells: string[]) => new Intl.ListFormat("en").format(shells.map((s) => SHELL_NAMES[s] ?? s));

/** Turning the edit tools off and leaving a shell on is no protection, and looks like some. */
export function shellGap(m: Access): string[] {
  if (isToolAllowed("Edit", m) && isToolAllowed("Write", m)) return [];
  return Object.keys(SHELL_NAMES).filter((s) => isToolAllowed(s, m));
}
export const closeShellGap = (m: Access): Access => shellGap(m).reduce((a, s) => setTool(a, s, false), m);

export interface CheckResult {
  tone: "danger" | "success" | "warn" | "muted";
  headline: string;
  why: string;
  /** Where to change it. */
  fix: "mode" | "app" | null;
}

/** A {@link ToolAnswer} in words. `via` names the list entry when it isn't the tool itself. */
export function describeAnswer(a: ToolAnswer, mode: string, via?: string): CheckResult {
  const through = via ? `, through “${via}”` : "";
  switch (a.outcome) {
    case "blocked":
      return {
        tone: "danger", headline: "Blocked", fix: "mode",
        why: a.by === "blocked" ? `It's turned off in ${mode}, and no never-ask list changes that.` : `Only what you turned on can run in ${mode}, and this is off.`,
      };
    case "own-card":
      return { tone: "muted", headline: "Shows you its own card", why: "Asking you is all this tool does, so it always asks.", fix: null };
    case "decision":
      return { tone: "warn", headline: "Always asks you", why: "This is a question or a plan for you to decide. No list can answer it for you.", fix: null };
    case "listed":
      if (a.by === "app") return { tone: "success", headline: "Runs without asking", why: `It's on the never-ask list for every chat${through}.`, fix: "app" };
      if (a.by === "mode") return { tone: "success", headline: "Runs without asking", why: `It's on ${mode}'s own never-ask list${through}.`, fix: "mode" };
      return { tone: "success", headline: "Runs without asking", why: `You turned it on in ${mode}, which Claude also takes as permission to run it.`, fix: "mode" };
    case "level": {
      const set = `${mode} can use this tool. It's set to “${permissionLevelLabel(a.level)}”`;
      switch (a.answer) {
        case "runs":
          return { tone: "success", headline: "Runs without asking", why: `${set}, which doesn't ask about this.`, fix: "mode" };
        case "asks":
          return { tone: "warn", headline: "Asks you", why: `${set}, and the tool isn't on a never-ask list.`, fix: "mode" };
        case "asks-outside":
          return { tone: "warn", headline: "Runs inside the project, asks outside it", why: `${set}, and the tool isn't on a never-ask list.`, fix: "mode" };
        case "refuses":
          return { tone: "danger", headline: "Refused, without asking you", why: `${set}. That applies even to tools on a never-ask list.`, fix: "mode" };
        case "refuses-outside":
          return { tone: "warn", headline: "Runs inside the project, refused outside it", why: `${set}. That applies even to tools on a never-ask list.`, fix: "mode" };
        case "judged":
          return { tone: "muted", headline: "A second AI decides", why: `${set}. You are rarely asked, and the never-ask lists don't settle it.`, fix: "mode" };
        case "told-not-to":
          return { tone: "warn", headline: "Told not to, but not stopped", why: `${set}. The agent is told only to look and plan. If it tries this anyway, it may run without asking. Only turning the tool off stops it.`, fix: "mode" };
      }
    }
  }
}
