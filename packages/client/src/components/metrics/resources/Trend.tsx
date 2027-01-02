import { memo } from "react";
import type { UsagePoint } from "../../../lib/usageContract.js";
import { CPU_LINE } from "../../../lib/resourceTone.js";
import { cn } from "../../../lib/cn.js";
import { trendRuns } from "./usage-shape.js";

/**
 * A row's CPU over the range. `ui/Sparkline` draws one unbroken line; this breaks
 * where nothing was recorded.
 *
 * Each row has its own scale, because the point is the shape: the Peak column
 * beside it carries the size. The floor keeps an idle row from being magnified
 * into something that looks like a spike.
 */
export const Trend = memo(function Trend({
  series,
  className,
}: {
  series: readonly UsagePoint[];
  className?: string;
}) {
  const runs = trendRuns(series, "cores");
  const max = Math.max(0.1, ...runs.flatMap((r) => r.map((p) => p.v)));
  const at = (p: { x: number; v: number }) => `${p.x.toFixed(4)},${(1 - p.v / max).toFixed(4)}`;
  return (
    <svg
      viewBox="0 0 1 1"
      preserveAspectRatio="none"
      aria-hidden
      className={cn("h-5 w-20 shrink-0 overflow-visible", CPU_LINE, className)}
    >
      {runs.map((run) => {
        // A lone reading has no neighbour to draw a line to.
        const pts = run.length > 1 ? run : [run[0]!, { ...run[0]!, x: run[0]!.x + 0.01 }];
        const line = pts.map(at).join(" ");
        return (
          <g key={pts[0]!.x}>
            <polygon
              points={`${pts[0]!.x},1 ${line} ${pts[pts.length - 1]!.x},1`}
              className="fill-current opacity-15"
            />
            <polyline
              points={line}
              className="fill-none stroke-current"
              strokeWidth={1.25}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        );
      })}
    </svg>
  );
});
