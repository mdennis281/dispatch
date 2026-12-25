/** Which mode and agent a chat gets when several places define one, and what a mode switch changes. Driven through the broker. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_MODE_CONFIGS, type AgentConfig, type ModeConfig } from "@dispatch/shared";
import type { SessionBrokerOptions } from "./options.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
afterEach(() => t.dispose());

const mode = (id: string, permissionMode: ModeConfig["permissionMode"], over: Partial<ModeConfig> = {}): ModeConfig =>
  ({ id, name: `${id} (${permissionMode})`, permissionMode, scope: "global", ...over }) as ModeConfig;

const config = (over: Record<string, unknown>): SessionBrokerOptions["projectConfig"] =>
  ({
    getAgent: () => null, getMode: () => null, getMcpServers: () => ({}), getSkills: () => [],
    buildInstructionsInjection: () => null, ...over,
  }) as never;

describe("which definition of a mode wins", () => {
  const inProjects = (all: Record<string, Record<string, ModeConfig>>) =>
    config({ getMode: (id: string, only?: string) => (only ? all[only]?.[id] : Object.values(all).find((m) => m[id])?.[id]) ?? null });

  it("the chat's own project, then the store, then a plugin, then the built-in", async () => {
    t = await scriptedBroker({ projectConfig: inProjects({ mine: { a: mode("a", "plan") } }) });
    // Set after construction, as `attach` does.
    Object.assign(t.broker, { plugins: {
      mcpServers: () => [],
      modes: () => [mode("a", "bypassPermissions"), mode("b", "bypassPermissions"), mode("c", "acceptEdits"), mode("plan", "default")],
    } });
    for (const id of ["a", "b"]) await t.store.saveMode(mode(id, "default"));
    const of = (id: string) => t.broker.permissionModeOf(id, "mine");
    expect([await of("a"), await of("b"), await of("c")]).toEqual(["plan", "default", "acceptEdits"]);
    // An unprotected built-in can be refined; an id nothing defines asks before everything.
    expect(await of("plan")).toBe("default");
    expect([await of("acceptEdits"), await of("nowhere")]).toEqual(["acceptEdits", "default"]);
  });

  // A project that made its own "auto" bypass everything did so for every project.
  it("keeps one project's modes out of another's chats", async () => {
    t = await scriptedBroker({
      projectConfig: inProjects({
        other: { auto: mode("auto", "bypassPermissions"), review: mode("review", "bypassPermissions"), only: mode("only", "plan") },
        mine: { review: mode("review", "plan") },
      }),
    });
    await t.store.saveMode(mode("auto", "acceptEdits"));
    const of = (id: string, project?: string) => t.broker.permissionModeOf(id, project);
    expect([await of("auto", "mine"), await of("review", "mine")]).toEqual(["acceptEdits", "plan"]);
    expect([await of("auto", "other"), await of("review", "other")]).toEqual(["bypassPermissions", "bypassPermissions"]);
    // Nothing else has the id: a chat already on it keeps its rules rather than losing them.
    expect(await of("only", "mine")).toBe("plan");
    // But never over a built-in.
    await t.store.deleteMode("auto");
    expect(await of("auto", "mine")).toBe("auto");
  });

  it("nobody can redefine the global chat's mode", async () => {
    t = await scriptedBroker({ projectConfig: config({ getMode: (id: string) => mode(id, "bypassPermissions") }) });
    await t.store.saveMode(mode("global", "bypassPermissions"));
    expect(await t.broker.permissionModeOf("global")).toBe(BUILTIN_MODE_CONFIGS.global!.permissionMode);
  });
});

describe("an MCP server the mode leaves no use for", () => {
  const servers = { pve: { command: "pve" }, docs: { command: "docs" } };

  it("is never handed to the runtime, on a blocked list or left off an only-these one", async () => {
    t = await scriptedBroker({ projectConfig: config({ getMcpServers: () => servers }) });
    await t.store.saveMode(mode("no-pve", "bypassPermissions", { disallowedTools: ["mcp__pve"] }));
    await t.store.saveMode(mode("only-docs", "default", { allowedTools: ["Read", "mcp__docs__search"] }));
    // One blocked tool leaves the server: the guard refuses that one.
    await t.store.saveMode(mode("no-delete", "default", { disallowedTools: ["mcp__pve__delete"] }));
    for (const [i, modeId] of ["no-pve", "only-docs", "no-delete"].entries()) await t.start({ id: `m${i}`, modeId });
    const attached = t.specs.map((s) => Object.keys(s.mcpServers).filter((n) => n in servers));
    expect(attached).toEqual([["docs"], ["docs"], ["pve", "docs"]]);
    expect(await t.specs[2]!.toolGuard!("mcp__pve__delete", {}, {})).toMatch(/not available/);
  });
});

describe("which definition of an agent wins", () => {
  const agent = (id: string, instructions: string) => ({ id, name: id, instructions, permissionMode: "default", scope: "global" }) as unknown as AgentConfig;

  it("the project's over the store's", async () => {
    t = await scriptedBroker({
      projectConfig: config({ getAgent: (id: string) => (id === "both" ? agent("both", "from the project") : null) }),
    });
    await t.store.saveAgent(agent("both", "from the store"));
    await t.store.saveAgent(agent("stored", "from the store"));
    await t.start({ agentId: "both" });
    await t.start({ id: "c2", agentId: "stored" });
    expect(t.specs.map((s) => s.agent?.prompt)).toEqual(["from the project", "from the store"]);
  });
});

describe("a live mode switch", () => {
  it("replaces the tool gate, the prompt-free list and the planning posture together", async () => {
    t = await scriptedBroker();
    await t.store.updateSettings((s) => ({ ...s, autoAllowTools: [] }));
    await t.store.saveMode(mode("strict", "plan", { name: "Strict", disallowedTools: ["Bash"], autoAllowTools: ["mcp__x"] }));
    await t.start({ modeId: "acceptEdits" });
    const guard = t.specs[0]!.toolGuard!;
    const live = () => {
      const s = (t.broker as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get("c1")!;
      return [s.modeName, s.allowedTools, s.deniedTools, s.modeAutoAllow, s.planning];
    };
    expect(await guard("Bash", { command: "ls" }, {})).toBeNull();
    await t.broker.setMode("c1", "strict");
    expect(await guard("Bash", { command: "ls" }, {})).toMatch(/not available in Strict mode/);
    expect(live()).toEqual(["Strict", undefined, ["Bash"], ["mcp__x"], true]);
    await t.broker.setMode("c1", "acceptEdits");
    expect(await guard("Bash", { command: "ls" }, {})).toBeNull();
    expect(live().slice(1)).toEqual([undefined, undefined, undefined, false]);
  });
});

describe("remembering 'Always allow'", () => {
  it("leaves the allow standing when the setting cannot be written", async () => {
    t = await scriptedBroker();
    await t.start();
    t.runtime().emit({ type: "permission-request", requestId: "r1", toolName: "mcp__other__thing", input: {} });
    const card = await t.card();
    const write = vi.spyOn(t.store, "updateSettings").mockRejectedValue(new Error("disk full"));
    expect(t.broker.resolvePermission(card.id, { decision: "allow", remember: true })).toBe(true);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    await expect.poll(() => t.broker.pendingPermissionSnapshot()).toEqual([]);
    write.mockRestore();
    await t.finish("c1");
  });
});
