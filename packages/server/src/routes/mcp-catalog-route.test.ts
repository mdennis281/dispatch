/**
 * What the MCP catalog says about a project as its servers are pinned on and
 * off: who decides, what is probed again and what is remembered, and which of
 * Dispatch's own tools the project gets. Recorded, so a change to how it is put
 * together shows here as a changed line.
 *
 * `mcp.test.ts` covers the builder with its inputs given by hand. Here they are
 * the route's own, and the project's server is a real socket that counts.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { MANAGER_SERVER_NAMES, type McpCatalog, type Project } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { QuietRegistry } from "../harness/registry.testkit.js";
import { Store } from "../store/index.js";

let dir: string;
let app: FastifyInstance;
let store: Store;
let listener: Server;
/** The `authorization` each probe arrived with. */
const probes: string[] = [];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-mcp-route-"));
  store = new Store(join(dir, "data"), join(dir, "config"));
  app = await buildApp({ store, bus: new EventBus(), serviceOverrides: { harnesses: new QuietRegistry() }, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  listener = createServer((req, res) => {
    if (req.method === "POST") probes.push(String(req.headers.authorization));
    res.writeHead(500).end();
  });
  await new Promise<void>((up) => listener.listen(0, "127.0.0.1", up));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;
  await app.services.secrets.set({ name: "TOKEN", scope: "global" }, "the-secret");
  // Pinned off, or a project with a web app starts two real browsers' servers.
  await store.saveSettings({ ...(await store.getSettings()), mcpEnabled: { playwright: false, "chrome-devtools": false } });
  const server = { type: "http", url, headers: { authorization: "${secret:TOKEN}" } };
  const base = { worktreeRoot: "wt", subApps: [], createdAt: 1, mcpServers: { tracker: server } };
  const projects: Record<string, Partial<Project>> = {
    plain: {},
    reviewed: {
      workflow: { profile: "review", autoMerge: "on-green" },
      subApps: [{ id: "web", name: "web", path: ".", command: "x", url: "http://localhost:1" }],
    } as unknown as Partial<Project>,
  };
  for (const [id, more] of Object.entries(projects)) {
    await mkdir(join(dir, id));
    await store.saveProject({ id, name: id, repoPath: join(dir, id), ...base, ...more } as Project);
  }
  vi.spyOn(app.services.plugins, "mcpServers").mockReturnValue([
    { name: "helper", pluginId: "p", config: { command: "x" }, byDefault: false, defaultReason: "off, says the plugin", secrets: [] },
  ]);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  listener?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

/** Who decides about a server, and what came of it. */
function row(s: McpCatalog["servers"][number]): string {
  const { effective, source, ...layers } = s.enablement;
  return `${s.name} (${s.kind}) ${s.status}, ${effective ? "on" : "off"} by ${source} ${JSON.stringify(layers)}` +
    (s.defaultReason ? ` "${s.defaultReason}"` : "");
}

/** The request, how often the project's server was asked, and its row. */
async function seen(line: string, body?: object): Promise<string> {
  const before = probes.length;
  const [method, url] = line.split(" ") as ["GET" | "PUT", string];
  const res = await app.inject({ method, url: `/api/projects/${url}`, ...(body ? { payload: body } : {}) });
  expect(res.statusCode, res.body).toBe(200);
  const tracker = (res.json() as McpCatalog).servers.find((s) => s.name === "tracker")!;
  const asked = probes.slice(before);
  return `${line}${body ? ` ${JSON.stringify(body)}` : ""} | probed ${asked.length}${asked.length ? ` as ${asked.join()}` : ""}\n  ${row(tracker)}`;
}

async function all(steps: [line: string, body?: object][]): Promise<string> {
  const out: string[] = [];
  for (const [line, body] of steps) out.push(await seen(line, body));
  return out.join("\n");
}

const at = "plain/mcp/tracker/enabled";
const pins = async () => {
  const { mcpEnabled, mcpEnabledFor } = await store.getSettings();
  return { mcpEnabled, mcpEnabledFor };
};

it("probes once and remembers it, for each runtime it is asked about", async () => {
  expect(await all([
    ["GET plain/mcp"],
    ["GET plain/mcp"],
    ["GET plain/mcp?fresh=1"],
    ["GET plain/mcp?harness=goose"],
    ["GET plain/mcp?harness=goose"],
    ["GET plain/mcp?harness=goose&model=qwen"],
    // A model with no runtime names nothing, and is the plain view.
    ["GET plain/mcp?model=qwen"],
  ])).toMatchInlineSnapshot(`
    "GET plain/mcp | probed 1 as the-secret
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}
    GET plain/mcp | probed 0
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}
    GET plain/mcp?fresh=1 | probed 1 as the-secret
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}
    GET plain/mcp?harness=goose | probed 1 as the-secret
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}
    GET plain/mcp?harness=goose | probed 0
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}
    GET plain/mcp?harness=goose&model=qwen | probed 1 as the-secret
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}
    GET plain/mcp?model=qwen | probed 0
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}"
  `);
});

it("lets the narrowest pin decide, and forgets every remembered view on a write", async () => {
  expect(await all([
    [`PUT ${at}`, { scope: "app", enabled: false }],
    ["GET plain/mcp"],
    ["GET plain/mcp?harness=goose"],
    [`PUT ${at}`, { scope: "harness", harness: "goose", enabled: true }],
    ["GET plain/mcp?harness=goose"],
    ["GET plain/mcp"],
    [`PUT ${at}`, { scope: "model", harness: "goose", model: "qwen", enabled: false }],
    ["GET plain/mcp?harness=goose"],
  ])).toMatchInlineSnapshot(`
    "PUT plain/mcp/tracker/enabled {"scope":"app","enabled":false} | probed 0
      tracker (external) disabled, off by app {"app":false,"byDefault":true,"alwaysOn":false}
    GET plain/mcp | probed 0
      tracker (external) disabled, off by app {"app":false,"byDefault":true,"alwaysOn":false}
    GET plain/mcp?harness=goose | probed 0
      tracker (external) disabled, off by app {"app":false,"byDefault":true,"alwaysOn":false}
    PUT plain/mcp/tracker/enabled {"scope":"harness","harness":"goose","enabled":true} | probed 1 as the-secret
      tracker (external) error, on by harness {"app":false,"harness":true,"byDefault":true,"alwaysOn":false}
    GET plain/mcp?harness=goose | probed 0
      tracker (external) error, on by harness {"app":false,"harness":true,"byDefault":true,"alwaysOn":false}
    GET plain/mcp | probed 0
      tracker (external) disabled, off by app {"app":false,"byDefault":true,"alwaysOn":false}
    PUT plain/mcp/tracker/enabled {"scope":"model","harness":"goose","model":"qwen","enabled":false} | probed 0
      tracker (external) disabled, off by model {"app":false,"harness":true,"model":false,"byDefault":true,"alwaysOn":false}
    GET plain/mcp?harness=goose | probed 1 as the-secret
      tracker (external) error, on by harness {"app":false,"harness":true,"byDefault":true,"alwaysOn":false}"
  `);
  expect(await pins()).toMatchInlineSnapshot(`
    {
      "mcpEnabled": {
        "chrome-devtools": false,
        "playwright": false,
        "tracker": false,
      },
      "mcpEnabledFor": {
        "goose": {
          "tracker": true,
        },
        "goose/qwen": {
          "tracker": false,
        },
      },
    }
  `);
});

it("clears a pin with null, and leaves no empty record behind", async () => {
  expect(await all([
    [`PUT ${at}`, { scope: "model", harness: "goose", model: "qwen", enabled: null }],
    [`PUT ${at}`, { scope: "harness", harness: "goose" }],
    [`PUT ${at}`, { scope: "app", enabled: null }],
  ])).toMatchInlineSnapshot(`
    "PUT plain/mcp/tracker/enabled {"scope":"model","harness":"goose","model":"qwen","enabled":null} | probed 1 as the-secret
      tracker (external) error, on by harness {"app":false,"harness":true,"byDefault":true,"alwaysOn":false}
    PUT plain/mcp/tracker/enabled {"scope":"harness","harness":"goose"} | probed 0
      tracker (external) disabled, off by app {"app":false,"byDefault":true,"alwaysOn":false}
    PUT plain/mcp/tracker/enabled {"scope":"app","enabled":null} | probed 1 as the-secret
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}"
  `);
  expect(await pins()).toMatchInlineSnapshot(`
    {
      "mcpEnabled": {
        "chrome-devtools": false,
        "playwright": false,
      },
      "mcpEnabledFor": undefined,
    }
  `);
});

it("writes a project pin to the project's own manifest", async () => {
  const manifest = async () => readFile(join(store.projectConfigDir("plain"), "project.yaml"), "utf8");
  expect(await seen(`PUT ${at}`, { scope: "project", enabled: false })).toMatchInlineSnapshot(`
    "PUT plain/mcp/tracker/enabled {"scope":"project","enabled":false} | probed 0
      tracker (external) disabled, off by project {"project":false,"byDefault":true,"alwaysOn":false}"
  `);
  expect(await manifest()).toMatchInlineSnapshot(`
    "# Dispatch project config — the committable source of truth for how
    # agents run on this repo. Edit MCP servers with \`dispatch mcp\`; see ./README.md.

    name: plain
    mcpEnabled:
      tracker: false
    "
  `);
  expect(await seen(`PUT ${at}`, { scope: "project", enabled: null })).toMatchInlineSnapshot(`
    "PUT plain/mcp/tracker/enabled {"scope":"project","enabled":null} | probed 1 as the-secret
      tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}"
  `);
  expect(await manifest()).toMatchInlineSnapshot(`
    "# Dispatch project config — the committable source of truth for how
    # agents run on this repo. Edit MCP servers with \`dispatch mcp\`; see ./README.md.

    name: plain
    "
  `);
});

it("offers the servers and tools the project's way of working allows", async () => {
  const offer = async (id: string) => {
    const { servers } = (await app.inject({ method: "GET", url: `/api/projects/${id}/mcp` })).json() as McpCatalog;
    return {
      servers: servers.filter((s) => !MANAGER_SERVER_NAMES.includes(s.name)).map(row),
      without: servers.flatMap((s) => s.tools).filter((t) => t.available === false).map((t) => t.name).sort().join(" "),
    };
  };
  expect(await offer("plain")).toMatchInlineSnapshot(`
    {
      "servers": [
        "playwright (bundled) disabled, off by app {"app":false,"byDefault":false,"alwaysOn":false} "off automatically — no sub-app declares a url to point a browser at"",
        "chrome-devtools (bundled) disabled, off by app {"app":false,"byDefault":false,"alwaysOn":false} "off automatically — no sub-app declares a url to point a browser at"",
        "helper (plugin) disabled, off by default {"byDefault":false,"alwaysOn":false} "off, says the plugin"",
        "tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}",
      ],
      "without": "approve_pr attention_answer attention_dismiss attention_list chat_archive chat_stop chat_summarize chat_tree create_pr events_poll persona_list request_browser_takeover request_exemption",
    }
  `);
  expect(await offer("reviewed")).toMatchInlineSnapshot(`
    {
      "servers": [
        "playwright (bundled) disabled, off by app {"app":false,"byDefault":true,"alwaysOn":false} "on automatically — this project has a sub-app with a url"",
        "chrome-devtools (bundled) disabled, off by app {"app":false,"byDefault":true,"alwaysOn":false} "on automatically — this project has a sub-app with a url"",
        "helper (plugin) disabled, off by default {"byDefault":false,"alwaysOn":false} "off, says the plugin"",
        "tracker (external) error, on by default {"byDefault":true,"alwaysOn":false}",
      ],
      "without": "attention_answer attention_dismiss attention_list chat_archive chat_stop chat_summarize chat_tree events_poll persona_list",
    }
  `);
});
