/**
 * CiView — the project's CI/CD page: every workflow, its run history, and any
 * run drilled into down to the step and its log, with re-run / cancel / run
 * workflow on hand.
 *
 * Named for the job, not the vendor: GitHub Actions is the only backend today
 * (the header says so), and the page speaks workflows/runs/jobs so a second
 * provider would not need a second page.
 *
 * LOADING. Nothing here waits on anything else. The summary, the workflow
 * list, the run list and — once a run is picked — the run, its jobs and its
 * artifacts are each their own request with their own skeleton and their own
 * error. The one cross-section rule: a 409 from the summary means the project
 * has no GitHub repository at all, and that replaces the page with an empty
 * state, because every other section would fail the same way.
 *
 * LAYOUT. With no run open, the run list takes all the width beside the
 * workflow rail. Opening a run hands the rail's slot to the run list — it
 * becomes the secondary sidebar — and the run's breakdown takes the rest,
 * under a back bar that returns to the wide list. A permanent third pane
 * spent most of the screen on "Select a run" and squeezed the list to 340px.
 *   lg  rail │ run list          →  run list │ run detail   (Select replaces rail)
 *   md  rail │ run list          →  run list │ run detail
 *   sm  rail → run list          →  run detail             (each step a drill-in;
 *                                                           the list stays mounted,
 *                                                           hidden, keeping scroll)
 * At `md` the rail used to be dropped for the Select, which hid what every
 * workflow last did behind a click; at `sm` the run list was the landing page,
 * so the same question took opening a dropdown.
 *
 * RUNNING a workflow lives on the workflow — a Run button on each rail row,
 * and beside the picker once one is chosen — not in the page header, which
 * opened a dialog that then asked you which workflow you meant.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ExternalLink, Play, RefreshCw, Workflow } from "lucide-react";
import type { CiRun } from "@dispatch/shared";
import { isGlobalProject, type Project } from "@dispatch/shared";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/cn.js";
import { useActiveProject } from "../../stores/projects.js";
import { useLayoutMode } from "../../stores/layout.js";
import { Button } from "../ui/Button.js";
import { IconButton } from "../ui/IconButton.js";
import { Spinner } from "../ui/Spinner.js";
import { CiDispatchModal } from "./CiDispatchModal.js";
import { CiRunDetail } from "./CiRunDetail.js";
import { CiRunList } from "./CiRunList.js";
import { CiWorkflowRail, CiWorkflowSelect } from "./CiWorkflowRail.js";
import { useResource } from "./useResource.js";

/** Workflow statuses go stale slower than runs; the run list has its own poll. */
const WORKFLOWS_POLL_MS = 60_000;

function EmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-1 flex-col items-center justify-center bg-app px-6 text-center">
      <Workflow className="mb-2 size-6 text-faint" />
      <p className="text-base font-medium text-secondary">{title}</p>
      <p className="mt-0.5 max-w-sm text-xs text-muted">{body}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function CiView() {
  const project = useActiveProject();
  if (!project) {
    return <EmptyState title="No project selected" body="Pick a project to see its CI/CD runs." />;
  }
  if (isGlobalProject(project.id)) {
    return (
      <EmptyState
        title="No repository here"
        body="CI/CD belongs to a project with a repository. Switch to one to see its workflows."
      />
    );
  }
  // Keyed so switching projects starts every section from scratch instead of
  // briefly showing one project's runs under another's name.
  return <CiPage key={project.id} project={project} />;
}

