/**
 * `/api/client-errors` through the REAL gate: who may post, and how much of it is
 * written down when a browser does not stop.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CLIENT_ERROR_MAX_BYTES, CLIENT_ERROR_PATH } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { captureLogs, resetLoggingForTest } from "../log.js";
import { REPORTS_PER_HOUR, REPORTS_PER_HOUR_IN_ALL, REPORTS_PER_MINUTE, ReportBudget } from "./client-errors.js";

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

async function app(): Promise<App> {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-client-errors-"));
  dirs.push(dir);
  const instance = await buildApp({ store: new Store(dir), bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  apps.push(instance);
  return instance;
}

const crash = { kind: "error", name: "TypeError", message: "x is undefined", view: "chat" };
const post = (instance: App, payload: object, headers: Record<string, string> = {}) =>
  instance.inject({ method: "POST", url: CLIENT_ERROR_PATH, headers, payload });

describe("POST /api/client-errors", () => {
  it("takes a report from a viewer, and from nobody who is not signed in", async () => {
    const instance = await app();
    const owner = (await instance.inject({ method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders,
      payload: { username: "owner", password, canonicalUrl: "http://localhost" } })).json() as { accessToken: string };
    const invite = (await instance.inject({ method: "POST", url: "/api/auth/setup-codes", headers: bearer(owner.accessToken),
      payload: { role: "viewer" } })).json() as { code: string };
    const viewer = (await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
      payload: { code: invite.code, username: "viewer", password } })).json() as { accessToken: string };
    const token = (await instance.inject({ method: "POST", url: "/api/auth/tokens", headers: bearer(owner.accessToken),
      payload: { name: "x", scopes: ["chats:read"] } })).json() as { token: string };

    const logs = captureLogs({ level: "debug" });
    expect((await post(instance, crash)).statusCode).toBe(401);
    expect((await post(instance, crash, bearer(token.token))).statusCode).toBe(403);
    expect(logs.records.filter((r) => r.scope === "client")).toHaveLength(0);
    expect((await post(instance, crash, { ...bearer(viewer.accessToken), "user-agent": "TestBrowser/1" })).statusCode).toBe(204);
    expect(logs.records.filter((r) => r.scope === "client")).toMatchObject([
      { level: "error", msg: "uncaught error", role: "viewer", browser: "TestBrowser/1", view: "chat" },
    ]);
    logs.restore();
  });

  it("stops writing a browser that does not stop, without saying so in the log each time", async () => {
    const instance = await app();
    const logs = captureLogs({ level: "debug" });
    for (let i = 0; i < REPORTS_PER_MINUTE + 15; i++) expect((await post(instance, crash)).statusCode).toBe(204);
    logs.restore();
    expect(logs.records.filter((r) => r.scope === "client")).toHaveLength(REPORTS_PER_MINUTE);
    expect(logs.records.filter((r) => r.scope === "http")).toHaveLength(0);
  });

  // Two tabs that load after a server change can send this many between them, and the
  // crash one of the changes causes comes right after.
  it("still writes a crash when responses of another shape have used up their own number", async () => {
    const instance = await app();
    const logs = captureLogs({ level: "debug" });
    const response = { kind: "response", name: "UnexpectedResponse", message: "GET /api/projects [].id: invalid_type" };
    for (let i = 0; i < REPORTS_PER_MINUTE + 5; i++) await post(instance, response);
    await post(instance, { ...crash, kind: "render" });
    logs.restore();
    const written = logs.records.filter((r) => r.scope === "client").map((r) => r.msg);
    expect(written).toEqual([...Array(REPORTS_PER_MINUTE).fill("unexpected response"), "render failed"]);
  });

  it("refuses a body that is no report, and one far over the size the app sends", async () => {
    const instance = await app();
    expect((await post(instance, { kind: "other" })).statusCode).toBe(400);
    expect((await post(instance, { ...crash, stack: "x".repeat(CLIENT_ERROR_MAX_BYTES) })).statusCode).toBe(413);
  });
});

describe("ReportBudget", () => {
  const SECOND = 1_000;

  it("says how many were dropped on the next one it lets through", () => {
    const budget = new ReportBudget();
    for (let i = 0; i < REPORTS_PER_MINUTE; i++) expect(budget.admit("a", i)).toEqual({ ok: true, dropped: 0 });
    for (let i = 0; i < 5; i++) expect(budget.admit("a", 100).ok).toBe(false);
    expect(budget.admit("b", 100)).toEqual({ ok: true, dropped: 0 });
    expect(budget.admit("a", 61 * SECOND)).toEqual({ ok: true, dropped: 5 });
    expect(budget.admit("a", 61 * SECOND)).toEqual({ ok: true, dropped: 0 });
  });

  it("holds one person to an hourly number, and everybody together to another", () => {
    const budget = new ReportBudget();
    const kept = (who: string) => {
      let n = 0;
      for (let t = 0; t < 3_500; t += 6) if (budget.admit(who, t * SECOND).ok) n++;
      return n;
    };
    expect(["a", "b", "c", "d"].map(kept)).toEqual([
      REPORTS_PER_HOUR, REPORTS_PER_HOUR, REPORTS_PER_HOUR, REPORTS_PER_HOUR_IN_ALL - 3 * REPORTS_PER_HOUR,
    ]);
    expect(budget.admit("d", 8_000 * SECOND).ok).toBe(true);
  });
});
