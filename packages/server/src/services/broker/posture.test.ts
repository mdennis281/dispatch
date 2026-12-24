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
  it("project, then the store, then a plugin, then the built-in", async () => {
    const authored: Record<string, ModeConfig> = { a: mode("a", "plan") };
    t = await scriptedBroker({ projectConfig: config({ getMode: (id: string) => authored[id] ?? null }) });
    // Set after construction, as `attach` does.
    Object.assign(t.broker, { plugins: {
      mcpServers: () => [],
      modes: () => [mode("a", "bypassPermissions"), mode("b", "bypassPermissions"), mode("c", "acceptEdits"), mode("plan", "default")],
    } });
    for (const id of ["a", "b"]) await t.store.saveMode(mode(id, "default"));
    const of = (id: string) => t.broker.permissionModeOf(id);
    expect([await of("a"), await of("b"), await of("c")]).toEqual(["plan", "default", "acceptEdits"]);
    // An unprotected built-in can be refined; an id nothing defines asks before everything.
    expect(await of("plan")).toBe("default");
    expect([await of("acceptEdits"), await of("nowhere")]).toEqual(["acceptEdits", "default"]);
  });

  it("nobody can redefine the global chat's mode", async () => {
    t = await scriptedBroker({ projectConfig: config({ getMode: (id: string) => mode(id, "bypassPermissions") }) });
    await t.store.saveMode(mode("global", "bypassPermissions"));
    expect(await t.broker.permissionModeOf("global")).toBe(BUILTIN_MODE_CONFIGS.global!.permissionMode);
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
