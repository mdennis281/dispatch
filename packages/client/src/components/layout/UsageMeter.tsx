import { useEffect, useState } from "react";
import { RotateCcw, RotateCw, Gauge as GaugeIcon } from "lucide-react";
import {
  chatAccountOf,
  providerFor,
  usageAtCap,
  type ResetGrant,
  type ResetSpendOutcome,
  type SubscriptionUsage,
  type TitledUsageWindow,
  type UsageWindow,
} from "@dispatch/shared";
import { hasWindows, usageKey, useUsage } from "../../stores/usage.js";
import { useSubscriptions } from "../../stores/subscriptions.js";
import { useChats } from "../../stores/chats.js";
import { clampPct, untilShort, relTime } from "../../lib/format.js";
import { cn } from "../../lib/cn.js";
import { HoverCard } from "../ui/HoverCard.js";
import { Spinner } from "../ui/Spinner.js";
import { Tooltip } from "../ui/Tooltip.js";
import { Button } from "../ui/Button.js";
import { SplitBar } from "../ui/SplitBar.js";
import { windowTag } from "../../lib/usageWindow.js";
import { BAR_W, GAUGE_LINE_TRIGGER, GAUGE_TRIGGER, Gauge, type GaugeLayout } from "./Gauge.js";

/** Escalating tone by utilization — accent (fine) → warn → danger. */
function tone(pct: number): { text: string; bar: string } {
  if (pct >= 90) return { text: "text-danger", bar: "bg-danger" };
  if (pct >= 70) return { text: "text-warn", bar: "bg-warn" };
  return { text: "text-accent-hi", bar: "bg-accent" };
}


/**
 * One window as ONE line: title, bar, percent, reset. The old row was three
 * lines (label + percent, bar, "resets in") — fine for one account's two
 * windows, but stacked across every account it made the card taller than the
 * screen it hangs from.
 */
function WindowLine({ win, now }: { win: TitledUsageWindow; now: number }) {
  const t = tone(win.percent);
  return (
    <div className="grid grid-cols-[6.5rem_1fr_2.5rem_2.75rem] items-center gap-2 py-[3px]">
      <span className="truncate text-2xs text-secondary" title={win.title}>
        {win.title}
      </span>
      <span className="relative h-1 overflow-hidden rounded-full bg-line">
        <span
          className={cn("absolute inset-y-0 left-0 rounded-full transition-[width]", t.bar)}
          style={{ width: `${clampPct(win.percent)}%` }}
        />
      </span>
      <span className={cn("cm-mono text-right text-2xs font-semibold", t.text)}>
        {Math.round(win.percent)}%
      </span>
      {win.resetsAt !== null ? (
        // A bare "2d 4h" was the only reset information the card gave, behind
        // a native `title` that read "resets in" — which says what the column
        // is, not when. The tooltip carries the wall-clock time, so "will this
        // be back before my meeting" doesn't need arithmetic.
        <Tooltip
          side="left"
          triggerClassName="justify-self-end"
          className="w-56 !whitespace-normal"
          label={
            win.resetsAt > now ? (
              <span className="block text-left">
                <span className="block font-medium">Resets {resetStamp(win.resetsAt, now)}</span>
                <span className="block text-faint">
                  in {untilShort(win.resetsAt, now)} — {win.title} usage goes back to 0% then.
                </span>
              </span>
            ) : (
              // A reset already behind us is a stale reading (a cached row, a
              // card left open), not an imminent one — `untilShort` clamps it to
              // "<1m", which read as "any second now" for a date days gone.
              <span className="block text-left">
                <span className="block font-medium">
                  Was due {resetStamp(win.resetsAt, now)}
                </span>
                <span className="block text-faint">
                  This window has likely reset already; refresh for a current reading.
                </span>
              </span>
            )
          }
        >
          <span className="cm-mono cursor-default text-right text-2xs text-faint">
            {untilShort(win.resetsAt, now)}
          </span>
        </Tooltip>
      ) : (
        <span />
      )}
    </div>
  );
}

