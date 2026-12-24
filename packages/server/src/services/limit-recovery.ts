/**
 * Judging a continuation that did not go through, for the two services that act
 * on it (resume-scheduler.ts decides WHEN to try again, failover.ts decides
 * WHERE).
 *
 * The question that matters is whose fault it was. An account that will not run
 * the chat has to be left for another one; anything else (a chat record another
 * process holds locked, a project that is gone) follows the chat to every
 * account, so moving it would spend the fallback chain on a fault that no
 * account has.
 */
import type { Chat, ResumePlan } from "@dispatch/shared";
import { ProviderUnavailableError } from "../harness/index.js";

/**
 * How long to wait before each further try at a continuation that failed for a
 * reason no other account would fix. Four tries over about seven hours: long
 * enough that someone can log in again after a night's work stopped, and bounded
 * because a chat whose project was deleted would otherwise retry for ever.
 */
export const RETRY_DELAYS_MS: readonly number[] = [60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];

/**
 * The resume this chat still has coming, or undefined when there is none.
 *
 * A retry follows a failure that somebody may have seen and dealt with themselves. A
 * message the chat accepted since then means it is no longer stopped, and a second
 * "continue" would land in the middle of what they asked for, so the scheduler drops
 * it. Asked here by the scheduler AND by the notice to a parent chat, because a parent
 * told "it continues by itself" about a retry that will be dropped waits for good.
 */
export function resumeStillDue(chat: Pick<Chat, "resume" | "lastUserMessageAt"> | null): ResumePlan | undefined {
  const plan = chat?.resume;
  if (!plan || plan.cancelledAt || plan.firedAt) return undefined;
  if (!plan.attempts) return plan;
  const scheduledAt = plan.at - (RETRY_DELAYS_MS[plan.attempts - 1] ?? 0);
  return (chat.lastUserMessageAt ?? 0) > scheduledAt ? undefined : plan;
}

/** When to look again at an account whose limit named no reset time. */
export const UNKNOWN_RESET_MS = 60 * 60_000;

/**
 * Does this errored turn say its account could not sign in?
 *
 * A login probe cannot always tell. Given a token that has expired and cannot be
 * refreshed, `claude auth status` answers `loggedIn: true` until a turn has
 * tried it, and that turn ends with the first sentence below (reproduced
 * 2026-12-24). Only ever asked about a chat failover has just moved, so a loose
 * match costs one more move and not a wrong verdict on an ordinary failure.
 */
export function isSignInFailure(text: string | undefined): boolean {
  return !!text && SIGN_IN_RE.test(text);
}
const SIGN_IN_RE =
  /\bfailed to authenticate\b|\bplease run \/login\b|\bnot logged in\b|\binvalid api key\b|\bsign in again\b|\b401 unauthorized\b|\boauth (?:session|token)[\w ]{0,20} (?:expired|revoked)\b/i;

/** Did the ACCOUNT refuse this continuation, so that another one might not? */
export function accountRefused(err: unknown): boolean {
  return err instanceof ProviderUnavailableError || isSignInFailure(err instanceof Error ? err.message : undefined);
}

/** Was it refused on the login probe's word, which the next probe can take back? */
export function refusedAsLoggedOut(err: unknown): boolean {
  return err instanceof ProviderUnavailableError && err.unavailable.reason === "logged-out";
}

/**
 * A time as the log keeps it. A provider's reset time is its own claim, and
 * `toISOString` throws on one that is out of range: a log line must not be what
 * stops a chat from being recovered.
 */
export function isoTime(ms: number | undefined): string | undefined {
  if (ms === undefined) return undefined;
  const at = new Date(ms);
  return Number.isNaN(at.getTime()) ? String(ms) : at.toISOString();
}
