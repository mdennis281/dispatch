/**
 * The probe reads a server's WHOLE surface, not just `tools/list` — driven here
 * against real SDK servers (in-memory, and a loopback HTTP one) so the test
 * exercises the same client calls a live probe makes.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { introspectConnectedClient, probeExternalMcpServer } from "./mcp-catalog.js";

function richServer(): McpServer {
  const server = new McpServer(
    { name: "rich", version: "2.3.4" },
    { instructions: "Call lookup before mutate." },
  );
  server.registerTool(
    "lookup",
    {
      title: "Look something up",
      description: "Read-only lookup.",
      inputSchema: { q: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: "ok" }] }),
  );
  server.registerResource(
    "readme",
    "file:///README.md",
    { description: "The readme", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, text: "# hi" }] }),
  );
  server.registerResource(
    "row",
    new ResourceTemplate("db://rows/{id}", { list: undefined }),
    { description: "One row" },
    async (uri) => ({ contents: [{ uri: uri.href, text: "{}" }] }),
  );
  server.registerPrompt(
    "summarize",
    { description: "Summarize a doc", argsSchema: { doc: z.string(), tone: z.string().optional() } },
    async () => ({ messages: [] }),
  );
  return server;
}

describe("introspectConnectedClient", () => {
  it("reports handshake metadata, tool annotations, resources, templates and prompts", async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = richServer();
    await server.connect(serverT);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientT);
    try {
      const { tools, introspection } = await introspectConnectedClient(client);

      expect(tools).toHaveLength(1);
      expect(tools[0]).toMatchObject({
        name: "lookup",
        title: "Look something up",
        annotations: { readOnlyHint: true, openWorldHint: false },
      });

      expect(introspection.serverInfo).toMatchObject({ name: "rich", version: "2.3.4" });
      expect(introspection.instructions).toBe("Call lookup before mutate.");
      expect(introspection.capabilities).toEqual(
        expect.arrayContaining(["tools", "resources", "prompts"]),
      );
      expect(introspection.resources).toEqual([
        expect.objectContaining({ uri: "file:///README.md", name: "readme", mimeType: "text/markdown" }),
      ]);
      expect(introspection.resourceTemplates).toEqual([
        expect.objectContaining({ uriTemplate: "db://rows/{id}", name: "row" }),
      ]);
      expect(introspection.prompts).toEqual([
        {
          name: "summarize",
          description: "Summarize a doc",
          arguments: [
            expect.objectContaining({ name: "doc", required: true }),
            expect.objectContaining({ name: "tone", required: false }),
          ],
        },
      ]);
      expect(introspection.warnings).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("does not ask for listings the server never advertised", async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: "tools-only", version: "1.0.0" });
    server.registerTool("ping", { description: "p" }, async () => ({ content: [] }));
    await server.connect(serverT);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientT);
    try {
      const { introspection } = await introspectConnectedClient(client);
      expect(introspection.capabilities).not.toContain("resources");
      expect(introspection.resources).toEqual([]);
      expect(introspection.prompts).toEqual([]);
      // A protocol error from asking anyway would land here.
      expect(introspection.warnings).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("turns a listing that never answers into a warning, keeping the tools", async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const server = richServer();
    await server.connect(serverT);
    // Swallow resources/list: the server advertised the capability, then never
    // replies — the hang `try/catch` alone could not see.
    let hungId: unknown;
    const inner = serverT.onmessage;
    serverT.onmessage = (msg, extra) => {
      if ("method" in msg && msg.method === "resources/list") {
        hungId = "id" in msg ? msg.id : undefined;
        return;
      }
      inner?.(msg, extra);
    };
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientT);
    try {
      const { tools, introspection } = await introspectConnectedClient(client, {
        listingTimeoutMs: 100,
      });
      expect(hungId).toBeDefined();
      expect(tools.map((t) => t.name)).toEqual(["lookup"]);
      expect(introspection.resources).toEqual([]);
      expect(introspection.warnings).toEqual([expect.stringMatching(/^resources\/list: timed out/)]);
      // The listings that DID answer are still reported.
      expect(introspection.prompts.map((p) => p.name)).toEqual(["summarize"]);
      expect(introspection.resourceTemplates).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("probeExternalMcpServer over HTTP", () => {
  let http: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((r) => (http ? http.close(() => r()) : r()));
    http = undefined;
  });

  it("sends the configured headers — an authenticated server is not reported as a 401", async () => {
    http = createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer s3cret") {
        res.writeHead(401).end("unauthorized");
        return;
      }
      // Stateless: a fresh server+transport per request, as the SDK's own example does.
      const server = richServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((r) => http!.listen(0, "127.0.0.1", () => r()));
    const { port } = http.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/mcp`;

    const denied = await probeExternalMcpServer("rich", { url, type: "http" }, 4_000);
    expect(denied.status).toBe("error");

    const ok = await probeExternalMcpServer(
      "rich",
      { url, type: "http", headers: { Authorization: "Bearer s3cret" } },
      4_000,
    );
    expect(ok.error).toBeUndefined();
    expect(ok.status).toBe("ok");
    expect(ok.tools.map((t) => t.name)).toEqual(["lookup"]);
    expect(ok.introspection?.prompts.map((p) => p.name)).toEqual(["summarize"]);
  });
});
