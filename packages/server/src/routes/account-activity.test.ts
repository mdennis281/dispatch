/** What an owner is told about everyone's sessions, and who else may ask. */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AuthAccountActivity, AuthSecurityOverview } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { bearer, bootstrap, invite, password, sessionHeaders } from "../http/accounts.testkit.js";
import { Store } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-activity-"));
  const app = await buildApp({ store: new Store(dir), bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  } });
  closers.push(async () => { await app.close(); await removeTemp(dir); });
  const owner = await bootstrap(app);
  const member = await invite(app, owner, "mel", "member");
  const activity = async () => {
    const res = await app.inject({ url: "/api/auth/users/activity", headers: bearer(owner) });
    expect(res.statusCode).toBe(200);
    return res.json() as AuthAccountActivity[];
  };
  const of = async (id: string) => (await activity()).find((a) => a.userId === id)!;
  const login = async (remoteAddress: string) => {
    const res = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress, headers: sessionHeaders,
      payload: { username: "mel", password } });
    expect(res.statusCode).toBe(200);
    return { token: (res.json() as { accessToken: string }).accessToken, cookie: String(res.headers["set-cookie"]).split(";")[0]! };
  };
  const revoke = (id: string, token: string) =>
    app.inject({ method: "DELETE", url: `/api/auth/sessions/${id}`, headers: bearer(token) });
  return { app, owner, member, activity, of, login, revoke };
}

describe("account activity", () => {
  it("gives an owner every account's sessions with their addresses", async () => {
    const { activity, of, member, login } = await setup();
    await login("10.0.0.7");
    expect(await activity()).toHaveLength(2);
    const mel = await of(member.user.id);
    expect(mel.sessions.map((s) => s.ip).sort()).toEqual(["10.0.0.7", "127.0.0.1"]);
    expect(mel.sessions.some((s) => s.current)).toBe(false);
    expect(mel.lastSeenAt).toBe(mel.sessions[0]!.lastSeenAt);
    expect(mel.endedCount).toBe(0);
  });

  it("refuses members and viewers", async () => {
    const { app, owner, member } = await setup();
    const viewer = await invite(app, owner, "vic", "viewer");
    for (const { token } of [member, viewer]) {
      expect((await app.inject({ url: "/api/auth/users/activity", headers: bearer(token) })).statusCode).toBe(403);
    }
  });

  it("keeps the addresses a session has left", async () => {
    const { app, of, member, login } = await setup();
    const { cookie } = await login("10.0.0.7");
    const moved = await app.inject({ method: "POST", url: "/api/auth/refresh", remoteAddress: "10.0.0.8",
      headers: { ...sessionHeaders, cookie } });
    expect(moved.statusCode).toBe(200);
    const session = (await of(member.user.id)).sessions.find((s) => s.ip === "10.0.0.8")!;
    expect(session.addresses.map((a) => a.ip)).toEqual(["10.0.0.8", "10.0.0.7"]);
  });

  it("still knows when somebody signed out was last connected", async () => {
    const { app, of, member } = await setup();
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { ...sessionHeaders, ...bearer(member.token) } });
    const mel = await of(member.user.id);
    expect(mel.sessions).toEqual([]);
    expect(mel.endedCount).toBe(1);
    expect(mel.ended[0]!.endedAt).toBeGreaterThan(0);
    expect(mel.lastSeenAt).toBeGreaterThan(0);
  });

  // A password change ends the other sessions without stamping their rows.
  it("does not count a session the account's new password ended", async () => {
    const { app, of, member, login } = await setup();
    const { token, cookie } = await login("10.0.0.7");
    const changed = await app.inject({ method: "POST", url: "/api/auth/password", headers: bearer(token),
      payload: { currentPassword: password, password: `${password} two` } });
    expect(changed.statusCode).toBe(200);
    const mel = await of(member.user.id);
    expect(mel.sessions).toHaveLength(1);
    const [old] = mel.ended;
    expect(old!.ip).toBe("127.0.0.1");
    expect(Date.now() - old!.endedAt!).toBeLessThan(60_000);
    // The change retires the access token too; a browser refreshes, so this does.
    const refreshed = await app.inject({ method: "POST", url: "/api/auth/refresh", remoteAddress: "10.0.0.7",
      headers: { ...sessionHeaders, cookie } });
    // The ended one's browser coming back later does not move when it ended.
    const back = await app.inject({ method: "POST", url: "/api/auth/refresh", headers: { ...sessionHeaders, cookie: member.cookie } });
    expect(back.statusCode).toBe(401);
    expect((await of(member.user.id)).ended[0]!.endedAt).toBe(old!.endedAt);
    const own = (await app.inject({ url: "/api/auth/security",
      headers: bearer((refreshed.json() as { accessToken: string }).accessToken) })).json() as AuthSecurityOverview;
    expect(own.sessions).toHaveLength(1);
  });

  it("keeps when older sessions ended through an owner's password reset", async () => {
    const { app, owner, of, member, login } = await setup();
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { ...sessionHeaders, ...bearer(member.token) } });
    const before = (await of(member.user.id)).ended[0]!;
    await login("10.0.0.7");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reset = await app.inject({ method: "POST", url: `/api/auth/users/${member.user.id}/reset`, headers: bearer(owner),
      payload: { password: `${password} two` } });
    expect(reset.statusCode).toBe(200);
    const mel = await of(member.user.id);
    expect(mel.sessions).toEqual([]);
    expect(mel.ended.find((s) => s.id === before.id)!.endedAt).toBe(before.endedAt);
    expect(mel.ended.find((s) => s.ip === "10.0.0.7")!.endedAt).toBeGreaterThan(before.endedAt!);
  });

  it("lets an owner end anyone's session, and a member only their own", async () => {
    const { app, owner, member, activity, of, revoke } = await setup();
    const ownerSession = (await activity()).find((a) => a.userId !== member.user.id)!.sessions[0]!;
    expect((await revoke(ownerSession.id, member.token)).statusCode).toBe(404);
    expect((await revoke((await of(member.user.id)).sessions[0]!.id, owner)).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/projects", headers: bearer(member.token) })).statusCode).toBe(401);
  });
});
