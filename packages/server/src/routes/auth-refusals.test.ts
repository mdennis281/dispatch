/**
 * Who is told what when sign-in fails. The old catch-all answered every error
 * as 400 "Unable to complete authentication request." and recorded none, so
 * these pin both halves: refusals keep their status and words, and a fault is a
 * 500 that is in the log.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { UNEXPECTED_ERROR_MESSAGE } from "../http/error-path.js";
import { captureLogs, resetLoggingForTest } from "../log.js";
import { Store } from "../store/index.js";
import { REFRESH_COOKIE } from "../services/auth.js";
import { AUTH_INCOMPLETE } from "../services/passkey-verify.js";

const session = { "x-dispatch-session": "refresh" } as const;
const password = "correct horse battery staple";
let app: FastifyInstance;
let dir: string;
let owner: Record<string, string>;
let member: Record<string, string>;

type Call = [method: "GET" | "POST" | "PUT" | "DELETE", url: string, headers: Record<string, string>, payload?: object];
async function said([method, url, headers, payload]: Call): Promise<[number, string]> {
  const res = await app.inject({ method, url: `/api/auth/${url}`, headers, ...(payload ? { payload } : {}) });
  return [res.statusCode, (res.json() as { error?: string }).error ?? "ok"];
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "dispatch-auth-refusals-"));
  app = await buildApp({ store: new Store(dir), bus: new EventBus(), config: {
    port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30,
  }});
  const token = (res: { json: () => unknown }) => ({ authorization: `Bearer ${(res.json() as { accessToken: string }).accessToken}` });
  owner = token(await app.inject({ method: "POST", url: "/api/auth/bootstrap", headers: session,
    payload: { username: "owner", password, canonicalUrl: "http://localhost" } }));
  const { code } = (await app.inject({ method: "POST", url: "/api/auth/setup-codes", headers: owner })).json() as { code: string };
  member = token(await app.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: session,
    payload: { code, username: "member", password } }));
});

afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("expected refusals", () => {
  it("keep the status and the words they had", async () => {
    const cases: Array<[Call, [number, string]]> = [
      [["POST", "login", {}, { username: "owner", password }], [403, "Invalid session request."]],
      [["POST", "login", session, { username: "owner", password: "nope" }], [401, "Invalid username or credentials."]],
      // No password at all is a wrong one: same answer, and it spends the same budget.
      [["POST", "login", session, { username: "owner" }], [401, "Invalid username or credentials."]],
      [["POST", "enable", session, { username: "owner", password }], [409, "Authentication is already enabled."]],
      [["POST", "refresh", session], [401, "Session expired."]],
      [["POST", "refresh", { ...session, cookie: `${REFRESH_COOKIE}=%zz` }], [400, AUTH_INCOMPLETE]],
      [["POST", "setup/redeem", session, { code: "x", username: "m", password }], [400, "Setup link is invalid or expired."]],
      [["GET", "users", member], [403, "Owner access required."]],
      // The role is judged after who is asking.
      [["POST", "setup-codes", member, { role: "king" }], [403, "Owner access required."]],
      [["POST", "setup-codes", owner, { role: "king" }], [400, "Unknown role."]],
      [["PUT", "users/ghost/role", owner, {}], [400, "Unknown role."]],
      [["POST", "users/ghost/reset", owner, {}], [400, "Password must be 12–256 characters."]],
      [["POST", "password", owner, { currentPassword: "no", password }], [401, "Current password is incorrect."]],
      [["POST", "totp/confirm", owner, {}], [400, "Invalid verification code."]],
      [["DELETE", "totp", owner], [401, "Password is incorrect."]],
      [["DELETE", "sessions/nope", owner], [404, "Session not found."]],
      [["POST", "first-run/dismiss", member], [403, "Only the owner can change sign-in."]],
    ];
    for (const [call, answer] of cases) expect(await said(call), `${call[0]} ${call[1]}`).toEqual(answer);
  });

  it("name the field when the body is the wrong shape", async () => {
    expect(await said(["POST", "login", session])).toEqual([400, "username required"]);
    expect(await said(["POST", "password", owner, {}])).toEqual([400, "currentPassword and password required"]);
    expect(await said(["PUT", "ip-lookup", owner, { enabled: "no" }])).toEqual([400, "enabled must be true or false"]);
    // Absent and null are not "clear it", which an empty string is.
    expect(await said(["PUT", "trusted-proxies", owner, { value: null }])).toEqual([400, "value required"]);
  });

  it("answer a passkey that does not check out as a refusal, and log why", async () => {
    expect(await said(["POST", "passkeys/login/verify", session, { id: "x", response: { id: "y" } }]))
      .toEqual([401, "Unable to sign in with this passkey."]);
    expect(await said(["POST", "passkeys/register/options", owner])).toEqual([200, "ok"]);
    resetLoggingForTest({});
    const logs = captureLogs({ level: "info" });
    const answer = await said(["POST", "passkeys/register/verify", owner, { response: { id: "x" } }]);
    logs.restore();
    expect(answer).toEqual([400, AUTH_INCOMPLETE]);
    expect(logs.records).toContainEqual(expect.objectContaining({
      scope: "auth", level: "warn", msg: "passkey refused", step: "register", err: expect.objectContaining({ message: expect.any(String) }),
    }));
  });
});

describe("a fault", () => {
  it("is a logged 500, not the person's mistake", async () => {
    resetLoggingForTest({});
    const logs = captureLogs({ level: "error" });
    const held = Object.assign(new Error("EPERM: operation not permitted, open 'auth.json'"), { code: "EPERM" });
    const spy = vi.spyOn(app.auth, "login").mockRejectedValueOnce(held);
    const res = await app.inject({ method: "POST", url: "/api/auth/login", headers: session, payload: { username: "owner", password } });
    logs.restore();
    spy.mockRestore();
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: UNEXPECTED_ERROR_MESSAGE, requestId: res.headers["x-request-id"] });
    const line = logs.records.find((r) => r.reqId === res.headers["x-request-id"]);
    expect(line?.err).toMatchObject({ code: "EPERM" });
    expect(JSON.stringify(logs.records)).not.toContain(password);
  });
});
