/**
 * The Permissions page's "Check a tool" against the code that really decides:
 * the mode guard and `PostureLookup.autoAllows`, over every combination. If
 * the broker's rules move, the explanation fails here and not in front of
 * someone deciding what an agent may do.
 */
import { expect, it } from "vitest";
import {
  BUILTIN_TOOLS, explainToolCall, MANAGER_TOOL_NAMES, managerToolQualifiedName, NEVER_AUTO_ALLOW,
  PermissionModeSchema, SELF_GATED_TOOLS, type ModeConfig,
} from "@dispatch/shared";
import type { AppSettings } from "../../store/index.js";
import { createModePolicyGuard } from "../shell-guard.js";
import type { LiveSession } from "./live-session.js";
import { PostureLookup } from "./posture.js";

const TOOLS = [
  ...BUILTIN_TOOLS.map((t) => t.name), ...NEVER_AUTO_ALLOW, ...MANAGER_TOOL_NAMES.map(managerToolQualifiedName),
  "mcp__proxmox__pve_guests", "mcp__proxmox2__x", "SomethingNew",
];
const LISTS: (string[] | undefined)[] = [
  undefined, [], ["Read", "Bash", "mcp__proxmox__pve_guests", "mcp__dispatch-confirm__ask_user"],
  ["*"], ["mcp__proxmox", "Edit", "mcp__dispatch-chat__*", "ExitPlanMode"],
];

it("says what the broker does, for every level, list and tool", async () => {
  let checked = 0;
  for (const permissionMode of PermissionModeSchema.options)
    for (const allowedTools of LISTS) for (const disallowedTools of LISTS)
      for (const autoAllowTools of LISTS) for (const app of LISTS) {
        const mode: ModeConfig = { id: "m", name: "M", scope: "global", permissionMode, allowedTools, disallowedTools, autoAllowTools };
        const posture = new PostureLookup({
          store: { settingsOrNull: async () => ({ autoAllowTools: app }) as AppSettings } as never,
          projectConfig: undefined, plugins: () => undefined,
        });
        const session = { modeId: "m" } as LiveSession;
        posture.stampModeGate(session, mode);
        const guard = createModePolicyGuard({
          policy: () => ({ allowedTools: session.allowedTools, disallowedTools: session.deniedTools }),
          mode: () => ({ name: "M", id: "m" }),
        });
        for (const tool of TOOLS) {
          const answer = explainToolCall(tool, mode, app);
          const refused = (await guard(tool, {}, {} as never)) !== null;
          const quiet = await posture.autoAllows(session, tool);
          const at = JSON.stringify({ tool, permissionMode, allowedTools, disallowedTools, autoAllowTools, app, answer });
          checked++;
          if (refused !== (answer.outcome === "blocked")) expect.fail(`guard refused=${refused}: ${at}`);
          if (refused) continue;
          if (answer.outcome === "listed" && answer.by !== "only-list" && !quiet) expect.fail(`the broker would ask: ${at}`);
          // At the levels where the broker is asked, its silence must be explained by a list.
          if (["default", "acceptEdits", "plan"].includes(permissionMode)) {
            const expected = SELF_GATED_TOOLS.has(tool) ? "own-card" : NEVER_AUTO_ALLOW.includes(tool) ? "decision" : quiet ? "listed" : null;
            if (expected ? answer.outcome !== expected : answer.outcome === "own-card" || answer.outcome === "decision") expect.fail(`expected ${expected}: ${at}`);
          }
        }
      }
  expect(checked).toBe(6 * 5 ** 4 * TOOLS.length);
}, 60_000);
