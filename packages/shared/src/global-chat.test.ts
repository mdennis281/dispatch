/**
 * The global chat's two load-bearing claims, as tests.
 *
 * 1. The pseudo-project is filtered out of anywhere a real repo is expected —
 *    the predictable failure of the reserved-id approach is a leak into one
 *    picker, so the filter is pinned here rather than only at its call sites.
 * 2. The posture actually denies what it says it denies. A denylist that has
 *    quietly lost its shell entry still reads fine; this is what notices.
 */
import { describe, it, expect } from "vitest";
import {
  GLOBAL_MODE,
  enforceGlobalPosture,
  isProtectedMode,
  isServerAllowed,
  isToolAllowed,
  GLOBAL_MODE_DISALLOWED_TOOLS,
  GLOBAL_MODE_ID,
  GLOBAL_PROJECT_ID,
  buildGlobalProjectIndex,
  deniedToolRefusal,
  globalProject,
  isGlobalProject,
  isToolDenied,
  realProjects,
} from "./global-chat.js";
import { resolveChatPosture } from "./chat-posture.js";

describe("the reserved pseudo-project", () => {
  it("is recognised only by its own id", () => {
    expect(isGlobalProject(GLOBAL_PROJECT_ID)).toBe(true);
    expect(isGlobalProject("global")).toBe(false);
    expect(isGlobalProject("__global")).toBe(false);
    expect(isGlobalProject(null)).toBe(false);
    expect(isGlobalProject(undefined)).toBe(false);
  });

  it("survives the store's entity-id allowlist, because it becomes a path", () => {
    // Mirrors `ENTITY_ID` in server/src/store/index.ts. An id this rejects
    // would blow up the moment a chat or a memory dir was written under it.
    expect(/^[A-Za-z0-9_-]{1,64}$/.test(GLOBAL_PROJECT_ID)).toBe(true);
  });

  it("drops only itself from a project list, order preserved", () => {
    const list = [{ id: "alpha" }, { id: GLOBAL_PROJECT_ID }, { id: "beta" }];
    expect(realProjects(list).map((p) => p.id)).toEqual(["alpha", "beta"]);
  });

  it("synthesizes a record with no workflow — there is nothing here to ship", () => {
    const p = globalProject("C:/data/global");
    expect(p.id).toBe(GLOBAL_PROJECT_ID);
    expect(p.repoPath).toBe("C:/data/global");
    expect(p.workflow?.profile).toBe("none");
    expect(p.subApps).toEqual([]);
  });
});

describe("the always-on index", () => {
  it("lists one line per real project and never the pseudo-project", () => {
    const out = buildGlobalProjectIndex([
      { id: "dispatch", name: "Dispatch", repoPath: "C:/p/dispatch" },
      { id: GLOBAL_PROJECT_ID, name: "Global", repoPath: "C:/data/global" },
    ]);
    expect(out).toContain("- Dispatch `dispatch` — C:/p/dispatch");
    expect(out).not.toContain(GLOBAL_PROJECT_ID);
  });

  it("stays small as projects are added — the whole reason it is an index", () => {
    // ~4 chars/token. Twenty projects must still cost well under a thousand
    // tokens of STANDING context, because this block is on every turn forever.
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `project-${i}`,
      name: `Project ${i}`,
      repoPath: `C:/Users/someone/projects/project-${i}`,
    }));
    expect(buildGlobalProjectIndex(many).length / 4).toBeLessThan(500);
  });

  it("says so rather than rendering an empty list", () => {
    expect(buildGlobalProjectIndex([])).toContain("No projects yet");
  });
});

