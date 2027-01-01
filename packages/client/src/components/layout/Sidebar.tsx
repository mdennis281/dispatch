import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Loader2 } from "lucide-react";
import { APPS_GROUP, CHATS_GROUP, CONTROLS_GROUP, HOME_GROUP } from "@dispatch/shared";
import type { RunnerRow } from "@dispatch/shared";
import { SectionLabel } from "../ui/Panel.js";
import { useActiveProject } from "../../stores/projects.js";
import {
  useChats,
  useProjectChatTree,
  CHAT_SECTIONS,
  type ChatSection,
} from "../../stores/chats.js";
import { useChatRuntime } from "../../stores/chatRuntime.js";
import { useChatProcesses } from "../../stores/chatProcesses.js";
import { useView, openOverlay, openPage } from "../../stores/view.js";
import { useLayout, dismissLeftDrawer } from "../../stores/layout.js";
import { selectChat } from "../../stores/navigation.js";
import { shownGroup, useSidebarGroups } from "../../stores/sidebarGroups.js";
import { useGit } from "../../stores/git.js";
import { useRunners } from "../../stores/runners.js";
import { useAttention } from "../../stores/attention.js";
import { createChatAndFocus, usePendingChat } from "../../stores/pendingChat.js";
import { cn } from "../../lib/cn.js";
import { pressControl, useControls, type ControlDef } from "../../lib/controls.js";
import { useDrawnGroups, useSidebarLayout } from "../../lib/sidebarLayout.js";
import { useFlipReorder } from "../../lib/useFlip.js";
import { LAYER } from "../../lib/layers.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";
import { BranchWorktreePicker } from "../panels/BranchWorktreePicker.js";
import { useReadOnly } from "../../stores/auth.js";
import { READ_ONLY_HINT } from "../ui/ReadOnly.js";
import { useLaunchTargets, useLaunchBranch, findRunner } from "../panels/useLauncher.js";
import { ControlTally } from "../sidebar/ControlTally.js";
import { NavButton, NavCount } from "../sidebar/NavButton.js";
import { OlderChatsFooter } from "../sidebar/OlderChatsFooter.js";
import { SidebarGroup } from "../sidebar/SidebarGroup.js";
import { PendingChatRow } from "../sidebar/PendingChatRow.js";
import { HomeGroupRows } from "../sidebar/HomeGroupRows.js";
import { SubAppRow } from "../sidebar/SubAppRow.js";
import { ChatBranchRows } from "../sidebar/ChatBranchRows.js";

/**
 * The build stamp Vite's `define` inlines (see vite.config.ts). The `typeof`
 * guard is the one form that is safe when the identifier is UNDECLARED — which
 * it is under the client's vitest config, a deliberately plugin-free node
 * runner that never loads vite.config.ts. Reading the bare name there would be
 * a ReferenceError, so a JSX test of this component would fail on the version
 * line rather than on whatever it meant to assert.
 *
 * The `v` prefix belongs to the STAMP, not to the label — the fallback is the
 * word "dev", and `vdev` would be nonsense.
 */
const BUILD_VERSION = typeof __BUILD_VERSION__ === "string" ? `v${__BUILD_VERSION__}` : "dev";

/** Header text for each chat queue — see `CHAT_SECTIONS` for what fills them. */
const SECTION_LABEL: Record<ChatSection, string> = {
  new: "New",
  attention: "Needs input",
  working: "Working",
  idle: "Idle",
};

/** One row of Controls. */
function ControlRow({ control, active }: { control: ControlDef; active: boolean }) {
  return (
    <NavButton
      icon={control.icon}
      label={control.label}
      tally={<ControlTally control={control}>{(count) => <NavCount count={count} />}</ControlTally>}
      active={active}
      onClick={() => pressControl(control)}
    />
  );
}

/* ----------------------------------------------------------------- sidebar */

