/**
 * Sign-in, sessions, accounts and passkeys.
 *
 * Refusals are `AuthFailure`s thrown by the service (and by the two checks
 * below), each with its own status and words, and the central handler answers
 * them. There is deliberately no catch here. One used to turn EVERY other error
 * into 400 "Unable to complete authentication request.", so a locked auth.json
 * or a bug looked like the person having typed something wrong, and because the
 * app logger is off, nothing recorded it either. Those are logged 500s now.
 *
 * Order matters in a handler: who is asking first (`sessionRequest`,
 * `identity`), what they sent second. A stranger learns nothing about the body
 * from a refusal.
 *
 * The schemas check SHAPE only and stay out of the service's way on content. An
 * empty password or a wrong role reaches it, so its rate limits, its
 * constant-time path and its wording are the ones that apply.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import * as z from "zod";
import { parseBody, parseParams, requiredText } from "../http/validate.js";
import { AuthFailure, REFRESH_COOKIE, type RequestIdentity } from "../services/auth.js";
import { AUTH_INCOMPLETE } from "../services/passkey-verify.js";
import { requireRole } from "./role-gate.js";

const IdParams = z.object({ id: requiredText });

/** Absent reads as empty, which no account matches: a 401 like any wrong password, and counted as one. */
const secret = z.string().default("");

const BootstrapBody = z.object({
  username: z.string(), displayName: z.string().optional(), password: z.string(),
  canonicalUrl: z.string(), rpId: z.string().optional(),
});
const LoginBody = z.object({ username: z.string(), password: secret, totp: z.string().optional() });
const RedeemBody = z.object({
  code: z.string(), username: z.string(), displayName: z.string().optional(), password: z.string(),
});
const WebAuthnBody = z.object({ canonicalUrl: z.string(), rpId: z.string().optional() });
// A real boolean, not a coerced one: this endpoint's failure direction matters,
// and a body that didn't say so must never read as "send my session IPs
// nowhere" OR as "send them out" by accident.
const IpLookupBody = z.object({ enabled: z.boolean() });
// An absent value is not an empty one: clearing the box means "defer to
// DISPATCH_TRUST_PROXY", which a malformed body must not say by accident on a
// deployment whose session IPs depend on it.
const TrustedProxiesBody = z.object({ value: z.string() });
/** Any text: which roles exist is the service's to say, after it has checked who is asking. */
const RoleBody = z.object({ role: z.string().optional() });
const PasswordBody = z.object({ currentPassword: z.string(), password: z.string() });

/**
 * A browser's passkey answer. Only the id is ours to read; the rest is checked
 * field by field by the verifier, which refuses what it does not like.
 */
const PasskeyResponse = z.looseObject({ id: z.string() });
const PasskeySignInBody = z.object({ id: z.string(), response: PasskeyResponse });
const PasskeyRegisterBody = z.object({ response: PasskeyResponse, name: z.string().optional() });

function bearer(req: FastifyRequest): string | undefined {
  const value = req.headers.authorization;
  return value?.startsWith("Bearer ") ? value.slice(7) : undefined;
}

function cookie(req: FastifyRequest, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(eq + 1)); }
    catch { throw new AuthFailure(400, AUTH_INCOMPLETE); }
  }
  return undefined;
}

function secureAttribute(req: FastifyRequest): string {
  // Installed Dispatch is HTTP on loopback/LAN by default. TLS deployments
  // still receive Secure when Fastify sees HTTPS directly or via a trusted proxy.
  return req.protocol === "https" ? "; Secure" : "";
}
function setRefresh(req: FastifyRequest, reply: FastifyReply, value: string): void {
  reply.header("set-cookie", `${REFRESH_COOKIE}=${encodeURIComponent(value)}; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=${90 * 24 * 60 * 60}${secureAttribute(req)}`);
}
function clearRefresh(req: FastifyRequest, reply: FastifyReply): void {
  reply.header("set-cookie", `${REFRESH_COOKIE}=; Path=/api/auth; HttpOnly; SameSite=Strict; Max-Age=0${secureAttribute(req)}`);
}
function meta(req: FastifyRequest) {
  return { ua: req.headers["user-agent"] ?? "", ip: req.ip };
}
function identity(req: FastifyRequest): RequestIdentity {
  if (!req.authIdentity) throw new AuthFailure(401, "Authentication required.");
  // Every route here acts on a PERSON's account or session. An integration
  // token has neither — and the WS ticket in particular is refused in v1: an
  // integration gets webhooks, not a seat on the event stream.
  if (req.authIdentity.kind !== "user") {
    throw new AuthFailure(403, "Integration tokens cannot use this endpoint.");
  }
  return req.authIdentity;
}
function sessionRequest(req: FastifyRequest): void {
  // SameSite=Strict is the primary CSRF boundary. Requiring a non-simple custom
  // header as well prevents a cross-site form from reaching cookie endpoints.
  if (req.headers["x-dispatch-session"] !== "refresh") throw new AuthFailure(403, "Invalid session request.");
}

