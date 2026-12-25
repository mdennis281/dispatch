import { expect, it } from "vitest";
import { autoAllowEntryMatches } from "./auto-allow.js";
import { isToolAllowed, isToolDenied } from "./global-chat.js";
import { runtimeToolRule } from "./mcp-spelling.js";

// `claude.ai Docs` is how one is configured, and `claude_ai_Docs` how Claude reports it.
const CONFIGURED = "mcp__claude.ai Docs__delete";
const CALLED = "mcp__claude_ai_Docs__delete";

it("holds a block written with the server's configured name", () => {
  for (const entry of [CONFIGURED, "mcp__claude.ai Docs", "mcp__claude.ai Docs__*", "mcp__claude.ai Docs__del*", "*claude.ai Docs__*", CALLED]) {
    for (const tool of [CONFIGURED, CALLED]) expect([entry, tool, isToolDenied(tool, [entry])]).toEqual([entry, tool, true]);
    expect([entry, isToolDenied("mcp__claude_ai_Docs2__delete", [entry])]).toEqual([entry, false]);
  }
});

it("lets through what an only-these or a never-ask list names, and nothing beside it", () => {
  for (const entry of [CONFIGURED, "mcp__claude.ai Docs", CALLED]) {
    expect([entry, isToolAllowed(CALLED, { allowedTools: [entry] }), autoAllowEntryMatches(entry, CALLED)]).toEqual([entry, true, true]);
    expect([entry, isToolAllowed("mcp__claude__delete", { allowedTools: [entry] }), autoAllowEntryMatches(entry, "mcp__claude__delete")]).toEqual([entry, false, false]);
  }
});

it("respells only MCP names for the runtime's own rules", () => {
  expect([CONFIGURED, "mcp__claude.ai Docs__*", "Bash(git push:*)", "Read"].map(runtimeToolRule)).toEqual([CALLED, "mcp__claude_ai_Docs__*", "Bash(git push:*)", "Read"]);
});
