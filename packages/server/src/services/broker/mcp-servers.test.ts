import { describe, expect, it } from "vitest";
import { ownerEnvFor } from "../owner-tags.js";
import { resolveAndPlaceMcpServers } from "./mcp-servers.js";

describe("resolveAndPlaceMcpServers", () => {
  it("tags each server with its chat and its own name, and leaves a remote one alone", async () => {
    const http = { type: "http" as const, url: "https://example.test/mcp" };
    const { servers } = await resolveAndPlaceMcpServers({
      session: { chatId: "c1", projectId: undefined } as never,
      project: null,
      cwd: undefined,
      ports: {} as never,
      services: { store: {} as never, ownerEnv: ownerEnvFor(() => "me") },
      declared: { ssh: { command: "node", args: ["ssh.js"], env: { KEY: "v" } }, http },
      bundled: new Set(),
      browserConfig: undefined,
    });
    expect(servers.ssh).toEqual({
      command: "node",
      args: ["ssh.js"],
      env: { KEY: "v", DISPATCH_OWNER_CHAT: "c1", DISPATCH_OWNER_INSTANCE: "me", DISPATCH_OWNER_ORIGIN: "mcp:ssh" },
    });
    expect(servers.http).toEqual(http);
  });
});
