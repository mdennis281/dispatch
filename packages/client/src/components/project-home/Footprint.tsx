/**
 * Where in the tree the work landed: the larger, the more lines; the stronger the tint,
 * the newer most of them are. What is under the pointer is spelled out on the line below, which is
 * also where it starts: on the largest.
 */
import { useMemo, useState } from "react";
import type { PulseArea } from "@dispatch/shared";
import { ago, compact, count } from "../metrics/chrome.js";
import { freshness, treemap } from "./shape.js";
import { useWidth } from "./useWidth.js";

const HEIGHT = 204;

/** The longest of its names that fits whole, since a cut-off one is a guess. `src` alone names nothing in a monorepo. */
function nameIn(a: PulseArea, width: number): string | undefined {
  const parts = a.path.split("/");
  const names = a.path ? [parts.slice(-2).join("/"), parts.at(-1)!] : [a.rest ? "other" : "top level"];
  return names.find((n) => n.length * 5.9 + 16 < width);
}
const fullName = (a: PulseArea) => (a.path ? (a.rest ? `the rest of ${a.path}` : a.path) : a.rest ? "everything else" : "files at the top level");

export function Footprint({ areas }: { areas: readonly PulseArea[] }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [at, setAt] = useState<PulseArea | null>(null);
  const tiles = useMemo(() => treemap(areas, width, HEIGHT), [areas, width]);
  const fresh = useMemo(() => freshness(areas), [areas]);
  // Not `at` itself: the window may have changed under it.
  const shown = areas.find((a) => a === at) ?? areas[0];
  return (
    <div className="p-3">
      <div
        ref={ref}
        className="relative"
        style={{ height: HEIGHT }}
        // A finger leaves as soon as it lifts, and what it tapped has to stay to be read.
        onPointerLeave={(e) => e.pointerType !== "touch" && setAt(null)}
      >
        {tiles.map(({ area, x, y, w, h }) => {
          const name = h > 22 ? nameIn(area, w) : undefined;
          return (
          <div
            key={`${area.path}:${area.rest}`}
            aria-hidden
            onPointerEnter={() => setAt(area)}
            onPointerDown={() => setAt(area)}
            className="absolute p-px"
            style={{ left: x, top: y, width: w, height: h }}
          >
            <div
              className="h-full w-full overflow-hidden rounded-xs outline-offset-[-1px] outline-[var(--p-text-secondary)] hover:outline"
              style={{
                background: `color-mix(in srgb, var(--p-chart-1) ${Math.round(10 + 45 * fresh(area))}%, var(--p-panel-2))`,
              }}
            >
              {/* The padding is the text's: on the tile itself it would make a sliver wider than its share. */}
              {name && (
                <div className="whitespace-nowrap px-1.5 py-1 text-2xs">
                  <p className="font-medium text-primary">{name}</p>
                  {h > 40 && <p className="text-secondary">{compact(area.additions + area.deletions)}</p>}
                </div>
              )}
            </div>
          </div>
          );
        })}
      </div>
      {shown && (
        <p aria-hidden className="mt-2 flex items-baseline gap-2 text-2xs">
          <span className="min-w-0 truncate font-medium text-secondary" title={fullName(shown)}>{fullName(shown)}</span>
          <span className="ml-auto shrink-0 text-muted">
            +{compact(shown.additions)} −{compact(shown.deletions)}, {count(shown.commits)} {shown.commits === 1 ? "commit" : "commits"}, {ago(shown.lastTs)}
          </span>
        </p>
      )}
      <ul className="sr-only" aria-label="Lines changed by directory">
        {areas.map((a) => (
          <li key={`${a.path}:${a.rest}`}>{fullName(a)}: {a.additions} added, {a.deletions} removed in {a.commits} commits, last {ago(a.lastTs)}</li>
        ))}
      </ul>
    </div>
  );
}
