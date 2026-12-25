/**
 * The Permissions page's "Check a tool" against the code that really decides:
 * the mode guard and `PostureLookup.autoAllows`, over every combination. If
 * the broker's rules move, the explanation fails here and not in front of
 * someone deciding what an agent may do.
 */
import { expect, it } from "vitest";
import {
  BUILTIN_MODE_CONFIGS, BUILTIN_MODE_PERMISSION, BUILTIN_TOOLS, explainToolCall, MANAGER_TOOL_NAMES, managerToolQualifiedName, modeInEffect, modesForProject, NEVER_AUTO_ALLOW,
  PermissionModeSchema, SELF_GATED_TOOLS, type ModeCatalogEntry, type ModeConfig,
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
  ["*"], ["mcp__proxmox", "Edit", "mcp__dispatch-chat__*", "ExitPlanMode"], ["mcp__*__pve_*", "Ba*", "Read(secrets/**)"],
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
  expect(checked).toBe(6 * LISTS.length ** 4 * TOOLS.length);
}, 60_000);

it("picks the mode the broker picks, wherever an id is defined", async () => {
  const at = (home: ModeCatalogEntry["home"], id: string, projectId?: string): ModeCatalogEntry =>
    ({ home, mode: { id, name: `${home} ${projectId ?? ""}`, permissionMode: "plan", scope: "global", projectId } });
  // The stored one is for every project, or was kept for one by the old modes dialog.
  for (const id of ["auto", "global", "review"]) for (const storedFor of [undefined, "a", "c"]) {
    const homes = [at("project", id, "a"), at("project", id, "b"), at("machine", id, storedFor), at("plugin", id)];
    // Every subset of the four, seen from each project and from neither.
    for (let bits = 0; bits < 16; bits++) for (const projectId of ["a", "b", "c", undefined]) {
      const found = homes.filter((_, i) => bits & (1 << i));
      const catalog = id in BUILTIN_MODE_PERMISSION ? [...found, { ...at("builtin", id), mode: BUILTIN_MODE_CONFIGS[id] ?? at("builtin", id).mode }] : found;
      const posture = new PostureLookup({
        store: { getMode: async () => found.find((e) => e.home === "machine")?.mode ?? null } as never,
        projectConfig: {
          getMode: (_: string, only?: string) => found.find((e) => e.home === "project" && (only ?? e.mode.projectId) === e.mode.projectId)?.mode ?? null,
        } as never,
        plugins: () => ({ mcpServers: () => [], modes: () => found.filter((e) => e.home === "plugin").map((e) => e.mode) }),
      });
      const broker = await posture.resolveMode(id, projectId);
      const page = modeInEffect(catalog, id, projectId);
      const where = [id, storedFor, bits, projectId];
      // The broker has no record for a plain built-in, only its level.
      expect([...where, broker?.name ?? null]).toEqual([...where, page?.home === "builtin" && id !== "global" ? null : page?.mode.name ?? null]);
      // And the picker, for a chat already on it. `/api/modes` leaves protected ids out.
      if (id === "global") continue;
      const offered = modesForProject(found.map((e) => e.mode), projectId, id).filter((m) => m.id === id);
      expect([...where, offered.map((m) => m.name)]).toEqual([...where, broker ? [broker.name] : []]);
    }
  }
});
