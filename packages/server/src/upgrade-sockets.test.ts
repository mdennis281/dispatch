import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "./app.js";
import { EventBus } from "./bus.js";
import { Store } from "./store/index.js";
import { captureLogs, type LogCapture } from "./log.js";
import { removeTemp } from "./temp.testkit.js";

/**
 * Real sockets on a real port: `inject` and `injectWS` go through a Duplexify
 * pair that cannot be reset, and the fault is about who listens to a TCP socket
 * between Node handing it over and the WebSocket library taking it.
 */
const dirs: string[] = [];
const clients: Socket[] = [];
let instance: Awaited<ReturnType<typeof buildApp>>;
let logs: LogCapture;
let accessToken: string;

/** Vitest's own listeners would report the crash as "unhandled" and not as this test's failure. */
let uncaught: Error[];
let savedListeners: NodeJS.UncaughtExceptionListener[];
const note = (err: Error): void => { uncaught.push(err); };

beforeEach(async () => {
  uncaught = [];
  savedListeners = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", note);

  const dir = await mkdtemp(join(tmpdir(), "dispatch-upgrade-"));
  dirs.push(dir);
  // No built client: with one, the static route takes every path there is, and
  // whether one is there depends on what was built before the tests ran.
  instance = await buildApp({ store: new Store(dir), bus: new EventBus(), clientDist: join(dir, "no-client"), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  }});
  const owner = await instance.inject({ method: "POST", url: "/api/auth/bootstrap",
    headers: { "x-dispatch-session": "refresh" },
    payload: { username: "Owner", password: "correct horse battery staple", canonicalUrl: "http://localhost" } });
  accessToken = (owner.json() as { accessToken: string }).accessToken;
  await instance.listen({ port: 0, host: "127.0.0.1" });
  logs = captureLogs();
});

afterEach(async () => {
  logs.restore();
  for (const client of clients.splice(0)) client.destroy();
  vi.restoreAllMocks();
  await instance.close();
  process.off("uncaughtException", note);
  for (const listener of savedListeners) process.on("uncaughtException", listener);
  await Promise.all(dirs.splice(0).map((dir) => removeTemp(dir)));
});

/** Ask for a WebSocket by hand, so the test can reset the connection at any point of it. */
async function askForUpgrade(path: string): Promise<Socket> {
  const { port } = instance.server.address() as AddressInfo;
  const client = connect(port, "127.0.0.1");
  clients.push(client);
  client.on("error", () => { /* the reset is the point */ });
  await new Promise<void>((resolve) => client.once("connect", () => resolve()));
  client.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
    `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`);
  return client;
}

