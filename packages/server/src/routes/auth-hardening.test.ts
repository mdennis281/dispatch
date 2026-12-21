import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";

type App = Awaited<ReturnType<typeof buildApp>>;

const dirs: string[] = [];
const apps: App[] = [];
const sessionHeaders = { "x-dispatch-session": "refresh" } as const;
const ua = "Mozilla/5.0 Chrome/126.0 Windows NT 10.0";
const password = "correct horse battery staple";

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((a) => a.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })));
});

/** Two instances over one config dir — the stable/dev pair — so auth.json is shared. */
async function pairedApps() {
  const root = await mkdtemp(join(tmpdir(), "dispatch-auth-hardening-"));
  dirs.push(root);
  const configDir = join(root, "config");
  await mkdir(configDir);
  const make = async (name: string) => {
    const dataDir = join(root, name);
    await mkdir(dataDir);
    const instance = await buildApp({ store: new Store(dataDir, configDir), bus: new EventBus(), config: {
      port: 0, host: "127.0.0.1", dataDir, configDir, maxActiveSessions: 1, idleSessionMinutes: 30,
    }});
    apps.push(instance);
    return instance;
  };
  return { one: await make("one"), two: await make("two") };
}

// Independent RFC 6238 implementation, deliberately NOT imported from the
// service: the replay test has to be runnable against code that predates any
// helper the fix might add.
function totpAt(secret: string, step: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.replace(/=+$/, "").toUpperCase()]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const value = hmac.readUInt32BE(offset) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}

const STEP_MS = 30_000;
/** Pin Date (only Date — fs and sockets keep real timers) a few seconds into `step`. */
function atStep(step: number) { vi.setSystemTime(step * STEP_MS + 5_000); }

// Loopback: with sign-in off the server refuses every other peer, first-owner
// setup included (local-only.ts), so the owner is created at the machine.
async function bootstrap(instance: App, remoteAddress = "127.0.0.1") {
  const response = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", remoteAddress,
    headers: { "user-agent": ua, ...sessionHeaders },
    payload: { username: "Owner", password, canonicalUrl: "http://localhost" } });
  expect(response.statusCode).toBe(200);
  return (response.json() as { accessToken: string }).accessToken;
}

function login(instance: App, remoteAddress: string, body: { password?: string; totp?: string } = {}) {
  return instance.inject({ method: "POST", url: "/api/auth/login", remoteAddress,
    headers: { "user-agent": ua, ...sessionHeaders },
    payload: { username: "owner", password, ...body } });
}

describe("TOTP replay protection", () => {
  it("accepts each time-step at most once, even via a second instance re-reading auth.json", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Math.floor(Date.now() / STEP_MS);
    atStep(base);
    const { one, two } = await pairedApps();
    const token = await bootstrap(one);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", ...sessionHeaders };
    const begin = await one.inject({ method: "POST", url: "/api/auth/totp/begin", headers });
    const { secret } = begin.json() as { secret: string };
    const enrol = await one.inject({ method: "POST", url: "/api/auth/totp/confirm", headers,
      payload: { code: totpAt(secret, base) } });
    expect(enrol.statusCode).toBe(200);

    // The code that confirmed enrolment was shown on screen; it must not then
    // double as a login.
    expect((await login(one, "10.0.0.1", { totp: totpAt(secret, base) })).statusCode).toBe(401);

    atStep(base + 1);
    const code = totpAt(secret, base + 1);
    expect((await login(one, "10.0.0.1", { totp: code })).statusCode).toBe(200);
    // Same code, same window: the replay.
    expect((await login(one, "10.0.0.1", { totp: code })).statusCode).toBe(401);
    // ...and through the OTHER instance sharing auth.json — the accepted step
    // is persisted, not held in one process's memory.
    expect((await login(two, "10.0.0.2", { totp: code })).statusCode).toBe(401);

    // A strictly later step is still fine, including one inside the +1 drift
    // window (the authenticator's clock running slightly fast).
    expect((await login(two, "10.0.0.2", { totp: totpAt(secret, base + 2) })).statusCode).toBe(200);
    // ...after which the earlier, still-in-window step is spent too.
    expect((await login(one, "10.0.0.1", { totp: code })).statusCode).toBe(401);

    atStep(base + 3);
    expect((await login(one, "10.0.0.1", { totp: totpAt(secret, base + 3) })).statusCode).toBe(200);
  });
});

describe("login rate limiting", () => {
  it("an attacker exhausting a username from one IP does not lock out the owner on another", async () => {
    const { one } = await pairedApps();
    await bootstrap(one);
    for (let i = 0; i < 8; i++) {
      expect((await login(one, "203.0.113.66", { password: "wrong password guess" })).statusCode).toBe(401);
    }
    expect((await login(one, "203.0.113.66", { password: "wrong password guess" })).statusCode).toBe(429);
    // The attacker is cut off even with the right password...
    expect((await login(one, "203.0.113.66")).statusCode).toBe(429);
    // ...but the real owner, elsewhere, is not.
    expect((await login(one, "10.0.0.1")).statusCode).toBe(200);
  });

  it("still trips a per-username ceiling against guessing spread across many IPs", async () => {
    const { one } = await pairedApps();
    await bootstrap(one);
    // The real ceiling is sized to need several IPs' worth of sustained
    // guessing; shrink it so the test does not run hundreds of Argon2 hashes.
    (one.auth as unknown as { loginLimits: { perUser: { max: number } } }).loginLimits.perUser.max = 5;
    for (let i = 0; i < 5; i++) {
      expect((await login(one, `198.51.100.${i + 1}`, { password: "wrong password guess" })).statusCode).toBe(401);
    }
    expect((await login(one, "198.51.100.99", { password: "wrong password guess" })).statusCode).toBe(429);
    // A different username is unaffected by that account's ceiling.
    const other = await one.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "198.51.100.100",
      headers: { "user-agent": ua, ...sessionHeaders }, payload: { username: "someone-else", password } });
    expect(other.statusCode).toBe(401);
  });
});
