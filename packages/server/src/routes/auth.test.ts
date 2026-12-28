import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { StateDb } from "../store/db.js";
import { markMigration } from "../store/db.testkit.js";
import { matchTotpStep } from "../services/auth.js";
import { normalizeUserAgent } from "../services/browser-binding.js";
import { captureLogs } from "../log.js";
import { removeTemp } from "../temp.testkit.js";

const dirs: string[] = [];
const sessionHeaders = { "x-dispatch-session": "refresh" } as const;
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map((dir) => removeTemp(dir))); });

async function app() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-auth-"));
  dirs.push(dir);
  const store = new Store(dir);
  const instance = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  }});
  return { instance, store, dir };
}

async function pairedApps() {
  const root = await mkdtemp(join(tmpdir(), "dispatch-auth-paired-"));
  dirs.push(root);
  const configDir = join(root, "config");
  const dataOne = join(root, "stable-data");
  const dataTwo = join(root, "dev-data");
  await Promise.all([mkdir(configDir), mkdir(dataOne), mkdir(dataTwo)]);
  const make = async (dataDir: string) => {
    const store = new Store(dataDir, configDir);
    const instance = await buildApp({ store, bus: new EventBus(), config: {
      port: 0, host: "127.0.0.1", dataDir, configDir, maxActiveSessions: 1, idleSessionMinutes: 30,
    }});
    return { store, instance };
  };
  const one = await make(dataOne);
  const two = await make(dataTwo);
  return { one, two, configDir };
}

async function bootstrap(instance: Awaited<ReturnType<typeof buildApp>>, ua = "Mozilla/5.0 Chrome/126.0 Windows NT 10.0") {
  const response = await instance.inject({ method: "POST", url: "/api/auth/bootstrap",
    headers: { "user-agent": ua, ...sessionHeaders }, payload: {
      username: "Owner", password: "correct horse battery staple", canonicalUrl: "http://localhost",
    }});
  expect(response.statusCode).toBe(200);
  return { body: response.json() as { accessToken: string }, cookie: response.headers["set-cookie"] as string };
}

function rawCookie(header: string): string {
  return decodeURIComponent(header.split(";", 1)[0]!.split("=").slice(1).join("="));
}