const answerOf = (client: Socket): Promise<string> =>
  new Promise((resolve) => client.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").split("\r\n", 1)[0]!)));

const rows = (msg: string) => logs.records.filter((r) => r.scope === "ws" && r.msg === msg);

async function ticket(): Promise<string> {
  const reply = await instance.inject({ method: "POST", url: "/api/auth/ws-ticket",
    headers: { authorization: `Bearer ${accessToken}` } });
  return (reply.json() as { ticket: string }).ticket;
}

describe("a WebSocket upgrade", () => {
  it("that is reset while the gate is still checking it is a log row, not a crash", async () => {
    // Hold the gate where a stalled server holds it: after Node has handed the
    // socket over, before the WebSocket library has put a listener on it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const atTheGate = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(instance.auth, "authenticateWs").mockImplementation(async () => { reached(); await held; return null; });

    const client = await askForUpgrade("/ws?ticket=secret-ticket");
    await atTheGate;
    client.resetAndDestroy();
    await vi.waitFor(() => expect(uncaught.length + rows("connection lost before it was answered").length).toBeGreaterThan(0));
    release();

    expect(uncaught).toEqual([]);
    const [row] = rows("connection lost before it was answered");
    expect(row).toMatchObject({ level: "warn", path: "/ws", why: "ECONNRESET" });
    expect(row).toHaveProperty("ms");
    expect(JSON.stringify(logs.records)).not.toContain("secret-ticket");
  });

  it("that is refused says which path and why, and never the ticket", async () => {
    expect(await answerOf(await askForUpgrade("/ws"))).toContain("401");
    expect(await answerOf(await askForUpgrade("/ws?ticket=not.a.ticket"))).toContain("401");
    const good = await ticket();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    expect(await answerOf(await askForUpgrade(`/ws?ticket=${encodeURIComponent(good)}`))).toContain("401");

    await vi.waitFor(() => expect(rows("connection refused")).toHaveLength(3));
    expect(rows("connection refused").map((r) => [r.level, r.path, r.status, r.why])).toEqual([
      ["warn", "/ws", 401, "no ticket"],
      ["warn", "/ws", 401, "not a ticket from this server"],
      ["warn", "/ws", 401, "ticket expired"],
    ]);
    const written = JSON.stringify(logs.records);
    expect(written).not.toContain("not.a.ticket");
    expect(written).not.toContain(good);
  });

  it("that is refused is hung up on, so a reset afterwards reaches nobody and a shutdown does not wait for it", async () => {
    // The gate refuses before the WebSocket plugin has marked the request as its
    // own, so the plugin never closed these. Each stayed open, with nobody
    // listening, until the client reset it (a crash row) or the server was
    // killed for not stopping in time.
    // The last two never reach a route, so no hook runs for them either.
    for (const [path, status] of [["/ws", "401"], ["/nowhere", "404"], ["/%zz", "400"],
      [`/api/chats/${"x".repeat(300)}/browser/a/stream`, "414"]] as const) {
      const client = await askForUpgrade(path);
      const hungUp = new Promise<void>((resolve) => client.once("close", () => resolve()));
      expect(await answerOf(client), path).toContain(status);
      await Promise.race([hungUp,
        new Promise((_, no) => setTimeout(() => no(new Error(`the server never hung up on ${path}`)), 3_000))]);
    }
    expect(uncaught).toEqual([]);
  });

  it("cannot flood the log by asking for a different path each time", async () => {
    for (let i = 0; i < 5; i++) await answerOf(await askForUpgrade(`/api/made-up-${i}`));
    await vi.waitFor(() => expect(rows("connection refused").length).toBeGreaterThan(0));
    expect(rows("connection refused")).toHaveLength(1);
  });

  it("from a page of another site names the reason", async () => {
    const { port } = instance.server.address() as AddressInfo;
    const client = connect(port, "127.0.0.1");
    clients.push(client);
    client.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.example\r\nConnection: Upgrade\r\n` +
      `Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`);
    expect(await answerOf(client)).toContain("403");
    await vi.waitFor(() => expect(rows("connection refused")).toHaveLength(1));
    expect(rows("connection refused")[0]).toMatchObject({ path: "/ws", status: 403, why: "another site's page" });
  });

  it("that opened and is reset later is ordinary: nothing at warn, and no crash", async () => {
    // A laptop lid closing does this many times a day.
    const client = await askForUpgrade(`/ws?ticket=${encodeURIComponent(await ticket())}`);
    expect(await answerOf(client)).toContain("101");
    const gone = new Promise<void>((resolve) => {
      for (const ws of instance.websocketServer.clients) ws.once("close", () => resolve());
    });
    client.resetAndDestroy();
    await gone;
    expect(uncaught).toEqual([]);
    expect(logs.records.filter((r) => r.scope === "ws" && r.level === "warn")).toEqual([]);
  });

  it("is nobody's to answer once the server is closing, so nothing keeps listening for one", async () => {
    // With a listener left, Node hands the socket over and waits for an answer
    // that never comes, and the close waits with it.
    await instance.close();
    expect(instance.server.listenerCount("upgrade")).toBe(0);
  });
});
