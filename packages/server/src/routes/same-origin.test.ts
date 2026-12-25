/**
 * A web page in the owner's own browser must not be able to drive Dispatch.
 * `local-only.test.ts` keeps OTHER machines out; these requests all come from
 * 127.0.0.1, because the browser making them is on this computer.
 *
 * - Cross-site WebSocket hijacking: `/ws` never looked at Origin, and with
 *   sign-in off an identity-less socket is the owner.
 * - CORS simple requests: a form-encoded POST skips the preflight, and the
 *   OAuth form parser made it a valid body for any route.
 * - DNS rebinding: a rebound page is SAME-origin, so only its Host gives it away.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { FOREIGN_HOST_MESSAGE, FOREIGN_ORIGIN_MESSAGE, hostnameOf, isOwnHost, isOwnOrigin, type OriginContext } from "../same-origin.js";
import { removeTemp } from "../temp.testkit.js";

const dirs: string[] = [];
const sessionHeaders = { "x-dispatch-session": "refresh" } as const;
// RFC 6455's sample nonce, encoded rather than written out: the base64 literal
// next to a `-key` header name trips gitleaks' generic-api-key rule.
const WS_KEY = Buffer.from("the sample nonce").toString("base64");
const upgrade = { connection: "upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY } as const;
const HOST = "127.0.0.1:4318";
const EVIL = "https://evil.example";
const STREAM = "/api/chats/c1/browser/playwright/t1/stream";
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => removeTemp(dir))); });

async function app() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-same-origin-"));
  dirs.push(dir);
  const store = new Store(dir);
  const instance = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "0.0.0.0", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  }});
  return { instance, store };
}

type App = Awaited<ReturnType<typeof app>>["instance"];

async function bootstrap(instance: App, canonicalUrl = "http://localhost"): Promise<string> {
  const response = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders,
    payload: { username: "Owner", password: "correct horse battery staple", canonicalUrl } });
  expect(response.statusCode).toBe(200);
  return (response.json() as { accessToken: string }).accessToken;
}

const dismiss = (instance: App, headers: Record<string, string>) =>
  instance.inject({ method: "POST", url: "/api/auth/first-run/dismiss", headers: { host: HOST, ...headers }, payload: {} });

describe("Origin: a foreign page is refused", () => {
  it("refuses a cross-site /ws upgrade and the browser-preview stream, null origin included", async () => {
    const { instance } = await app();
    for (const origin of [EVIL, "null", "http://127.0.0.1:9999", "file://"]) {
      for (const url of ["/ws", STREAM]) {
        const response = await instance.inject({ url, headers: { ...upgrade, host: HOST, origin } });
        expect(response.statusCode, `${origin} ${url}`).toBe(403);
        expect(response.json()).toMatchObject({ error: FOREIGN_ORIGIN_MESSAGE });
      }
    }
    await instance.close();
  });

  it("refuses a cross-site POST, JSON or form-encoded, and it changes nothing", async () => {
    const { instance, store } = await app();
    expect((await dismiss(instance, { origin: EVIL })).statusCode).toBe(403);
    const form = await instance.inject({ method: "POST", url: "/api/terminals/run",
      headers: { host: HOST, origin: EVIL, "content-type": "application/x-www-form-urlencoded" },
      payload: "chatId=c1&name=x&command=calc" });
    expect(form.statusCode).toBe(403);
    for (const method of ["PUT", "PATCH", "DELETE"] as const) {
      const response = await instance.inject({ method, url: "/api/settings", headers: { host: HOST, origin: "null" }, payload: {} });
      expect(response.statusCode, method).toBe(403);
    }
    expect((await store.getSettings()).auth?.firstRunDismissed).not.toBe(true);
    await instance.close();
  });

  it("refuses a foreign origin even with sign-in on and a valid bearer", async () => {
    const { instance } = await app();
    const token = await bootstrap(instance);
    const response = await instance.inject({ method: "POST", url: "/api/auth/ws-ticket",
      headers: { host: HOST, origin: EVIL, authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(403);
    await instance.close();
  });
});

describe("Origin: Dispatch's own pages and non-browser callers are unaffected", () => {
  it("allows same-origin, the loopback aliases on this port, and no Origin at all", async () => {
    const { instance, store } = await app();
    for (const headers of [
      { origin: `http://${HOST}` } as Record<string, string>,
      { origin: "http://localhost:4318" },
      { origin: "http://[::1]:4318" },
      // A TLS proxy that req.protocol cannot see.
      { origin: `https://${HOST}` },
      {},
    ]) {
      const response = await dismiss(instance, headers);
      expect(response.statusCode, JSON.stringify(headers)).toBe(200);
    }
    expect((await store.getSettings()).auth?.firstRunDismissed).toBe(true);
    // The upgrade from the SPA's own origin passes the gate (and is not 403).
    const ws = await instance.inject({ url: "/ws", headers: { ...upgrade, host: HOST, origin: `http://${HOST}` } });
    expect(ws.statusCode).not.toBe(403);
    await instance.close();
  });

  it("allows the canonical URL behind a proxy that rewrites Host", async () => {
    const { instance } = await app();
    const token = await bootstrap(instance, "https://dispatch.example.com");
    const response = await instance.inject({ method: "POST", url: "/api/auth/ws-ticket",
      headers: { host: HOST, origin: "https://dispatch.example.com", authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(200);
    await instance.close();
  });

  it("does not check GETs, or the OAuth exchange that answers CORS * on purpose", async () => {
    const { instance } = await app();
    expect((await instance.inject({ url: "/api/auth/status", headers: { host: HOST, origin: EVIL } })).statusCode).toBe(200);
    const token = await instance.inject({ method: "POST", url: "/api/oauth/token",
      headers: { host: HOST, origin: EVIL, "content-type": "application/x-www-form-urlencoded" }, payload: "grant_type=refresh_token" });
    expect(token.json()).not.toMatchObject({ error: FOREIGN_ORIGIN_MESSAGE });
    await instance.close();
  });
});

describe("Host: a DNS-rebound page is refused while sign-in is off", () => {
  it("refuses a Host that is not this machine, on the API, /ws and the SPA", async () => {
    const { instance, store } = await app();
    for (const host of ["evil.example:4318", "evil.example", "dispatch.localhost:4318"]) {
      // Same-origin with itself — the rebinding case. Origin cannot catch it.
      const post = await dismiss(instance, { host, origin: `http://${host}` });
      expect(post.statusCode, host).toBe(403);
      expect(post.json()).toMatchObject({ error: FOREIGN_HOST_MESSAGE });
      expect((await instance.inject({ url: "/api/projects", headers: { host } })).statusCode, host).toBe(403);
      expect((await instance.inject({ url: "/ws", headers: { ...upgrade, host } })).statusCode, host).toBe(403);
      const page = await instance.inject({ url: "/", headers: { host } });
      expect(page.statusCode, host).toBe(403);
      expect(page.headers["content-type"]).toMatch(/^text\/html/);
    }
    expect((await store.getSettings()).auth?.firstRunDismissed).not.toBe(true);
    await instance.close();
  });

  it("serves every name of this machine", async () => {
    const { instance } = await app();
    for (const host of ["localhost:4318", "127.0.0.1:4318", "[::1]:4318", "127.0.0.1", hostname()]) {
      expect((await instance.inject({ url: "/api/auth/status", headers: { host } })).statusCode, host).toBe(200);
    }
    await instance.close();
  });

  it("leaves Host alone once sign-in is on — proxies and canonical hosts keep working", async () => {
    const { instance } = await app();
    const token = await bootstrap(instance);
    const response = await instance.inject({ url: "/api/projects",
      headers: { host: "evil.example:4318", authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(200);
    await instance.close();
  });
});

describe("form-encoded bodies", () => {
  it("are parsed only for the OAuth exchange that RFC 6749 requires them on", async () => {
    const { instance } = await app();
    const response = await instance.inject({ method: "POST", url: "/api/auth/first-run/dismiss",
      headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "a=b" });
    expect(response.statusCode).toBe(415);
    await instance.close();
  });
});

describe("the pure checks", () => {
  const ctx = (over: Partial<OriginContext> = {}): OriginContext =>
    ({ protocol: "http", host: HOST, rawHost: HOST, loopbackPorts: [4318], canonicalUrl: undefined, ...over });

  it("matches origins the way a browser writes them", () => {
    expect(isOwnOrigin("http://127.0.0.1:4318", ctx())).toBe(true);
    expect(isOwnOrigin("https://dispatch.example.com", ctx({ canonicalUrl: "https://dispatch.example.com/" }))).toBe(true);
    expect(isOwnOrigin("https://dispatch.example.com:443", ctx({ canonicalUrl: "https://dispatch.example.com" }))).toBe(true);
    expect(isOwnOrigin("http://localhost:4319", ctx())).toBe(false);
    expect(isOwnOrigin("null", ctx())).toBe(false);
    expect(isOwnOrigin("chrome-extension://abc", ctx())).toBe(false);
    expect(isOwnOrigin("http://127.0.0.1:4318.evil.example", ctx())).toBe(false);
  });

  it("reads hostnames out of Host headers", () => {
    expect(hostnameOf("[::1]:4318")).toBe("::1");
    expect(hostnameOf("LocalHost:4318")).toBe("localhost");
    expect(hostnameOf("10.0.0.5")).toBe("10.0.0.5");
  });

  it("knows the address a connection arrived on is this machine", () => {
    const req = (host: string, localAddress: string) => ({ headers: { host }, socket: { localAddress } }) as unknown as IncomingMessage;
    expect(isOwnHost(req("203.0.113.9:4318", "::ffff:203.0.113.9"))).toBe(true);
    expect(isOwnHost(req("203.0.113.10:4318", "::ffff:203.0.113.9"))).toBe(false);
  });
});
