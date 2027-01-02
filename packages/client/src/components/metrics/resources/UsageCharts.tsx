/** The pair of charts every level of the page leads with: CPU, then memory. */
import { useMemo, useState } from "react";
import type { UsageReport } from "@dispatch/shared";
import { relTime } from "../../../lib/format.js";
import { Button } from "../../ui/Button.js";
import { Card } from "../chrome.js";
import { UsageChart, UsageLegend, type ChartGroup } from "./UsageChart.js";
import { chartRows, machineFits, REST_KEY } from "./usage-shape.js";

export function UsageCharts({
  report,
  whole = null,
  groups,
  machineDefault = false,
}: {
  report: UsageReport;
  whole?: UsageReport | null;
  groups: readonly ChartGroup[];
  /** Start with the machine drawn, unless it would flatten everything else. */
  machineDefault?: boolean;
}) {
  /** Null until the reader picks. */
  const [picked, setPicked] = useState<boolean | null>(null);
  const fits = useMemo(() => {
    const keys = groups.map((g) => g.key);
    return machineFits(chartRows(report, "cores", keys, whole), keys);
  }, [report, groups, whole]);
  const machine = picked ?? (machineDefault && fits);
  const rest = useMemo(
    () => chartRows(report, "memBytes", groups.map((g) => g.key), whole).some((r) => (r[REST_KEY] ?? 0) > 1024 ** 2),
    [report, groups, whole],
  );
  const toggle = (
    <Button variant="toggle" aria-pressed={machine} onClick={() => setPicked(!machine)} className="!text-2xs">
      Compare with the whole machine
    </Button>
  );
  const since = report.recordedSince;
  return (
    <div className="flex flex-col gap-2">
      <div className="grid gap-3 lg:grid-cols-2">
        <Card title="CPU, in cores">
          <div className="p-2 pt-1">
            <UsageChart report={report} whole={whole} groups={groups} measure="cores" machine={machine} />
          </div>
        </Card>
        <Card title="Memory">
          <div className="p-2 pt-1">
            <UsageChart report={report} whole={whole} groups={groups} measure="memBytes" machine={machine} />
          </div>
        </Card>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1">
        <UsageLegend groups={groups} rest={rest} machine={machine} />
        {toggle}
        {since !== null && since > report.from && (
          <span className="text-2xs text-faint">
            History starts {relTime(since)}, when Dispatch began recording.
          </span>
        )}
      </div>
    </div>
  );
}
