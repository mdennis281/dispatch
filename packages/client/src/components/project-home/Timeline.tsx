/**
 * The window as a skyline over water: each pull request an arc from when it was opened
 * to when it merged, and under the same line how many lines of code landed.
 *
 * Two plots on one time axis, and no second scale: an arc's height is only how long the
 * arc is, made readable (`arcHeight`).
 */
import { memo, useMemo, useRef, useState, type PointerEvent } from "react";
import type { HomeWindow, PulseCommit, PulsePr } from "@dispatch/shared";
import { compact, count } from "../metrics/chrome.js";
import { formatDuration } from "../metrics/duration.js";
import { arcPath, arcs, bins, nearestArc, ticks, type Arc, type Bin, type Span } from "./shape.js";
import { openPr } from "./openPr.js";
import { useWidth } from "./useWidth.js";

const SKY = 118;
const DEPTH = 46;
const LABELS = 18;
const WATER = SKY + 1;
const HEIGHT = WATER + DEPTH + LABELS;

type Hit = { arc: Arc<PulsePr> } | { bin: Bin; at: number };
/** By name and not by shape: the axis moves every minute, and a finger's choice outlives that. */
type Chosen = { pr: string } | { at: number };

export function Timeline({
  prs,
  commits,
  span,
  window,
}: {
  prs: readonly PulsePr[];
  commits: readonly PulseCommit[];
  span: Span;
  window: HomeWindow;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [touched, setTouched] = useState(false);
  /** Whether the press now under way is one that opens what it is on. */
  const opens = useRef(false);
  const drawn = useMemo(() => arcs(prs, span, width, SKY - 8), [prs, span, width]);
  const parts = useMemo(() => bins(commits, span, window), [commits, span, window]);

  const find = (e: PointerEvent<HTMLDivElement>): Chosen | null => {
    const box = e.currentTarget.getBoundingClientRect();
    const [x, y] = [e.clientX - box.left, e.clientY - box.top];
    if (y <= SKY + 4) {
      const arc = nearestArc(drawn, x, y, SKY);
      return arc ? { pr: arc.of.key } : null;
    }
    return { at: Math.min(parts.length - 1, Math.max(0, Math.floor((x / width) * parts.length))) };
  };
  const arc = chosen && "pr" in chosen ? drawn.find((a) => a.of.key === chosen.pr) : undefined;
  const bin = chosen && "at" in chosen ? parts[chosen.at] : undefined;
  const hit: Hit | null = arc ? { arc } : chosen && "at" in chosen && bin && bin.commits > 0 ? { bin, at: chosen.at } : null;

  return (
    <div className="px-3 pb-2 pt-3">
      <div
        ref={ref}
        className={arc ? "relative cursor-pointer" : "relative"}
        style={{ height: HEIGHT }}
        // A finger cannot point without pressing: the first tap shows what it is, and a
        // second on the same one opens it. It leaves when it lifts, which changes nothing.
        onPointerMove={(e) => e.pointerType !== "touch" && setChosen(find(e))}
        onPointerDown={(e) => {
          const next = find(e);
          const touch = e.pointerType === "touch";
          opens.current = !touch || (!!arc && !!next && "pr" in next && next.pr === arc.of.key);
          setTouched(touch);
          setChosen(next);
        }}
        onPointerLeave={(e) => e.pointerType !== "touch" && setChosen(null)}
        onClick={() => arc && opens.current && openPr(arc.of)}
      >
        {width > 0 && (
          <>
            <Plot arcs={drawn} bins={parts} span={span} window={window} width={width} />
            <svg aria-hidden width={width} height={HEIGHT} className="pointer-events-none absolute inset-0 overflow-hidden">
              {arc && <path d={arcPath(arc, SKY)} fill="none" stroke="var(--p-text-primary)" strokeWidth={2} />}
              {hit && "bin" in hit && <rect {...bar(hit.bin, hit.at, parts, width)} fill="var(--p-text-primary)" opacity={0.35} />}
            </svg>
            {hit && <Tip hit={hit} width={width} bins={parts.length} touched={touched} />}
          </>
        )}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-muted">
        {drawn.length > 0 && <Key color="var(--p-chart-1)">Pull request, opened to merged. Higher took longer</Key>}
        {drawn.some((a) => a.of.mergedAt === undefined) && <Key color="var(--p-accent)">Still open</Key>}
        <Key color="var(--p-chart-1)" block>Lines changed</Key>
      </div>
      <Numbers arcs={drawn} bins={parts} />
    </div>
  );
}

function bar(bin: Bin, i: number, all: readonly Bin[], width: number) {
  const slot = width / all.length;
  const thick = Math.min(24, Math.max(1, slot - 2));
  const peak = Math.max(1, ...all.map((b) => b.additions + b.deletions));
  const lines = bin.additions + bin.deletions;
  return { x: i * slot + (slot - thick) / 2, y: WATER, width: thick, height: lines ? Math.max(2, (lines / peak) * DEPTH) : 0 };
}

/** Everything that does not follow the pointer. */
const Plot = memo(function Plot({
  arcs: all,
  bins: parts,
  span,
  window,
  width,
}: {
  arcs: readonly Arc<PulsePr>[];
  bins: readonly Bin[];
  span: Span;
  window: HomeWindow;
  width: number;
}) {
  const path = (open: boolean) =>
    all.filter((a) => (a.of.mergedAt === undefined) === open).map((a) => arcPath(a, SKY)).join("");
  const merged = all.filter((a) => a.of.mergedAt !== undefined).length;
  const lines = parts.reduce((n, b) => n + b.additions + b.deletions, 0);
  return (
    <svg
      role="img"
      aria-label={`${count(merged)} pull requests merged, ${count(all.length - merged)} open, ${count(lines)} lines changed`}
      width={width}
      height={HEIGHT}
      className="absolute inset-0 overflow-hidden"
    >
      <path d={path(false)} fill="var(--p-chart-1)" fillOpacity={0.07} stroke="var(--p-chart-1)" strokeOpacity={0.75} strokeWidth={1.25} />
      <path d={path(true)} fill="var(--p-accent)" fillOpacity={0.08} stroke="var(--p-accent)" strokeWidth={1.75} />
      {parts.map((b, i) => b.commits > 0 && <rect key={b.from} {...bar(b, i, parts, width)} rx={1.5} fill="var(--p-chart-1)" opacity={0.55} />)}
      <line x1={0} x2={width} y1={SKY + 0.5} y2={SKY + 0.5} stroke="var(--p-line-strong)" />
      {ticks(span, window).map(({ ts, label }) => {
        const x = ((ts - span.from) / (span.to - span.from)) * width;
        // One that would be cut off by the edge says nothing.
        return x > 18 && x < width - 24 ? (
          <text key={ts} x={x} y={HEIGHT - 4} textAnchor="middle" className="fill-[var(--p-text-faint)] text-2xs">
            {label}
          </text>
        ) : null;
      })}
    </svg>
  );
});

function Tip({ hit, width, bins: n, touched }: { hit: Hit; width: number; bins: number; touched: boolean }) {
  const x = "arc" in hit ? Math.min(width, Math.max(0, (hit.arc.x0 + hit.arc.x1) / 2)) : ((hit.at + 0.5) / n) * width;
  const wide = Math.min(260, width);
  return (
    <div
      className="pointer-events-none absolute top-0 z-10 rounded-sm border border-line-strong bg-overlay px-2 py-1 text-xs shadow-[var(--shadow-pop)]"
      style={{ maxWidth: wide, left: Math.min(Math.max(0, x - wide / 2), width - wide) }}
    >
      {"arc" in hit ? (
        <>
          <p className="font-medium text-primary">
            {hit.arc.of.mergedAt === undefined ? "Open for " : "Merged after "}
            {formatDuration((hit.arc.of.mergedAt ?? Date.now()) - hit.arc.of.openedAt)}
          </p>
          <p className="line-clamp-2 text-muted">#{hit.arc.of.number} {hit.arc.of.title}</p>
          {touched && <p className="text-faint">Tap it again to open</p>}
        </>
      ) : (
        <>
          <p className="font-medium text-primary">
            +{compact(hit.bin.additions)} −{compact(hit.bin.deletions)} lines
          </p>
          <p className="text-muted">
            {count(hit.bin.commits)} {hit.bin.commits === 1 ? "commit" : "commits"}, {when(hit.bin.from)} to {when(hit.bin.to)}
          </p>
        </>
      )}
    </div>
  );
}

const when = (ts: number) =>
  new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function Key({ color, block, children }: { color: string; block?: boolean; children: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className={block ? "size-2 rounded-xs opacity-60" : "h-0.5 w-3 rounded-full"} style={{ background: color }} />
      {children}
    </span>
  );
}

/** The same, for who cannot point at it. */
function Numbers({ arcs: all, bins: parts }: { arcs: readonly Arc<PulsePr>[]; bins: readonly Bin[] }) {
  return (
    <div className="sr-only">
      <ul aria-label="Pull requests">
        {all.slice(-50).map(({ of }) => (
          <li key={of.key}>
            #{of.number} {of.title}: {of.mergedAt === undefined ? "open" : `merged after ${formatDuration(of.mergedAt - of.openedAt)}`}
          </li>
        ))}
      </ul>
      <ul aria-label="Lines changed">
        {parts.filter((b) => b.commits > 0).map((b) => (
          <li key={b.from}>{when(b.from)}: {b.additions} added, {b.deletions} removed</li>
        ))}
      </ul>
    </div>
  );
}
