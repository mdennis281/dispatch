/**
 * The pieces both halves of the Metrics screen are built from.
 *
 * Usage counts things and Runtime measures time, but they are the same PAGE —
 * hero figure, supporting tiles, a chart, a breakdown, an activity tail — and a
 * tile that is 92px wide on one tab and 96px on the other reads as two products
 * stapled together. So the furniture lives here once and the two views differ
 * only in what they put in it.
 */
import type { ReactNode } from "react";
import {
  METRIC_BUCKET_ADJECTIVE,
  METRIC_OTHER_KEY,
  type BucketCoarsening,
} from "@dispatch/shared";
import { Button } from "../ui/Button.js";
import { Spinner } from "../ui/Spinner.js";
import { cn } from "../../lib/cn.js";

const num = new Intl.NumberFormat();

/** Compact big numbers (1,284 / 12.9K / 1.4M / 2.5B) — a hero figure isn't a receipt. */
export function compact(n: number): string {
  if (n < 10_000) return num.format(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  // The B tier arrived with the Tokens tab: a month of cache reads is billions,
  // and "2468.3M" makes the reader do the division the formatter should have.
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
}

/** Thousands-separated, for table cells and counts that aren't the hero. */
export function count(n: number): string {
  return num.format(n);
}

/** "3d ago" style stamp, matching the Memory view's — the same function. */
export { agoOrDate as ago } from "../../lib/format.js";

/**
 * The one number the page leads with. Exactly one per view.
 *
 * Proportional figures, NOT `tabular-nums`: equal-width digits make a large
 * standalone number look loose, and there is nothing beside it to align to.
 * `hint` is where the measure gets defined — on the runtime page the hero is
 * wall clock and the tile beside it is a plain sum, and a reader who can't tell
 * which is which has been shown two numbers and given one.
 */
export function Hero({ label, value, hint }: { label: string; value: string; hint?: ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-panel px-4 py-3">
      <p className="text-2xs text-muted">{label}</p>
      <p className="mt-0.5 text-5xl font-semibold leading-none text-primary">{value}</p>
      {hint && <p className="mt-1.5 text-2xs text-faint">{hint}</p>}
    </div>
  );
}

/** A supporting number beside the hero figure. Proportional figures, no delta. */
export function StatTile({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: ReactNode;
}) {
  return (
    <div className="min-w-[92px] rounded-lg border border-line bg-panel px-3 py-2">
      <p className="text-2xs text-muted">{label}</p>
      <p className="mt-0.5 text-lg font-semibold text-primary">{value}</p>
      {hint && <p className="mt-0.5 text-2xs text-faint">{hint}</p>}
    </div>
  );
}

/** A titled card — the box every section of both views sits in. */
export function Card({
  title,
  icon,
  note,
  children,
  controls,
}: {
  title?: string;
  icon?: ReactNode;
  /** A right-aligned caveat. Never let a card bound what it shows silently. */
  note?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-lg border border-line bg-panel">
      {(title || controls) && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 cm-hairline-b">
          {icon && <span className="text-faint [&_svg]:size-3.5">{icon}</span>}
          {title && <span className="text-2xs font-medium text-muted">{title}</span>}
          {controls}
          {note && <span className="ml-auto text-2xs text-faint">{note}</span>}
        </div>
      )}
      {children}
    </section>
  );
}

/**
 * The line under a chart whose bucket was stepped up to stay readable —
 * "Showing weekly — daily would be 1,825 bars". The chart is drawing less than
 * was asked for, and an unexplained coarser axis reads as a broken control.
 * `bars` picks the noun: a line chart has points, not bars.
 */
export function CoarseNote({
  coarsened,
  bars,
}: {
  coarsened: BucketCoarsening | null;
  bars: boolean;
}) {
  if (!coarsened) return null;
  const { shown, wanted, wantedBuckets } = coarsened;
  return (
    <p className="mt-2 text-2xs text-faint">
      Showing {METRIC_BUCKET_ADJECTIVE[shown]} — {METRIC_BUCKET_ADJECTIVE[wanted]} would be{" "}
      {count(wantedBuckets)} {bars ? "bars" : "points"}
    </p>
  );
}

/* ------------------------------------------------------------- page frame */

