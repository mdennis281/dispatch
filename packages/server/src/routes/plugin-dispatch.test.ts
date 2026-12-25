/**
 * What `/api/plugins/<id>/…` answers when the host has no route to run: to the
 * byte, with the headers a client acts on. Recorded, not written. One plugin's
 * own answers stand beside them, because they pass through the same dispatcher.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { QuietRegistry } from "../harness/registry.testkit.js";
import { captureLogs } from "../log.js";
import { Store } from "../store/index.js";

let dir: string;
let app: FastifyInstance;

const ROUTES = `export async function activate(ctx) {
  ctx.routes((r) => {
    r.get("/hello", async () => ({ hi: true }));
    r.get("/chats/:chatId", async (req) => req.params);
    r.get("/busy", async (req, reply) => reply.code(503).header("retry-after", "9").send({ error: "busy" }));
    r.get("/teapot", async () => { throw Object.assign(new Error("short and stout"), { statusCode: 418 }); });
  });
}
`;

/** `extra` is manifest YAML; `server` the module, if it has one. */
async function plugin(id: string, extra: string, server?: string): Promise<void> {
  const at = join(dir, "config", "plugins", id);
  await mkdir(join(at, "server"), { recursive: true });
  await writeFile(join(at, "plugin.yaml"),
    `id: ${id}\nname: ${id}\nversion: 1.0.0\n${extra}${server ? "server: ./server/index.js\ncapabilities: [routes]\n" : ""}`);
  if (server) await writeFile(join(at, "server", "index.js"), server);
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-plugin-dispatch-"));
  const here = "dispatch: '>=1'\n";
  await plugin("up", here, ROUTES);
  await plugin("off", here, ROUTES);
  await plugin("future", "dispatch: '>=99'\n", ROUTES);
  await plugin("broken", here, "export async function activate() { throw new Error('kaboom'); }\n");
  await plugin("needy", `${here}dependencies:\n  absent:\n    uses: [machines@1]\n`, ROUTES);
  await plugin("routeless", here);
  const store = new Store(join(dir, "data"), join(dir, "config"));
  app = await buildApp({ store, bus: new EventBus(), serviceOverrides: { harnesses: new QuietRegistry() }, config: {
    port: 0, host: "127.0.0.1", dataDir: join(dir, "data"), configDir: join(dir, "config"),
    maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

async function wire(...asks: string[]): Promise<string> {
  const lines: string[] = [];
  for (const ask of asks) {
    const [method, path] = ask.split(" ") as [InjectOptions["method"], string];
    const res = await app.inject({ method, url: `/api/plugins/${path}` });
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f]{10}$/);
    const headers = ["retry-after", "content-type"].flatMap((h) => (res.headers[h] ? [`${h}: ${String(res.headers[h])}`] : []));
    lines.push([`${res.statusCode} ${ask}`, res.body.replace(/"requestId":"[0-9a-f]{10}"/, '"requestId":"<id>"'), ...headers].join(" | "));
  }
  return lines.join("\n");
}

it("says a plugin is still starting, and when to ask again", async () => {
  expect(await wire("GET up/hello", "POST up/nope", "GET needy/hello", "GET future/hello", "GET nope/hello")).toMatchInlineSnapshot(`
    "503 GET up/hello | {"error":"plugin \\"up\\" is activating","requestId":"<id>"} | retry-after: 2 | content-type: application/json; charset=utf-8
    503 POST up/nope | {"error":"plugin \\"up\\" is activating","requestId":"<id>"} | retry-after: 2 | content-type: application/json; charset=utf-8
    404 GET needy/hello | {"error":"plugin \\"needy\\" is blocked: needs absent (machines@1): absent is not installed","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET future/hello | {"error":"no plugin \\"future\\" is enabled","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET nope/hello | {"error":"no plugin \\"nope\\" is enabled","requestId":"<id>"} | content-type: application/json; charset=utf-8"
  `);
});

it("does not log a plugin that is still starting as a fault", async () => {
  const { records, restore } = captureLogs({ level: "debug" });
  try {
    await wire("GET up/hello");
  } finally {
    restore();
  }
  const [line, ...more] = records.filter((r) => r.scope === "http");
  expect(more).toEqual([]);
  expect(line).toMatchObject({ msg: "request failed", status: 503 });
  // A thrown 5xx carries `err`, and its stack points here as if this had crashed.
  expect(line).not.toHaveProperty("err");
});

it("says why there is nothing to run once every plugin had its turn", async () => {
  const { plugins } = app.services;
  vi.spyOn(plugins as unknown as { fault(): void }, "fault").mockImplementation(() => {});
  await plugins.activateAll();
  await plugins.setEnabled("off", false);
  const status = Object.fromEntries((await plugins.list()).map((p) => [p.id, p.status]));
  expect(status).toMatchObject({ up: "active", off: "disabled", future: "incompatible", broken: "error", needy: "blocked" });
  expect(await wire(
    "GET up/hello", "GET up/chats/abc", "GET up/busy", "GET up/teapot", "GET up//hello", "GET up/hello?x=1",
    "GET nope/hello", "GET off/hello", "GET future/hello", "GET broken/hello", "GET needy/hello",
    "GET routeless/hello", "GET up/nope", "DELETE up/hello", "GET up/", "GET up/a%2Fb", "HEAD up/nope", "OPTIONS up/hello",
  )).toMatchInlineSnapshot(`
    "200 GET up/hello | {"hi":true} | content-type: application/json; charset=utf-8
    200 GET up/chats/abc | {"chatId":"abc"} | content-type: application/json; charset=utf-8
    503 GET up/busy | {"error":"busy","requestId":"<id>"} | retry-after: 9 | content-type: application/json; charset=utf-8
    418 GET up/teapot | {"error":"short and stout","requestId":"<id>"} | content-type: application/json; charset=utf-8
    200 GET up//hello | {"hi":true} | content-type: application/json; charset=utf-8
    200 GET up/hello?x=1 | {"hi":true} | content-type: application/json; charset=utf-8
    404 GET nope/hello | {"error":"no plugin \\"nope\\" is enabled","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET off/hello | {"error":"no plugin \\"off\\" is enabled","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET future/hello | {"error":"no plugin \\"future\\" is enabled","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET broken/hello | {"error":"plugin \\"broken\\" is not active","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET needy/hello | {"error":"plugin \\"needy\\" is blocked: needs absent (machines@1): absent is not installed","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET routeless/hello | {"error":"plugin \\"routeless\\" is not active","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET up/nope | {"error":"no GET /nope in plugin \\"up\\"","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 DELETE up/hello | {"error":"no DELETE /hello in plugin \\"up\\"","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET up/ | {"error":"no GET / in plugin \\"up\\"","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 GET up/a%2Fb | {"error":"no GET /a/b in plugin \\"up\\"","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 HEAD up/nope | {"error":"no HEAD /nope in plugin \\"up\\"","requestId":"<id>"} | content-type: application/json; charset=utf-8
    404 OPTIONS up/hello | {"error":"no OPTIONS /hello in plugin \\"up\\"","requestId":"<id>"} | content-type: application/json; charset=utf-8"
  `);
});