describe("the global posture", () => {
  it("denies every route to landing a change", () => {
    for (const tool of [
      // A shell is the complete bypass; if any of these come off the list the
      // rest of the posture is decoration.
      "Bash",
      "PowerShell",
      "mcp__dispatch-workspace__terminal",
      // `prewarm_mcp` is a shell wearing another name: it runs the project's
      // configured command with `shell: true`. Review caught it; this is what
      // notices if it ever comes off the list.
      "mcp__dispatch-mcp__prewarm_mcp",
      // …and the direct routes.
      "Edit",
      "Write",
      "mcp__dispatch-workspace__worktree",
      "mcp__dispatch-github__approve_pr",
      "mcp__dispatch-github__create_pr",
      "mcp__dispatch-config__config_write",
      // Install-wide secrets: destroying or minting one reaches every project.
      "mcp__dispatch-secrets__secret_delete",
      "mcp__dispatch-secrets__secret_request",
    ]) {
      expect(isToolDenied(tool, GLOBAL_MODE.disallowedTools)).toBe(true);
    }
  });

  it("leaves the observe-and-spawn surface alone", () => {
    for (const tool of [
      "Read",
      "Grep",
      "Glob",
      "mcp__dispatch-chat__spawn_chat",
      "mcp__dispatch-chat__chat_find",
      "mcp__dispatch-project__project_list",
      "mcp__dispatch-project__project_info",
      "mcp__dispatch-github__watch_pr",
      "mcp__dispatch-memory__recall",
      "mcp__dispatch-memory__remember",
      // Reading which secrets exist is observation, and the point of the chat.
      "mcp__dispatch-secrets__secret_list",
    ]) {
      expect(isToolDenied(tool, GLOBAL_MODE.disallowedTools)).toBe(false);
    }
  });

  it("matches exactly — no accidental prefix matching in either direction", () => {
    expect(isToolDenied("BashOutput", GLOBAL_MODE_DISALLOWED_TOOLS)).toBe(false);
    expect(isToolDenied("Bas", GLOBAL_MODE_DISALLOWED_TOOLS)).toBe(false);
    expect(isToolDenied("Bash", undefined)).toBe(false);
  });

  it("is a mode, with the overlay that explains itself", () => {
    expect(GLOBAL_MODE.id).toBe(GLOBAL_MODE_ID);
    expect(GLOBAL_MODE.scope).toBe("global");
    expect(GLOBAL_MODE.instructions).toContain("spawn_chat");
  });
});

describe("the global chat's posture chain", () => {
  it("defaults to the global mode, and drops a parent's mode", () => {
    // A chat in some repo running `yolo` that spawns into the global project
    // must not hand that posture down by accident.
    const layers = enforceGlobalPosture(GLOBAL_PROJECT_ID, {
      parent: { harness: "claude", modeId: "yolo" },
      project: { mode: "plan" },
    });
    expect(layers.parent?.modeId).toBeUndefined();
    expect(layers.project?.mode).toBe(GLOBAL_MODE_ID);
    expect(resolveChatPosture(layers).modeId.effective).toBe(GLOBAL_MODE_ID);
  });

  it("takes its project default from the app's globalChatModeId", () => {
    const layers = enforceGlobalPosture(GLOBAL_PROJECT_ID, {
      settings: { globalChatModeId: "auto", defaultModeId: "plan" },
    });
    const mode = resolveChatPosture(layers).modeId;
    expect(mode.effective).toBe("auto");
    expect(mode.source).toBe("project");
  });

  it("honours a mode the human pinned on the chat", () => {
    const layers = enforceGlobalPosture(GLOBAL_PROJECT_ID, { chat: { modeId: "yolo" } });
    const mode = resolveChatPosture(layers).modeId;
    expect(mode.effective).toBe("yolo");
    expect(mode.inherited).toBe(GLOBAL_MODE_ID);
  });

  it("ignores globalChatModeId for a real project", () => {
    const layers = enforceGlobalPosture("dispatch", {
      settings: { globalChatModeId: "yolo" },
    });
    expect(resolveChatPosture(layers).modeId.effective).toBe("auto");
  });

  it("leaves a real project's chain exactly as it was", () => {
    const layers = enforceGlobalPosture("dispatch", {
      chat: { modeId: "yolo" },
      project: { mode: "plan" },
    });
    expect(layers.chat?.modeId).toBe("yolo");
    expect(layers.project?.mode).toBe("plan");
  });

  it("marks the global mode as one no project or store copy may shadow", () => {
    // A writable `global` mode would let any repo ship `modes/global.yaml`
    // with no denylist and unrestrict every global chat on the install.
    expect(isProtectedMode(GLOBAL_MODE_ID)).toBe(true);
    expect(isProtectedMode("plan")).toBe(false);
  });
});

