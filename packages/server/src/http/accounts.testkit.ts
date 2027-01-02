/** Accounts made through the real routes, for a test about who may do what. */
import { expect } from "vitest";
import type { FastifyInstance } from "fastify";

export const sessionHeaders = { "x-dispatch-session": "refresh" } as const;
export const password = "correct horse battery staple";

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export async function bootstrap(instance: FastifyInstance): Promise<string> {
  const res = await instance.inject({ method: "POST", url: "/api/auth/bootstrap", headers: sessionHeaders,
    payload: { username: "owner", password, canonicalUrl: "http://localhost" } });
  expect(res.statusCode).toBe(200);
  return (res.json() as { accessToken: string }).accessToken;
}

/** Invite and redeem an account; `role` omitted sends the pre-roles bodyless POST. */
export async function invite(instance: FastifyInstance, ownerToken: string, username: string, role?: string) {
  const code = await instance.inject({ method: "POST", url: "/api/auth/setup-codes", headers: bearer(ownerToken),
    ...(role ? { payload: { role } } : {}) });
  expect(code.statusCode).toBe(200);
  const redeemed = await instance.inject({ method: "POST", url: "/api/auth/setup/redeem", headers: sessionHeaders,
    payload: { code: (code.json() as { code: string }).code, username, password } });
  expect(redeemed.statusCode).toBe(200);
  const body = redeemed.json() as { accessToken: string; user: { id: string; role: string; owner: boolean } };
  return { token: body.accessToken, user: body.user, cookie: String(redeemed.headers["set-cookie"]).split(";")[0]! };
}
