/**
 * Whether the person at this screen may do what the server keeps for the owner.
 *
 * With sign-in off there is one local person and they are the owner, the same rule
 * `requestRole` applies on the server. A hook of its own because a page that gets this
 * wrong looks fine to the owner who wrote it: the Plugins page went on offering its
 * switch, its settings form and Connect to members after the server began to refuse
 * them (#633), and each answered with a 403.
 */
import { useAuth } from "./auth.js";

type AuthView = Pick<ReturnType<typeof useAuth.getState>, "status" | "user">;

export function hasOwnerAccess({ status, user }: AuthView): boolean {
  return status?.enabled !== true || user?.owner === true;
}

export function useOwnerAccess(): boolean {
  return useAuth(hasOwnerAccess);
}
