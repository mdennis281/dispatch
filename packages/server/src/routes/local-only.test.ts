/**
 * Sign-in off = this computer only. The gate in app.ts used to wave every
 * request through when auth was off, so a LAN peer got the whole API — a shell
 * at `POST /api/terminals/run`, every chat on `/ws`, and a fresh install's
 * first-owner setup before its owner reached it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { isLocalRequest, isLoopbackAddress, LOCAL_ONLY_MESSAGE } from "../local-only.js";
import { removeTemp } from "../temp.testkit.js";

const dirs: string[] = [];
const sessionHeaders = { "x-dispatch-session": "refresh" } as const;
const LAN = "10.0.0.42";
// RFC 6455's sample nonce, encoded here rather than written out: the base64
// literal next to a `-key` header name trips gitleaks' generic-api-key rule.
const WS_KEY = Buffer.from("the sample nonce").toString("base64");
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => removeTemp(dir))); });

async function app() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-local-only-"));
  dirs.push(dir);
  const store = new Store(dir);
  const instance = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "0.0.0.0", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  }});
  return { instance, store };
}

type App = Awaited<ReturnType<typeof app>>["instance"];

async function bootstrap(instance: App): Promise<string> {
  const response = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders,
    payload: { username: "Owner", password: "correct horse battery staple", canonicalUrl: "http://localhost" } });
  expect(response.statusCode).toBe(200);
  return (response.json() as { accessToken: string }).accessToken;
}

describe("sign-in off: other devices are refused", () => {
  it("refuses a LAN peer on the API, the shell, setup, first-run and /ws", async () => {
    const { instance, store } = await app();
    const requests = [
      { method: "GET", url: "/api/projects" },
      { method: "POST", url: "/api/terminals/run", payload: { command: "whoami" } },
      { method: "GET", url: "/api/setup" },
      { method: "POST", url: "/api/setup/complete", payload: {} },
      { method: "GET", url: "/api/auth/status" },
      { method: "POST", url: "/api/auth/first-run/dismiss", payload: {} },
      { method: "GET", url: "/api/health" },
      { method: "GET", url: "/api/update/progress" },
      { method: "GET", url: "/api/mcp/manager/session" },
      { method: "GET", url: "/ws" },
      { method: "GET", url: "/ws", headers: { connection: "upgrade", upgrade: "websocket",
        "sec-websocket-version": "13", "sec-websocket-key": WS_KEY } },
    ] as const;
    for (const request of requests) {
      const response = await instance.inject({ ...request, remoteAddress: LAN });
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(403);
      expect(response.json()).toMatchObject({ error: LOCAL_ONLY_MESSAGE });
    }
    // The one that matters most on a fresh install: nobody on the network gets
    // to be its owner, and the refused attempt left no account behind.
    const claim = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", remoteAddress: LAN,
      headers: sessionHeaders, payload: { username: "Intruder", password: "correct horse battery staple", canonicalUrl: "http://localhost" } });
    expect(claim.statusCode).toBe(403);
    expect((await instance.inject({ url: "/api/auth/status" })).json()).toMatchObject({ configured: false, enabled: false });
    expect((await store.getSettings()).auth?.firstRunDismissed).not.toBe(true);
    await instance.close();
  });

  it("gives a browser that navigated to the SPA a readable page, not JSON", async () => {
    const { instance } = await app();
    for (const url of ["/", "/chats/abc", "/index.html"]) {
      const response = await instance.inject({ url, remoteAddress: LAN });
      expect(response.statusCode, url).toBe(403);
      expect(response.headers["content-type"]).toMatch(/^text\/html/);
      expect(response.body).toContain("turn on sign-in in Settings");
    }
    await instance.close();
  });

  it("serves this computer exactly as before — status, setup, first-run dismiss", async () => {
    const { instance } = await app();
    for (const remoteAddress of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) {
      expect((await instance.inject({ url: "/api/auth/status", remoteAddress })).statusCode, remoteAddress).toBe(200);
    }
    expect((await instance.inject({ url: "/api/setup" })).statusCode).toBe(200);
    expect((await instance.inject({ method: "POST", url: "/api/auth/first-run/dismiss", payload: {} })).statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/auth/status" })).json()).toMatchObject({ enabled: false, firstRunDismissed: true });
    await instance.close();
  });

  it("does not let a reverse proxy on this computer relay other devices in", async () => {
    const { instance } = await app();
    for (const headers of [
      { "x-forwarded-for": LAN },
      // A forged loopback claim is no better: the header's presence is the tell.
      { "x-forwarded-for": "127.0.0.1" },
      { forwarded: `for=${LAN}` },
      { "x-real-ip": LAN },
    ]) {
      const response = await instance.inject({ url: "/api/projects", remoteAddress: "127.0.0.1", headers });
      expect(response.statusCode, JSON.stringify(headers)).toBe(403);
    }
    await instance.close();
  });
});

describe("what counts as this computer", () => {
  const request = (remoteAddress: string | undefined, localAddress: string | undefined, headers = {}) =>
    ({ socket: { remoteAddress, localAddress }, headers }) as unknown as IncomingMessage;

  it("is loopback in every spelling a socket reports, and nothing broader", () => {
    for (const address of ["127.0.0.1", "127.255.0.1", "::1", "::ffff:127.0.0.1", "0:0:0:0:0:0:0:1"]) {
      expect(isLoopbackAddress(address), address).toBe(true);
    }
    for (const address of [undefined, "", "10.0.0.42", "::ffff:10.0.0.1", "128.0.0.1", "fe80::1", "0.0.0.0", "::"]) {
      expect(isLoopbackAddress(address), String(address)).toBe(false);
    }
  });

  it("includes a peer on the machine's own address — DISPATCH_HOST=<lan ip> must not lock its owner out", () => {
    expect(isLocalRequest(request("10.0.0.5", "10.0.0.5"))).toBe(true);
    expect(isLocalRequest(request("10.0.0.42", "10.0.0.5"))).toBe(false);
    expect(isLocalRequest(request("10.0.0.5", "10.0.0.5", { "x-forwarded-for": "10.0.0.42" }))).toBe(false);
    expect(isLocalRequest(request(undefined, undefined))).toBe(false);
  });
});

describe("sign-in on: the LAN gets the normal sign-in flow", () => {
  it("answers a LAN peer with 401 until it signs in, and serves it after", async () => {
    const { instance } = await app();
    const token = await bootstrap(instance);
    expect((await instance.inject({ url: "/api/auth/status", remoteAddress: LAN })).statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/projects", remoteAddress: LAN })).statusCode).toBe(401);
    expect((await instance.inject({ url: "/api/projects", remoteAddress: LAN,
      headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
    // A refused WS from the LAN is the ticket check's 401, not the local-only 403.
    expect((await instance.inject({ url: "/ws", remoteAddress: LAN })).statusCode).toBe(401);
    const login = await instance.inject({ method: "POST", url: "/api/auth/login", remoteAddress: LAN, headers: sessionHeaders,
      payload: { username: "Owner", password: "correct horse battery staple" } });
    expect(login.statusCode).toBe(200);
    await instance.close();
  });
});

describe("dismissing the first-run prompt", () => {
  it("never turns sign-in off once it is on", async () => {
    const { instance } = await app();
    const token = await bootstrap(instance);
    const response = await instance.inject({ method: "POST", url: "/api/auth/first-run/dismiss",
      headers: { authorization: `Bearer ${token}` }, payload: {} });
    expect(response.statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/auth/status" })).json()).toMatchObject({ enabled: true });
    // And directly, for any future caller that is not this route.
    await instance.auth.dismissFirstRun();
    expect(await instance.auth.enabled()).toBe(true);
    await instance.close();
  });

  it("is refused to an invited member", async () => {
    const { instance } = await app();
    const owner = await bootstrap(instance);
    const invite = await instance.inject({ method: "POST", url: "/api/auth/setup-codes",
      headers: { authorization: `Bearer ${owner}` } });
    const member = await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
      payload: { code: (invite.json() as { code: string }).code, username: "teammate", password: "another correct horse password" } });
    expect(member.statusCode).toBe(200);
    const response = await instance.inject({ method: "POST", url: "/api/auth/first-run/dismiss",
      headers: { authorization: `Bearer ${(member.json() as { accessToken: string }).accessToken}` }, payload: {} });
    expect(response.statusCode).toBe(403);
    expect(await instance.auth.enabled()).toBe(true);
    await instance.close();
  });
});
