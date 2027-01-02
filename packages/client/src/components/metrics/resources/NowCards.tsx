/** The machine right now, and how much of it is Dispatch. Live whatever the range. */
import { Cpu, MemoryStick } from "lucide-react";
import type { MemoryKind, ResourceSnapshot } from "@dispatch/shared";
import { SplitBar, SplitDot } from "../../ui/SplitBar.js";
import { cpuSplit, memorySplit, type ResourceSplit } from "../../../stores/resources.js";
import { bytes, pct } from "../../../lib/format.js";
import { CPU_BAR, machineTone } from "../../../lib/resourceTone.js";
import { cn } from "../../../lib/cn.js";

/** The mark on a figure that is corrected rather than measured. */
const approx = (kind: MemoryKind): string => (kind === "resident" ? "≈" : "");

/** One line of a hero card's legend: swatch, what it is, how much, in what. */
function LegendRow({
  layer,
  barTone,
  label,
  value,
  sub,
}: {
  layer: "share" | "other" | "free";
  barTone: string;
  label: string;
  value: string;
  /** The same quantity in its other useful unit — a percent, or cores. */
  sub: string;
}) {
  return (
    <div className="flex items-baseline gap-1.5">
      <SplitDot layer={layer} tone={barTone} />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-2xs",
          layer === "share" ? "text-secondary" : "text-faint",
        )}
      >
        {label}
      </span>
      <span
        className={cn(
          "cm-mono shrink-0 text-2xs tabular-nums",
          layer === "share" ? "text-primary" : "text-muted",
        )}
      >
        {value}
      </span>
      <span className="cm-mono w-16 shrink-0 text-right text-2xs tabular-nums text-faint">
        {sub}
      </span>
    </div>
  );
}

/** One metric across the top of the page: headline, split bar, three legends. */
function HeroCard({
  icon,
  label,
  headline,
  denom,
  split,
  barTone,
  legend,
}: {
  icon: React.ReactNode;
  label: string;
  headline: string;
  /** The quieter half of the headline — "/ 64 GB", "of 16 cores". */
  denom: string;
  split: ResourceSplit;
  barTone: string;
  legend: { layer: "share" | "other" | "free"; label: string; value: string; sub: string }[];
}) {
  return (
    <div className="min-w-0 flex-1 basis-64 rounded-lg border border-line bg-panel px-3 py-2.5">
      <div className="mb-2 flex items-baseline gap-1.5">
        <span className="self-center">{icon}</span>
        <span className="text-2xs uppercase tracking-wide text-faint">{label}</span>
        <div className="flex-1" />
        <span className="cm-mono text-lg font-semibold leading-none tabular-nums text-primary">
          {headline}
        </span>
        <span className="cm-mono text-2xs tabular-nums text-faint">{denom}</span>
      </div>
      <SplitBar
        size="lg"
        usedPct={split.usedPct}
        sharePct={split.dispatch === null ? null : split.dispatchPct}
        tone={barTone}
      />
      <div className="mt-2 space-y-1">
        {legend.map((row) => (
          <LegendRow key={row.label} barTone={barTone} {...row} />
        ))}
      </div>
    </div>
  );
}

export function NowCards({ snapshot }: { snapshot: ResourceSnapshot }) {
  const { system, dispatch, memory: kind } = snapshot;
  const cores = system.logicalCores;
  const mem = memorySplit(system, dispatch, kind);
  const cpu = cpuSplit(system, dispatch);
  const memTone = machineTone(mem.usedPct);
  /** A machine-relative CPU percent as a count of cores — "2.9 cores". */
  const inCores = (p: number): string => `${((p * cores) / 100).toFixed(1)} cores`;
  return (
    <div className="flex flex-wrap gap-3">
      <HeroCard
        icon={<MemoryStick className="size-3 text-faint" />}
        label="Memory now"
        headline={bytes(system.usedBytes)}
        denom={`/ ${bytes(system.totalBytes)}`}
        split={mem}
        barTone={memTone.bar}
        legend={[
          {
            layer: "share",
            label: "Dispatch",
            value: mem.dispatch === null ? "—" : `${approx(kind)}${bytes(mem.dispatch)}`,
            sub: mem.dispatch === null ? "" : `${mem.dispatchPct.toFixed(1)}%`,
          },
          {
            // A claim we cannot make before the first scan — see the same
            // note in the header dropdown's `Meter`.
            layer: "other",
            label: mem.dispatch === null ? "In use" : "Everything else",
            value: bytes(mem.other),
            sub: `${(mem.usedPct - mem.dispatchPct).toFixed(1)}%`,
          },
          {
            layer: "free",
            label: "Free",
            value: bytes(mem.free),
            sub: `${(100 - mem.usedPct).toFixed(1)}%`,
          },
        ]}
      />
      <HeroCard
        icon={<Cpu className="size-3 text-faint" />}
        label="CPU now"
        headline={pct(system.cpuPct)}
        denom={`of ${cores} cores`}
        split={cpu}
        barTone={CPU_BAR}
        legend={[
          {
            layer: "share",
            label: dispatch ? `Dispatch · ${dispatch.procs} procs` : "Dispatch",
            value: pct(cpu.dispatch),
            sub: cpu.dispatch === null ? "" : inCores(cpu.dispatch),
          },
          // Its own row rather than folded into either neighbour: these exited
          // before a read could say whose they were.
          ...(cpu.unseen === null
            ? []
            : [
                {
                  layer: "other" as const,
                  label: "Short-lived processes",
                  value: pct(cpu.unseen),
                  sub: inCores(cpu.unseen),
                },
              ]),
          {
            layer: "other",
            label: cpu.dispatch === null ? "In use" : "Everything else",
            value: cpu.measured ? pct(cpu.other) : "—",
            sub: cpu.measured ? inCores(cpu.other) : "",
          },
          {
            layer: "free",
            label: "Idle",
            value: cpu.measured ? pct(cpu.free) : "—",
            sub: cpu.measured ? inCores(cpu.free) : "",
          },
        ]}
      />
    </div>
  );
}