describe("optional authentication", () => {
  it("normalizes browser families without duplicating their major version", () => {
    expect(normalizeUserAgent("Mozilla/5.0 Windows NT 10.0 Chrome/126.0 Edg/126.0")).toBe("edge/126|windows|desktop");
    expect(normalizeUserAgent("Mozilla/5.0 iPhone Version/17.5 Mobile Safari/604.1")).toBe("safari/17|ios|mobile");
  });

  it("rejects cookie-issuing authentication requests without the CSRF header", async () => {
    const { instance } = await app();
    const response = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", payload: {
      username: "Owner", password: "correct horse battery staple", canonicalUrl: "http://localhost",
    }});
    expect(response.statusCode).toBe(403);
    expect((await instance.inject({ url: "/api/auth/status" })).json()).toMatchObject({ configured: false, enabled: false });
    await instance.close();
  });

  it("coalesces and briefly caches auth-setting reads used by request and socket guards", async () => {
    const { instance, store } = await app();
    const getSettings = vi.spyOn(store, "getSettings");
    await Promise.all([instance.auth.enabled(), instance.auth.enabled(), instance.auth.enabled()]);
    await instance.auth.enabled();
    expect(getSettings).toHaveBeenCalledTimes(1);
    await instance.close();
  });

  it("accepts RFC-compatible TOTP codes within the clock-skew window", () => {
    // RFC 6238 vector: T=59s is time-step 1. Pinning the step (not just a
    // match) matters because login refuses any step <= the last one accepted.
    expect(matchTotpStep("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "287082", 59_000)).toBe(1);
    expect(matchTotpStep("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "000000", 59_000)).toBeNull();
  });
  it("treats a missing auth config as disabled for backward-compatible upgrades", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dispatch-auth-upgrade-"));
    dirs.push(dir);
    await writeFile(join(dir, "config.json"), JSON.stringify({ theme: "dark" }));
    const store = new Store(dir);
    const instance = await buildApp({ store, bus: new EventBus(), config: {
      port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
    }});
    expect((await store.getSettings()).auth).toBeUndefined();
    expect((await instance.inject({ url: "/api/projects" })).statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/auth/status" })).json()).toMatchObject({
      enabled: false, configured: false, firstRunDismissed: true,
    });
    await instance.close();
  });

  // A root holding only `runners.json` used to be the canonical "this is an
  // upgrade, not a fresh install" case. It is now ALSO the canonical un-migrated
  // store, so it has to answer both questions — hence the pair below.
  it("refuses to boot a legacy root that was never migrated to SQLite", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dispatch-auth-legacy-unmigrated-"));
    dirs.push(dir);
    await writeFile(join(dir, "runners.json"), "[]");
    const store = new Store(dir);
    // Refusing beats auto-migrating: this is a minute of work on data the user
    // has no second copy of, and a silent pause at boot is the worst way to
    // learn it happened. The message has to name the script that does it.
    await expect(
      buildApp({ store, bus: new EventBus(), config: {
        port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
      }}),
    ).rejects.toThrow(/app:migrate-store/);
  });

  it("treats a MIGRATED legacy root as an existing install", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dispatch-auth-legacy-upgrade-"));
    dirs.push(dir);
    // What a migrated store looks like: the database exists AND carries the
    // completed-and-verified marker, while the JSONL tree is still there because
    // it is the documented rollback path (`--prune` is opt-in and separate).
    // The marker is not decoration — without it the guard treats the database as
    // a half-finished migration, which is exactly what it should do.
    await writeFile(join(dir, "runners.json"), "[]");
    const db = new StateDb(dir);
    db.open();
    db.close();
    markMigration(dir, { complete: true });

    const store = new Store(dir);
    const instance = await buildApp({ store, bus: new EventBus(), config: {
      port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
    }});
    expect((await instance.inject({ url: "/api/auth/status" })).json()).toMatchObject({
      enabled: false, firstRunDismissed: true,
    });
    await instance.close();
  });

  it("offers the dismissible auth choice on a genuinely fresh install", async () => {
    const { instance } = await app();
    expect((await instance.inject({ url: "/api/auth/status" })).json()).toMatchObject({
      enabled: false, configured: false, firstRunDismissed: false,
    });
    await instance.close();
  });

  it("serializes concurrent bootstrap attempts so exactly one owner exists", async () => {
    const { instance, dir } = await app();
    const attempt = (username: string) => instance.inject({ method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders, payload: {
      username, password: "correct horse battery staple", canonicalUrl: "http://localhost",
    }});
    const responses = await Promise.all([attempt("owner-one"), attempt("owner-two")]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const stored = JSON.parse(await readFile(join(dir, "auth.json"), "utf8")) as { users: Array<{ owner: boolean }> };
    expect(stored.users).toHaveLength(1);
    expect(stored.users.filter((user) => user.owner)).toHaveLength(1);
    await instance.close();
  });

  it("serializes bootstrap across stable and dev instances sharing config", async () => {
    const { one, two, configDir } = await pairedApps();
    const attempt = (instance: typeof one.instance, username: string) => instance.inject({
      method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders, payload: {
        username, password: "correct horse battery staple", canonicalUrl: "http://localhost",
      },
    });
    const responses = await Promise.all([attempt(one.instance, "stable-owner"), attempt(two.instance, "dev-owner")]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const stored = JSON.parse(await readFile(join(configDir, "auth.json"), "utf8")) as { users: Array<{ owner: boolean }> };
    expect(stored.users).toHaveLength(1);
    await Promise.all([one.instance.close(), two.instance.close()]);
  });

  it("reloads and preserves concurrent shared identity mutations across instances", async () => {
    const { one, two } = await pairedApps();
    const ownerOne = await bootstrap(one.instance);
    const ownerTwo = await two.instance.inject({ method: "POST", url: "/api/auth/login", headers: sessionHeaders, payload: {
      username: "owner", password: "correct horse battery staple",
    }});
    expect(ownerTwo.statusCode).toBe(200);
    const ownerTwoToken = (ownerTwo.json() as { accessToken: string }).accessToken;
    const [inviteOne, inviteTwo] = await Promise.all([
      one.instance.inject({ method: "POST", url: "/api/auth/setup-codes",
        headers: { authorization: `Bearer ${ownerOne.body.accessToken}` } }),
      two.instance.inject({ method: "POST", url: "/api/auth/setup-codes",
        headers: { authorization: `Bearer ${ownerTwoToken}` } }),
    ]);
    expect([inviteOne.statusCode, inviteTwo.statusCode]).toEqual([200, 200]);
    const [memberOne, memberTwo] = await Promise.all([
      one.instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders, payload: {
        code: (inviteOne.json() as { code: string }).code, username: "stable-member", password: "another correct horse password",
      }}),
      two.instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders, payload: {
        code: (inviteTwo.json() as { code: string }).code, username: "dev-member", password: "another correct horse password",
      }}),
    ]);
    expect([memberOne.statusCode, memberTwo.statusCode]).toEqual([200, 200]);
    const list = async (instance: typeof one.instance, token: string) => instance.inject({ url: "/api/auth/users",
      headers: { authorization: `Bearer ${token}` } });
    expect((await list(one.instance, ownerOne.body.accessToken)).json()).toHaveLength(3);
    expect((await list(two.instance, ownerTwoToken)).json()).toHaveLength(3);

    const memberTwoToken = (memberTwo.json() as { accessToken: string }).accessToken;
    const memberOneToken = (memberOne.json() as { accessToken: string }).accessToken;
    const resetIdentity = await two.instance.auth.authenticateAccess(memberTwoToken);
    const deleteIdentity = await one.instance.auth.authenticateAccess(memberOneToken);
    const users = (await list(one.instance, ownerOne.body.accessToken)).json() as Array<{ id: string; username: string }>;
    const resetTarget = users.find((user) => user.username === "dev-member")!;
    expect((await one.instance.inject({ method: "POST", url: `/api/auth/users/${resetTarget.id}/reset`,
      headers: { authorization: `Bearer ${ownerOne.body.accessToken}` },
      payload: { password: "a newly reset horse password" } })).statusCode).toBe(200);
    expect(await two.instance.auth.identityStillValid(resetIdentity!)).toBe(false);
    expect((await two.instance.inject({ url: "/api/projects",
      headers: { authorization: `Bearer ${memberTwoToken}` } })).statusCode).toBe(401);

    const deleteTarget = users.find((user) => user.username === "stable-member")!;
    expect((await one.instance.inject({ method: "DELETE", url: `/api/auth/users/${deleteTarget.id}`,
      headers: { authorization: `Bearer ${ownerOne.body.accessToken}` } })).statusCode).toBe(200);
    expect(await one.instance.auth.identityStillValid(deleteIdentity!)).toBe(false);

    expect((await one.instance.inject({ method: "POST", url: "/api/auth/disable",
      headers: { authorization: `Bearer ${ownerOne.body.accessToken}`, "x-dispatch-session": "refresh" } })).statusCode).toBe(200);
    expect((await one.instance.inject({ method: "POST", url: "/api/auth/enable", headers: sessionHeaders, payload: {
      username: "owner", password: "correct horse battery staple",
    }})).statusCode).toBe(200);
    expect((await two.instance.inject({ url: "/api/projects",
      headers: { authorization: `Bearer ${ownerTwoToken}` } })).statusCode).toBe(401);
    await Promise.all([one.instance.close(), two.instance.close()]);
  });

  it("hashes owner passwords and protects REST, WS, and runner control when enabled", async () => {
    const { instance, dir } = await app();
    const session = await bootstrap(instance);
    const stored = await readFile(join(dir, "auth.json"), "utf8");
    expect(stored).toContain("$argon2id$");
    expect(stored).not.toContain("correct horse battery staple");
    expect(session.cookie).toContain("HttpOnly");
    expect(session.cookie).toContain("SameSite=Strict");
    expect(session.cookie).not.toContain("Secure");
    expect((await instance.inject({ url: "/api/projects" })).statusCode).toBe(401);
    expect((await instance.inject({ url: "/ws" })).statusCode).toBe(401);
    expect((await instance.inject({ method: "POST", url: "/api/runners", payload: {} })).statusCode).toBe(401);
    expect((await instance.inject({ url: "/api/projects", headers: { authorization: `Bearer ${session.body.accessToken}` } })).statusCode).toBe(200);
    const ticket = await instance.inject({ method: "POST", url: "/api/auth/ws-ticket", headers: { authorization: `Bearer ${session.body.accessToken}` } });
    expect(ticket.statusCode).toBe(200);
    await instance.close();
  });

  it("rotates refresh tokens and revokes only a family on normalized UA mismatch", async () => {
    const { instance } = await app();
    const ua = "Mozilla/5.0 Chrome/126.0 Windows NT 10.0";
    const session = await bootstrap(instance, ua);
    const first = await instance.inject({ method: "POST", url: "/api/auth/refresh",
      headers: { cookie: `dispatch_refresh=${encodeURIComponent(rawCookie(session.cookie))}`, "x-dispatch-session": "refresh", "user-agent": ua } });
    expect(first.statusCode).toBe(200);
    const nextCookie = first.headers["set-cookie"] as string;
    expect(rawCookie(nextCookie)).not.toBe(rawCookie(session.cookie));
    const mismatch = await instance.inject({ method: "POST", url: "/api/auth/refresh",
      headers: { cookie: `dispatch_refresh=${encodeURIComponent(rawCookie(nextCookie))}`, "x-dispatch-session": "refresh",
        "user-agent": "Mozilla/5.0 Firefox/127.0 Linux" } });
    expect(mismatch.statusCode).toBe(401);
    const afterRevoke = await instance.inject({ method: "POST", url: "/api/auth/refresh",
      headers: { cookie: `dispatch_refresh=${encodeURIComponent(rawCookie(nextCookie))}`, "x-dispatch-session": "refresh", "user-agent": ua } });
    expect(afterRevoke.statusCode).toBe(401);
    await instance.close();
  });

  it("treats narrowly concurrent refresh as retryable without killing the family", async () => {
    const { instance } = await app();
    const ua = "Mozilla/5.0 Chrome/126.0 Windows NT 10.0";
    const session = await bootstrap(instance, ua);
    const headers = { cookie: `dispatch_refresh=${encodeURIComponent(rawCookie(session.cookie))}`,
      "x-dispatch-session": "refresh", "user-agent": ua };
    const responses = await Promise.all([
      instance.inject({ method: "POST", url: "/api/auth/refresh", headers }),
      instance.inject({ method: "POST", url: "/api/auth/refresh", headers }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const first = responses.find((response) => response.statusCode === 200)!;
    const rotated = rawCookie(first.headers["set-cookie"] as string);
    expect((await instance.inject({ method: "POST", url: "/api/auth/refresh", headers: {
      ...headers, cookie: `dispatch_refresh=${encodeURIComponent(rotated)}`,
    }})).statusCode).toBe(200);
    await instance.close();
  });

  describe("keeps a session whose refresh answer never arrived", () => {
    // Measured on the installed app: 161 of 173 sessions had been revoked, 51 of
    // them within ten seconds of a refresh. A laptop that goes back to sleep, or
    // a page reloaded over a stalled server, loses the answer and its cookie;
    // asking again with the cookie it still has was read as theft.
    const ua = "Mozilla/5.0 Chrome/126.0 Windows NT 10.0";

    /** One browser per cookie jar. The clock is held, so "later" is exact. */
    async function browser() {
      const { instance } = await app();
      const session = await bootstrap(instance, ua);
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const refresh = async (token: string, headers: Record<string, string> = {}, remoteAddress = "127.0.0.1") => {
        const reply = await instance.inject({ method: "POST", url: "/api/auth/refresh", remoteAddress, headers: {
          cookie: `dispatch_refresh=${encodeURIComponent(token)}`, "x-dispatch-session": "refresh", "user-agent": ua, ...headers } });
        const cookie = reply.headers["set-cookie"] as string | undefined;
        return { status: reply.statusCode, token: cookie ? rawCookie(cookie) : "", body: reply.json() as Record<string, unknown> };
      };
      return { instance, first: rawCookie(session.cookie), refresh, wait: (ms: number) => { now += ms; } };
    }

    it("when it asks again later, however much later", async () => {
      const { instance, first, refresh, wait } = await browser();
      expect((await refresh(first)).status).toBe(200); // the answer that got lost
      wait(3_000);
      expect((await refresh(first)).status).toBe(200); // lost as well
      wait(10 * 60_000);
      const again = await refresh(first);
      expect(again.status).toBe(200);
      wait(10 * 60_000);
      expect((await refresh(again.token)).status).toBe(200);
      await instance.close();
    });

    it("when the lost answer turns up after a second one was given", async () => {
      const { instance, first, refresh, wait } = await browser();
      const late = await refresh(first);
      wait(3_000);
      expect((await refresh(first)).status).toBe(200);
      wait(10 * 60_000);
      expect((await refresh(late.token)).status).toBe(200);
      await instance.close();
    });

    it("when the network it asks from has changed since, which is how answers get lost", async () => {
      const { instance, first, refresh, wait } = await browser();
      expect((await refresh(first, {}, "10.0.0.5")).status).toBe(200);
      wait(500);
      expect((await refresh(first, {}, "10.0.0.9")).status).toBe(200);
      await instance.close();
    });

    it("but still ends it when two holders have gone separate ways", async () => {
      const { instance, first, refresh, wait } = await browser();
      const owner = await refresh(first);
      wait(3_000);
      const thief = await refresh(first); // a copy of the cookie, used after the owner moved on
      expect(thief.status).toBe(200);
      wait(60_000);
      const next = await refresh(owner.token);
      expect(next.status).toBe(200);
      wait(60_000);
      expect((await refresh(thief.token)).status).toBe(401);
      expect((await refresh(next.token)).status).toBe(401); // the whole session, so the owner finds out
      await instance.close();
    });

    it("but not for a token whose successor has been used", async () => {
      const { instance, first, refresh, wait } = await browser();
      const second = await refresh(first);
      const third = await refresh(second.token);
      wait(3_000);
      const replay = await refresh(first);
      expect(replay.status).toBe(401);
      expect(replay.body).toMatchObject({ signedOut: true });
      expect((await refresh(third.token)).status).toBe(401);
      await instance.close();
    });

    it("and says so in the log when it does end one, with no token or address in it", async () => {
      const { instance, first, refresh, wait } = await browser();
      await refresh((await refresh(first)).token);
      wait(3_000);
      const logs = captureLogs();
      await refresh(first);
      logs.restore();
      const ended = logs.records.filter((r) => r.scope === "auth" && r.msg === "session ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ level: "warn", why: "an old refresh token was used again", sinceRefreshMs: 3_000 });
      expect(JSON.stringify(ended)).not.toContain(first.split(".")[1]);
      await instance.close();
    });
  });

  describe("a browser update", () => {
    const chrome = (major: number) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/${major}.0.0.0 Safari/537.36`;
    async function signedInWith(major: number) {
      const { instance } = await app();
      let token = rawCookie((await bootstrap(instance, chrome(major))).cookie);
      return { instance, refresh: async (agent: string) => {
        const reply = await instance.inject({ method: "POST", url: "/api/auth/refresh", headers: {
          cookie: `dispatch_refresh=${encodeURIComponent(token)}`, "x-dispatch-session": "refresh", "user-agent": agent } });
        if (reply.statusCode === 200) token = rawCookie(reply.headers["set-cookie"] as string);
        return reply.statusCode;
      } };
    }

    it("does not sign you out", async () => {
      // 14 of the 161: signed out by Chrome, Edge or Safari updating itself.
      const { instance, refresh } = await signedInWith(158);
      expect(await refresh(chrome(159))).toBe(200);
      expect(await refresh(chrome(161))).toBe(200);
      await instance.close();
    });

    it("only goes forward, and only for the same browser on the same system", async () => {
      for (const other of [chrome(157), chrome(159).replace("Windows NT 10.0", "Macintosh; Intel Mac OS X 10_15_7"),
        `${chrome(159)} Edg/159.0.0.0`]) {
        const { instance, refresh } = await signedInWith(158);
        expect(await refresh(other), other).toBe(401);
        expect(await refresh(chrome(158)), "the session is over").toBe(401);
        await instance.close();
      }
    });
  });

  it("preserves auth settings across old-client settings PUTs", async () => {
    const { instance, store } = await app();
    const session = await bootstrap(instance);
    const response = await instance.inject({ method: "PUT", url: "/api/settings",
      headers: { authorization: `Bearer ${session.body.accessToken}` }, payload: { theme: "light" } });
    expect(response.statusCode).toBe(200);
    expect((await store.getSettings()).auth).toMatchObject({ enabled: true });
    await instance.close();
  });

  it("lets the owner create a one-time onboarding link and rejects reuse", async () => {
    const { instance } = await app();
    const owner = await bootstrap(instance);
    const invite = await instance.inject({ method: "POST", url: "/api/auth/setup-codes",
      headers: { authorization: `Bearer ${owner.body.accessToken}` } });
    expect(invite.statusCode).toBe(200);
    expect((invite.json() as { url: string }).url).toMatch(/^http:\/\/localhost\/\?setup=/);
    const code = (invite.json() as { code: string }).code;
    const first = await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
      payload: { code, username: "teammate", password: "another correct horse password" } });
    expect(first.statusCode).toBe(200);
    const reuse = await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
      payload: { code, username: "other", password: "another correct horse password" } });
    expect(reuse.statusCode).toBe(400);
    const users = await instance.inject({ url: "/api/auth/users",
      headers: { authorization: `Bearer ${owner.body.accessToken}` } });
    expect(users.json()).toHaveLength(2);
    await instance.close();
  });

  it("serializes concurrent setup redemption so a code creates only one account", async () => {
    const { instance } = await app();
    const owner = await bootstrap(instance);
    const invite = await instance.inject({ method: "POST", url: "/api/auth/setup-codes",
      headers: { authorization: `Bearer ${owner.body.accessToken}` } });
    const code = (invite.json() as { code: string }).code;
    const redeem = (username: string) => instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
      payload: { code, username, password: "another correct horse password" } });
    const responses = await Promise.all([redeem("member-one"), redeem("member-two")]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 400]);
    const users = await instance.inject({ url: "/api/auth/users",
      headers: { authorization: `Bearer ${owner.body.accessToken}` } });
    expect(users.json()).toHaveLength(2);
    await instance.close();
  });

  it("lets only the owner update a validated canonical passkey origin", async () => {
    const { instance } = await app();
    const owner = await bootstrap(instance);
    const invite = await instance.inject({ method: "POST", url: "/api/auth/setup-codes",
      headers: { authorization: `Bearer ${owner.body.accessToken}` } });
    const member = await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders, payload: {
      code: (invite.json() as { code: string }).code, username: "member", password: "another correct horse password",
    }});
    const memberToken = (member.json() as { accessToken: string }).accessToken;
    expect((await instance.inject({ method: "PUT", url: "/api/auth/webauthn",
      headers: { authorization: `Bearer ${memberToken}` }, payload: { canonicalUrl: "https://dispatch.example.com" } })).statusCode).toBe(403);
    expect((await instance.inject({ method: "PUT", url: "/api/auth/webauthn",
      headers: { authorization: `Bearer ${owner.body.accessToken}` }, payload: { canonicalUrl: "http://dispatch.example.com" } })).statusCode).toBe(400);
    expect((await instance.inject({ method: "PUT", url: "/api/auth/webauthn",
      headers: { authorization: `Bearer ${owner.body.accessToken}` }, payload: { canonicalUrl: "https://dispatch.example.com", rpId: "unrelated.test" } })).statusCode).toBe(400);
    const updated = await instance.inject({ method: "PUT", url: "/api/auth/webauthn",
      headers: { authorization: `Bearer ${owner.body.accessToken}` }, payload: { canonicalUrl: "https://dispatch.example.com", rpId: "example.com" } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({ canonicalUrl: "https://dispatch.example.com", rpId: "example.com" });
    await instance.close();
  });

  it("creates discoverable, user-verifying passkey registration options", async () => {
    const { instance } = await app();
    const owner = await bootstrap(instance);
    const options = await instance.inject({ method: "POST", url: "/api/auth/passkeys/register/options",
      headers: { authorization: `Bearer ${owner.body.accessToken}` } });
    expect(options.statusCode).toBe(200);
    expect(options.json()).toMatchObject({ rp: { id: "localhost" },
      authenticatorSelection: { residentKey: "required", userVerification: "required" } });
    await instance.close();
  });

  it("serves bodyless posts that still carry a JSON content type", async () => {
    const { instance } = await app();
    const owner = await bootstrap(instance);
    const headers = { authorization: `Bearer ${owner.body.accessToken}`,
      "content-type": "application/json", ...sessionHeaders };
    const begin = await instance.inject({ method: "POST", url: "/api/auth/totp/begin", headers });
    expect(begin.statusCode).toBe(200);
    expect(begin.json()).toMatchObject({ secret: expect.any(String), uri: expect.stringContaining("otpauth://") });
    const options = await instance.inject({ method: "POST", url: "/api/auth/passkeys/register/options", headers });
    expect(options.statusCode).toBe(200);
    for (const payload of ["{not json", "   "]) {
      expect((await instance.inject({ method: "POST", url: "/api/auth/totp/confirm", headers, payload })).statusCode).toBe(400);
    }
    await instance.close();
  });

  it("describes a session's client, network and last-seen on the security overview", async () => {
    const { instance } = await app();
    const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
    const session = await bootstrap(instance, ua);
    const headers = { authorization: `Bearer ${session.body.accessToken}` };
    const overview = (await instance.inject({ url: "/api/auth/security", headers })).json() as {
      ipLookup: boolean;
      sessions: Array<{ current: boolean; client: { browser?: string; os?: string; device: string }; network: { scope: string }; lastSeenAt: number; userAgent: string }>;
    };
    const [row] = overview.sessions;
    expect(row!.current).toBe(true);
    expect(row!.client).toMatchObject({ browser: "Chrome 141", os: "Windows 10/11", device: "desktop" });
    // The raw string stays available so a wrong inference stays diagnosable.
    expect(row!.userAgent).toBe(ua);
    // fastify's inject reports 127.0.0.1, which must never reach the provider.
    expect(row!.network.scope).toBe("loopback");
    expect(overview.ipLookup).toBe(true);
    await instance.close();
  });

  // lastUsedAt only moves on refresh, so it reads as ~10 minutes stale even for a
  // tab that is talking to the server right now. lastSeenAt is the honest one.
  it("advances lastSeenAt on an ordinary authenticated request, without a refresh", async () => {
    const { instance } = await app();
    const session = await bootstrap(instance);
    const headers = { authorization: `Bearer ${session.body.accessToken}` };
    const read = async () => ((await instance.inject({ url: "/api/auth/security", headers })).json() as {
      sessions: Array<{ lastSeenAt: number; lastUsedAt: number }>;
    }).sessions[0]!;
    const before = await read();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await instance.inject({ url: "/api/projects", headers });
    const after = await read();
    expect(after.lastSeenAt).toBeGreaterThan(before.lastSeenAt);
    expect(after.lastUsedAt).toBe(before.lastUsedAt);
    await instance.close();
  });

  it("only the owner may switch IP lookup off, and the choice survives on the overview", async () => {
    const { instance } = await app();
    const session = await bootstrap(instance);
    const headers = { authorization: `Bearer ${session.body.accessToken}` };
    expect((await instance.inject({ method: "PUT", url: "/api/auth/ip-lookup", headers, payload: { enabled: false } })).statusCode).toBe(200);
    const overview = (await instance.inject({ url: "/api/auth/security", headers })).json() as { ipLookup: boolean };
    expect(overview.ipLookup).toBe(false);
    // A body that never said so must not be read as either answer.
    for (const payload of [{}, { enabled: "false" }, { enabled: 0 }]) {
      expect((await instance.inject({ method: "PUT", url: "/api/auth/ip-lookup", headers, payload })).statusCode).toBe(400);
    }
    expect(((await instance.inject({ url: "/api/auth/security", headers })).json() as { ipLookup: boolean }).ipLookup).toBe(false);
    // A full settings PUT must not clear it — auth is preserved wholesale there.
    const settings = (await instance.inject({ url: "/api/settings", headers })).json() as Record<string, unknown>;
    expect((await instance.inject({ method: "PUT", url: "/api/settings", headers, payload: { ...settings, theme: "light" } })).statusCode).toBe(200);
    expect(((await instance.inject({ url: "/api/auth/security", headers })).json() as { ipLookup: boolean }).ipLookup).toBe(false);
    await instance.close();
  });

  it("turning auth off revokes sessions but preserves the owner for later re-enable", async () => {
    const { instance } = await app();
    const ua = "Mozilla/5.0 Chrome/126.0 Windows NT 10.0";
    const session = await bootstrap(instance, ua);
    const disabled = await instance.inject({ method: "POST", url: "/api/auth/disable",
      headers: { authorization: `Bearer ${session.body.accessToken}`, "x-dispatch-session": "refresh" } });
    expect(disabled.statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/projects" })).statusCode).toBe(200);
    const enabled = await instance.inject({ method: "POST", url: "/api/auth/enable", headers: { "user-agent": ua, ...sessionHeaders },
      payload: { username: "owner", password: "correct horse battery staple" } });
    expect(enabled.statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/projects" })).statusCode).toBe(401);
    await instance.close();
  });
});

describe("the address a session list reports", () => {
  /**
   * The exact report that motivated this: trust the proxy, restart, and every
   * row STILL said 10.0.0.1 — because the address was written at login and
   * never again, so only a fresh sign-in could pick up the forwarded one.
   */
  it("follows the session on refresh, so trusting a proxy fixes existing rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dispatch-auth-proxy-"));
    dirs.push(dir);
    const instance = await buildApp({ store: new Store(dir), bus: new EventBus(), config: {
      port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30, trustProxy: "10.0.0.1",
    }});
    const ua = "Mozilla/5.0 Chrome/126.0 Windows NT 10.0";
    // Bootstrapped at the machine — with sign-in off nothing else may — then
    // used through the proxy before it forwarded anything: the row holds the
    // proxy.
    const bootstrapped = await instance.inject({ method: "POST", url: "/api/auth/bootstrap",
      headers: { "user-agent": ua, ...sessionHeaders }, payload: {
        username: "Owner", password: "correct horse battery staple", canonicalUrl: "http://localhost",
      }});
    expect(bootstrapped.statusCode).toBe(200);
    const signedIn = await instance.inject({ method: "POST", url: "/api/auth/refresh", remoteAddress: "10.0.0.1",
      headers: { cookie: `dispatch_refresh=${encodeURIComponent(rawCookie(bootstrapped.headers["set-cookie"] as string))}`,
        "user-agent": ua, ...sessionHeaders } });
    expect(signedIn.statusCode).toBe(200);
    const sessionIp = async (accessToken: string) => ((await instance.inject({ url: "/api/auth/security",
      headers: { authorization: `Bearer ${accessToken}` } })).json() as { sessions: Array<{ ip?: string }> }).sessions[0]!.ip;
    expect(await sessionIp((signedIn.json() as { accessToken: string }).accessToken)).toBe("10.0.0.1");

    const refreshed = await instance.inject({ method: "POST", url: "/api/auth/refresh", remoteAddress: "10.0.0.1",
      headers: { cookie: `dispatch_refresh=${encodeURIComponent(rawCookie(signedIn.headers["set-cookie"] as string))}`,
        "x-forwarded-for": "10.0.0.42", "user-agent": ua, ...sessionHeaders } });
    expect(refreshed.statusCode).toBe(200);
    expect(await sessionIp((refreshed.json() as { accessToken: string }).accessToken)).toBe("10.0.0.42");
    await instance.close();
  });
});
