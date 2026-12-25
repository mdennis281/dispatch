/**
 * FALLING BACK TO ANOTHER SUBSCRIPTION WHEN ONE RUNS OUT.
 *
 * Hitting a 5-hour or weekly limit used to mean one thing: the chat parks and
 * waits for the window to reopen (services/resume-scheduler.ts). That is the
 * right answer only when there is nowhere else to go. With a second login
 * configured — another Claude account, or Claude for a Codex chat — the work can
 * carry on immediately instead of stopping for hours.
 *
 * WHAT THIS DOES NOT DECIDE. The chain is pure configuration, read from each
 * subscription's `fallbacks` (see `fallbackChain` in @dispatch/shared). This
 * service only filters that list down to accounts that could actually take the
 * work right now, and hands the move to `SessionBroker.setSubscription`, which
 * already knows how to carry a session across config dirs and how to degrade to
 * a transcript handoff when it can't.
 *
 * ONE HOP IS NOT ALWAYS LOSSLESS. Claude → Claude copies the session file, so
 * the chat continues with its real context. Codex → Claude cannot (no provider
 * implements `transferSession` across providers), so it continues from a
 * transcript handoff. That cost is the user's to accept by configuring the edge;
 * it is not a reason to refuse the hop, because the alternative is a chat that
 * does nothing at all until tomorrow.
 *
 * THE EXHAUSTION LEDGER is why this is a service and not a function. An account
 * that just ended a turn with a limit sentence is known-dead until its window
 * reopens, and that fact has to outlive the chat that discovered it: otherwise
 * A→B→A ping-pongs, since each hop re-reads a usage API whose snapshot is up to
 * five minutes old and whose failure mode is "looks fine". It is deliberately
 * in-memory — a restart drops it, and the usage read plus the next real limit
 * sentence rebuild it — because it is a cache of something the provider owns.
 *
 * A LOGIN FILE IS NOT A LOGIN. This used to trust `subscriptionStatuses`, whose
 * `loggedIn` is `existsSync` on the provider's credentials file. When a refresh
 * token dies, Claude Code blanks the tokens and leaves the file where it is, so
 * that answered "logged in" about an account nobody could use. On 2026-12-24
 * three chats were moved onto such an account within half a minute, each was
 * refused there, and none had a resume armed because the move had "worked". So
 * the account is now asked through the provider's own probe, the same one that
 * refuses a turn, and a target that refuses a chat anyway is held off instead of
 * being handed the next one.
 */
