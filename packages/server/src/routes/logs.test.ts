/**
 * `/api/logs` — the viewer's half of the server log. Owner only, through the
 * REAL gate: a viewer is refused by viewer-policy before the handler runs, a
 * member by the handler's role check, an integration token by the gate's
 * surface confinement. And what it serves is what the CLI reads, file for file.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LOG_LEVEL_OVERRIDE_FILE, SERVER_LOG_FILE, type LogRecord } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { resetLoggingForTest } from "../log.js";

type App = Awaited<ReturnType<typeof buildApp>>;

const dirs: string[] = [];
const apps: App[] = [];
const sessionHeaders = { "x-dispatch-session": "refresh" } as const;
const password = "correct horse battery staple";
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

afterEach(async () => {
  resetLoggingForTest({});
  await Promise.all(apps.splice(0).map((a) => a.close()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })));
});

async function app() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-logs-route-"));
  dirs.push(dir);
  const instance = await buildApp({ store: new Store(dir), bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  apps.push(instance);
  return { instance, dir };
}

const rec = (i: number, over: Partial<LogRecord> = {}): LogRecord => ({
  time: new Date(Date.now() - (10 - i) * 1_000).toISOString(), level: "info", scope: "x", msg: `m${i}`, pid: 1, ...over,
});

async function seed(dir: string): Promise<void> {
  await writeFile(join(dir, SERVER_LOG_FILE), [
    rec(0), rec(1, { level: "warn", chatId: "c1" }), rec(2, { level: "error", scope: "exec", reqId: "3f9a2b1c0d" }),
  ].map((r) => `${JSON.stringify(r)}\n`).join(""));
}

async function bootstrap(instance: App): Promise<string> {
  const res = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders,
    payload: { username: "owner", password, canonicalUrl: "http://localhost" } });
  expect(res.statusCode).toBe(200);
  return (res.json() as { accessToken: string }).accessToken;
}

async function invite(instance: App, ownerToken: string, username: string, role: string): Promise<string> {
  const code = await instance.inject({ method: "POST", url: "/api/auth/setup-codes", headers: bearer(ownerToken),
    payload: { role } });
  expect(code.statusCode).toBe(200);
  const redeemed = await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
    payload: { code: (code.json() as { code: string }).code, username, password } });
  expect(redeemed.statusCode).toBe(200);
  return (redeemed.json() as { accessToken: string }).accessToken;
}

describe("/api/logs", () => {
  it("serves the log with the CLI's filters, newest matches oldest first, and a cursor to tail from", async () => {
    const { instance, dir } = await app();
    await seed(dir);
    const all = await instance.inject({ method: "GET", url: "/api/logs" });
    expect(all.statusCode).toBe(200);
    const body = all.json() as { records: LogRecord[]; cursor: string; dataDir: string };
    expect(body.records.map((r) => r.msg)).toEqual(["m0", "m1", "m2"]);
    expect(body.dataDir).toBe(dir);

    const warn = await instance.inject({ method: "GET", url: "/api/logs?level=warn&scope=exec" });
    expect((warn.json() as { records: LogRecord[] }).records.map((r) => r.msg)).toEqual(["m2"]);
    const chat = await instance.inject({ method: "GET", url: "/api/logs?chat=c1&since=1h" });
    expect((chat.json() as { records: LogRecord[] }).records.map((r) => r.msg)).toEqual(["m1"]);

    const req = await instance.inject({ method: "GET", url: "/api/logs?req=3f9a2b1c0d" });
    expect((req.json() as { records: LogRecord[] }).records.map((r) => r.msg)).toEqual(["m2"]);

    // The live tail: nothing new, then exactly what was appended.
    const empty = await instance.inject({ method: "GET", url: `/api/logs?after=${encodeURIComponent(body.cursor)}` });
    expect((empty.json() as { records: LogRecord[] }).records).toEqual([]);
    await writeFile(join(dir, SERVER_LOG_FILE), `${JSON.stringify(rec(3))}\n`, { flag: "a" });
    const tail = await instance.inject({ method: "GET", url: `/api/logs?after=${encodeURIComponent(body.cursor)}` });
    expect((tail.json() as { records: LogRecord[] }).records.map((r) => r.msg)).toEqual(["m3"]);
  });

  it("refuses a malformed filter with 400 rather than guessing", async () => {
    const { instance } = await app();
    expect((await instance.inject({ method: "GET", url: "/api/logs?level=loud" })).statusCode).toBe(400);
    expect((await instance.inject({ method: "GET", url: "/api/logs?since=whenever" })).statusCode).toBe(400);
  });

  it("raises and clears the level at runtime, persisting to the override file the CLI also writes", async () => {
    const { instance, dir } = await app();
    const put = await instance.inject({ method: "PUT", url: "/api/logs/level", payload: { spec: "info,exec=debug", forMs: 60_000 } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ effective: "info,exec=debug", override: { spec: "info,exec=debug" } });
    expect(existsSync(join(dir, LOG_LEVEL_OVERRIDE_FILE))).toBe(true);
    const bad = await instance.inject({ method: "PUT", url: "/api/logs/level", payload: { spec: "loud" } });
    expect(bad.statusCode).toBe(400);
    const cleared = await instance.inject({ method: "PUT", url: "/api/logs/level", payload: { spec: null } });
    expect(cleared.json()).toMatchObject({ effective: "info" });
    expect(existsSync(join(dir, LOG_LEVEL_OVERRIDE_FILE))).toBe(false);
  });

  it("is the owner's alone: viewer, member and integration token are all refused", async () => {
    const { instance, dir } = await app();
    await seed(dir);
    const owner = await bootstrap(instance);
    const viewer = await invite(instance, owner, "viewer", "viewer");
    const member = await invite(instance, owner, "member", "member");

    expect((await instance.inject({ method: "GET", url: "/api/logs", headers: bearer(owner) })).statusCode).toBe(200);
    for (const url of ["/api/logs", "/api/logs/level", "/api/logs/files"]) {
      const asViewer = await instance.inject({ method: "GET", url, headers: bearer(viewer) });
      expect(asViewer.statusCode, `viewer ${url}`).toBe(403);
      const asMember = await instance.inject({ method: "GET", url, headers: bearer(member) });
      expect(asMember.statusCode, `member ${url}`).toBe(403);
    }
    const memberPut = await instance.inject({ method: "PUT", url: "/api/logs/level", headers: bearer(member),
      payload: { spec: "debug" } });
    expect(memberPut.statusCode).toBe(403);

    const minted = await instance.inject({ method: "POST", url: "/api/auth/tokens", headers: bearer(owner),
      payload: { name: "bot", scopes: ["chats:read"] } });
    expect(minted.statusCode, minted.body).toBe(200);
    const token = (minted.json() as { token: string }).token;
    const asToken = await instance.inject({ method: "GET", url: "/api/logs", headers: bearer(token) });
    expect(asToken.statusCode).toBe(403);
  });
});
