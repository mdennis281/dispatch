/**
 * The one place a route asks "may this caller do this?" by role. It replaced
 * `refuseNonOwner`, which answered only "owner or not" — enough while every
 * signed-in account was either the owner or an invited member, and not once
 * read-only viewers existed. The policy:
 *
 * - no identity means sign-in is off, the gate only admits this computer
 *   (local-only.ts), and the single local person IS the owner;
 * - an integration token has no role at all, whatever its scopes say — it is
 *   confined to its own surface by the gate and refused here outright;
 * - a signed-in person has exactly the role on their account.
 *
 * Viewers are mostly kept out by the GLOBAL gate (see viewer-policy.ts), not by
 * calls to this — default-deny there means a new write route is safe without
 * remembering to add a check. This is for the narrower owner-only surfaces.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { roleAtLeast, type UserRole } from "@dispatch/shared";

/** The caller's role, or null for an integration token (which has none). */
export function requestRole(identity: FastifyRequest["authIdentity"]): UserRole | null {
  if (!identity) return "owner";
  if (identity.kind !== "user") return null;
  return identity.user.role;
}

/**
 * Refuse unless the caller holds at least `min`. Each route says in its own
 * words what was refused. Returns the sent reply when it refused, else null.
 */
export function refuseBelowRole(
  req: FastifyRequest,
  reply: FastifyReply,
  min: UserRole,
  refusals: { token: string; insufficient: string },
): FastifyReply | null {
  const role = requestRole(req.authIdentity);
  if (role === null) return reply.code(403).send({ error: refusals.token });
  if (!roleAtLeast(role, min)) return reply.code(403).send({ error: refusals.insufficient });
  return null;
}
