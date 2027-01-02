import { describe, expect, it } from "vitest";
import type { McpCommand } from "@dispatch/shared";
import { configuredMcpName, guessedMcpName } from "./mcp-process-name.js";

const SERVERS: McpCommand[] = [
  { name: "proxmox", command: "node", args: ["C:\\tools\\proxmox mcp\\index.js"] },
  { name: "notes", command: "node", args: ["/srv/mcp.mjs", "--token", "s3cret"] },
  { name: "notes-admin", command: "node", args: ["/srv/mcp.mjs", "--token", "s3cret", "--admin"] },
  { name: "docs", command: "npx", args: ["-y", "@upstash/context7-mcp"] },
  { name: "aseprite", command: "C:\\plugins\\pixel-mcp.exe", args: [] },
  { name: "keyed", command: "uvx", args: ["keyed-server", "--key", "${API_KEY}"] },
];

describe("configuredMcpName", () => {
  it.each([
    ["a quoted program and path", '"C:\\Program Files\\nodejs\\node.exe" "C:\\tools\\proxmox mcp\\index.js"', "proxmox"],
    ["the closer of two that share a script", "node /srv/mcp.mjs --token s3cret --admin", "notes-admin"],
    ["the plainer of the same two", "node /srv/mcp.mjs --token s3cret", "notes"],
    ["npx through cmd, as Windows runs it", 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx.cmd ^"-y^" ^"@upstash/context7-mcp^""', "docs"],
    ["npx after npm retitled itself", "npm exec @upstash/context7-mcp", "docs"],
    ["a program with no arguments", "C:\\plugins\\pixel-mcp.exe", "aseprite"],
    ["a value only the runtime could fill in", "uvx keyed-server --key abc", "keyed"],
    ["another script", "node /srv/other.mjs", undefined],
    ["a program with arguments its server does not take", "C:\\plugins\\pixel-mcp.exe --version", undefined],
    ["nothing readable", undefined, undefined],
  ])("%s", (_what, line, want) => {
    expect(configuredMcpName(line, SERVERS, true)).toBe(want);
  });

  it("wants the program itself from anything but the runtime's own child", () => {
    expect(configuredMcpName("npm exec @upstash/context7-mcp", SERVERS, false)).toBeUndefined();
    expect(configuredMcpName("grep -r @upstash/context7-mcp .", SERVERS, false)).toBeUndefined();
  });
});

describe("guessedMcpName", () => {
  it.each([
    ["npx -y @playwright/mcp@latest --headless", "@playwright/mcp"],
    ['cmd.exe /d /s /c "npx.cmd" -y ssh-mcp@1.2.3 --password=hunter2', "ssh-mcp"],
    ['"C:\\Program Files\\nodejs\\node.exe" C:\\x\\node_modules\\@scope\\foo-mcp\\dist\\index.js', "@scope/foo-mcp"],
    ["node /home/me/mcp-server-git/build/index.js", "mcp-server-git"],
    ["python -m mcp_server_time", "mcp_server_time"],
    ["C:\\plugins\\pixel-mcp-windows-amd64.exe", "pixel-mcp-windows-amd64"],
    // An agent's own commands.
    ['bash -c "cd foo-mcp && pnpm test"', undefined],
    ["node scripts/build.mjs", undefined],
    ["git status", undefined],
    ["node", undefined],
    [undefined, undefined],
  ])("%s", (line, want) => {
    expect(guessedMcpName(line)).toBe(want);
  });
});
