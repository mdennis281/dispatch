/**
 * The owner-only gate the plugin, plugin-catalog and account sign-in routes
 * share. Each says in its own words what was refused; the policy is one:
 *
 * - no identity means auth is off, and the single local user IS the owner;
 * - an integration token is never the owner, whatever its scopes say;
 * - an invited user is not.
 *
 * Returns the sent reply when it refused, else null.
 */
import type { FastifyReply, FastifyRequest } from "fastify";

export function refuseNonOwner(
  req: FastifyRequest,
  reply: FastifyReply,
  refusals: { token: string; member: string },
): FastifyReply | null {
  const who = req.authIdentity;
  if (!who) return null;
  if (who.kind !== "user") return reply.code(403).send({ error: refusals.token });
  if (!who.user.owner) return reply.code(403).send({ error: refusals.member });
  return null;
}
