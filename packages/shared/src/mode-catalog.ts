/**
 * Every definition of every mode, for the Permissions page: where each one
 * lives, whether it can be edited, and which copy of an id chats really get.
 *
 * Separate from `GET /api/modes`, which merges the copies into the one list a
 * mode PICKER needs and so cannot say any of that.
 */
import * as z from "zod";
import { PermissionModeSchema } from "./common.js";
import type { ModeConfig } from "./domain.js";
import { BUILTIN_MODE_PERMISSION } from "./builtin-modes.js";
import { isBlockPattern, isProtectedMode, partialRuleTool } from "./global-chat.js";

/** `machine` is Dispatch's own store: every project on this install. */
export type ModeHome = "project" | "machine" | "plugin" | "builtin";

export interface ModeCatalogEntry {
  mode: ModeConfig;
  home: ModeHome;
  /** Whose, when it is one project's (`mode.projectId`). A `machine` one can be: the old modes dialog stored those too. */
  projectName?: string;
  /** For `project`: the file that defines it. */
  file?: string;
  /** For `project`: the file is inside the repo, so teammates get it once it's committed. */
  inRepo?: boolean;
  /** Another definition of this id wins in every project, so no chat gets this one. */
  shadowed?: boolean;
}

/** Only homes with something of the user's behind them can be written. */
export const isEditableHome = (home: ModeHome): boolean => home === "project" || home === "machine";

const list = z.array(z.string().trim().min(1, { error: "must not be blank" })).nullable().optional();

/**
 * An edit to one mode. A field left out is UNCHANGED and `null` clears it: a
 * save that names only what the person touched cannot empty a list they never
 * opened. `[]` is not `null` on `allowedTools`, where it means "no tools".
 */
export const ModePatchSchema = z.object({
  name: z.string().trim().min(1, { error: "required" }).optional(),
  description: z.string().nullable().optional(),
  permissionMode: PermissionModeSchema.optional(),
  allowedTools: list,
  disallowedTools: list,
  autoAllowTools: list,
  instructions: z.string().nullable().optional(),
});
export type ModePatch = z.infer<typeof ModePatchSchema>;

/**
 * A patch, and what those fields held when the person started. A list is sent
 * whole, so one opened before a `git pull` blocked another tool would unblock it
 * on save. Loose on purpose: it is compared with the file, never written.
 */
export const ModeEditSchema = ModePatchSchema.extend({ was: z.record(z.string(), z.unknown()).optional() });
export type ModeEdit = z.infer<typeof ModeEditSchema>;

/**
 * Why an entry can't go on an "only these" list, or null when it can.
 *
 * That list takes an exact name or a whole MCP server (see `wholeServerEntry`),
 * unlike the other lists. A `mcp__github__get_*` there would look like it lets
 * those tools through, and every one of them would be refused.
 */
export function onlyListEntryFault(entry: string): string | null {
  const name = entry.trim();
  return isBlockPattern(name) || partialRuleTool(name) !== null
    ? `"${name}" would allow nothing here. Name one tool, or a whole server like mcp__github.`
    : null;
}

/**
 * Which definition of a mode a chat in this project gets. The broker's order
 * (`PostureLookup.resolveMode`, held to this by a test), over a catalog.
 *
 * Its own project first, then what applies to every project. Another project's
 * comes last of all: a chat already on that id would otherwise find no mode and
 * run with nothing blocked.
 */
export function modeInEffect(all: readonly ModeCatalogEntry[], id: string, projectId?: string): ModeCatalogEntry | undefined {
  const same = all.filter((e) => e.mode.id === id);
  const from = (home: ModeHome, ok = (_: ModeConfig) => true) => same.find((e) => e.home === home && ok(e.mode));
  if (isProtectedMode(id)) return from("builtin");
  return (
    from("project", (m) => m.projectId === projectId) ??
    from("machine", (m) => !m.projectId || m.projectId === projectId) ??
    from("plugin") ?? from("builtin") ?? from("project") ?? from("machine")
  );
}

/**
 * The modes to offer in a chat of this project (none: app-wide ones only). Out
 * of every definition, in lookup order, so ids repeat in and not out.
 *
 * `keep` is an id already in use: another project's mode is listed only then,
 * and never over a built-in, which is what a chat on that id really gets.
 */
export function modesForProject(all: readonly ModeConfig[], projectId: string | null | undefined, keep?: string): ModeConfig[] {
  const out: ModeConfig[] = [];
  const add = (ok: (m: ModeConfig) => boolean) => {
    for (const m of all) if (ok(m) && !out.some((o) => o.id === m.id)) out.push(m);
  };
  if (projectId) add((m) => m.projectId === projectId);
  add((m) => !m.projectId);
  const borrow = keep && !(keep in BUILTIN_MODE_PERMISSION) && !out.some((m) => m.id === keep);
  const kept = borrow ? all.find((m) => m.id === keep) : undefined;
  return kept ? [...out, kept] : out;
}