/**
 * A failed load, said in red above whatever is still on screen. It sits
 * OUTSIDE the held body on purpose: a refetch that failed keeps the last good
 * numbers visible, and the banner is what stops them reading as current.
 */
export function ErrorBanner({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="rounded-lg border border-danger-line bg-danger-ghost px-3 py-2 text-xs text-danger">
      {error}
    </div>
  );
}

/**
 * The page body, HELD at reduced opacity while a refetch is in flight — no
 * skeleton, no layout jump, no flash of an empty chart. Growth uses it on its
 * own because its first load shows walk progress rather than a spinner.
 */
export function HeldBody({ dim, children }: { dim: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-3 transition-opacity", dim && "opacity-60")}>
      {children}
    </div>
  );
}

/**
 * The column a ledger tab lives in: its own controls on top, then the error
 * banner, then a spinner on the FIRST load and the held body after it.
 *
 * Usage, Runtime, Tokens and Limits each carried an identical copy — spinner
 * height, banner classes, the 60% hold — so changing how a ledger tab loads
 * was four edits that had to stay in step. What goes inside stays the tab's
 * business; this only owns the load states.
 */
export function MetricsPage({
  toolbar,
  error,
  loading,
  refetching,
  children,
}: {
  toolbar: ReactNode;
  error: string | null;
  /** Nothing loaded yet: there is no previous render to hold, so spin. */
  loading: boolean;
  refetching: boolean;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-[1100px] flex-col gap-3 p-3">
      {toolbar}
      <ErrorBanner error={error} />
      {loading ? (
        <div className="flex h-[360px] items-center justify-center">
          <Spinner />
        </div>
      ) : (
        <HeldBody dim={refetching}>{children}</HeldBody>
      )}
    </div>
  );
}

/**
 * The configurable chart's card: controls in the header, the chart, its legend
 * under it, then an optional caption (the `CoarseNote`).
 *
 * The chart is `children` rather than props forwarded to `MetricsChart`
 * because that is exactly where the tabs differ — Runtime needs a duration
 * tick ladder, Tokens swaps formatter by measure, Growth draws a different
 * chart entirely — and a card that knew about any of it would grow a flag per
 * tab. `note` is where a fold into "Other" gets said; never let the card bound
 * what it shows silently.
 */
export function ChartCard({
  controls,
  note,
  legend,
  caption,
  children,
}: {
  controls: ReactNode;
  note?: ReactNode;
  legend: ReactNode;
  caption?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card controls={controls} note={note}>
      <div className="p-3">
        {children}
        <div className="mt-3">{legend}</div>
        {caption}
      </div>
    </Card>
  );
}

/**
 * The first cell of a breakdown row: colour swatch and name, and a way to
 * filter the page to that row.
 *
 * Filtering is a link BUTTON, not a click handler on the row: a clickable row
 * is unreachable by keyboard, and the breakdown is the page's accessible
 * fallback for the three light-mode series colours that don't clear 3:1 —
 * making the fallback keyboard-hostile would defeat the point. "Other" is a
 * fold rather than a value, so it has nothing to filter to and stays inert.
 */
export function BreakdownKey({
  itemKey,
  label,
  color,
  onFilter,
}: {
  itemKey: string;
  label: string;
  color: string;
  onFilter: () => void;
}) {
  const swatch = (
    // `inline-block`, not bare `size-2`: width/height do nothing on an inline
    // element, and `Button`'s icon slot is a plain `<span>` — so the swatch
    // collapsed to nothing there while the identical one in the legend (a flex
    // child, blockified) rendered fine.
    <span
      aria-hidden
      className="inline-block size-2 shrink-0 rounded-sm"
      style={{ background: color }}
    />
  );
  if (itemKey === METRIC_OTHER_KEY) {
    return (
      <span className="flex items-center gap-2">
        {swatch}
        <span className="min-w-0 truncate text-muted">{label}</span>
      </span>
    );
  }
  return (
    <Button
      variant="link"
      leftIcon={swatch}
      onClick={onFilter}
      title={`Filter to ${label}`}
      className="max-w-full text-secondary"
    >
      <span className="min-w-0 truncate">{label}</span>
    </Button>
  );
}
