import { describe, expect, it } from "vitest";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { readMcpCommands } from "./mcp-commands.js";

const answering = (mcpServerStatus: () => Promise<unknown>) => ({ mcpServerStatus }) as unknown as Query;

describe("readMcpCommands", () => {
  it("keeps the name and command of stdio servers, and never their env", async () => {
    const got = await readMcpCommands(
      answering(async () => [
        { name: "plugin:pixel-plugin:aseprite", status: "pending", config: { type: "stdio", command: "pixel.exe" } },
        { name: "proxmox", status: "connected", config: { command: "node", args: ["x.js"], env: { TOKEN: "s3cret" } } },
        { name: "remote", status: "connected", config: { type: "http", url: "https://x" } },
        { name: "bare", status: "failed" },
      ]),
    );
    expect(got).toEqual([
      { name: "aseprite", command: "pixel.exe", args: [] },
      { name: "proxmox", command: "node", args: ["x.js"] },
    ]);
  });

  it("says nothing when the CLI cannot, so what was known stays", async () => {
    expect(await readMcpCommands(undefined)).toBeUndefined();
    expect(await readMcpCommands({} as Query)).toBeUndefined();
    expect(await readMcpCommands(answering(async () => ({})))).toBeUndefined();
    expect(await readMcpCommands(answering(async () => Promise.reject(new Error("closed"))))).toBeUndefined();
  });
});
