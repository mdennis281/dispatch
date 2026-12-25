import { useEffect, useState } from "react";
import {
  Play,
  Square,
  Gamepad2,
  Database,
  Clapperboard,
  Circle,
  type LucideIcon,
} from "lucide-react";
import type { SubApp, RunnerRow, Project } from "@dispatch/shared";
import { IconButton } from "../ui/IconButton.js";
import { Chip } from "../ui/Chip.js";
import { Spinner } from "../ui/Spinner.js";
import { actions } from "../../lib/actions.js";
import { cn } from "../../lib/cn.js";
import { SubAppRunsPopover } from "../panels/SubAppRunsPopover.js";
import { launchSubApp, type LaunchTarget } from "../panels/useLauncher.js";

const SUBAPP_ICON: Record<string, LucideIcon> = {
  game: Gamepad2,
  "metrics-server": Database,
  "studio-director": Clapperboard,
};

export function SubAppRow({
  app,
  project,
  target,
  runner,
}: {
  app: SubApp;
  project: Project;
  target: LaunchTarget | undefined;
  runner?: RunnerRow;
}) {
  const Icon = SUBAPP_ICON[app.id] ?? Circle;
  const [busy, setBusy] = useState(false);

  // The server publishes runner-update on start/stop; clear the local pending
  // flag the moment a fresh status lands so the control settles on truth.
  useEffect(() => {
    setBusy(false);
  }, [runner?.status]);

  const running = runner?.status === "running";
  const transitioning = busy || runner?.status === "starting" || runner?.status === "stopping";

  const start = () => {
    if (!target) return;
    setBusy(true);
    launchSubApp(target, app.id, project.id);
  };
  const stop = () => {
    if (!runner) return;
    setBusy(true);
    actions.stopRunner(runner.id);
  };

  return (
    <div className="group flex items-center gap-2 px-2.5 py-1.5 pr-2 transition-colors hover:bg-hover">
      <Icon className={cn("size-3.5 shrink-0", running ? "text-accent-hi" : "text-muted")} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-secondary group-hover:text-primary">
          {app.name}
        </span>
      </span>
      {running && runner?.port && (
        <Chip tone="success" mono>
          :{runner.port}
        </Chip>
      )}
      {runner?.status === "crashed" && (
        <Chip tone="danger" mono={runner.exitCode != null}>
          {runner.exitCode !== undefined && runner.exitCode !== null
            ? `exit ${runner.exitCode}`
            : runner.exitSignal ?? "failed"}
        </Chip>
      )}
      <SubAppRunsPopover app={app} projectId={project.id} latest={runner} />
      {transitioning ? (
        <span className="flex size-6 items-center justify-center">
          <Spinner size={12} />
        </span>
      ) : running ? (
        <IconButton size="sm" tip="Stop" onClick={stop}>
          <Square />
        </IconButton>
      ) : (
        <IconButton
          size="sm"
          tip="Run"
          onClick={start}
          disabled={!target}
          // `cm-touch-reveal` (index.css): always visible on a coarse pointer,
          // where there is no hover to reveal it with.
          className="cm-touch-reveal opacity-0 group-hover:opacity-100"
        >
          <Play />
        </IconButton>
      )}
    </div>
  );
}