export function registerAuthRoutes(app: FastifyInstance): void {
  const auth = app.auth;

  app.get("/api/auth/status", async (req) => auth.status(bearer(req)));
  // Owner-only: it was open to any signed-in account, and the service used to
  // write `enabled: false` unconditionally — so an invited member could turn
  // sign-in off for everyone. With auth off there is no identity and the local
  // user is the owner, which is the fresh-install prompt this exists for.
  app.post("/api/auth/first-run/dismiss", async (req) => {
    requireRole(req, "owner", {
      token: "Integration tokens cannot change sign-in.",
      insufficient: "Only the owner can change sign-in.",
    });
    await auth.dismissFirstRun(); return { ok: true };
  });

  app.post("/api/auth/bootstrap", async (req, reply) => {
    sessionRequest(req);
    const result = await auth.bootstrap(parseBody(req, BootstrapBody), meta(req));
    setRefresh(req, reply, result.refreshToken); return result.session;
  });
  app.post("/api/auth/login", async (req, reply) => {
    sessionRequest(req);
    const result = await auth.login(parseBody(req, LoginBody), meta(req));
    setRefresh(req, reply, result.refreshToken); return result.session;
  });
  app.post("/api/auth/enable", async (req, reply) => {
    sessionRequest(req);
    const result = await auth.enableWithPassword(parseBody(req, LoginBody), meta(req));
    setRefresh(req, reply, result.refreshToken); return result.session;
  });
  app.post("/api/auth/refresh", async (req, reply) => {
    sessionRequest(req);
    const result = await auth.refresh(cookie(req, REFRESH_COOKIE), meta(req));
    setRefresh(req, reply, result.refreshToken); return result.session;
  });
  app.post("/api/auth/setup/redeem", async (req, reply) => {
    sessionRequest(req);
    const result = await auth.redeemSetupCode(parseBody(req, RedeemBody), meta(req));
    setRefresh(req, reply, result.refreshToken); return result.session;
  });
  app.post("/api/auth/passkeys/login/options", async (req) => auth.authenticationOptions(meta(req)));
  app.post("/api/auth/passkeys/login/verify", async (req, reply) => {
    sessionRequest(req);
    const { id, response } = parseBody(req, PasskeySignInBody);
    const result = await auth.verifyAuthentication(
      { id, response: response as unknown as AuthenticationResponseJSON }, meta(req));
    setRefresh(req, reply, result.refreshToken); return result.session;
  });

  app.post("/api/auth/logout", async (req, reply) => {
    sessionRequest(req); await auth.logout(identity(req).sessionId); clearRefresh(req, reply); return { ok: true };
  });
  app.post("/api/auth/ws-ticket", async (req) => ({ ticket: await auth.wsTicket(identity(req)) }));
  app.get("/api/auth/security", async (req) => auth.security(identity(req)));
  app.get("/api/auth/users", async (req) => auth.listUsers(identity(req)));
  app.get("/api/auth/users/activity", async (req) => auth.listAccountActivity(identity(req)));
  app.put("/api/auth/webauthn", async (req) =>
    auth.updateWebAuthnSettings(identity(req), parseBody(req, WebAuthnBody)));
  app.put("/api/auth/ip-lookup", async (req) =>
    auth.setIpLookup(identity(req), parseBody(req, IpLookupBody).enabled));
  app.put("/api/auth/trusted-proxies", async (req) =>
    auth.setTrustProxy(identity(req), parseBody(req, TrustedProxiesBody).value));
  // A bodyless POST still mints a member link: that is what every invite was
  // before roles, and what an older SPA (the other instance's) still sends.
  app.post("/api/auth/setup-codes", async (req) =>
    auth.createSetupCode(identity(req), parseBody(req, RoleBody).role));
  app.post("/api/auth/password", async (req) => {
    await auth.updatePassword(identity(req), parseBody(req, PasswordBody)); return { ok: true };
  });
  app.post("/api/auth/totp/begin", async (req) => auth.beginTotp(identity(req)));
  app.post("/api/auth/totp/confirm", async (req) => {
    await auth.confirmTotp(identity(req), parseBody(req, z.object({ code: secret })).code); return { ok: true };
  });
  app.delete("/api/auth/totp", async (req) => {
    await auth.disableTotp(identity(req), parseBody(req, z.object({ password: secret })).password); return { ok: true };
  });
  app.post("/api/auth/passkeys/register/options", async (req) => auth.registrationOptions(identity(req)));
  app.post("/api/auth/passkeys/register/verify", async (req) => {
    const me = identity(req);
    const { response, name } = parseBody(req, PasskeyRegisterBody);
    await auth.verifyRegistration(me, response as unknown as RegistrationResponseJSON, name); return { ok: true };
  });
  app.delete("/api/auth/passkeys/:id", async (req) => {
    await auth.removePasskey(identity(req), parseParams(req, IdParams).id); return { ok: true };
  });
  app.delete("/api/auth/sessions/:id", async (req) => {
    await auth.revokeSession(identity(req), parseParams(req, IdParams).id); return { ok: true };
  });
  app.post("/api/auth/users/:id/reset", async (req) => {
    const me = identity(req);
    const { password } = parseBody(req, z.object({ password: secret }));
    await auth.ownerResetUser(me, parseParams(req, IdParams).id, password); return { ok: true };
  });
  app.put("/api/auth/users/:id/role", async (req) =>
    auth.setUserRole(identity(req), parseParams(req, IdParams).id, parseBody(req, RoleBody).role));
  app.delete("/api/auth/users/:id", async (req) => {
    await auth.ownerDeleteUser(identity(req), parseParams(req, IdParams).id); return { ok: true };
  });
  app.post("/api/auth/disable", async (req, reply) => {
    await auth.disable(identity(req)); clearRefresh(req, reply); return { ok: true };
  });
}
