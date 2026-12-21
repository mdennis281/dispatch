/**
 * Keep a long-lived socket honest about who opened it.
 *
 * A socket stamps its identity ONCE, at the upgrade, and both of ours (`/ws`
 * and the browser-preview stream) decide what a frame may do from that stamp.
 * So anything that changes the answer after connect must close the socket and
 * make the client come back with a fresh ticket: sign-out, a credential reset,
 * deleting the account, sign-in being turned on under an auth-off socket — and
 * a role change. That last one is why this is shared: it used to live inline in
 * `ws.ts` only, and a member who opened a preview stream and was then demoted
 * to viewer kept driving the agent's browser for as long as the socket lived.
 */
import type { FastifyInstance } from "fastify";
import type { RequestIdentity } from "../services/auth.js";

/**
 * How often to poll whether this socket's identity is still good.
 *
 * Was 1s, which meant every connected client re-read the shared auth/settings
 * files once a second — for a check whose answer only changes when a human
 * edits a user or signs out.
 */
export const IDENTITY_POLL_MS = 5_000;

/**
 * Consecutive FAILED identity checks (the check threw) tolerated before the
 * socket is closed. A thrown check is not a "no": the read goes at files in the
 * SHARED config dir, so the other instance's atomic rename is enough to make one
 * land on EPERM/EBUSY. Closing on the first throw turned that race into a
 * dropped socket — and a dropped socket is a visible reload of whatever chat the
 * user was reading. Only a definitive `false` closes immediately.
 */
export const IDENTITY_FAILURES_BEFORE_CLOSE = 3;

type Auth = Pick<FastifyInstance["auth"], "onSessionRevoked" | "identityStillValid" | "enabled">;

/**
 * Close `close` the moment `identity` stops being good. `identity` undefined
 * means the socket was let in with sign-in OFF; it closes once sign-in is on.
 * Returns the teardown — call it from the socket's close handler.
 */
export function watchSocketIdentity(
  auth: Auth,
  identity: RequestIdentity | undefined,
  close: (code: number, reason: string) => void,
  pollMs = IDENTITY_POLL_MS,
): () => void {
  const unsubRevocation = identity
    ? auth.onSessionRevoked((id) => {
        if (id === identity.sessionId) close(4401, "session revoked");
      })
    : () => {};
  // Identity credentials live in shared config while session families are
  // per instance. Polling the small stamped auth snapshot ensures a delete or
  // credential reset in stable closes the same user's dev socket promptly.
  let failures = 0;
  const timer = setInterval(() => {
    const check = identity
      ? auth.identityStillValid(identity)
      : auth.enabled().then((enabled) => !enabled);
    void check.then((valid) => {
      failures = 0;
      if (!valid) close(4401, "authentication changed");
    }).catch(() => {
      // Fail OPEN for a bounded number of tries: a transient read error says
      // nothing about whether the identity is still good, and tearing the
      // socket down costs the user their place in the chat they're reading.
      if (++failures >= IDENTITY_FAILURES_BEFORE_CLOSE) close(1011, "identity check failed");
    });
  }, pollMs);
  return () => {
    unsubRevocation();
    clearInterval(timer);
  };
}
