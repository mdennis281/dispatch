/**
 * Projects or chats, ranked. A table on a desk; on a phone a list that shows the
 * one figure it is ranked by, because eight columns do not fit and the other
 * seven are a tap away.
 */
import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight } from "lucide-react";
import { bytes } from "../../../lib/format.js";
import { cn } from "../../../lib/cn.js";
import { useLayoutMode } from "../../../stores/layout.js";
import { Button } from "../../ui/Button.js";
import { RowButton } from "../../ui/RowButton.js";
import { Select } from "../../ui/Select.js";
import { formatDuration } from "../duration.js";
import { Trend } from "./Trend.js";
import { formatCores, rank, type RankKey, type RankRow } from "./usage-shape.js";

const COLUMNS: { key: RankKey; label: string; title: string }[] = [
  { key: "now", label: "Now", title: "Cores in use right now" },
  { key: "avg", label: "Average", title: "Average cores while it had processes running" },
  { key: "peak", label: "Peak", title: "Most cores in use at once" },
  { key: "core", label: "Core time", title: "Total CPU time, as time on one core" },
  { key: "parked", label: "While parked", title: "Core time used while the chat had no turn running" },
  { key: "mem", label: "Memory", title: "Average memory while it had processes running" },
];

/** Long lists are cut, and say so: a month can hold hundreds of chats. */
const PAGE = 15;

export function RankTable({
  rows,
  name,
  detail,
  color,
  open,
  initialSort = "core",
}: {
  rows: readonly RankRow[];
  name: (key: string) => ReactNode;
  /** A quiet line under the name. */
  detail?: (key: string) => ReactNode;
  /** The chart's colour for this row, when it has one. */
  color: (key: string) => string | undefined;
  /** Absent for a row there is nothing behind. */
  open: (key: string) => (() => void) | undefined;
  initialSort?: RankKey;
}) {
  const phone = useLayoutMode() === "sm";
  const [sort, setSort] = useState<{ by: RankKey; up: boolean }>({ by: initialSort, up: false });
  const [all, setAll] = useState(false);
  const ranked = useMemo(() => rank(rows, sort.by, sort.up), [rows, sort]);
  const shown = all ? ranked : ranked.slice(0, PAGE);

  const value = (r: RankRow, by: RankKey): string => {
    const t = r.group.totals;
    switch (by) {
      case "now":
        return r.live ? (r.live.cpuPct === null ? "—" : formatCores(r.live.cpuPct / 100)) : "";
      case "avg":
        return formatCores(t.avgCores);
      case "peak":
        return formatCores(t.peakCores);
      case "core":
        return formatDuration(t.coreMs);
      case "parked":
        return t.parkedCoreMs >= 1000 ? formatDuration(t.parkedCoreMs) : "";
      case "mem":
        return bytes(t.avgMemBytes);
    }
  };
  // More parked than working is the thing to notice in this column.
  const wasteful = (r: RankRow) =>
    r.group.totals.parkedCoreMs > 30 * 60_000 && r.group.totals.parkedCoreMs > r.group.totals.coreMs / 2;

  const label = (r: RankRow) => (
    <span className="flex min-w-0 items-center gap-2">
      <span
        aria-hidden
        className="size-2 shrink-0 rounded-sm bg-line"
        style={{ background: color(r.group.key) }}
      />
      <span className="min-w-0">
        <span className="block truncate text-xs font-medium text-primary">{name(r.group.key)}</span>
        {detail && <span className="block truncate text-2xs text-faint">{detail(r.group.key)}</span>}
      </span>
    </span>
  );

  if (!rows.length) {
    return <p className="px-3 py-6 text-center text-xs text-faint">Nothing recorded in this range.</p>;
  }

  return (
    <>
      {phone ? (
        <>
          <div className="px-3 pt-2">
            <Select
              label="Rank by"
              options={COLUMNS.map((c) => ({ value: c.key, label: c.label }))}
              value={sort.by}
              onChange={(by) => setSort({ by, up: false })}
              touch
            />
          </div>
          <ul className="divide-y divide-line-soft">
            {shown.map((r) => {
              const go = open(r.group.key);
              return (
                <li key={r.group.key}>
                  <RowButton
                    onClick={go}
                    disabled={!go}
                    className="flex min-h-12 w-full items-center gap-2 px-3 py-1.5 active:bg-active"
                  >
                    <span className="min-w-0 flex-1">{label(r)}</span>
                    <Trend series={r.group.series} className="!w-14" />
                    <span
                      className={cn(
                        "w-16 shrink-0 text-right text-xs font-medium tabular-nums",
                        sort.by === "parked" && wasteful(r) ? "text-warn" : "text-primary",
                      )}
                    >
                      {value(r, sort.by) || "—"}
                    </span>
                    <ChevronRight className={cn("size-3.5 shrink-0 text-faint", !go && "invisible")} />
                  </RowButton>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="cm-hairline-b">
                <th className="px-3 py-1.5 text-left text-2xs font-medium text-faint">Name</th>
                <th className="px-2 py-1.5 text-left text-2xs font-medium text-faint">CPU trend</th>
                {COLUMNS.map((c) => {
                  const on = sort.by === c.key;
                  return (
                    <th
                      key={c.key}
                      aria-sort={on ? (sort.up ? "ascending" : "descending") : undefined}
                      className="px-1 py-1 text-right font-normal"
                    >
                      <Button
                        variant="link"
                        title={c.title}
                        onClick={() => setSort({ by: c.key, up: on && !sort.up })}
                        rightIcon={on ? sort.up ? <ArrowUp /> : <ArrowDown /> : undefined}
                        className={cn("!gap-0.5 !text-2xs", on && "!text-primary")}
                      >
                        {c.label}
                      </Button>
                    </th>
                  );
                })}
                <th aria-hidden className="w-6" />
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const go = open(r.group.key);
                return (
                  // The row takes the click for the mouse; the name is the real
                  // button, so the keyboard has something to land on.
                  <tr
                    key={r.group.key}
                    onClick={go}
                    className={cn("cm-hairline-b transition-colors", go && "cursor-pointer hover:bg-active/40")}
                  >
                    <td className="w-full max-w-0 px-3 py-1.5">
                      {go ? (
                        <RowButton className="block w-full min-w-0">{label(r)}</RowButton>
                      ) : (
                        label(r)
                      )}
                    </td>
                    <td className="px-2 py-1.5">
                      <Trend series={r.group.series} />
                    </td>
                    {COLUMNS.map((c) => (
                      <td
                        key={c.key}
                        className={cn(
                          "whitespace-nowrap px-2 py-1.5 text-right tabular-nums",
                          c.key === "parked" && wasteful(r)
                            ? "font-medium text-warn"
                            : sort.by === c.key
                              ? "font-medium text-primary"
                              : "text-secondary",
                        )}
                      >
                        {value(r, c.key) || <span className="text-faint">–</span>}
                      </td>
                    ))}
                    <td className="pr-2 text-faint">
                      {go && <ChevronRight className="size-3.5" />}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {ranked.length > PAGE && (
        <div className="px-3 py-1.5">
          <Button variant="link" onClick={() => setAll((v) => !v)}>
            {all ? `Show the top ${PAGE}` : `Show all ${ranked.length}`}
          </Button>
        </div>
      )}
    </>
  );
}
