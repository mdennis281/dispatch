/**
 * Roles end to end through the real gate: owner / member / viewer, the legacy
 * `owner: true|false` accounts they migrate from, and the floor that keeps at
 * least one owner. The viewer cases are the point — every one of them drives
 * the actual route or socket a viewer would hit, not the policy table alone,
 * because a policy that is correct and not wired in protects nothing.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";

type App = Awaited<ReturnType<typeof buildApp>>;

const dirs: string[] = [];
const apps: App[] = [];
const sessionHeaders = { "x-dispatch-session": "refresh" } as const;
const password = "correct horse battery staple";

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })));
});

async function app() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-roles-"));
  dirs.push(dir);
  const store = new Store(dir);
  const instance = await buildApp({ store, bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  }});
  apps.push(instance);
  return { instance, store, dir };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function bootstrap(instance: App): Promise<string> {
  const res = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders,
    payload: { username: "owner", password, canonicalUrl: "http://localhost" } });
  expect(res.statusCode).toBe(200);
  return (res.json() as { accessToken: string }).accessToken;
}

/** Invite and redeem an account; `role` omitted sends the pre-roles bodyless POST. */
async function invite(instance: App, ownerToken: string, username: string, role?: string) {
  const code = await instance.inject({ method: "POST", url: "/api/auth/setup-codes", headers: bearer(ownerToken),
    ...(role ? { payload: { role } } : {}) });
  expect(code.statusCode).toBe(200);
  const redeemed = await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
    payload: { code: (code.json() as { code: string }).code, username, password } });
  expect(redeemed.statusCode).toBe(200);
  const body = redeemed.json() as { accessToken: string; user: { id: string; role: string; owner: boolean } };
  return { token: body.accessToken, user: body.user };
}

async function ownerAndViewer() {
  const ctx = await app();
  const ownerToken = await bootstrap(ctx.instance);
  const viewer = await invite(ctx.instance, ownerToken, "viewer", "viewer");
  return { ...ctx, ownerToken, viewer };
}

/**
 * Open `/ws` as `token`'s session over a REAL socket and collect what the
 * server sends. Not `injectWS`: its synthetic request has no socket, and this
 * app's hooks read one before the upgrade is ever handled.
 */
async function socketFor(instance: App, token: string) {
  const ticket = await instance.inject({ method: "POST", url: "/api/auth/ws-ticket", headers: bearer(token) });
  expect(ticket.statusCode).toBe(200);
  if (!instance.server.listening) await instance.listen({ port: 0, host: "127.0.0.1" });
  const { port } = instance.server.address() as { port: number };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent((ticket.json() as { ticket: string }).ticket)}`);
  const frames: Array<Record<string, unknown>> = [];
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("socket failed to open")), { once: true });
  });
  /** Resolve with the first frame (already received or yet to come) matching `pred`. */
  const next = async (pred: (f: Record<string, unknown>) => boolean, ms = 3000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = frames.find(pred);
      if (hit) { frames.splice(frames.indexOf(hit), 1); return hit; }
      if (Date.now() > deadline) throw new Error(`no matching frame; saw ${JSON.stringify(frames)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  return { ws, frames, next, send: (msg: unknown) => ws.send(JSON.stringify(msg)) };
}

