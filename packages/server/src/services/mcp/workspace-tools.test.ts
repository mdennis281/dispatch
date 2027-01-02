import { describe, expect, it } from "vitest";
import type { WorktreeInfo } from "@dispatch/shared";
import type { SessionServices } from "../broker/options.js";
import type { ManagerContextInput } from "../broker/manager-context.js";
import { worktreesFor } from "../broker/workspace-bindings.js";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { createWorkspaceTools } from "./workspace-tools.js";

const TREE = "C:\\trees\\fix-a";

/** What `worktree create` tells an agent whose chat is on `current` and has `worktrees` by then. */
async function advice(current: string | Error, worktrees: string[], locations?: string[]): Promise<string> {
  const services = {
    worktrees: { create: async () => ({ path: TREE, branch: "fix/a", base: "origin/main" }) as WorktreeInfo },
    store: { getChat: async () => ({ worktrees }) },
    terminalBackends: {
      chatLocation: async () => {
        if (current instanceof Error) throw current;
        return { current, inherited: "local", pinned: true, options: [{ id: "rh/mac", label: "garage-mac" }] };
      },
    },
  } as unknown as SessionServices;
  const bound = worktreesFor({ session: { chatId: "c1", projectId: "p1" }, project: { id: "p1" }, services } as ManagerContextInput);
  const tools = createWorkspaceTools({
    chatId: "c1",
    worktrees: bound,
    terminals: { locations: locations?.map((id) => ({ id, label: id, isDefault: false })) },
  } as unknown as ManagerMcpContext);
  const tool = Object.values(tools).flat().find((t) => t.name === "worktree")!;
  const res = await (tool.handler as (a: object, e: object) => Promise<{ isError?: boolean; content: { text: string }[] }>)(
    { action: "create", branch: "fix/a" },
    {},
  );
  expect(res.isError).toBeFalsy();
  return res.content[0]!.text;
}

describe("how to run something in a new worktree", () => {
  it("is a cd to its path where the terminals run on this machine", async () => {
    const text = await advice("local", [TREE]);
    expect(text).toContain(`command: "cd '${TREE}'" })`);
    expect(text).not.toContain("&&"); // Windows PowerShell 5.1 cannot parse it
  });

  it("is a new terminal, and no cd, where they run on another", async () => {
    // `cd '<Windows path>' && build` on a Mac ran nothing at all.
    const text = await advice("rh/mac", ["c:/trees/fix-a"]);
    expect(text).not.toContain("cd '");
    expect(text).toContain("garage-mac");
    expect(text).toContain("starts in the copy of this worktree");
  });

  it("says so when a new terminal there would start in another worktree", async () => {
    const other = await advice("rh/mac", ["C:\\trees\\older", TREE], ["local", "rh/mac"]);
    expect(other).toContain("the copy of C:\\trees\\older, NOT in this worktree");
    // A local terminal starts where the session did, which is not this worktree either.
    expect(other).toContain(`location: "local", command: "cd '${TREE}'" })`);
    expect(await advice("rh/mac", ["C:\\trees\\older", TREE])).not.toContain("location:");
  });

  it("does not fail the create when the location cannot be read", async () => {
    expect(await advice(new Error("disk"), [TREE])).toContain("Created worktree for fix/a");
  });
});