function CiPage({ project }: { project: Project }) {
  const mode = useLayoutMode();
  const compact = mode === "sm";
  const projectId = project.id;

  const summary = useResource(projectId, () => api.ci.summary(projectId));
  const workflows = useResource(projectId, () => api.ci.workflows(projectId), {
    // Not while there is no repository to ask about: "Check again" does that.
    pollMs: summary.errorStatus !== 409 && WORKFLOWS_POLL_MS,
  });
  // The summary is not polled and has no Retry of its own, so "Couldn't reach GitHub" would
  // stay up after the workflows had been read, or had said there is no repository. On statuses
  // and data only: an error's text is new each time (its request id), and would ask in a loop.
  useEffect(() => {
    const answered = workflows.data || workflows.errorStatus === 409;
    if (answered && summary.error && summary.errorStatus !== 409) void summary.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workflows.data, workflows.errorStatus, summary.errorStatus]);

  const [workflowId, setWorkflowId] = useState<number | null>(null);
  // The whole row, not just its id: the detail header paints from it while
  // the full read is in flight.
  const [selected, setSelected] = useState<CiRun | null>(null);
  // `sm` only: past the workflow list into a workflow's run history.
  const [browsing, setBrowsing] = useState(false);
  const [tick, setTick] = useState(0);
  const [dispatchFor, setDispatchFor] = useState<{ workflowId: number | null } | null>(null);

  const followUp = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (followUp.current) clearTimeout(followUp.current);
  }, []);

  const refreshAll = () => {
    setTick((t) => t + 1);
    void summary.reload();
    void workflows.reload();
  };

  // After an action GitHub accepts the request before the new state is
  // readable — look now, and once more shortly after.
  const changed = useCallback(() => {
    setTick((t) => t + 1);
    void workflows.reload();
    if (followUp.current) clearTimeout(followUp.current);
    followUp.current = setTimeout(() => {
      setTick((t) => t + 1);
      void workflows.reload();
    }, 3500);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (summary.errorStatus === 409) {
    return (
      <EmptyState
        title="No CI/CD for this project"
        body={`Dispatch reads CI from GitHub Actions, and couldn't find a GitHub repository for ${project.name}. Add a GitHub remote to the checkout and try again.`}
        action={
          <Button size="sm" leftIcon={<RefreshCw />} onClick={refreshAll}>
            Check again
          </Button>
        }
      />
    );
  }

  const busy = summary.refreshing || workflows.refreshing;
  // The rail gives its slot to the run list once a run is open. At `sm` it is
  // the landing page, and picking a workflow drills past it.
  const showRail = compact ? !browsing && !selected : !selected;
  const showList = compact ? browsing && !selected : true;
  const pickWorkflow = (id: number | null) => {
    setWorkflowId(id);
    if (compact) setBrowsing(true);
  };
  const picked = workflows.data?.find((w) => w.id === workflowId);
  const canRunPicked = !!picked && !picked.managed && picked.state === "active";
  const runPicked = canRunPicked && (
    <Button
      size="sm"
      variant="primary"
      leftIcon={<Play />}
      onClick={() => setDispatchFor({ workflowId: picked.id })}
      className="shrink-0"
    >
      Run
    </Button>
  );

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-app">
      {/* ----------------------------------------------------------- header */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-3">
        <Workflow className="size-4 shrink-0 text-muted" />
        <span className="text-base font-semibold text-primary">CI/CD</span>
        {summary.data ? (
          <a
            href={summary.data.url}
            target="_blank"
            rel="noopener noreferrer"
            title="Open on GitHub"
            className="ml-1 hidden min-w-0 items-center gap-1.5 rounded-md border border-line bg-panel-2 px-2 py-0.5 text-xs text-secondary transition-colors hover:border-line-strong hover:text-primary sm:inline-flex [&_svg]:size-3"
          >
            <span className="text-faint">GitHub Actions</span>
            <span className="cm-mono truncate">{summary.data.repo}</span>
            <ExternalLink className="shrink-0 text-faint" />
          </a>
        ) : summary.loading ? (
          <span className="ml-1 hidden h-5 w-44 animate-pulse rounded-md bg-panel-2 sm:block" />
        ) : null}
        <div className="ml-auto flex items-center gap-1.5">
          <IconButton tip="Refresh" onClick={refreshAll}>
            {busy ? <Spinner size={12} /> : <RefreshCw />}
          </IconButton>
        </div>
      </div>

      {summary.error && summary.errorStatus !== 409 && !summary.data && (
        <div className="shrink-0 bg-danger-ghost px-3 py-1.5 text-xs text-danger">
          Couldn't reach GitHub: {summary.error}
        </div>
      )}

      {/* ------------------------------------------------------------- body */}
      <div className="flex min-h-0 flex-1">
        {showRail && (
          <CiWorkflowRail
            res={workflows}
            selected={workflowId}
            onSelect={pickWorkflow}
            onRun={(id) => setDispatchFor({ workflowId: id })}
            fill={compact}
          />
        )}

        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col bg-surface",
            !showList
              ? "hidden"
              : !selected
                ? "flex-1"
                : mode === "md"
                  ? "w-[320px] shrink-0 border-r border-line"
                  : "w-[360px] shrink-0 border-r border-line",
          )}
        >
          <CiRunList
            projectId={projectId}
            workflowId={workflowId}
            selectedRunId={selected?.id ?? null}
            onSelect={setSelected}
            refreshTick={tick}
            compact={compact}
            header={
              compact ? (
                <div className="-ml-1.5 flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    leftIcon={<ArrowLeft />}
                    onClick={() => setBrowsing(false)}
                    className="shrink-0"
                  >
                    Workflows
                  </Button>
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-primary">
                    {picked?.name ?? "All workflows"}
                  </span>
                  {runPicked}
                </div>
              ) : showRail ? (
                picked && (
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold text-primary">
                      {picked.name}
                    </span>
                    {runPicked}
                  </div>
                )
              ) : (
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <CiWorkflowSelect res={workflows} selected={workflowId} onSelect={setWorkflowId} />
                  </div>
                  {runPicked}
                </div>
              )
            }
          />
        </div>

        {selected && (
          <CiRunDetail
            // Fresh state per run: expanded jobs and open logs belong to the
            // run they were opened on.
            key={selected.id}
            projectId={projectId}
            runId={selected.id}
            placeholder={selected}
            compact={compact}
            onBack={() => setSelected(null)}
            onChanged={changed}
          />
        )}
      </div>

      <CiDispatchModal
        open={dispatchFor !== null}
        onClose={() => setDispatchFor(null)}
        projectId={projectId}
        workflows={workflows.data ?? []}
        initialWorkflowId={dispatchFor?.workflowId ?? null}
        defaultRef={project.defaultBranch || "main"}
        onDispatched={(id) => {
          // Show the workflow that was just started, so the new run lands in view.
          pickWorkflow(id);
          changed();
        }}
      />
    </div>
  );
}