describe("member: plugins are the owner's to run", () => {
  it("refuses every plugin write and the owner-only reads with a 403, and lets the owner through", async () => {
    const { instance, ownerToken } = await ownerAndViewer();
    const member = await invite(instance, ownerToken, "member-one", "member");
    const sha = "a".repeat(40);
    const calls = [
      // The four that had no check: switching on runs the plugin's code here,
      // and reveal opens a window on the host.
      { method: "PUT", url: "/api/plugins/ghost/enabled", payload: { enabled: true } },
      { method: "PUT", url: "/api/plugins/ghost/settings", payload: { settings: {} } },
      { method: "PATCH", url: "/api/plugins/ghost/settings", payload: { patch: {} } },
      { method: "POST", url: "/api/plugins/ghost/reveal" },
      { method: "PUT", url: "/api/plugins/ghost/auto-update", payload: { policy: "auto" } },
      { method: "POST", url: "/api/plugins/ghost/update", payload: { sha } },
      { method: "GET", url: "/api/plugins/ghost/uninstall" },
      { method: "POST", url: "/api/plugins/ghost/uninstall", payload: {} },
      { method: "POST", url: "/api/plugins/ghost/cleanups/retry" },
      { method: "DELETE", url: "/api/plugins/ghost/cleanups" },
      // One connection per plugin, not per person: a member's would replace the owner's.
      { method: "POST", url: "/api/plugins/ghost/oauth/main/connect" },
      { method: "DELETE", url: "/api/plugins/ghost/oauth/main" },
    ] as const;
    for (const c of calls) {
      const send = (token: string) => instance.inject({ method: c.method, url: c.url, headers: bearer(token),
        ...("payload" in c ? { payload: c.payload as object } : {}) });
      const refused = await send(member.token);
      expect(refused.statusCode, `member ${c.method} ${c.url}`).toBe(403);
      expect((refused.json() as { error: string }).error).toMatch(/^Only the owner can /);
      // Past the check, the plugin does not exist: the refusal is by role.
      const owner = await send(ownerToken);
      expect(owner.statusCode, `owner ${c.method} ${c.url}: ${owner.body}`).toBe(404);
    }
    // Refused before the body is read, so a refusal says nothing about it.
    const blind = await instance.inject({ method: "PUT", url: "/api/plugins/ghost/enabled", headers: bearer(member.token), payload: {} });
    expect(blind.statusCode).toBe(403);
    expect((await instance.inject({ url: "/api/plugins", headers: bearer(member.token) })).statusCode).toBe(200);
  });
});

