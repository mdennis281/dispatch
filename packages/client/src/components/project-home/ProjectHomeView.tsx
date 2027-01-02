/**
 * The overview of one project, and where switching to it lands.
 *
 * It answers, in this order: what happened while I was away, what is going on now, and
 * what has this project been up to. The first line and the four counts come from stores
 * that are live already, so they are there in the first frame. The pictures come from
 * one request to git and one to the metrics worker (`stores/projectHome`), are kept
 * between visits, and nothing waits for them or polls.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { GitCommitVertical, GitPullRequest, Layers, MessagesSquare, RefreshCw, Waypoints } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  HOME_WINDOW_LABELS,
  HOME_WINDOW_MS,
  HomeWindowSchema,
  isChatWorking,
  type HomeWindow,
  type PrRosterRow,
  type PulseCommit,
  type Project,
} from "@dispatch/shared";
import { useAttention } from "../../stores/attention.js";
import { useProjectChatTree } from "../../stores/chats.js";
import { useGit, useGitChangeCount } from "../../stores/git.js";
import { useLastVisit } from "../../stores/lastVisit.js";
import { openChat } from "../../stores/navigation.js";
import { activityKey, useProjectHome } from "../../stores/projectHome.js";
import { useActiveProject } from "../../stores/projects.js";
import { usePrs } from "../../stores/prs.js";
import { openPage } from "../../stores/view.js";
import { cn } from "../../lib/cn.js";
import { Card, ErrorBanner, ago, compact, count } from "../metrics/chrome.js";
import { prMark } from "../home/derive.js";
import { IconButton } from "../ui/IconButton.js";
import { RowButton } from "../ui/RowButton.js";
import { ScrollArea } from "../ui/ScrollArea.js";
import { SegmentedControl } from "../ui/SegmentedControl.js";
import { StatusDot, type DotTone } from "../ui/StatusDot.js";
import { Footprint } from "./Footprint.js";
import { Lanes } from "./Lanes.js";
import { openPr } from "./openPr.js";
import { digest, isBehind, lanes, type Digest } from "./shape.js";
import { Timeline } from "./Timeline.js";

const WINDOWS = HomeWindowSchema.options.map((value) => ({ value, label: HOME_WINDOW_LABELS[value] }));
const NO_COMMITS: PulseCommit[] = [];
const ROWS = 6;

export function ProjectHomeView() {
  const project = useActiveProject();
  return project ? <Overview project={project} /> : null;
}

function Overview({ project }: { project: Project }) {
  const { id, name } = project;
  const window = useProjectHome((s) => s.window);
  const setWindow = useProjectHome((s) => s.setWindow);
  const pulse = useProjectHome((s) => s.pulses[id]);
  const loading = useProjectHome((s) => !!s.loading[id]);
  const error = useProjectHome((s) => s.errors[id]);
  const activity = useProjectHome((s) => s.activity[activityKey(id, window)]);
  const activityError = useProjectHome((s) => s.errors[activityKey(id, window)]);
  const loadPulse = useProjectHome((s) => s.loadPulse);
  const loadActivity = useProjectHome((s) => s.loadActivity);
  const since = useLastVisit((s) => s.since[id]);

  const branches = useProjectChatTree(id);
  const open = usePrs(useShallow((s) => Object.values(s.byKey).filter((r) => r.projectId === id && r.state === "open")));
  const settled = usePrs((s) => Object.values(s.byKey).reduce((n, r) => n + Number(r.projectId === id && r.state !== "open"), 0));

  // The counts too: a pull request opening or merging is when there is something to read.
  // And `since`, which moves on coming back to a window that was left on this page.
  useEffect(() => void loadPulse(id), [id, open.length, settled, since, loadPulse]);
  // The pulse of a merge can be from before its commit was fetched.
  useEffect(() => {
    if (!pulse || !isBehind(pulse)) return;
    const t = setTimeout(() => void loadPulse(id), 10_000);
    return () => clearTimeout(t);
  }, [id, pulse, loadPulse]);
  useEffect(() => void loadActivity(id, window), [id, window, open.length, settled, since, loadActivity]);

  // A clock and not a poll: the axis ends at now, and every "2h ago" is from now.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const span = useMemo(() => {
    // An answer can be from after the last tick, and its newest commit still belongs on it.
    const to = Math.max(now, pulse?.computedAt ?? 0);
    return { from: to - HOME_WINDOW_MS[window], to };
  }, [now, window, pulse]);

  const commits = pulse?.commits ?? NO_COMMITS;
  // One that closed since it was read is not open any more, and when it merged comes with
  // the next answer.
  const prs = useMemo(() => {
    const still = new Set(open.map((r) => r.key));
    return (pulse?.prs ?? []).filter((p) => p.mergedAt !== undefined || still.has(p.key));
  }, [pulse, open]);
  const work = useMemo(() => activity && lanes(activity, branches, window), [activity, branches, window]);
  const areas = pulse?.areas[window] ?? [];
  const inWindow = commits.filter((c) => c.ts >= span.from);

  // An answer kept from before you left cannot say what happened since. While the next one
  // is on its way the line waits for it, and if none comes it is about the window.
  const old = !!pulse && since !== undefined && pulse.computedAt < since;
  const told = pulse && !(old && loading) ? digest(old ? undefined : since, span.to, window, commits, pulse.prs) : undefined;

  const reload = () => {
    void loadPulse(id);
    void loadActivity(id, window);
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-app">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-3">
        <h1 className="shrink-0 text-base font-semibold text-primary">Home</h1>
        {/* Beside the sidebar it would be the name twice. */}
        <span className="min-w-0 truncate text-sm text-muted md:hidden">{name}</span>
        <div className="flex-1" />
        <SegmentedControl segments={WINDOWS} value={window} onChange={setWindow} />
        <IconButton size="sm" tip="Reload" onClick={reload}>
          <RefreshCw className={cn(loading && "animate-spin")} />
        </IconButton>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex max-w-5xl flex-col gap-3 p-3 sm:p-4">
          <Headline digest={told} window={window} failed={!!error} />
          <Now project={project} open={open} />
          <ErrorBanner error={error ? `Could not read the project's history: ${error}` : null} />

          <Card title={pulse?.ref ? `What landed on ${pulse.ref}` : "What landed"} icon={<Waypoints />}>
            {!pulse ? (
              <Waiting height={213} failed={!!error} />
            ) : inWindow.length === 0 && !prs.some((p) => p.mergedAt === undefined || p.mergedAt >= span.from) ? (
              <Nothing>{pulse.ref ? "Nothing landed in this window." : "No commits yet."}</Nothing>
            ) : (
              <Timeline key={window} prs={prs} commits={commits} span={span} window={window} />
            )}
          </Card>

          <div className="grid gap-3 lg:grid-cols-2">
            <Card
              title="Who was working"
              icon={<MessagesSquare />}
              note={work && work.others > 0 ? `and ${count(work.others)} more` : undefined}
            >
              {!work ? (
                <Waiting height={232} failed={!!activityError} />
              ) : work.lanes.length === 0 ? (
                <Nothing>No chat was active in this window.</Nothing>
              ) : (
                <Lanes lanes={work.lanes} span={activity!} now={now} />
              )}
            </Card>
            <Card title="Where it landed" icon={<Layers />} note="stronger is newer">
              {!pulse ? (
                <Waiting height={232} failed={!!error} />
              ) : areas.length === 0 ? (
                <Nothing>No lines changed in this window.</Nothing>
              ) : (
                <Footprint areas={areas} />
              )}
            </Card>
          </div>

          <div className="grid items-start gap-3 lg:grid-cols-2">
            <Card title="In flight" icon={<GitPullRequest />} note={open.length > ROWS ? `${ROWS} of ${count(open.length)}` : undefined}>
              {open.length === 0 ? <Nothing>No open pull requests.</Nothing> : <OpenPrs rows={open} />}
            </Card>
            <Card title="Latest changes" icon={<GitCommitVertical />}>
              {!pulse ? (
                <Waiting height={168} failed={!!error} />
              ) : commits.length === 0 ? (
                <Nothing>No commits in the last 30 days.</Nothing>
              ) : (
                <Commits rows={commits.slice(0, ROWS)} />
              )}
            </Card>
          </div>
        </div>
      </ScrollArea>
    </div>
  );
}

