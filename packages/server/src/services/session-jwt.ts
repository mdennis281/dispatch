/**
 * The two short-lived tokens a session hands out: the access token (`access`)
 * and the WebSocket ticket (`ws`). HS256, signed with the install's own secret.
 *
 * Whether the session and the account behind one are still good is
 * `services/auth.ts`'s question; this only answers whether we signed it and
 * whether it has run out.
 */
import { createHmac } from "node:crypto";
import { safeEqual } from "./safe-equal.js";

export type SessionTokenType = "access" | "ws";

export function b64url(input: Uint8Array | string): string {
  return Buffer.from(input).toString("base64url");
}

function signatureOf(secret: string, signed: string): string {
  return createHmac("sha256", Buffer.from(secret, "base64url")).update(signed).digest("base64url");
}

export function signJwt(secret: string, payload: Record<string, unknown>): string {
  const signed = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}`;
  return `${signed}.${signatureOf(secret, signed)}`;
}

/** What a token we signed says, whether or not it has run out. */
function signedPayload(secret: string, token: string, type: SessionTokenType): (Record<string, unknown> & { exp: number }) | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  if (!safeEqual(signatureOf(secret, `${parts[0]}.${parts[1]}`), parts[2]!)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    if (payload.typ !== type || typeof payload.exp !== "number") return null;
    return { ...payload, exp: payload.exp };
  } catch { return null; }
}

const hasRunOut = (payload: { exp: number }): boolean => payload.exp <= Math.floor(Date.now() / 1000);

export function verifyJwt(secret: string, token: string, type: SessionTokenType): Record<string, unknown> | null {
  const payload = signedPayload(secret, token, type);
  return payload && !hasRunOut(payload) ? payload : null;
}

/**
 * Why a WebSocket ticket was just refused, for the log. In words: the ticket is
 * a credential. "Expired" is worth telling apart, because a ticket lives 30
 * seconds and a stalled server can take longer than that to look at one.
 */
export function whyTicketRefused(secret: string, ticket: string | undefined): string {
  if (!ticket) return "no ticket";
  const payload = signedPayload(secret, ticket, "ws");
  if (!payload) return "not a ticket from this server";
  return hasRunOut(payload) ? "ticket expired" : "session ended or account changed";
}