describe("viewer: writes are refused at the gate", () => {
  it("refuses a representative set of writes with 403 read-only", async () => {
    const { instance, viewer } = await ownerAndViewer();
    const settings = (await instance.inject({ url: "/api/settings", headers: bearer(viewer.token) })).json();
    const writes = [
      { method: "POST", url: "/api/terminals/run", payload: { command: "whoami" } },
      { method: "PUT", url: "/api/settings", payload: settings },
      { method: "POST", url: "/api/chats", payload: { projectId: "x" } },
      { method: "POST", url: "/api/integration/chats/x/messages", payload: { text: "hi" } },
      { method: "POST", url: "/api/projects", payload: { repoPath: "C:/x" } },
      { method: "DELETE", url: "/api/attention" },
      { method: "POST", url: "/api/push/presence", payload: {} },
      { method: "POST", url: "/api/auth/first-run/dismiss" },
      { method: "POST", url: "/api/auth/setup-codes" },
      // An unknown route too: default-deny means 403, not the 404 a member gets.
      { method: "POST", url: "/api/does-not-exist-yet" },
    ] as const;
    for (const w of writes) {
      const res = await instance.inject({
        method: w.method, url: w.url, headers: bearer(viewer.token),
        ...("payload" in w ? { payload: w.payload as object } : {}),
      });
      expect(res.statusCode, `${w.method} ${w.url}`).toBe(403);
      expect((res.json() as { readOnly?: boolean }).readOnly, `${w.method} ${w.url}`).toBe(true);
    }
  });

  it("refuses side-effecting and secret-bearing GETs, and repo paths outside every project", async () => {
    const { instance, viewer, dir } = await ownerAndViewer();
    for (const url of [
      "/api/fs/roots", "/api/fs/list?path=C:/", "/api/secrets", "/api/webhooks",
      "/api/setup/runtimes", "/api/worktrees/refresh?projectId=x", "/api/worktrees/cleanup?probe=1",
      "/api/plugins/some-plugin/anything", "/api/debug/trace",
      `/api/git/status?repoPath=${encodeURIComponent(dir)}`,
      `/api/worktrees/diff?worktreePath=${encodeURIComponent(join(dir, ".."))}`,
      // Percent-encoded spellings of the same routes: the router decodes these
      // before matching, so the gate must too.
      "/api/%73ecrets", "/api/%66s/roots", "/api/plugins/x/%64ata",
      `/api/%67it/status?repoPath=${encodeURIComponent(dir)}`,
    ]) {
      const res = await instance.inject({ url, headers: bearer(viewer.token) });
      expect(res.statusCode, url).toBe(403);
    }
  });

  it("lets a viewer read: projects, chats, attention, status — and settings with secrets removed", async () => {
    const { instance, ownerToken, viewer } = await ownerAndViewer();
    const current = (await instance.inject({ url: "/api/settings", headers: bearer(ownerToken) })).json() as Record<string, unknown>;
    const put = await instance.inject({ method: "PUT", url: "/api/settings", headers: bearer(ownerToken), payload: {
      ...current, webhook: { kind: "ntfy", url: "https://ntfy.sh/secret-topic", enabled: true },
    }});
    expect(put.statusCode).toBe(200);
    for (const url of ["/api/projects", "/api/chats", "/api/attention", "/api/auth/status", "/api/auth/security", "/api/home"]) {
      expect((await instance.inject({ url, headers: bearer(viewer.token) })).statusCode, url).toBe(200);
    }
    const asViewer = (await instance.inject({ url: "/api/settings", headers: bearer(viewer.token) })).json() as {
      webhook?: { url?: string; enabled?: boolean }; auth?: unknown;
    };
    expect(asViewer.webhook?.enabled).toBe(true);
    expect(asViewer.webhook?.url).toBeUndefined();
    expect(asViewer.auth).toBeUndefined();
    const asOwner = (await instance.inject({ url: "/api/settings", headers: bearer(ownerToken) })).json() as {
      webhook?: { url?: string };
    };
    expect(asOwner.webhook?.url).toBe("https://ntfy.sh/secret-topic");
  });

  it("keeps the self-service allowlist: ws ticket, password, sessions, logout", async () => {
    const { instance, viewer } = await ownerAndViewer();
    expect((await instance.inject({ method: "POST", url: "/api/auth/ws-ticket", headers: bearer(viewer.token) })).statusCode).toBe(200);
    const totp = await instance.inject({ method: "POST", url: "/api/auth/totp/begin", headers: bearer(viewer.token) });
    expect(totp.statusCode, totp.body).toBe(200);
    const changed = await instance.inject({ method: "POST", url: "/api/auth/password", headers: bearer(viewer.token),
      payload: { currentPassword: password, password: "a brand new horse battery staple" } });
    expect(changed.statusCode, changed.body).toBe(200);
    // The password change bumps the security version, so sign in again.
    const login = await instance.inject({ method: "POST", url: "/api/auth/login", headers: sessionHeaders,
      payload: { username: "viewer", password: "a brand new horse battery staple" } });
    expect(login.statusCode).toBe(200);
    const token = (login.json() as { accessToken: string }).accessToken;
    expect((await instance.inject({ method: "DELETE", url: "/api/auth/sessions/not-mine", headers: bearer(token) })).statusCode)
      .toBe(404); // reached the handler — the gate let it through — and found no such session of theirs
    expect((await instance.inject({ method: "POST", url: "/api/auth/logout",
      headers: { ...bearer(token), ...sessionHeaders } })).statusCode).toBe(200);
  });
});

describe("encoded paths", () => {
  it("cannot skip authentication by percent-encoding the /api prefix", async () => {
    const { instance } = await ownerAndViewer();
    for (const url of ["/%61pi/projects", "/api/%73ecrets", "/%61pi/settings"]) {
      expect((await instance.inject({ url })).statusCode, url).toBe(401);
    }
  });
});