describe("a mode's tool policy", () => {
  it("treats an absent allowlist and an empty one as different things", () => {
    expect(isToolAllowed("Read", {})).toBe(true);
    // Defined but empty permits NOTHING — the strictest policy expressible,
    // and the one a `.length` check silently turns into the loosest.
    expect(isToolAllowed("Read", { allowedTools: [] })).toBe(false);
    expect(isToolAllowed("Read", { allowedTools: ["Read"] })).toBe(true);
    expect(isToolAllowed("Write", { allowedTools: ["Read"] })).toBe(false);
  });

  it("takes a whole MCP server, including tools it adds later, and nothing beside it", () => {
    for (const entry of ["mcp__pve", "mcp__pve__*"]) {
      expect(isToolAllowed("mcp__pve__anything_new", { disallowedTools: [entry] })).toBe(false);
      expect(isToolAllowed("mcp__pve__anything_new", { allowedTools: [entry] })).toBe(true);
      expect(isToolAllowed("mcp__pve2__guests", { disallowedTools: [entry] })).toBe(true);
      expect(isToolAllowed("mcp__pve2__guests", { allowedTools: [entry] })).toBe(false);
    }
    // One tool of an allowed server can still be refused.
    expect(isToolAllowed("mcp__pve__delete", { allowedTools: ["mcp__pve"], disallowedTools: ["mcp__pve__delete"] })).toBe(false);
  });

  // Claude is given the same list and honours these, so Dispatch has to agree.
  it("takes any pattern as a block, and none as permission", () => {
    const blocks = (entry: string) => ["Bash", "mcp__pve__delete", "mcp__pve__guests", "mcp__other__delete"].filter((t) => !isToolAllowed(t, { disallowedTools: [entry] }));
    expect(blocks("*")).toHaveLength(4);
    expect(blocks("mcp__*")).toEqual(["mcp__pve__delete", "mcp__pve__guests", "mcp__other__delete"]);
    expect(blocks("mcp__pve__del*")).toEqual(["mcp__pve__delete"]);
    expect(blocks("mcp__*__delete")).toEqual(["mcp__pve__delete", "mcp__other__delete"]);
    expect(blocks("Ba*")).toEqual(["Bash"]);
    // Nothing in an entry but the star is special.
    expect(blocks("B.sh")).toEqual([]);
    expect(blocks("mcp__pve__(delete|guests)*")).toEqual([]);
    // Some uses only. Dispatch can't tell which, so it must not claim the whole tool.
    expect(blocks("Bash(rm:*)")).toEqual([]);
    for (const entry of ["*", "mcp__*", "Ba*", "Bash(ls)"]) expect(isToolAllowed("Bash", { allowedTools: [entry] })).toBe(false);
  });

  it("knows which MCP servers a chat has any use for", () => {
    expect(isServerAllowed("pve", {})).toBe(true);
    expect(isServerAllowed("my.pve", { disallowedTools: ["mcp__my.pve"] })).toBe(false);
    expect(isServerAllowed("my.pve", { allowedTools: ["mcp__my.pve__guests"] })).toBe(true);
    expect(isServerAllowed("my.pve", { allowedTools: ["mcp__my.pve"] })).toBe(true);
    expect(isServerAllowed("pve", { disallowedTools: ["mcp__pve"] })).toBe(false);
    expect(isServerAllowed("pve", { disallowedTools: ["mcp__pve__delete"] })).toBe(true);
    expect(isServerAllowed("pve", { disallowedTools: ["mcp__*"] })).toBe(false);
    expect(isServerAllowed("pve", { disallowedTools: ["mcp__pve__del*", "mcp__*__delete"] })).toBe(true);
    expect(isServerAllowed("pve", { allowedTools: ["Read"] })).toBe(false);
    expect(isServerAllowed("pve", { allowedTools: ["mcp__pve__guests"] })).toBe(true);
    expect(isServerAllowed("pve", { allowedTools: ["mcp__pve"], disallowedTools: ["mcp__pve__*"] })).toBe(false);
  });

  it("lets the denylist win over the allowlist", () => {
    expect(isToolAllowed("Bash", { allowedTools: ["Bash"], disallowedTools: ["Bash"] })).toBe(false);
  });
});

describe("the refusal text", () => {
  it("claims nothing about repositories for an ordinary mode", () => {
    // The broker applies denylists to EVERY mode now. A custom mode that
    // denies one unrelated tool must not tell the agent it cannot edit code.
    const text = deniedToolRefusal("WebFetch", "Audit");
    expect(text).toContain("Audit mode");
    expect(text).not.toContain("spawn_chat");
    expect(text).not.toContain("belongs to no project");
  });

  it("adds the redirect only for the global posture", () => {
    const text = deniedToolRefusal("Edit", "Global", GLOBAL_MODE_ID);
    expect(text).toContain("spawn_chat");
  });
});
