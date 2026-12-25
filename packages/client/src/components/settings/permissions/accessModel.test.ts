import { describe, expect, it } from "vitest";
import { isToolAllowed, type McpCatalog } from "@dispatch/shared";
import { accessGroups, dropRule, groupState, isServerLocked, patternOver, rulesWithoutSwitch, searchGap, setServer, setTool, type Access } from "./accessModel.js";

const catalog = { servers: [
  { name: "proxmox", kind: "external", tools: [{ name: "guests" }, { name: "delete" }] },
  { name: "my.server", kind: "external", tools: [{ name: "list" }, { name: "delete" }] },
  { name: "dispatch-chat", kind: "custom", tools: [{ name: "chat_find" }] },
] } as unknown as McpCatalog;
// The first is how a permission card saves a tool of `my.server`: no second row.
const groups = accessGroups([catalog], ["docs"], ["mcp__my_server__delete", "mcp__elsewhere__x", "mcp__gone", "Bash", "OddTool", "Ba*", "Bash(rm:*)", "mcp__hidden__x*", "mcp__dispatch-plugin-remote-host__fetch"]);
const TOOLS = [...groups.flatMap((g) => g.tools.map((t) => t.name)), "mcp__proxmox__added_later", "mcp__proxmox2__x"];
const inUse = (a: Access) => TOOLS.filter((t) => isToolAllowed(t, a));

const STARTS: Access[] = [
  {}, { disallowedTools: ["Bash", "mcp__proxmox__delete"] }, { disallowedTools: ["mcp__proxmox", "mcp__proxmox__delete", "Edit"] },
  { allowedTools: [] }, { allowedTools: ["Read", "mcp__proxmox__guests"] },
  { allowedTools: ["Read", "mcp__proxmox"], disallowedTools: ["mcp__proxmox__delete"] },
  { disallowedTools: ["mcp__proxmox__del*", "Bash(rm:*)", "Wr*"] }, { allowedTools: ["Read", "mcp__docs"], disallowedTools: ["mcp__*"] },
  { disallowedTools: ["mcp__my_server__delete"] }, { disallowedTools: ["mcp__my_server"] }, { allowedTools: ["mcp__my_server__list"] },
  { allowedTools: ["mcp__my_server"], disallowedTools: ["mcp__my.server__delete"] },
  { allowedTools: ["Read"], disallowedTools: ["mcp__proxmox"] }, { allowedTools: ["mcp__proxmox", "mcp__proxmox__delete"], disallowedTools: ["mcp__proxmox__*"] },
];

describe("switching", () => {
  it("does what the switch says and moves nothing else, from any starting point", () => {
    for (const start of STARTS) {
      for (const tool of TOOLS) for (const on of [true, false]) {
        const next = setTool(start, tool, on);
        const server = /^mcp__(.+?)__/.exec(tool)?.[1];
        // The page doesn't offer the switch then.
        const want = on && !patternOver(start, { tool }) && !(server && isServerLocked(start, server)) ? [...inUse(start), tool] : on ? inUse(start) : inUse(start).filter((t) => t !== tool);
        expect([start, tool, on, new Set(inUse(next))]).toEqual([start, tool, on, new Set(want)]);
      }
      for (const on of [true, false]) for (const server of ["proxmox", "my.server"]) {
        const next = setServer(start, server, on);
        const others = (a: Access) => inUse(a).filter((t) => !t.startsWith(`mcp__${server}__`));
        expect(others(next)).toEqual(others(start));
        expect(isToolAllowed(`mcp__${server}__added_later`, next)).toBe(on && !patternOver(start, { server }));
        // Whatever is switched, what no switch stands for is still there.
        expect(rulesWithoutSwitch(next)).toEqual(rulesWithoutSwitch(start));
      }
    }
  });

  it("keeps a tool blocked on its own through the server going off and on", () => {
    const start: Access = { disallowedTools: ["mcp__proxmox__delete"] };
    expect(setServer(setServer(start, "proxmox", false), "proxmox", true)).toEqual(start);
  });

  it("never turns an emptied only-these list into no list, which is every tool", () => {
    expect(setTool({ allowedTools: ["Read"] }, "Read", false)).toEqual({ allowedTools: [], disallowedTools: undefined });
    expect(setServer({ allowedTools: ["mcp__docs"] }, "docs", false).allowedTools).toEqual([]);
  });
});

it("has a row for everything on a list, whether or not its server is here", () => {
  const titles = (kind: string) => groups.filter((g) => g.kind === kind).map((g) => g.title);
  expect(titles("mcp")).toEqual(["docs", "elsewhere", "gone", "my.server", "proxmox"]);
  expect(groups.find((g) => g.server === "my.server")!.tools.map((t) => t.name)).toEqual(["mcp__my.server__list", "mcp__my.server__delete"]);
  expect(titles("plugin")).toEqual(["remote-host (plugin)"]);
  expect(groups[0]!.tools.map((t) => t.name)).toContain("OddTool");
  expect(groups.flatMap((g) => g.tools).filter((t) => t.name === "Bash" || t.name.includes("*"))).toHaveLength(1);
  expect(groups.find((g) => g.server === "dispatch-chat")!.tools.filter((t) => t.name.endsWith("chat_find"))).toHaveLength(1);
});

it("says how much of a server is on", () => {
  const pve = groups.find((g) => g.title === "proxmox")!;
  const text = (a: Access) => groupState(a, pve).text;
  expect([text({}), text({ disallowedTools: ["mcp__proxmox"] }), text({ disallowedTools: ["mcp__proxmox__delete"] })]).toEqual(["on", "off", "1 of 2 on"]);
  // All it has today, but not what it adds later: not simply "on".
  expect(text({ allowedTools: ["mcp__proxmox__guests", "mcp__proxmox__delete"] })).toBe("2 on");
  const docs = groups.find((g) => g.title === "docs")!;
  expect([groupState({}, docs).text, groupState({ allowedTools: [] }, docs).text]).toEqual(["on", "off"]);
});

it("shows every entry no switch stands for, and what it really does", () => {
  const a: Access = { allowedTools: ["Read", "mcp__docs__get*"], disallowedTools: ["Bash", "Bash(rm:*)", "mcp__proxmox", "mcp__*__del*"] };
  const rules = rulesWithoutSwitch(a);
  expect(rules.map((r) => [r.entry, r.does.split(" ")[0]])).toEqual([["Bash(rm:*)", "Turns"], ["mcp__*__del*", "Turns"], ["mcp__docs__get*", "Allows"]]);
  expect(rules[0]!.does).toContain("some uses");
  expect(rules.reduce(dropRule, a)).toEqual({ allowedTools: ["Read"], disallowedTools: ["Bash", "mcp__proxmox"] });
  expect(patternOver(a, { tool: "mcp__docs__delete" })).toBe("mcp__*__del*");
  expect([patternOver(a, { server: "docs" }), patternOver({ disallowedTools: ["mcp__*"] }, { server: "docs" })]).toEqual([undefined, "mcp__*"]);
});

it("notices an allowed server whose tools Claude couldn't load", () => {
  expect(searchGap({ allowedTools: ["mcp__docs"] })).toBe(true);
  expect(searchGap({ allowedTools: ["mcp__docs", "ToolSearch"] })).toBe(false);
  expect(searchGap({ disallowedTools: ["ToolSearch"] })).toBe(false);
});