describe("viewer: the event socket", () => {
  it("receives and subscribes, but every mutating action is refused before it reaches a service", async () => {
    const { instance, viewer } = await ownerAndViewer();
    const sock = await socketFor(instance, viewer.token);
    await sock.next((f) => f.type === "hello");

    sock.send({ type: "subscribe", chatId: "c1" });
    sock.send({ type: "ping", nonce: "n1" });
    await sock.next((f) => f.type === "pong" && f.nonce === "n1");
    expect(sock.frames.filter((f) => f.type === "error")).toEqual([]);

    const refused = [
      { type: "send-message", chatId: "c1", clientId: "m1", text: "hello" },
      { type: "answer-permission", chatId: "c1", requestId: "r1", decision: "allow" },
      { type: "create-chat", projectId: "p1" },
      { type: "interrupt", chatId: "c1" },
      { type: "start-runner", projectId: "p1", subAppId: "dev" },
    ];
    for (const action of refused) {
      sock.send(action);
      const err = await sock.next((f) => f.type === "error" && f.code === "read-only");
      expect(err.detail).toBe(`refused: ${action.type}`);
    }
    sock.ws.close();
  });

  it("does not refuse the same actions for a member (they reach dispatch)", async () => {
    const { instance, ownerToken } = await ownerAndViewer();
    const member = await invite(instance, ownerToken, "member");
    const sock = await socketFor(instance, member.token);
    await sock.next((f) => f.type === "hello");
    sock.send({ type: "interrupt", chatId: "c1" });
    sock.send({ type: "ping", nonce: "after" });
    await sock.next((f) => f.type === "pong");
    expect(sock.frames.filter((f) => f.code === "read-only")).toEqual([]);
    sock.ws.close();
  });
});

describe("role change on a live socket", () => {
  it("closes a member's socket once they are demoted, so it reconnects as a viewer", async () => {
    const { instance, ownerToken } = await ownerAndViewer();
    const member = await invite(instance, ownerToken, "member");
    const sock = await socketFor(instance, member.token);
    await sock.next((f) => f.type === "hello");
    const closed = new Promise<number>((resolve) => sock.ws.addEventListener("close", (e) => resolve(e.code)));
    expect((await instance.inject({ method: "PUT", url: `/api/auth/users/${member.user.id}/role`,
      headers: bearer(ownerToken), payload: { role: "viewer" } })).statusCode).toBe(200);
    expect(await closed).toBe(4401);
  }, 20_000);
});

describe("member", () => {
  it("is still kept out of plugins and accounts, and cannot change roles", async () => {
    const { instance, ownerToken } = await ownerAndViewer();
    const member = await invite(instance, ownerToken, "member");
    expect(member.user.role).toBe("member");
    expect((await instance.inject({ method: "POST", url: "/api/plugins/install", headers: bearer(member.token),
      payload: { source: "x" } })).statusCode).toBe(403);
    expect((await instance.inject({ url: "/api/auth/users", headers: bearer(member.token) })).statusCode).toBe(403);
    expect((await instance.inject({ method: "PUT", url: `/api/auth/users/${member.user.id}/role`, headers: bearer(member.token),
      payload: { role: "owner" } })).statusCode).toBe(403);
    // ...and is NOT a viewer: an ordinary write gets past the gate.
    const settings = (await instance.inject({ url: "/api/settings", headers: bearer(member.token) })).json();
    expect((await instance.inject({ method: "PUT", url: "/api/settings", headers: bearer(member.token), payload: settings })).statusCode).toBe(200);
  });
});