const things = (n: number, one: string, many = `${one}s`) => `${compact(n)} ${n === 1 ? one : many}`;

/** One sentence. It keeps its height while there is nothing to say yet, so nothing under it moves. */
function Headline({ digest: d, window, failed }: { digest: Digest | undefined; window: HomeWindow; failed: boolean }) {
  const strong = (text: string) => <span className="font-semibold text-primary">{text}</span>;
  let text: ReactNode = " ";
  if (d) {
    const when = d.since === null ? `in the last ${HOME_WINDOW_LABELS[window]}` : `since you were here ${ago(d.since)}`;
    const landed = d.merged > 0 ? things(d.merged, "pull request") : things(d.commits, "commit");
    text =
      d.merged + d.commits === 0 ? (
        <>Nothing has landed {when}.</>
      ) : (
        <>
          {strong(landed)} {d.merged > 0 ? "merged" : "landed"} {when}
          {d.lines > 0 && <>, changing {strong(things(d.lines, "line"))}</>}.
        </>
      );
  } else if (!failed) text = "Reading the project's history…";
  return <p className="min-h-6 px-1 pt-1 text-xl text-secondary">{text}</p>;
}

/** What is going on, and a way to each. Live, and never fetched. */
function Now({ project, open }: { project: Project; open: readonly PrRosterRow[] }) {
  const chats = useProjectChatTree(project.id).flatMap((b) => [b.chat, ...b.descendants]);
  const asking = useAttention((s) => s.visible);
  const changes = useGitChangeCount();
  // The store may still be on the project this one was switched from, or on a worktree
  // somebody picked in Source Control. Those files are not this checkout's.
  const ready = useGit((s) => s.repoPath === project.repoPath && s.status !== null);
  const setRepoPath = useGit((s) => s.setRepoPath);
  useEffect(() => setRepoPath(project.repoPath), [project.repoPath, setRepoPath]);
  const waiting = chats.filter(
    (c) => c.status === "awaiting-input" || asking.some((i) => i.chatId === c.id && (i.kind === "permission" || i.kind === "question")),
  );
  const working = chats.filter((c) => isChatWorking(c.status) && !waiting.includes(c));
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <Count n={waiting.length} label="waiting for you" tone="warn" onClick={waiting[0] && (() => openChat(waiting[0]!.id))} />
      <Count n={working.length} label="working" tone="working" onClick={working[0] && (() => openChat(working[0]!.id))} />
      <Count n={open.length} label={open.length === 1 ? "open pull request" : "open pull requests"} onClick={() => openPage("workspace")} />
      <Count n={ready ? changes : undefined} label={changes === 1 ? "uncommitted file" : "uncommitted files"} onClick={() => openPage("git")} />
    </div>
  );
}

