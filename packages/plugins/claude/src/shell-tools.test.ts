import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { GLOBAL_MODE_DISALLOWED_TOOLS, PLAN_MODE_WRITE_TOOLS, SHELL_TOOLS } from "@dispatch/shared";

// `Monitor` runs a shell command and was on none of these lists: a mode with
// every "shell" turned off could still run anything through it.
it("knows every Claude tool that takes a shell command", () => {
  const types = readFileSync(join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")), "sdk-tools.d.ts"), "utf8").replace(/\r\n/g, "\n");
  const shells = [...types.matchAll(/^export interface (\w+)Input \{\n([\s\S]*?)^\}/gm)]
    .filter(([, , body]) => /^ {2}command\??: string;/m.test(body!))
    .map(([, name]) => name!);
  expect(shells).toEqual(expect.arrayContaining(["Bash", "Monitor"]));
  for (const list of [SHELL_TOOLS, PLAN_MODE_WRITE_TOOLS, GLOBAL_MODE_DISALLOWED_TOOLS]) expect(list).toEqual(expect.arrayContaining(shells));
});