import {
  accountLabel,
  fallbackChain,
  isLoggedOut,
  usageWindowsOf,
  type HarnessKind,
  type ResolvedSubscription,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { EventBus } from "../bus.js";
import type { HarnessRegistry } from "../harness/index.js";
import { accountOf, chatSubscription, subscriptionStatuses } from "./subscriptions.js";
import { readAccountUsage, usageExhausted, type AccountUsage, type UsageReadDeps } from "./usage-read.js";
import type { ProviderLogins } from "./provider-logins.js";
import { UNKNOWN_RESET_MS, isoTime, refusedAsLoggedOut } from "./limit-recovery.js";
import { logger } from "../log.js";

const log = logger("failover");

/**
 * How long after moving a chat to ignore another limit report for it.
 *
 * ONE limit can end a turn TWICE. A real Codex transcript ends with a
 * `usage_limit` result and a `failed` result 24ms apart, carrying the identical
 * sentence — the turn's error, then the turn settling on it. Our Codex adapter
 * reports that once since 2026-12-25; another provider's may not. Acting
 * on the second is actively harmful: by then the chat is already on the
 * fallback, so `from` resolves to the ACCOUNT WE JUST MOVED TO, which would be
 * marked dead and moved off again — burning a healthy account and a tier per
 * duplicate.
 *
 * A window rather than de-duplicating on the reason text, because the two rows
 * are not guaranteed to be identical.
 *
 * SHORT, because a genuine second limit can follow quickly: an account that is
 * already out refuses its first turn in about a third of a second (351ms on
 * 2026-12-24) plus the time to start a session. This was a minute, on the
 * assumption that the new account would have to run a whole turn first, and a
 * chat that hit the second limit inside it was neither moved on nor counted
 * against that account. `ResumeScheduler` also drops a report that arrives while
 * the first is still being acted on, which is where the real duplicate lands.
 */
const MOVE_COOLDOWN_MS = 1_000;

/**
 * How long an account that refused a chat is left alone.
 *
 * Long enough that the chats which hit the same limit in the same minute do not
 * all try it, short enough that an account someone has since repaired is not
 * passed over for the rest of the day.
 */
const HOLD_MS = 10 * 60_000;

/** Why a candidate was passed over, when a person logging in would change it. */
const LOGGED_OUT = "not logged in";

/** A completed move. */
export interface FailoverResult {
  /** The account whose limit started this, however many targets were tried since. */
  from: ResolvedSubscription;
  to: ResolvedSubscription;
  /** Accounts this chat has already failed to continue on, so none is tried twice. */
  tried?: ReadonlySet<string>;
}

export interface FailoverServiceOpts {
  store: Store;
  bus: EventBus;
  harnesses: HarnessRegistry;
  /**
   * Move the chat. Injected rather than taking the broker, because the broker
   * constructs this service's caller — and because the whole contract here is
   * "pick an account", which is testable without a session machine.
   */
  switchTo: (chatId: string, subscriptionId: string) => Promise<void>;
  /** The login probe behind the "not logged in" refusal at turn start. */
  logins: Pick<ProviderLogins, "refresh">;
  now?: () => number;
}

export class FailoverService {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly harnesses: HarnessRegistry;
  /** The registry as `readAccountUsage` wants it, built once. */
  private readonly usageDeps: UsageReadDeps;
  private readonly switchTo: (chatId: string, subscriptionId: string) => Promise<void>;
  private readonly logins: FailoverServiceOpts["logins"];
  private readonly now: () => number;
  /** subscription id → epoch ms its window reopens. See the header. */
  private readonly dead = new Map<string, number>();
  /** chat id → when it last moved. See {@link MOVE_COOLDOWN_MS}. */
  private readonly moved = new Map<string, number>();
  /**
   * subscription id → the hold a refused chat put on it. `untilLogin` when the
   * login probe was what refused: then a probe that says yes ends the hold early,
   * so logging in again is enough and nobody waits out {@link HOLD_MS}.
   */
  private readonly held = new Map<string, { until: number; untilLogin: boolean }>();

  constructor(opts: FailoverServiceOpts) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.harnesses = opts.harnesses;
    this.usageDeps = { harnesses: opts.harnesses };
    this.switchTo = opts.switchTo;
    this.logins = opts.logins;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Record that an account is out of budget until `resetsAt`.
   *
   * Called for every limit we see, including ones we then fail to act on — the
   * knowledge is worth keeping either way, since the next chat to consider this
   * account as a fallback target should skip it.
   */
  markExhausted(subscriptionId: string, resetsAt?: number): void {
    const until = resetsAt && resetsAt > this.now() ? resetsAt : this.now() + UNKNOWN_RESET_MS;
    const existing = this.dead.get(subscriptionId);
    // Keep the later reset: a weekly limit must not be shortened by a 5-hour
    // one seen afterwards.
    if (existing === undefined || until > existing) this.dead.set(subscriptionId, until);
  }

  /** Is this account known-dead right now (and not merely stale in the ledger)? */
  private isDead(subscriptionId: string): boolean {
    const until = this.dead.get(subscriptionId);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.dead.delete(subscriptionId);
    return false;
  }

  private holdOn(subscriptionId: string): { untilLogin: boolean } | undefined {
    const hold = this.held.get(subscriptionId);
    if (hold && hold.until <= this.now()) this.held.delete(subscriptionId);
    return this.held.get(subscriptionId);
  }

  /**
   * Could this account sign in right now? Asked afresh, because we are about to
   * move a conversation onto the answer.
   *
   * A probe that could not run (a timeout on a busy box, a provider that has
   * none) falls back to the credentials file, as a turn start would let it
   * through too. Being wrong there costs one refused continue, which
   * {@link onContinueFailed} recovers from.
   */
  private async loggedIn(account: ResolvedSubscription, fileSaysSo: boolean): Promise<boolean> {
    const hold = this.holdOn(account.id);
    const status = await this.logins
      .refresh(account.provider, accountOf(account))
      .catch(log.fallback(undefined, "fallback account's login could not be checked", { account: account.id }));
    if (!status?.checked) return !hold && fileSaysSo;
    if (isLoggedOut(status)) return false;
    this.held.delete(account.id);
    return true;
  }

  /**
   * The first account in `from`'s chain that could take work right now, or null.
   *
   * Cheapest filter first: the provider has to be installed (falling back to a
   * runtime that isn't on this machine fails on the first turn), the account must
   * not be known to be out of budget or to have just refused a chat, it has to be
   * logged in, and its usage must not say it is out.
   */
  async pick(
    from: ResolvedSubscription,
    opts: { chatId?: string; tried?: ReadonlySet<string> } = {},
  ): Promise<ResolvedSubscription | null> {
    const settings = await this.store.settingsOrNull();
    const candidates = fallbackChain(settings, from.id);
    if (candidates.length === 0) return null;
    const installed = new Set<HarnessKind>(
      this.harnesses
        .list()
        .filter((h) => h.runtime().available)
        .map((h) => h.kind),
    );
    const statuses = subscriptionStatuses(settings);
    const skipped: string[] = [];
    let picked: ResolvedSubscription | null = null;
    for (const candidate of candidates) {
      const why = await this.unusable(candidate, installed, opts.tried, !!statuses.find((s) => s.id === candidate.id)?.loggedIn);
      if (!why) {
        picked = candidate;
        break;
      }
      skipped.push(`${candidate.id}: ${why}`);
    }
    if (skipped.length > 0) {
      // Warn only for the one a person can fix. An account that is merely out of
      // budget comes back by itself.
      log.log(skipped.some((s) => s.endsWith(LOGGED_OUT)) ? "warn" : "info", "fallback accounts passed over", {
        chatId: opts.chatId,
        account: from.id,
        skipped: skipped.join(", "),
        picked: picked?.id,
      });
    }
    return picked;
  }

  /** Why `candidate` cannot take a chat right now, or undefined when it can. */
  private async unusable(
    candidate: ResolvedSubscription,
    installed: ReadonlySet<HarnessKind>,
    tried: ReadonlySet<string> | undefined,
    fileSaysLoggedIn: boolean,
  ): Promise<string | undefined> {
    if (!installed.has(candidate.provider)) return "provider not installed";
    if (tried?.has(candidate.id)) return "already refused this chat";
    if (this.isDead(candidate.id)) return "out of budget";
    const hold = this.holdOn(candidate.id);
    if (hold && !hold.untilLogin) return "refused a chat recently";
    if (!(await this.loggedIn(candidate, fileSaysLoggedIn))) return LOGGED_OUT;
    // Forced fresh: a cached snapshot can be five minutes old, and we are
    // about to move a conversation onto this account on the strength of it.
    // A read that fails answers "has budget" (see `usageExhausted`), which is
    // the right bias — the hop's own limit sentence would catch it, and that
    // costs a turn where refusing costs the whole task.
    const usage = await readAccountUsage(this.usageDeps, candidate, true).catch(
      log.fallback(null, "fallback account's usage could not be read", { account: candidate.id }),
    );
    if (usage && usageExhausted(usage)) {
      this.markExhausted(candidate.id, nextReset(usage));
      return "out of budget";
    }
    return undefined;
  }

  /** The account a chat runs under now, or null when it has none to speak of. */
  async currentAccount(chatId: string): Promise<ResolvedSubscription | null> {
    const chat = await this.store.chatOrNull(chatId);
    if (!chat?.harness) return null;
    return chatSubscription(await this.store.settingsOrNull(), {
      harness: chat.harness,
      subscriptionId: chat.subscriptionId,
    });
  }

  /**
   * A chat's turn died on a usage limit — move it to a fallback and say so.
   *
   * Returns the move, or null when there was nowhere to go, which is the signal
   * to fall back on falling back: the caller parks the chat until the window
   * reopens, exactly as before this service existed.
   */
  async onLimit(
    chatId: string,
    reason: string,
    resetsAt: number | undefined,
  ): Promise<FailoverResult | null> {
    // The same limit, reported a second time. Nothing to do and real harm
    // available if we try — see MOVE_COOLDOWN_MS.
    const lastMove = this.moved.get(chatId);
    if (lastMove !== undefined && this.now() - lastMove < MOVE_COOLDOWN_MS) return null;
    const from = await this.currentAccount(chatId);
    if (!from) return null;
    this.markExhausted(from.id, resetsAt);
    log.info("usage limit hit", { chatId, account: from.id, resetsAt: isoTime(resetsAt) });
    return this.moveOn(chatId, from, new Set(), `${accountLabel(from)} is out of budget (${reason.trim()})`);
  }

  /**
   * The chat could not continue on the account it was moved to (or, with no
   * `moved`, on its own). Leave that account alone for a while and move the chat
   * to the next one its ORIGINAL account names.
   *
   * With nobody left the chat goes BACK to the account it started on, and null
   * tells the caller to arm a resume there. That is the one account with a known
   * future: it ran this chat until its window closed, so its login works, and we
   * were told when the window reopens. Left on the target it would wake up, if at
   * all, on an account that has already refused it.
   */
  async onContinueFailed(chatId: string, err: unknown, moved?: FailoverResult): Promise<FailoverResult | null> {
    const from = moved?.from ?? (await this.currentAccount(chatId));
    if (!from) return null;
    const failed = moved?.to ?? from;
    this.held.set(failed.id, { until: this.now() + HOLD_MS, untilLogin: refusedAsLoggedOut(err) });
    const tried = new Set([...(moved?.tried ?? []), failed.id]);
    const next = await this.moveOn(chatId, from, tried, `${accountLabel(failed)} could not take this chat`);
    if (next) return next;
    if (failed.id !== from.id) {
      try {
        await this.switchTo(chatId, from.id);
        log.info("chat returned to its own account", { chatId, from: failed.id, to: from.id });
      } catch (switchErr) {
        // Still recoverable: the resume fires on the refusing account, is
        // refused, and walks that account's own chain from there.
        log.warn("chat could not be returned to its own account", { chatId, from: failed.id, to: from.id, err: switchErr });
      }
    }
    return null;
  }

  /** Move the chat to the first account in `from`'s chain that accepts it. */
  private async moveOn(
    chatId: string,
    from: ResolvedSubscription,
    tried: Set<string>,
    cause: string,
  ): Promise<FailoverResult | null> {
    for (;;) {
      const to = await this.pick(from, { chatId, tried });
      if (!to) return null;
      // Announced BEFORE the move, because `setSubscription` publishes its own
      // "Switched to …" notice and a bare switch with no stated cause reads as
      // something the human did.
      this.notice(chatId, `${cause} — falling back to ${accountLabel(to)}.`);
      try {
        await this.switchTo(chatId, to.id);
      } catch (err) {
        log.warn("chat could not be moved to a fallback account", { chatId, from: from.id, to: to.id, err });
        this.notice(
          chatId,
          `Could not fall back to ${accountLabel(to)}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        // Bounded by the chain: every pass adds one account to `tried`.
        tried.add(to.id);
        continue;
      }
      this.moved.set(chatId, this.now());
      log.info("chat moved to a fallback account", { chatId, from: from.id, to: to.id });
      return { from, to, tried };
    }
  }

  /**
   * The account a NEW chat should actually start on.
   *
   * A chat created against an account with nothing left would otherwise burn a
   * turn discovering that, then fall back — which works, but means every chat
   * spawned after a limit opens with an error in it. Resolution stays with
   * `resolveChatPosture`; this only redirects an answer already known to be
   * dead, and returns null to mean "keep what you resolved".
   */
  async redirectNewChat(resolved: ResolvedSubscription): Promise<ResolvedSubscription | null> {
    // Cached, not forced: this runs on every chat creation, and a cheap stale
    // "fine" simply leaves the old behaviour in place.
    const usage = await readAccountUsage(this.usageDeps, resolved, false).catch(() => null);
    const out = this.isDead(resolved.id) || (usage ? usageExhausted(usage) : false);
    if (!out) return null;
    if (usage) this.markExhausted(resolved.id, nextReset(usage));
    const to = await this.pick(resolved);
    if (to) log.info("new chat started on a fallback account", { from: resolved.id, to: to.id });
    return to;
  }

  private notice(chatId: string, text: string, level: "info" | "error" = "info"): void {
    this.bus.publish({ type: "notice", chatId, level, text });
  }
}

/**
 * When the account becomes usable again: the LATEST reopening among the windows
 * that are out. The latest rather than the soonest because an account whose
 * weekly budget is gone is not usable when its 5-hour window rolls over.
 *
 * `reached` widens that to EVERY window, because the runtime's own verdict is
 * independent of the percentages — Codex sets it from a spend cap or a rate
 * limit type, which can fire at 60% used. Reading only the full windows there
 * found nothing and fell back to the one-hour guess, so a spend-capped account
 * got a fresh forced usage read every hour for as long as the cap held, instead
 * of waiting for the real reset already sitting in the snapshot.
 */
export function nextReset(usage: AccountUsage): number | undefined {
  const times = usageWindowsOf(usage.snapshot).flatMap((w) =>
    (usage.reached || w.percent >= 100) && typeof w.resetsAt === "number" ? [w.resetsAt] : [],
  );
  return times.length > 0 ? Math.max(...times) : undefined;
}
