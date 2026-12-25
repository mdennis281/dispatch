/**
 * The permission level behind each built-in mode id: what the broker falls back
 * to when nothing defines a mode by that id.
 *
 * In shared because three places have to agree on it: the broker, the mode
 * picker (which kept its own copy of the ids), and the Permissions page, which
 * has to say what a chat on `bypass` or on a deleted `auto` really runs under.
 *
 * TRAP: `auto` and `edit` here are not what a fresh install's modes of the same
 * id are. The seed (server `seed.ts`) stores `auto` as `acceptEdits` and `edit`
 * as `default`, and a stored mode wins. Deleting one uncovers the row below.
 */
import type { PermissionMode } from "./common.js";
import { GLOBAL_MODE, GLOBAL_MODE_ID } from "./global-chat.js";

export const BUILTIN_MODE_PERMISSION: Record<string, PermissionMode> = {
  default: "default",
  ask: "default",
  plan: "plan",
  edit: "acceptEdits",
  acceptEdits: "acceptEdits",
  auto: "auto",
  yolo: "bypassPermissions",
  bypass: "bypassPermissions",
  bypassPermissions: "bypassPermissions",
  dontAsk: "dontAsk",
  // The global chat's posture. Listed here as well as in `BUILTIN_MODE_CONFIGS`
  // so it shows up wherever built-in mode IDS are enumerated (`mode_list`, the
  // mode picker) rather than only where full records are resolved.
  [GLOBAL_MODE_ID]: GLOBAL_MODE.permissionMode,
};
