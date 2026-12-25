import { describe, expect, it } from "vitest";
import { onlyListEntryFault } from "./mode-catalog.js";
import { explainElsewhere, explainToolCall } from "./permission-check.js";
import { PERMISSION_LEVEL_ORDER, PERMISSION_LEVELS } from "./permission-levels.js";
import { PermissionModeSchema } from "./common.js";
import { describeToolEntry } from "./tool-labels.js";

const FIND = "mcp__dispatch-chat__chat_find";

describe("explainToolCall", () => {
  it("names the rule responsible, in the order the call meets them", () => {
    const ask = { permissionMode: "default" } as const;
    expect(explainToolCall("Bash", { ...ask, disallowedTools: ["Bash"], autoAllowTools: ["Bash"] }, ["Bash"])).toEqual({ outcome: "blocked", by: "blocked" });
    expect(explainToolCall("Bash", { ...ask, allowedTools: ["Read"] }, ["Bash"])).toEqual({ outcome: "blocked", by: "not-on-only-list" });
    expect(explainToolCall(FIND, ask, undefined)).toEqual({ outcome: "listed", by: "app", entry: FIND });
    expect(explainToolCall(FIND, { ...ask, autoAllowTools: ["mcp__dispatch-chat"] }, [])).toEqual({ outcome: "listed", by: "mode", entry: "mcp__dispatch-chat" });
    expect(explainToolCall("Bash", ask, [])).toEqual({ outcome: "level", level: "default", answer: "asks" });
    expect(explainToolCall("mcp__dispatch-confirm__ask_user", ask, ["*"])).toEqual({ outcome: "own-card" });
    expect(explainToolCall("ExitPlanMode", ask, ["*"])).toEqual({ outcome: "decision" });
  });

  // Each measured against a real Claude session on 2026-12-24.
  it("doesn't credit a never-ask list at the levels that never consult one", () => {
    expect(explainToolCall(FIND, { permissionMode: "dontAsk" }, [FIND])).toMatchObject({ outcome: "level", answer: "refuses" });
    expect(explainToolCall(FIND, { permissionMode: "auto" }, [FIND])).toMatchObject({ outcome: "level", answer: "judged" });
    expect(explainToolCall(FIND, { permissionMode: "bypassPermissions" }, [FIND])).toMatchObject({ outcome: "level", answer: "runs" });
  });

  it("says that an 'only these tools' list also stops the asking, even where asking means refusing", () => {
    for (const permissionMode of ["default", "acceptEdits", "dontAsk"] as const) {
      expect(explainToolCall("Bash", { permissionMode, allowedTools: ["Bash"] }, [])).toEqual({ outcome: "listed", by: "only-list" });
    }
  });

  it("knows which allowed tools the second AI is still asked about", () => {
    const allowedTools = ["Bash", "PowerShell", "Agent", "WebFetch", "mcp__proxmox"];
    const at = (tool: string) => explainToolCall(tool, { permissionMode: "auto", allowedTools }, []);
    for (const tool of ["Bash", "PowerShell", "Agent"]) expect(at(tool)).toMatchObject({ outcome: "level", answer: "judged" });
    for (const tool of ["WebFetch", "mcp__proxmox__delete"]) expect(at(tool)).toEqual({ outcome: "listed", by: "only-list" });
    // Allowed by the level alone, it is judged.
    expect(explainToolCall("mcp__proxmox__delete", { permissionMode: "auto" }, [])).toMatchObject({ outcome: "level", answer: "judged" });
  });

  it("doesn't call plan mode a lock", () => {
    expect(explainToolCall("Bash", { permissionMode: "plan", autoAllowTools: ["Bash"] }, ["Bash"])).toMatchObject({ outcome: "level", answer: "told-not-to" });
  });
});

it("describes every level once, and calls none of them Auto", () => {
  expect([...PERMISSION_LEVEL_ORDER].sort()).toEqual([...PermissionModeSchema.options].sort());
  const labels = Object.values(PERMISSION_LEVELS).map((l) => l.label);
  expect(new Set(labels).size).toBe(labels.length);
  expect(labels.join(" ")).not.toMatch(/auto/i);
});

it("reads a list entry back as words", () => {
  const label = (e: string) => describeToolEntry(e).label;
  expect(describeToolEntry(FIND)).toEqual({ label: "Find chats", group: "Chats" });
  expect(label("mcp__proxmox__pve_guests")).toBe("Pve guests");
  expect(label("mcp__proxmox")).toBe("Every tool under proxmox");
  expect(label("mcp__proxmox__*")).toBe("Every tool under proxmox");
  // Not one server: it covers `github-enterprise` too.
  expect(label("mcp__git*")).toBe("Everything starting with mcp__git");
  expect(label("Custom")).toBe("Custom");
});

it("knows which entries would allow nothing on an only-these list", () => {
  const faulty = (e: string) => onlyListEntryFault(e) !== null;
  expect(["Bash", "mcp__a__b", "mcp__a__*", "mcp__a"].filter(faulty)).toEqual([]);
  expect(["Ba*", "mcp__a__b*", "*", "mcp__*", "Bash(git:*)", "Bash(ls)"].filter((e) => !faulty(e))).toEqual([]);
});

describe("explainElsewhere", () => {
  const PVE = "mcp__proxmox__pve_delete";
  const codex = (tool: string, lists: { allowedTools?: string[]; disallowedTools?: string[] }) =>
    explainElsewhere(tool, { permissionMode: "default", ...lists }).codex;

  it("warns that a block can come too late on Codex, except for what it is never given", () => {
    for (const lists of [{ disallowedTools: [PVE, "Bash"] }, { allowedTools: ["Read", "mcp__proxmox__pve_list"] }]) {
      expect(codex(PVE, lists)).toMatch(/can start before/);
      expect(codex("Bash", lists)).toMatch(/can start before/);
    }
    // Not connected, and not served.
    for (const lists of [{ disallowedTools: ["mcp__proxmox"] }, { disallowedTools: ["mcp__*"] }, { allowedTools: ["Read"] }]) expect(codex(PVE, lists)).toBeUndefined();
    for (const own of [FIND, "mcp__dispatch-plugin-remote-host__fetch"]) expect(codex(own, { disallowedTools: [own] })).toBeUndefined();
  });

  it("doesn't promise that Codex's sandbox holds an MCP tool", () => {
    for (const permissionMode of PERMISSION_LEVEL_ORDER) {
      expect(explainElsewhere(PVE, { permissionMode }).codex).toMatch(/doesn't cover MCP tools/);
      expect(explainElsewhere("Bash", { permissionMode })).toEqual(PERMISSION_LEVELS[permissionMode].elsewhere);
    }
  });
});
