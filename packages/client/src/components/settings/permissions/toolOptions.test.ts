import { expect, it } from "vitest";
import type { McpCatalog } from "@dispatch/shared";
import { coveredBy, groupTools, matchTools, toolOptions } from "./toolOptions.js";

const catalog = { servers: [
  { name: "proxmox", kind: "external", tools: [{ name: "pve_guests" }, { name: "pve_power" }] },
  { name: "dispatch-chat", kind: "custom", tools: [{ name: "chat_find" }] },
] } as unknown as McpCatalog;

it("finds a tool by what it does, with nobody typing mcp__", () => {
  const options = toolOptions(catalog, [], true);
  const first = (q: string) => matchTools(options, q)[0]?.entry;
  expect(first("find chats")).toBe("mcp__dispatch-chat__chat_find");
  expect(first("merge")).toBe("mcp__dispatch-github__approve_pr");
  expect(first("proxmox guests")).toBe("mcp__proxmox__pve_guests");
  expect(options.filter((o) => o.entry.endsWith("chat_find"))).toHaveLength(1);
  // Not every tool under "Files, commands and web", whose heading has "command" in it.
  expect(matchTools(options, "run a command").map((o) => o.entry)).toEqual(["Bash", "PowerShell", "Monitor", "mcp__dispatch-workspace__terminal"]);
});

it("offers a whole server only where a pattern works", () => {
  expect(toolOptions(catalog, [], true).map((o) => o.entry)).toContain("mcp__proxmox");
  expect(toolOptions(catalog, ["mcp__other__*", "mcp__proxmox", "mcp__gone"], false).filter((o) => /\*|^mcp__[^_]+(-[a-z]+)*$/.test(o.entry))).toEqual([]);
});

it("includes tools already on a list that this project's servers don't have", () => {
  const options = toolOptions(undefined, ["mcp__ssh-mcp__run-command", "Read"], true);
  expect(options.filter((o) => o.entry === "Read")).toHaveLength(1);
  expect(groupTools(options).at(-1)).toEqual({ group: "ssh-mcp", items: [{ entry: "mcp__ssh-mcp__run-command", label: "Run command", group: "ssh-mcp" }] });
});

it("spots an entry another one already covers", () => {
  expect(coveredBy("mcp__a__b", ["mcp__a__b", "mcp__a"])).toBe("mcp__a");
  expect(coveredBy("mcp__a__b", ["mcp__a__b", "mcp__ab"])).toBeUndefined();
});

it("offers a plugin's tools, which no project's servers list", () => {
  const options = toolOptions(undefined, [], true, ["mcp__dispatch-plugin-remote-host__fetch", "mcp__dispatch-plugin-remote-host__status"]);
  expect(options.filter((o) => o.group === "remote-host (plugin)").map((o) => [o.entry, o.label])).toEqual([
    ["mcp__dispatch-plugin-remote-host", "Every tool under remote-host (plugin)"],
    ["mcp__dispatch-plugin-remote-host__fetch", "Fetch"],
    ["mcp__dispatch-plugin-remote-host__status", "Status"],
  ]);
});
