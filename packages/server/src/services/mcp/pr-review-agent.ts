/**
 * Where Dispatch's OWN reviewer stands on a pull request: whether a round is
 * running, stopped, or spent, and the sentence that tells the agent so.
 */
import {
  prReviewAgentView,
  type PrReviewAgentView,
  type ChatStatus,
  type PrReviewAgentState,
} from "@dispatch/shared";
import { TERMINAL_STATES } from "./tool-kit.js";

/**
 * How long a CLAIMED-but-unposted review round is presumed to still be running
 * when its chat cannot be found in the broker.
 *
 * The round lease is written BEFORE the reviewer chat exists (see
 * `PrRegistry.claimReviewAgent`), and a chat that has finished is no longer a
 * live session — so `broker.getStatus` answers `undefined` for both "spawning"
 * and "long gone". This window separates them: inside it the round gets the
 * benefit of the doubt, outside it a round that has posted nothing has stopped.
 * A round whose chat IS live overrides the window in either direction, so this
 * only has to cover spawn latency, never the length of a review.
 */
export const REVIEW_ROUND_GRACE_MS = 5 * 60_000;

/**
 * A spent review cap, as `watch_pr` needs it: the counters to report, and
 * whether anything can still arrive from the final round.
 *
 * Only ever built for a cap that IS spent — the rule itself lives in
 * `prReviewAgentView`, so the tool and the PR row can never disagree about when
 * the reviewer is done.
 */
export interface SpentReviewRounds {
  round: number;
  maxRounds: number;
  posted: boolean;
  /**
   * The final round is claimed and hasn't posted, and its chat is (or may still
   * be) working. Nothing is reported while this holds: "no review is coming" is
   * a false claim about a review being written right now, and the watch has
   * something real to wait for.
   */
  inFlight: boolean;
}

/**
 * Reduce a PR row's reviewer state to {@link SpentReviewRounds} — or null,
 * meaning another round can still spawn and `watch_pr` should keep waiting the
 * way it always has.
 *
 * The cap rule itself is `prReviewAgentView`'s `roundsSpent`, not re-derived
 * here: the chip on the PR row and this tool have to mean the same thing by
 * "the reviewer is done", and two copies of `rounds >= maxRounds` would drift
 * the first time one of them grew a special case.
 */
export function spentReviewRounds(
  state: PrReviewAgentState | null,
  opts: { statusOf: (chatId: string) => ChatStatus | undefined; now: number },
): SpentReviewRounds | null {
  const v = prReviewAgentView(state ?? undefined);
  // No cap recorded on the row = no claim to make. Older rows predate it, and
  // inventing a denominator would report a permanent stop we cannot see.
  if (!v?.roundsSpent || v.maxRounds == null) return null;
  // `running` means a round is CLAIMED and nothing has been posted for it. The
  // row cannot tell a reviewer three minutes into the diff from one whose chat
  // died — and here the dead one is the normal case, because the reviewer
  // credential 403s on post — so ask the chat instead. A session we can see is
  // authoritative in both directions; one we can't gets the spawn window (see
  // {@link REVIEW_ROUND_GRACE_MS}) and nothing more.
  const live = v.chatId ? opts.statusOf(v.chatId) : undefined;
  const inFlight =
    v.phase === "running" &&
    (live !== undefined
      ? !TERMINAL_STATES.has(live)
      : opts.now - (v.at ?? 0) < REVIEW_ROUND_GRACE_MS);
  return { round: v.round, maxRounds: v.maxRounds, posted: v.posted, inFlight };
}

/**
 * Where Dispatch's own reviewer stands on a PR, as `watch_pr` reports it on
 * EVERY return — not only when something has gone wrong.
 *
 * WHY. `watch_pr` used to speak about this reviewer only in the failure cases
 * (stalled, spent, blocked). In the normal case — a round queued for the sweep,
 * or a reviewer chat three minutes into the diff — a timeout said "no new
 * activity" and green CI said "nothing to fix, merge it", so from the author's
 * side a review in flight was indistinguishable from one never asked for. The
 * observed result was agents calling `request_review` again and again on a
 * round that was already running. This states the in-flight review so the
 * agent can see it is coming; it deliberately does not FORBID re-requesting.
 */