export function Sidebar() {
  // Below `md` this whole column lives inside an off-canvas `Drawer`, so it
  // fills the drawer instead of carrying its own 260px. At `md` and `lg` the
  // classes are byte-for-byte what they always were.
  const mode = useLayout((s) => s.mode);
  const leftOpen = useLayout((s) => s.leftOpen);
  const inDrawer = mode === "sm";

  const project = useActiveProject();
  const branches = useProjectChatTree(project?.id ?? null);
  const chatCount = branches.reduce((n, b) => n + 1 + b.descendants.length, 0);
  const runtimeByChat = useChatRuntime((s) => s.byChat);
  const refreshRuntime = useChatRuntime((s) => s.refresh);
  const refreshProcesses = useChatProcesses((s) => s.refresh);
  const selectedChatId = useChats((s) => s.activeChatId);
  // A New chat in flight for THIS project. While it is, the placeholder holds
  // the highlight and the previously-selected row gives it up — two lit rows
  // would say two chats are selected.
  const creating = usePendingChat((s) => (project ? s.byProject[project.id] !== undefined : false));
  const readOnly = useReadOnly();
  const activeChatId = creating ? null : selectedChatId;
  const runners = useRunners((s) => s.byId);
  const attentionItems = useAttention((s) => s.visible);
  const view = useView((s) => s.view);
  const setView = useView((s) => s.setView);
  const controls = useControls();
  const groups = useDrawnGroups();
  const defaultOpen = useSidebarLayout()?.defaultOpen;
  const openGroup = useSidebarGroups((s) => shownGroup(s, groups, defaultOpen));

  // Keep the Source Control tally live without opening the view, or this group. One `git
  // status` a minute is nothing, and it means the badge is already right when
  // you go looking — the open view polls far faster on its own.
  const setGitRepo = useGit((s) => s.setRepoPath);
  const refreshGit = useGit((s) => s.refresh);
  useEffect(() => {
    setGitRepo(project?.repoPath ?? null);
  }, [project?.repoPath, setGitRepo]);
  useEffect(() => {
    if (!project?.repoPath) return;
    const t = setInterval(() => void refreshGit(), 60_000);
    return () => clearInterval(t);
  }, [project?.repoPath, refreshGit]);

  // Opening a chat always returns to the chat workspace (out of the Memory view);
  // selectChat does that, and keeps the project selection in step. On a phone it
  // also closes the drawer, which is otherwise sitting on top of the transcript
  // you just asked for.
  const setActiveChat = (id: string) => {
    selectChat(id);
    dismissLeftDrawer();
  };

  // Launch target for the Apps section. The SAME selection the right panel's
  // Runner picker drives (see useLaunchBranch) — one project, one answer to
  // "which branch does Run use?".
  const { targets } = useLaunchTargets(project?.id);
  const {
    branch: selectedBranch,
    setBranch: setSelectedBranch,
    target: selectedTarget,
  } = useLaunchBranch(project?.id, targets, project?.repoPath);

  // Agent time per row. One indexed GROUP BY behind it, so the poll is cheap —
  // see `stores/chatRuntime` for why this is polled rather than pushed. Same
  // 30s beat as the age clock below: both label the same rows, and refreshing
  // one without the other makes a live chat's two figures disagree.
  useEffect(() => {
    void refreshRuntime();
    const t = setInterval(() => void refreshRuntime(), 30_000);
    return () => clearInterval(t);
  }, [refreshRuntime]);

  // Processes per row, on the same 30s beat and for the same reason: it labels
  // the same rows as the runtime figure beside it. The server caches the scan
  // behind its own TTL, so this poll costs one cheap read no matter how many
  // clients are connected.
  useEffect(() => {
    void refreshProcesses();
    const t = setInterval(() => void refreshProcesses(), 30_000);
    return () => clearInterval(t);
  }, [refreshProcesses]);

  // Shared clock so every chat row's "age" label ages together. 30s is plenty
  // for m/h/d/w granularity and keeps the sidebar idle-cheap.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  // FLIP: animate chat rows sliding to their new slot when activity reorders them.
  // Skipped while the drawer or the group is closed — see the `active` note in
  // lib/useFlip: every reorder that happened out of sight would otherwise replay
  // at once on the first frame after opening.
  const chatListRef = useRef<HTMLDivElement>(null);
  useFlipReorder(chatListRef, openGroup === CHATS_GROUP && (!inDrawer || leftOpen));

  // New chat = instant create with defaults + auto-select (no dialog). Gated on a
  // selected project, so the trigger is disabled until there's somewhere to create.
  const startNewChat = () => {
    if (!project || creating || readOnly) return;
    setView("chat");
    dismissLeftDrawer();
    // Nothing but the project. Mode, effort and model resolve SERVER-SIDE
    // through project.yaml `defaults` → app settings → built-in (`auto`), and a
    // value passed here would pin the chat and shadow all of that — which is
    // how `modeId: "auto"` kept Settings → Chat → Default mode from ever
    // reaching the `+` button, and how `effort: "medium"` did the same to the
    // effort default before it (PR #114).
    createChatAndFocus({ projectId: project.id });
  };

  const attentionByChat = useMemo(() => {
    const set = new Set<string>();
    for (const i of attentionItems) {
      if (i.kind === "permission" || i.kind === "question") set.add(i.chatId);
    }
    return set;
  }, [attentionItems]);

  // What the closed Chats header reports. Both sources, because a chat stops on a
  // question a moment before the question itself arrives.
  const waitingCount = branches
    .flatMap((b) => [b.chat, ...b.descendants])
    .filter((c) => c.status === "awaiting-input" || attentionByChat.has(c.id)).length;

  // Match a live runner to the SELECTED branch/worktree target (so the row's
  // Run/Stop reflects the branch the picker is pointed at).
  const runnerFor = (subAppId: string): RunnerRow | undefined =>
    findRunner(runners, {
      subAppId,
      branch: selectedTarget?.branch,
      worktreePath: selectedTarget?.worktreePath,
    });

  const apps = (
    <SidebarGroup
      key={APPS_GROUP}
      id={APPS_GROUP}
      label="Apps"
      open={openGroup === APPS_GROUP}
      count={project?.subApps.length ?? 0}
      actions={
        project && project.subApps.length > 0 ? (
          <BranchWorktreePicker
            targets={targets}
            value={selectedBranch}
            onChange={setSelectedBranch}
            align="end"
          />
        ) : undefined
      }
    >
      {!project ? (
        <p className="px-2.5 py-1.5 text-xs text-faint">No project selected.</p>
      ) : project.subApps.length === 0 ? (
        <p className="px-2.5 py-1.5 text-xs text-faint">No apps configured.</p>
      ) : (
        project.subApps.map((app) => (
          <SubAppRow
            key={app.id}
            app={app}
            project={project}
            target={selectedTarget}
            runner={runnerFor(app.id)}
          />
        ))
      )}
    </SidebarGroup>
  );

  // No "+" on the header: New chat is pinned under the groups, where it
  // is reachable whichever one is open.
  //
  // Kept mounted while closed, so that unfolded branches and the scroll
  // position are still there when it opens again.
  //
  // The count is every chat, folded reviewers included: it answers "how
  // much is in this project", and one that dropped by four when a PR got
  // reviewed four times would answer something else.
  const chats = (
    <SidebarGroup
      key={CHATS_GROUP}
      id={CHATS_GROUP}
      label="Chats"
      open={openGroup === CHATS_GROUP}
      count={chatCount || undefined}
      needsInput={waitingCount}
      current={view === "chat" && activeChatId !== null}
      keepMounted
    >
      {/* No horizontal padding and no gaps: a row's highlight has to reach both
          edges of the sidebar, which it can't do from inside a padded box, and
          square rows with air between them read as a stack of cards. */}
      <div ref={chatListRef}>
        {chatCount === 0 && !creating ? (
          <p className="px-2.5 py-1.5 text-xs text-faint">
            {project ? "No chats yet." : "Select a project to see its chats."}
          </p>
        ) : (
          // One run per queue, labelled only when it has rows: an empty
          // "Needs input" header would be a permanent line of chrome saying
          // nothing.
          //
          // One flat list of keyed siblings, with no wrapper and no
          // `<Fragment key={section}>` per queue: React carries a keyed child
          // over only within the same parent. Grouped by queue, a chat that
          // went from idle to working got a brand-new row, so an unfolded
          // branch folded itself and a rename being typed was thrown away.
          CHAT_SECTIONS.flatMap((section) => {
            const run = branches.filter((b) => b.section === section);
            // A brand-new chat files under "New", newest first, so that is
            // where its placeholder goes — even when the section is otherwise
            // empty and would not be drawn at all.
            const placeholder = creating && section === "new";
            if (run.length === 0 && !placeholder) return [];
            return [
              <SectionLabel
                key={`section:${section}`}
                className="px-2.5 pb-0.5 pt-2 first:pt-0 !text-[0.6rem]"
              >
                {SECTION_LABEL[section]}
              </SectionLabel>,
              placeholder && <PendingChatRow key="pending" />,
              ...run.map((branch) => (
                <ChatBranchRows
                  key={branch.chat.id}
                  branch={branch}
                  activeChatId={activeChatId}
                  attentionByChat={attentionByChat}
                  runtimeByChat={runtimeByChat}
                  now={now}
                  onSelect={setActiveChat}
                />
              )),
            ];
          })
        )}
      </div>
      {/* Outside `chatListRef` deliberately: it is not a chat row, and FLIP
          would animate it as one sliding into place on every reorder. */}
      <OlderChatsFooter projectId={project?.id ?? null} />
    </SidebarGroup>
  );

  const home = (
    <SidebarGroup
      key={HOME_GROUP}
      id={HOME_GROUP}
      label="Home"
      open={openGroup === HOME_GROUP}
      current={view === "project-home"}
      onOpen={view === "project-home" && !inDrawer ? undefined : () => openPage("project-home")}
    >
      <HomeGroupRows
        branches={branches}
        activeChatId={activeChatId}
        attentionByChat={attentionByChat}
        runtimeByChat={runtimeByChat}
        now={now}
        onSelect={setActiveChat}
      />
    </SidebarGroup>
  );

  return (
    <aside
      data-popover-right-boundary
      data-shell-piece="rail"
      // The desktop flyout sits one layer below this opaque column, which is
      // what makes its full-width translated panel genuinely emerge from
      // underneath instead of being revealed by a growing mask.
      style={{ zIndex: LAYER.drawer }}
      className={cn(
        "relative flex flex-col border-r border-line bg-surface",
        // NOT SELECTABLE on a coarse pointer, on purpose, and there it has to
        // be the whole column.
        //
        // `ChatRow`'s tray opens on a press-and-hold, and press-and-hold is
        // already spoken for on a touch device: it is how you select text, and
        // on iOS how you raise the callout over what you selected. Left alone,
        // holding a row hands you a blue selection over the chat's title and a
        // Copy bubble on top of the tray you asked for.
        //
        // `pointer-coarse:` because that conflict is the WHOLE reason, and it
        // does not exist for a mouse — dragging is how you select, and nothing
        // here opens on a slow click. Unconditional, this would cost the build
        // stamp at the bottom of the column: it renders in full precisely so it
        // can answer "which bundle am I looking at" in a bug report, and taking
        // away copy would leave you retyping it by eye off a `!text-2xs` mono
        // line. Same signal `index.css` uses for its other touch-only rules.
        "pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]",
        inDrawer ? "h-full w-full" : "w-[260px] shrink-0",
      )}
    >
      <div className="flex h-12 shrink-0 items-center cm-hairline-b">
        {/* Adding a project is a full page, not a dialog: it ends by handing
            the repo to an agent, and that hand-off needs the config it's
            handing over visible beside it. See NewProjectView. */}
        <ProjectSwitcher
          onAddProject={() => setView("new-project")}
          onManageConfig={() => openOverlay("agents")}
        />
      </div>

      {/* Keyed siblings, so that a group which moves in the layout is moved and not
          rebuilt: Chats would lose every unfolded branch. */}
      <div className="flex min-h-0 flex-1 flex-col">
        {groups.map((group) =>
          group.id === HOME_GROUP ? home : group.id === APPS_GROUP ? apps : group.id === CHATS_GROUP ? chats : (
            <SidebarGroup
              key={group.id}
              id={group.id}
              label={group.label}
              open={openGroup === group.id}
              current={
                group.controls.some((c) => c.view === view) ||
                // A page that is no control's, such as Add project, is Controls' too.
                (group.id === CONTROLS_GROUP && view !== "chat" && view !== "project-home" && !controls.some((c) => c.view === view))
              }
            >
              {group.controls.map((control) => (
                <ControlRow key={control.id} control={control} active={view === control.view} />
              ))}
            </SidebarGroup>
          ),
        )}
      </div>

      {/* new chat */}
      <div className="cm-hairline-t pb-2.5">
        <button
          onClick={startNewChat}
          // Disabled while a create is in flight: the click used to look dead
          // for the half-second before the chat streamed in, so it got clicked
          // again — and every extra click was another chat.
          // A viewer cannot create chats (the server refuses `create-chat`);
          // the button stays where it is, disabled, so the column keeps its shape.
          disabled={!project || creating || readOnly}
          title={readOnly ? READ_ONLY_HINT : undefined}
          aria-busy={creating || undefined}
          // Edge to edge and square, so the one action pinned under the list
          // belongs to the same column as the list. `bg-panel-2` still lifts it
          // off `surface` — it is a button, not a row you can land on.
          className="flex w-full items-center justify-center gap-1.5 bg-panel-2 py-2.5 text-sm font-medium text-secondary transition-colors hover:bg-active hover:text-primary disabled:pointer-events-none disabled:opacity-45 [&_svg]:size-3.5"
        >
          {creating ? <Loader2 className="animate-spin" /> : <Plus />}
          New chat
        </button>
        {/* Build stamp, not a page-load clock: it says which bundle you're
            looking at, which is the first question when dev (4319) and the
            installed app (4318) disagree. */}
        <p
          className="cm-mono mt-2 text-center !text-2xs text-faint"
          title="Build version (UTC) — vyyyy.mm.dd.sssss, where sssss is the seconds elapsed since UTC midnight"
        >
          {BUILD_VERSION}
        </p>
      </div>

    </aside>
  );
}