function Count({ n, label, tone, onClick }: { n: number | undefined; label: string; tone?: DotTone; onClick?: () => void }) {
  return (
    <RowButton
      disabled={!onClick}
      onClick={onClick}
      className="flex min-w-0 items-baseline gap-1.5 rounded-lg border border-line bg-panel px-3 py-2 enabled:hover:bg-hover"
    >
      {tone && !!n && <StatusDot tone={tone} pulse size={6} className="self-center" />}
      <span className={cn("text-xl font-semibold", n ? "text-primary" : "text-faint")}>{n === undefined ? "–" : count(n)}</span>
      <span className="min-w-0 truncate text-xs text-muted">{label}</span>
    </RowButton>
  );
}

function OpenPrs({ rows }: { rows: readonly PrRosterRow[] }) {
  const newest = [...rows].sort((a, b) => b.lastChangedAt - a.lastChangedAt).slice(0, ROWS);
  return (
    <ul className="py-1">
      {newest.map((pr) => {
        const mark = prMark(pr);
        return (
          <li key={pr.key}>
            <RowButton onClick={() => openPr(pr)} className="flex h-7 w-full items-center gap-2 px-3 text-xs hover:bg-hover pointer-coarse:h-9">
              <StatusDot tone={mark.tone} size={6} />
              <span className="cm-mono shrink-0 !text-2xs text-faint">#{pr.number}</span>
              <span className="min-w-0 flex-1 truncate text-secondary" title={pr.title}>{pr.title}</span>
              <span className="shrink-0 text-2xs text-muted">{mark.label}</span>
            </RowButton>
          </li>
        );
      })}
    </ul>
  );
}

function Commits({ rows }: { rows: readonly PulseCommit[] }) {
  const show = () => {
    useGit.getState().setTab("history");
    openPage("git");
  };
  return (
    <ul className="py-1">
      {rows.map((c) => (
        <li key={c.sha}>
          <RowButton onClick={show} className="flex h-7 w-full items-center gap-2 px-3 text-xs hover:bg-hover pointer-coarse:h-9">
            <span className="min-w-0 flex-1 truncate text-secondary" title={`${c.subject}\n${c.author}`}>{c.subject}</span>
            <span className="cm-mono shrink-0 !text-2xs text-faint">+{compact(c.additions)} −{compact(c.deletions)}</span>
            <span className="w-14 shrink-0 truncate text-right text-2xs text-faint">{ago(c.ts)}</span>
          </RowButton>
        </li>
      ))}
    </ul>
  );
}

function Nothing({ children }: { children: ReactNode }) {
  return <p className="px-3 py-6 text-center text-xs text-faint">{children}</p>;
}

/** As tall as what is coming, and still: this page is not for watching something load. */
function Waiting({ height, failed }: { height: number; failed?: boolean }) {
  return (
    <div style={{ height }} className="flex items-center justify-center text-2xs text-faint">
      {failed ? "Not available." : "Reading…"}
    </div>
  );
}