/**
 * "Tue 3:40 PM" within the coming week, "Nov 20, 3:40 PM" otherwise. Windows
 * are five hours to seven days long, so a weekday covers nearly every live one.
 * Anything in the PAST takes the date: "Mon" for a stale weekly reset from ten
 * days ago would name a day that isn't this week's Monday.
 */
function resetStamp(ts: number, now: number): string {
  const sameWeek = ts > now && ts - now < 6 * 24 * 3_600_000;
  return new Date(ts).toLocaleString(undefined, {
    ...(sameWeek ? { weekday: "short" } : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "Dec 10" — a grant's use-by date; the year only when it isn't this one. */
function formatUseBy(ts: number, now: number): string {
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  return new Date(ts).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/**
 * The account's spare early resets, as a chip beside its name, with every
 * grant spelled out in the tooltip: what it is, how many are left, the use-by
 * date, and what spending one refills.
 *
 * Claude reports named, dated grants; Codex a bare count, carried as a single
 * grant. A row whose provider reports neither has no chip at all, rather than
 * a misleading 0.
 *
 * A `spendable` grant makes the chip a button, which stays disabled
 * until the account is actually capped: Codex answers a reset spent below the
 * cap with `nothingToReset`, so an always-live button was a click that did
 * nothing. Spending is not refundable, so the first click only arms it and the
 * second one spends. Claude additionally reports whether each grant is usable
 * now: a capped account can still have only paused or blocked grants.
 */
function ResetGrants({
  grants,
  hint,
  now,
  subscriptionId,
  atCap,
}: {
  grants: ResetGrant[];
  hint?: string;
  now: number;
  subscriptionId: string;
  atCap: boolean;
}) {
  // The poller drops expired grants, but its answer is cached: through a 30-min
  // 429 cooldown, and between five-minute samples. A grant that ran out at noon
  // would keep counting until the next good read. Filtering against the card's
  // ticking `now` is the only place that is always current.
  const live = grants.filter((g) => g.expiresAt === undefined || g.expiresAt > now);
  const count = live.reduce((n, g) => n + Math.max(0, g.left), 0);
  const spendable = count > 0 && live.some((g) => g.spendable && g.left > 0);
  const usable = live.some((g) => g.spendable && g.left > 0 && g.usableNow !== false);
  const spending = useUsage((s) => !!s.spending[subscriptionId]);
  const spendReset = useUsage((s) => s.spendReset);
  const [armed, setArmed] = useState(false);
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);
  const enabled = spendable && usable && atCap && !spending;
  // An armed button left alone disarms, so a later stray click can't spend.
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4_000);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => {
    if (!result) return;
    const t = setTimeout(() => setResult(null), 6_000);
    return () => clearTimeout(t);
  }, [result]);
  // The cap clearing (a fresh read, the window rolling over) disarms too.
  useEffect(() => {
    if (!enabled) setArmed(false);
  }, [enabled]);

  const onClick = () => {
    if (!enabled) return;
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    spendReset(subscriptionId).then(
      (outcome) => setResult(SPEND_RESULT[outcome]),
      (err: unknown) =>
        setResult({ text: err instanceof Error ? err.message : "Reset failed", ok: false }),
    );
  };

  const chip = (
    <>
      {spending ? <Spinner size={10} /> : <RotateCcw className="size-2.5" />}
      {armed ? `Use 1 of ${count}?` : count}
    </>
  );
  return (
    <span className="inline-flex items-center gap-1">
      {result && (
        <span className={cn("text-2xs", result.ok ? "text-accent-hi" : "text-warn")}>{result.text}</span>
      )}
    <Tooltip
      side="left"
      className="w-72 !whitespace-normal"
      label={
        <span className="block text-left">
          <span className="block font-medium">
            {count === 0
              ? "No early resets left"
              : `${count} early reset${count === 1 ? "" : "s"} left`}
          </span>
          {live.map((g) => (
            <span key={g.id} className="mt-1 block">
              <span className="block text-secondary">{g.label}</span>
              <span className="block text-faint">
                {g.total !== undefined ? `${g.left} of ${g.total} left` : `${g.left} left`}
                {g.expiresAt !== undefined && ` · use by ${formatUseBy(g.expiresAt, now)}`}
                {g.refills?.length ? ` · refills ${g.refills.join(", ")}` : ""}
              </span>
              {g.usableNow === false && (
                <span className="block text-warn">
                  Can't be used right now
                  {g.unavailableReason ? ` — ${g.unavailableReason.replace(/_/g, " ")}` : ""}
                </span>
              )}
            </span>
          ))}
          <span className="mt-1 block text-faint">
            A reset refills your usage limits before their scheduled reset.
            {spendable ? "" : hint ? ` ${hint}` : ""}
          </span>
          {spendable && (
            <span className={cn("mt-1 block", atCap ? "text-secondary" : "text-faint")}>
              {armed
                ? "Click again to spend one. It can't be undone."
                : !usable
                  ? "These resets aren't available right now. See the grant details above."
                  : atCap
                  ? "You're at a limit. Click to spend one."
                  : "Available once you hit a limit. Spending one before then does nothing."}
            </span>
          )}
        </span>
      }
    >
      {spendable ? (
        // aria-disabled, not `disabled`: a disabled button swallows the hover
        // that opens this tooltip, which is the one place saying WHY it's off.
        <Button
          variant={armed ? "danger" : "subtle"}
          aria-disabled={!enabled}
          aria-label={armed ? "Confirm: spend one early reset" : "Spend one early reset"}
          onClick={onClick}
          // `!`: the kit's sm size is a 24px button, and `cn` is plain clsx,
          // so only `!important` beats it down to the chip it replaces.
          className={cn(
            "!h-4 !gap-0.5 !rounded-[4px] !px-1 !text-2xs tabular-nums",
            !enabled && "cursor-not-allowed !bg-active !text-faint",
            enabled && !armed && "!text-accent-hi",
          )}
        >
          {chip}
        </Button>
      ) : (
        <span
          className={cn(
            "inline-flex cursor-default items-center gap-0.5 rounded-[4px] bg-active px-1 text-2xs tabular-nums",
            count === 0 ? "text-faint" : "text-secondary",
          )}
        >
          <RotateCcw className="size-2.5" />
          {count}
        </span>
      )}
    </Tooltip>
    </span>
  );
}

/** What each provider outcome means to the person who clicked. */
const SPEND_RESULT: Record<ResetSpendOutcome, { text: string; ok: boolean }> = {
  reset: { text: "Limits reset", ok: true },
  alreadyRedeemed: { text: "Already reset", ok: true },
  nothingToReset: { text: "Nothing to reset — credit kept", ok: false },
  noCredit: { text: "No resets left", ok: false },
};

/**
 * The server's word for a provider that reports no usage at all (goose, a
 * local model). Not a problem to flag in warning colours: there is simply no
 * meter, and saying so beats showing another provider's numbers — which a goose
 * row used to.
 */
const NO_METER = "no_meter";

/** Why a row has no fresh numbers, in a few words. */
function rowProblem(row: SubscriptionUsage): string | null {
  if (row.error === NO_METER) return null;
  if (row.error === "rate_limited") return "rate-limited";
  if (row.error === "unauthenticated") return "sign-in needed";
  if (row.error) return "unavailable";
  return null;
}

/** One account: a tight header, then a line per window. */
function AccountBlock({
  row,
  current,
  now,
}: {
  row: SubscriptionUsage;
  current: boolean;
  now: number;
}) {
  const problem = rowProblem(row);
  return (
    <div className={cn("px-3 py-1.5", row.stale && "opacity-70")}>
      <div className="flex items-baseline gap-1.5">
        {/* The account the gauge is reading carries the accent, so the card
            still answers "which of these is the number I hovered". */}
        <span
          className={cn(
            "size-1.5 shrink-0 self-center rounded-full",
            current ? "bg-accent" : "bg-transparent",
          )}
        />
        <span className="truncate text-xs font-semibold text-primary">{row.name}</span>
        <span className="truncate text-2xs text-faint">
          {providerFor(row.provider).shortLabel}
          {row.planType && ` · ${row.planType}`}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 self-center">
          {problem && <span className="text-2xs text-warn">{problem}</span>}
          {row.resetGrants && (
            <ResetGrants
              grants={row.resetGrants}
              hint={row.resetHint}
              now={now}
              subscriptionId={row.subscriptionId}
              atCap={usageAtCap(row)}
            />
          )}
        </span>
      </div>
      {row.windows.length ? (
        row.windows.map((win) => <WindowLine key={win.title} win={win} now={now} />)
      ) : (
        <div className="py-[3px] text-2xs text-faint">
          {row.error === NO_METER ? "This provider has no usage meter." : "No usage reported."}
        </div>
      )}
    </div>
  );
}

/** One window as a gauge: tag, bar, percent — no bar in the `bare` layout. */
function WindowGauge({
  tag,
  win,
  layout,
  className,
}: {
  tag: string;
  /** Null when the gauge's account has no reading right now (rate-limited, say). */
  win: UsageWindow | null;
  layout: GaugeLayout;
  className?: string;
}) {
  const t = win ? tone(win.percent) : { text: "text-faint", bar: "bg-line" };
  return (
    <Gauge
      label={tag}
      value={win ? `${Math.round(win.percent)}%` : "—"}
      tone={t.text}
      layout={layout}
      className={className}
    >
      {layout !== "bare" && (
        <SplitBar
          size={layout === "stacked" ? "md" : "xs"}
          className={BAR_W[layout]}
          usedPct={win?.percent ?? 0}
          tone={t.bar}
        />
      )}
    </Gauge>
  );
}

/**
 * Header usage meter: the active account's primary window as a gauge in the top
 * bar; on hover, EVERY logged-in account stacked — each with every window its
 * provider reports — and one refresh for the lot.
 *
 * The TRIGGER shows ONE window, in both layouts. A second, weekly bar was tried
 * on the title bar's second line and taken out: providers do not share a pair
 * of windows — Claude has a 5-hour session and a week, Codex reports whatever
 * lengths its rate limits carry, and a provider may have only one — so a
 * permanent "WK" row is a slot shaped like one provider's plan. The card lists
 * every window each account actually has, under its own name.
 *
 * The card stacks accounts rather than switching between them. It had tabs, and
 * they could not be used: the card is a hover card, and moving the pointer
 * toward a tab at the far end of the strip crossed the gap that closes it.
 * Stacked, there is nothing to reach for — which also means the card needs every
 * account's numbers up front, hence one overview read on open.
 */
export function UsageMeter({ layout }: { layout: GaugeLayout }) {
  const target = useUsage((s) => s.target);
  const bySubscription = useUsage((s) => s.bySubscription);
  const load = useUsage((s) => s.load);
  const overview = useUsage((s) => s.overview);
  const overviewLoading = useUsage((s) => s.overviewLoading);
  const loadOverview = useUsage((s) => s.loadOverview);
  const accounts = useSubscriptions((s) => s.list);
  const activeChat = useChats((s) => (s.activeChatId ? s.byId[s.activeChatId] : undefined));
  // The ACCOUNT the active chat runs under, not just its provider: two Claude
  // logins have two unrelated 5-hour windows, and the gauge beside a chat has
  // to be the one that chat is spending.
  const activeHarness = activeChat?.harness;
  const activeAccount =
    activeChat && activeHarness ? chatAccountOf(accounts, activeChat, activeHarness)?.id : undefined;

  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // Lazy initial load; live `usage-update` events keep it fresh thereafter.
  useEffect(() => {
    void load(activeHarness ? { harness: activeHarness, subscriptionId: activeAccount } : undefined);
  }, [load, activeHarness, activeAccount]);

  // The gauge's own account came back with no reading (rate-limited, say): read
  // the rest ONCE, so the meter can still appear for the accounts that do have
  // numbers. Only after that first read has landed empty — never on first paint.
  const targetUsage = target ? bySubscription[usageKey(target)] : undefined;
  useEffect(() => {
    if (targetUsage && !hasWindows(targetUsage) && !overview && !overviewLoading) {
      void loadOverview();
    }
  }, [targetUsage, overview, overviewLoading, loadOverview]);

  // Countdowns tick only while the panel is open, and every opening re-reads the
  // list — nothing pushes Codex's windows, so the copy is only as fresh as the
  // last time someone looked.
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    void loadOverview();
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, [open, loadOverview]);

  const usage = target ? bySubscription[usageKey(target)] : undefined;
  // Hidden only when NO account has a reading. An account that is merely
  // rate-limited used to hide the whole meter — and with it the card holding
  // every OTHER account's good numbers. "Some account has windows" is the test,
  // not "some account is logged in": a Codex API-key login writes the same
  // auth file and reports no windows at all, and a `—` gauge over a card of
  // "No usage reported" is worse than no gauge.
  const anyReading =
    Object.values(bySubscription).some(hasWindows) ||
    Boolean(overview?.subscriptions.some((row) => row.windows.length));
  if (!anyReading) return null;

  // The gauge shows the 5-hour window (falls back to weekly if only that exists).
  const primary = hasWindows(usage) ? (usage.fiveHour ?? usage.sevenDay!) : null;
  const primaryTag =
    usage && !usage.fiveHour && usage.sevenDay
      ? windowTag(usage.secondaryLabel, "secondary")
      : windowTag(usage?.primaryLabel, "primary");
  const currentId = usage?.subscriptionId ?? target?.subscriptionId;
  const rows = overview?.subscriptions ?? [];
  // The oldest row's read is the honest "updated": a shared line naming the
  // newest would claim freshness for a row that is minutes behind it.
  const oldest = rows.length ? Math.min(...rows.map((r) => r.fetchedAt)) : undefined;

  return (
    <HoverCard
      label="Usage"
      width={300}
      onOpenChange={setOpen}
      // Stale means the last refresh failed and these numbers are the previous
      // ones; the panel says so in words, and the whole gauge dims so you can
      // see it without opening anything.
      className={cn(
        layout === "stacked" ? GAUGE_LINE_TRIGGER : GAUGE_TRIGGER[layout],
        (!usage || usage.stale) && "opacity-70",
      )}
      card={() => (
        <>
          <div className="flex items-center gap-1.5 border-b border-line px-3 py-1.5">
            <GaugeIcon className="size-3.5 shrink-0 text-muted" />
            <span className="text-xs font-semibold tracking-tight text-primary">Usage</span>
          </div>

          {rows.length ? (
            <div className="max-h-[60vh] divide-y divide-line-soft overflow-y-auto">
              {rows.map((row) => (
                <AccountBlock
                  key={row.subscriptionId}
                  row={row}
                  current={row.subscriptionId === currentId}
                  now={now}
                />
              ))}
            </div>
          ) : overview ? (
            <div className="px-3 py-3 text-xs text-muted">No logged-in accounts report usage.</div>
          ) : (
            <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted">
              <Spinner size={12} />
              Loading usage…
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-1">
            <span className="text-2xs text-faint">
              {oldest !== undefined ? `updated ${relTime(oldest, now)}` : "loading…"}
            </span>
            <button
              onClick={() => void loadOverview(true)}
              disabled={!!overviewLoading}
              className="inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-2xs text-secondary transition-colors hover:bg-active hover:text-primary disabled:opacity-50 [&_svg]:size-3"
            >
              <RotateCw className={cn(overviewLoading === "refresh" && "cm-anim-spin")} />
              Refresh
            </button>
          </div>
        </>
      )}
    >
      <WindowGauge tag={primaryTag} win={primary} layout={layout} />
    </HoverCard>
  );
}