describe("role management", () => {
  it("invites with a role, changes it later, and the change applies to the next request", async () => {
    const { instance, ownerToken } = await ownerAndViewer();
    const member = await invite(instance, ownerToken, "member", "member");
    const settings = (await instance.inject({ url: "/api/settings", headers: bearer(member.token) })).json();
    const demote = await instance.inject({ method: "PUT", url: `/api/auth/users/${member.user.id}/role`,
      headers: bearer(ownerToken), payload: { role: "viewer" } });
    expect(demote.statusCode).toBe(200);
    expect((demote.json() as { role: string; owner: boolean })).toMatchObject({ role: "viewer", owner: false });
    expect((await instance.inject({ method: "PUT", url: "/api/settings", headers: bearer(member.token), payload: settings })).statusCode).toBe(403);
    const users = (await instance.inject({ url: "/api/auth/users", headers: bearer(ownerToken) })).json() as Array<{ username: string; role: string }>;
    expect(Object.fromEntries(users.map((u) => [u.username, u.role]))).toEqual({ owner: "owner", viewer: "viewer", member: "viewer" });
    expect((await instance.inject({ method: "PUT", url: `/api/auth/users/${member.user.id}/role`,
      headers: bearer(ownerToken), payload: { role: "admin" } })).statusCode).toBe(400);
  });

  it("never lets the last owner be demoted or deleted, but allows it once another owner exists", async () => {
    const { instance, ownerToken } = await ownerAndViewer();
    const status = (await instance.inject({ url: "/api/auth/status", headers: bearer(ownerToken) })).json() as { user: { id: string } };
    const ownerId = status.user.id;
    const demoteSelf = await instance.inject({ method: "PUT", url: `/api/auth/users/${ownerId}/role`,
      headers: bearer(ownerToken), payload: { role: "member" } });
    expect(demoteSelf.statusCode).toBe(400);
    expect((demoteSelf.json() as { error: string }).error).toMatch(/last owner/);

    const second = await invite(instance, ownerToken, "second", "owner");
    expect(second.user).toMatchObject({ role: "owner", owner: true });
    // The second owner may now remove the first — no longer the last.
    expect((await instance.inject({ method: "PUT", url: `/api/auth/users/${ownerId}/role`,
      headers: bearer(second.token), payload: { role: "member" } })).statusCode).toBe(200);
    // ...but not themselves, the only owner left.
    expect((await instance.inject({ method: "PUT", url: `/api/auth/users/${second.user.id}/role`,
      headers: bearer(second.token), payload: { role: "viewer" } })).statusCode).toBe(400);
    expect((await instance.inject({ method: "DELETE", url: `/api/auth/users/${second.user.id}`,
      headers: bearer(second.token) })).statusCode).toBe(400);
  });
});

describe("legacy accounts", () => {
  it("reads owner:true as owner and owner:false as member, without rewriting auth.json", async () => {
    const { instance, dir } = await app();
    const ownerToken = await bootstrap(instance);
    await invite(instance, ownerToken, "invited");
    // Strip `role` from every account: the file as a pre-roles build wrote it.
    const file = join(dir, "auth.json");
    const data = JSON.parse(await readFile(file, "utf8")) as { users: Array<Record<string, unknown>> };
    for (const u of data.users) delete u.role;
    const legacy = JSON.stringify(data, null, 2);
    await writeFile(file, legacy);
    expect(data.users.map((u) => u.owner)).toEqual([true, false]);

    const users = (await instance.inject({ url: "/api/auth/users", headers: bearer(ownerToken) })).json() as Array<{ username: string; role: string; owner: boolean }>;
    expect(users.map((u) => [u.username, u.role, u.owner])).toEqual([["owner", "owner", true], ["invited", "member", false]]);
    const invited = await instance.inject({ method: "POST", url: "/api/auth/login", headers: sessionHeaders,
      payload: { username: "invited", password } });
    expect((invited.json() as { user: { role: string } }).user.role).toBe("member");
    // Reading — even signing in — leaves the bytes alone.
    expect(await readFile(file, "utf8")).toBe(legacy);
  });
});

describe("sign-in off", () => {
  it("is still the owner at this computer: writes, settings and owner-only routes all answer", async () => {
    const { instance } = await app();
    const settings = (await instance.inject({ url: "/api/settings" })).json() as Record<string, unknown>;
    expect(settings.auth).toBeUndefined(); // nothing configured, not redacted
    expect((await instance.inject({ method: "PUT", url: "/api/settings", payload: settings })).statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/fs/roots" })).statusCode).toBe(200);
    expect((await instance.inject({ url: "/api/plugin-catalogs" })).statusCode).toBe(200);
    expect((await instance.inject({ method: "POST", url: "/api/auth/first-run/dismiss" })).statusCode).toBe(200);
  });
});
