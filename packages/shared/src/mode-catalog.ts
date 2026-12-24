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

/** `machine` is Dispatch's own store: every project on this install. */
export type ModeHome = "project" | "machine" | "plugin" | "builtin";

export interface ModeCatalogEntry {
  mode: ModeConfig;
  home: ModeHome;
  /** For `project`: whose, and the file that defines it. */
  projectName?: string;
  file?: string;
  /** For `project`: the file is inside the repo, so teammates get it once it's committed. */
  inRepo?: boolean;
  /** Another definition of this id wins, so no chat gets this one. */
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
 * Why an entry can't go on a blocked or "only these" list, or null when it can.
 *
 * Those two are matched by exact name (see `isToolDenied`), unlike the never-ask
 * lists. A `mcp__github__*` typed there would sit in the list looking like a
 * block and stop nothing.
 */
export function exactToolNameFault(entry: string): string | null {
  const name = entry.trim();
  const wholeServer = name.startsWith("mcp__") && !name.slice("mcp__".length).includes("__");
  return name.endsWith("*") || wholeServer
    ? `"${name}" would match nothing here. Blocking works on exact tool names, one at a time.`
    : null;
}
