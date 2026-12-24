/**
 * Passkey verification, with its refusals told apart from its faults.
 *
 * `@simplewebauthn/server` answers a passkey that does not check out by
 * THROWING a plain `Error`: a stale challenge, another origin, a counter that
 * went backwards. Those are somebody failing to sign in, so they are the 400
 * they have always been. They need naming here, because `routes/auth.ts` no
 * longer turns every error into that 400: anything unnamed is a logged 500.
 *
 * The reason goes to the log and not to the caller. "Unexpected origin" is the
 * whole diagnosis of a passkey that stopped working after a hostname change,
 * and it was never written down anywhere.
 */
import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { HttpError } from "@dispatch/shared";
import { logger } from "../log.js";

/** What a person is told when an attempt could not be completed, and no more than that. */
export const AUTH_INCOMPLETE = "Unable to complete authentication request.";

export class PasskeyRefused extends HttpError {
  constructor(cause: unknown) {
    super(400, AUTH_INCOMPLETE, { cause });
  }
}

function refusing<A, R>(what: string, verify: (options: A) => Promise<R>): (options: A) => Promise<R> {
  return async (options) => {
    try {
      return await verify(options);
    } catch (err) {
      logger("auth").warn("passkey refused", { step: what, err });
      throw new PasskeyRefused(err);
    }
  };
}

export const checkPasskeyRegistration = refusing("register", verifyRegistrationResponse);
export const checkPasskeySignIn = refusing("sign-in", verifyAuthenticationResponse);