export interface ReviewAgentStatus {
  /** One human-readable sentence for the tool result. */
  line: string;
  /** True while a round is asked-for or running and expected to post. */
  inProgress: boolean;
  /** Machine-readable twin of {@link line}, for the result's JSON tail. */
  json: {
    phase: PrReviewAgentView["phase"];
    round: number;
    maxRounds?: number;
    chatId?: string;
    /** The reviewer chat's live broker status, when it has a session. */
    chatStatus?: ChatStatus;
    /** How long the current phase has lasted, in whole seconds. */
    sinceSeconds?: number;
  };
}

/** "45s", "6m", "1h12m" — coarse on purpose; the agent needs scale, not precision. */
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/**
 * Reduce a PR row's reviewer state to {@link ReviewAgentStatus}, or null when
 * the project has no Dispatch reviewer on this PR (say nothing — see
 * `prReviewAgentView`).
 */
export function describeReviewAgent(
  state: PrReviewAgentState | null,
  opts: { statusOf: (chatId: string) => ChatStatus | undefined; now: number },
): ReviewAgentStatus | null {
  const v = prReviewAgentView(state ?? undefined);
  if (!v) return null;
  const since = v.at != null ? opts.now - v.at : undefined;
  const of = v.maxRounds != null ? `${v.round} of ${v.maxRounds}` : `${v.round}`;
  const live = v.chatId ? opts.statusOf(v.chatId) : undefined;
  const chatRef = v.chatId ? ` (reviewer chat ${v.chatId})` : "";
  const json: ReviewAgentStatus["json"] = {
    phase: v.phase,
    round: v.round,
    ...(v.maxRounds != null ? { maxRounds: v.maxRounds } : {}),
    ...(v.chatId ? { chatId: v.chatId } : {}),
    ...(live ? { chatStatus: live } : {}),
    ...(since != null ? { sinceSeconds: Math.round(since / 1000) } : {}),
  };
  const took = since != null ? ` ${ago(since)} ago` : "";
  const forDur = since != null ? ` for ${ago(since)}` : "";

  switch (v.phase) {
    case "queued":
      return {
        inProgress: true,
        json,
        line:
          `requested${took}, waiting for the review sweep (~every 90s) to start a reviewer ` +
          "chat. The request is registered — watch_pr returns when the review posts.",
      };
    case "running": {
      // The same ambiguity `spentReviewRounds` resolves: a claimed, unposted
      // round reads identically whether its chat is mid-diff or dead. A live
      // session is authoritative; without one, only the spawn window counts.
      if (live === "queued") {
        return {
          inProgress: true,
          json,
          line:
            `round ${of} claimed${took}; its reviewer chat is waiting for a free session ` +
            `slot${chatRef}. watch_pr has bumped it ahead of unrelated work.`,
        };
      }
      // `failed` on top of TERMINAL_STATES: a crashed reviewer chat sits in
      // `failed`, and reading it as live told the agent "being reviewed now"
      // about a round that would never post. Local rather than widening
      // TERMINAL_STATES, which `wait_for_chat` also reads.
      if (live !== undefined && !TERMINAL_STATES.has(live) && live !== "failed") {
        return {
          inProgress: true,
          json,
          line: `round ${of} is being reviewed now${chatRef}, running${forDur}.`,
        };
      }
      if (live === undefined && (since ?? Infinity) < REVIEW_ROUND_GRACE_MS) {
        return {
          inProgress: true,
          json,
          line: `round ${of} claimed${took}; its reviewer chat is starting${chatRef}.`,
        };
      }
      return {
        inProgress: false,
        json,
        line:
          `round ${of} was claimed${took} but its reviewer chat ` +
          (live ? `is ${live}` : "is not running") +
          ` and nothing was posted${chatRef} — that round is not coming.`,
      };
    }
    case "reviewed":
    case "spent": {
      const detail = [
        v.postedEvent?.toLowerCase().replace(/_/g, " "),
        v.findings != null ? `${v.findings} finding(s)` : undefined,
      ]
        .filter(Boolean)
        .join(", ");
      return {
        inProgress: false,
        json,
        line:
          `round ${of} posted${took}${detail ? ` (${detail})` : ""}` +
          (v.phase === "spent" ? "; every round is used." : "."),
      };
    }
    case "blocked":
      return {
        inProgress: false,
        json,
        line: `cannot run: ${v.problem ?? "unknown problem"}`,
      };
  }
}
