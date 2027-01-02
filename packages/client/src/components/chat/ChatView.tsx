import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  MoreHorizontal,
  Activity,
  Skull,
  Copy,
  ChevronDown,
  MessagesSquare,
  RefreshCw,
  AlertTriangle,
  Pencil,
  Trash2,
  Eye,
  EyeOff,
  Search,
  RotateCcw,
  SlidersHorizontal,
  ScrollText,
} from "lucide-react";
import { modesForProject } from "@dispatch/shared";
import type {
  AgentActivity,
  Chat,
  WorkflowExemption,
} from "@dispatch/shared";
import { ScrollArea } from "../ui/ScrollArea.js";
import { IconButton } from "../ui/IconButton.js";
import { Button } from "../ui/Button.js";
import { Popover, MenuItem } from "../ui/Popover.js";
import { StatusDot, statusMeta } from "../ui/StatusDot.js";
import { TitleText } from "../ui/TitleText.js";
import { Spinner } from "../ui/Spinner.js";
import { ReadOnlyDisabled, ReadOnlyHint } from "../ui/ReadOnly.js";
import { useReadOnly } from "../../stores/auth.js";
import { ChatHeaderBadges } from "./ChatHeaderBadges.js";
import { useBrowserProbe } from "../browser/useBrowserProbe.js";
import { AttachmentsMenu } from "./AttachmentsMenu.js";
import { QueueOverride } from "./QueueOverride.js";
import { PauseChatMenuItem } from "./PauseChatMenuItem.js";
import { chatPrRefs, chatWorktreeRefs } from "./chatHeaderRefs.js";
import { MessageList } from "./MessageList.js";
import { StreamingTail } from "./StreamingTail.js";
import { useChatPosture } from "../../lib/chatPosture.js";
import { clampSelectionToMessage } from "../../lib/transcriptCopy.js";
import { measurePageAnchor, restoredScrollTop, type PageAnchor } from "./pageAnchor.js";
import { tracePage } from "../../lib/interactionTrace.js";
import { TodosStrip } from "./TodosStrip.js";
import { Composer } from "./Composer.js";
import { DeleteChatDialog } from "./DeleteChatDialog.js";
import { ShellFilterModal } from "./ShellFilterModal.js";
import {
  SHELL_FILTER_OPTIONS,
  shellFilterSourceLabel,
  useShellFilter,
} from "../../lib/shellFilter.js";
import { TranscriptSearch } from "./TranscriptSearch.js";
import { useChatRename } from "./useChatRename.js";
import { transcriptView } from "./transcriptView.js";
import { OLDER_SKELETON_PX, TranscriptSkeleton } from "./TranscriptSkeleton.js";
import { ITEMS_ATTR } from "./transcriptMotion.js";
import { useTranscriptMotion } from "./useTranscriptMotion.js";
import { useChatMessages, useChatPage, useMessages } from "../../stores/messages.js";
import { loadExemptions, loadOlderMessages, reloadChatMessages } from "../../stores/index.js";
import { useChats } from "../../stores/chats.js";
import { useKeybindHandler, useKeybindLabel } from "../../stores/keybinds.js";
import { useDisplayStatus } from "../../stores/scheduler.js";
import { useProjects } from "../../stores/projects.js";
import { usePanels } from "../../stores/panels.js";
import { useLayoutMode } from "../../stores/layout.js";
import { useNotices } from "../../stores/notices.js";
import { useChatProcessPids, useProcesses } from "../../stores/processes.js";
import { openOverlay } from "../../stores/view.js";
import { useCopyId } from "../../lib/useCopyId.js";
import { actions } from "../../lib/actions.js";
import { api } from "../../lib/api.js";
import { cn } from "../../lib/cn.js";
import {
  useInjectedContext,
  injectedContextSourceLabel,
} from "../../lib/injectedContext.js";
import { LatestSentContextModal } from "./rows/SentContext.js";
import { PendingSendRows } from "./rows/PendingSendRows.js";
import { useChatPendingSends } from "../../stores/pendingSends.js";

/** A human "what is the agent doing" label from the live activity state. */
function workingLabelFor(a: AgentActivity | undefined): string {
  if (a?.label) return a.label;
  switch (a?.state) {
    case "responding":
      return "Responding…";
    case "tool":
      return a.toolName ? `Running ${a.toolName}…` : "Running a tool…";
    case "thinking":
      return "Thinking…";
    default:
      return "Working…";
  }
}

/**
 * How close to the top of the transcript the reader must get before the next
 * older page is fetched. Generous enough that the page usually lands before
 * they actually arrive at the top.
 */
const OLDER_PAGE_TRIGGER_PX = 400 + OLDER_SKELETON_PX;

/**
 * Cap on pages fetched back-to-back while the reader sits at the top without
 * moving. Chaining is needed (a page can land without freeing any scroll room),
 * but it must not be able to walk the whole history on its own. Resets as soon
 * as they scroll clear of the top.
 */
const MAX_CHAINED_PAGES = 8;

/** Stable empty array so the selector doesn't hand back a new [] every render. */
const EMPTY_EXEMPTIONS: WorkflowExemption[] = [];

/** Shared frame for the two "nothing to show" states below. */
function TranscriptPlaceholder({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-24 text-center">
      <span className="flex size-10 items-center justify-center rounded-lg border border-line bg-panel-2 text-muted [&_svg]:size-5">
        {icon}
      </span>
      <p className="text-base text-secondary">{title}</p>
      {children}
    </div>
  );
}

/** Quiet empty state for a chat with no transcript yet. */
function EmptyTranscript() {
  return (
    <TranscriptPlaceholder icon={<MessagesSquare />} title="No messages yet">
      <p className="text-xs text-muted">Send a message below to start the turn.</p>
    </TranscriptPlaceholder>
  );
}

/**
 * The transcript request failed, after its retries.
 *
 * The whole point of the state: this chat's history EXISTS and we could not
 * fetch it. Saying so — and offering the retry — is the difference between a
 * transient server hiccup and an app that appears to have lost your work.
 */
function FailedTranscript({ onRetry }: { onRetry: () => void }) {
  return (
    <TranscriptPlaceholder icon={<AlertTriangle />} title="Couldn't load the transcript">
      <p className="max-w-[40ch] text-xs text-muted">
        The server didn't answer in time — usually it's just busy. Your messages are safe.
      </p>
      <Button
        variant="default"
        size="sm"
        className="mt-1"
        leftIcon={<RefreshCw className="size-3" />}
        onClick={onRetry}
      >
        Retry
      </Button>
    </TranscriptPlaceholder>
  );
}

/**
 * The same failure, as a strip above the rows — for when the full-height
 * placeholder would hide something the reader needs.
 *
 * Two cases, and review caught that the first version handled NEITHER because
 * the placeholder was gated on `!running`:
 *
 *  - The chat is `running` or `waiting` when the load fails. The placeholder
 *    cannot take the pane (it would hide the live stream, and a `waiting` chat
 *    has no stream to hide behind either), so without this the pane rendered
 *    an empty transcript with no hint anything had gone wrong.
 *  - Rows arrive afterwards. Once `messages.length > 0` the placeholder can
 *    never show again, so the failed history was masked permanently — the
 *    reader saw the newest message or two and no way to ask for the rest,
 *    which is the exact symptom this PR set out to kill.
 *
 * It stays until a load actually succeeds, because until then the history
 * above these rows is still missing.
 */
function FailedTranscriptBanner({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="mx-3 my-2 flex items-center gap-2 rounded-sm border border-line bg-panel-2 px-2.5 py-1.5">
      <AlertTriangle className="size-3.5 shrink-0 text-muted" />
      <span className="min-w-0 flex-1 text-xs text-secondary">
        Couldn't load earlier messages — the server was busy.
      </span>
      <Button
        variant="subtle"
        size="sm"
        leftIcon={<RefreshCw className="size-3" />}
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}

export function ChatView({ chat }: { chat: Chat }) {
  const messages = useChatMessages(chat.id);
  const readOnly = useReadOnly();
  // The live-browser badge and "Watch live" read this; it fetches only the
  // probe, never a frame.
  useBrowserProbe(chat.id);
  const { hasMore, loadingOlder, load, loaded } = useChatPage(chat.id);
  const activity = useChats((s) => s.activity[chat.id]);
  const prSettled = useChats((s) => s.prSettled[chat.id] ?? false);
  const exemptions = useChats((s) => s.exemptions[chat.id] ?? EMPTY_EXEMPTIONS);
  const agents = useProjects((s) => s.agents);
  const allModes = useProjects((s) => s.modes);
  const modeId = useChatPosture(chat.id).modeId.effective;
  const modes = useMemo(() => modesForProject(allModes, chat.projectId, modeId), [allModes, chat.projectId, modeId]);
  const worktrees = usePanels((s) => s.worktrees);
  const prs = usePanels((s) => s.prs);
  // The chat's OWN project, not the active one: a chat is bound to the project
  // it was started in, and on a phone this header is the only thing that says so.
  const projectName = useProjects(
    (s) => s.projects.find((p) => p.id === chat.projectId)?.name,
  );
  const compact = useLayoutMode() === "sm";

  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [loadingSearchHistory, setLoadingSearchHistory] = useState(false);
  const columnRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);

  const openSearch = useCallback(() => setSearchOpen(true), []);
  const findChord = useKeybindLabel("chat.find");

  // Own the browser's find shortcut (⌘F by default — Settings → Keyboard) while
  // a chat is open. The transcript search understands paging and can therefore
  // find rows that aren't loaded yet; with no chat mounted nobody claims it and
  // the browser's own find runs.
  useKeybindHandler("chat.find", openSearch);

  // Search means the whole transcript, not just the newest window. Page to the
  // beginning once when the bar opens; stop if a request makes no progress so a
  // transient server failure cannot spin forever (the pager deliberately keeps
  // hasMore=true after failures so manual scrolling can retry later).
  useEffect(() => {
    if (!searchOpen) return;
    let cancelled = false;
    void (async () => {
      setLoadingSearchHistory(true);
      while (!cancelled) {
        const before = useMessages.getState();
        const page = before.pages[chat.id];
        const oldestId = before.byChat[chat.id]?.[0]?.id;
        if (!page?.hasMore) break;
        await loadOlderMessages(chat.id);
        const after = useMessages.getState();
        const nextOldestId = after.byChat[chat.id]?.[0]?.id;
        if (nextOldestId === oldestId) break;
      }
      if (!cancelled) setLoadingSearchHistory(false);
    })();
    return () => {
      cancelled = true;
      setLoadingSearchHistory(false);
    };
  }, [chat.id, searchOpen]);

  // Whether this chat's transcript admits the context Dispatch attached for you
  // (chat → project → app → off). Toggling pins an explicit answer on the chat.
  const injected = useInjectedContext(chat.id);
  const toggleInjected = useCallback(() => {
    const next = !injected.show;
    // Optimistic, then persisted: this is a view preference, so a failed write
    // shouldn't block the click — the chat-update reconciles either way.
    useChats.getState().upsertChat({ ...chat, showInjectedContext: next });
    void api.chats.update(chat.id, { showInjectedContext: next }).catch(() => {});
  }, [chat, injected.show]);
  // The way BACK: clear the chat's pin so it follows the project / app again.
  // `null` is the wire form of "unset" — see `api.chats.update`. Without this
  // a chat that had toggled once could never inherit again.
  const inheritInjected = useCallback(() => {
    useChats.getState().upsertChat({ ...chat, showInjectedContext: undefined });
    void api.chats.update(chat.id, { showInjectedContext: null }).catch(() => {});
  }, [chat]);

  const pushToast = useNotices((s) => s.push);
  const copyId = useCopyId();

  // Inline title rename + delete confirmation, both shared with the sidebar row
  // so a chat renames and deletes the same way wherever you reach for it.
  const rename = useChatRename(chat);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // The transcript filter's only other door is the sliders icon in a shell or
  // thinking group header — and that header lives INSIDE the element the filter
  // collapses. Hide both categories and the control disappears with the content
  // it hid, leaving no way back from inside the chat. This entry is outside the
  // transcript, so it survives whatever the filter is set to.
  const shellFilter = useShellFilter(chat.id);
  const [filterOpen, setFilterOpen] = useState(false);
  const [sentContextOpen, setSentContextOpen] = useState(false);
  // What this chat still has running — its live shells plus every listener that
  // descends from them. Read here so the menu can put the COUNT on the item:
  // "kill the processes" with no number is a click nobody can calibrate.
  const chatProcessPids = useChatProcessPids(chat.id, chat.projectId);
  const killChatProcesses = useCallback(async () => {
    if (!chatProcessPids.length) return;
    try {
      const results = await api.processes.kill(chat.projectId, chatProcessPids);
      const failed = results.filter((r) => !r.ok);
      pushToast(
        failed.length
          ? {
              level: "error",
              text: `Killed ${results.length - failed.length}/${results.length} processes`,
              detail: failed.map((f) => `${f.pid}: ${f.error ?? "unknown"}`).join("\n"),
            }
          : { level: "info", text: `Killed ${results.length} process(es)` },
      );
    } catch (err) {
      pushToast({
        level: "error",
        text: "Couldn't kill this chat's processes",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      void useProcesses.getState().scan(chat.projectId);
    }
  }, [chat.projectId, chatProcessPids, pushToast]);

  // Live-session state with no persistent home, so it has to be READ on open —
  // nothing in the chat record carries it. The `chat-exemptions` event keeps it
  // current after that; a reconnect is covered by `hydrateFromServer`.
  useEffect(() => {
    void loadExemptions(chat.id);
  }, [chat.id]);

  const revokeExemption = useCallback(
    (id: string) => {
      void api.chats
        .revokeExemption(chat.id, id)
        // The server broadcasts the new list, so there is nothing to set here —
        // but a failure has to say so rather than leaving a chip that looks
        // clicked and a guard that is still off.
        .catch((err) =>
          pushToast({
            level: "error",
            text: "Couldn't revoke the exemption",
            detail: err instanceof Error ? err.message : String(err),
          }),
        );
    },
    [chat.id, pushToast],
  );

  const meta = statusMeta(useDisplayStatus(chat.id, chat.projectId, chat.status), prSettled);
  const running = chat.status === "running" || chat.status === "waiting";
  // The header's roster: every worktree this chat has cut and every PR it has
  // opened, not just the live ones. See `chatHeaderRefs` for the ordering.
  const isMerged = (b: string) => prs.some((p) => p.branch === b && p.state === "merged");
  const headerWorktrees = useMemo(
    () => chatWorktreeRefs(chat, worktrees, isMerged),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `isMerged` closes over `prs`
    [chat, worktrees, prs],
  );
  const headerPrs = useMemo(() => chatPrRefs(chat, prs), [chat, prs]);

  const workingLabel = workingLabelFor(activity);

  const scrollToBottom = (behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    atBottomRef.current = true;
    setAtBottom(true);
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const b = dist < 80;
    atBottomRef.current = b;
    setAtBottom(b);
    // Clear of the top again → the reader is driving, so allow a fresh chain.
    if (el.scrollTop > OLDER_PAGE_TRIGGER_PX * 2) autoChainRef.current = 0;
    // A page is in flight and the reader is still moving: keep the anchor at
    // where they are NOW, or the restore puts them back where they asked.
    if (anchorRef.current) anchorRef.current = measurePageAnchor(el, anchorRef.current.row);
    maybeLoadOlder(el);
  };

  // Follow the live stream — stable identity so StreamingTail's effect doesn't
  // re-fire on unrelated parent renders.
  const followBottom = useCallback(() => {
    if (!atBottomRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  // Switching chats: snap to the latest and reset the follow + header-edit state.
  // Before paint, because useTranscriptMotion (below) measures the result.
  useLayoutEffect(() => {
    atBottomRef.current = true;
    setAtBottom(true);
    rename.cancel();
    setConfirmDelete(false);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.id, rename.cancel]);

  // Unconfirmed sends draw under the transcript (see PendingSendRows). Counted
  // here so a first message into an empty chat shows as a ghost rather than
  // behind the "No messages yet" placeholder, and so it is followed into view.
  const ghostCount = useChatPendingSends(chat.id).length;

  // New content: only auto-follow if the reader is already pinned to the bottom.
  useEffect(() => {
    followBottom();
  }, [messages.length, ghostCount, running, followBottom]);

  /**
   * Keep the LIVE window bounded.
   *
   * Opening a chat pulls a bounded page, but rows streamed in afterwards just
   * append — so a chat left open while an agent works grows all session until
   * the "windowed" transcript holds the entire history again. Trimming the head
   * hands those rows back to the pager.
   *
   * Gated on the reader being pinned to the bottom (the ref, not the state — a
   * burst of appends can land before React re-renders): dropping rows off the
   * top shifts everything below them, which is invisible when the newest rows
   * are what's on screen and a yank backwards when it isn't. Someone scrolled up
   * reading history — or paging older rows IN — is left alone entirely.
   */
  useEffect(() => {
    if (!atBottomRef.current || searchOpen) return;
    useMessages.getState().trimWindow(chat.id);
  }, [chat.id, messages, searchOpen]);

  /* ------------------------------------------------ backward paging (older rows) */

  // The transcript is a WINDOW (newest N rows). Scrolling to the top pages the
  // previous chunk in — so an old chat opens at a bounded size and grows only as
  // far back as the reader actually goes.
  // Where the reader is while an older page is in flight — see pageAnchor.ts.
  const anchorRef = useRef<PageAnchor | null>(null);
  const firstRowIdRef = useRef<string | undefined>(messages[0]?.id);
  /** Pages auto-loaded without the reader moving clear of the top (runaway guard). */
  const autoChainRef = useRef(0);

  /**
   * Page older rows in when the reader gets near the top.
   *
   * Driven by the SCROLL POSITION, deliberately not by an IntersectionObserver.
   * An observer only fires on an intersection CHANGE, and paging can leave the
   * sentinel continuously in view — most sharply when a page makes the
   * transcript SHORTER (an incoming `Task` row folds its already-loaded child
   * rows into one subagent card), which pins the reader at scrollTop 0 with the
   * sentinel permanently visible. No change means no callback, so paging wedged
   * with no way to recover. A threshold check re-evaluates on every scroll
   * event, so the next flick of the wheel always makes progress.
   *
   * State is read from the store rather than from render-time props: several
   * scroll events can fire before React re-renders, and the live `loadingOlder`
   * flag is what keeps those from stacking duplicate requests.
   */
  const maybeLoadOlder = (el: HTMLDivElement) => {
    if (el.scrollTop > OLDER_PAGE_TRIGGER_PX) return;
    if (autoChainRef.current >= MAX_CHAINED_PAGES) return;
    const page = useMessages.getState().pages[chat.id];
    if (!page?.hasMore || page.loadingOlder) return;
    autoChainRef.current += 1;
    // Diagnostic only (no-op unless the viewport readout is recording). The
    // chain counter is the number that matters here: a device trace showed
    // seven pages landing in 1.6s, each one leaving the reader back at the top
    // and so qualifying the next. See lib/interactionTrace.ts.
    tracePage("request", {
      chain: autoChainRef.current,
      top: Math.round(el.scrollTop),
      h: el.scrollHeight,
    });
    // Captured only when a load will really happen, so the restore below can't
    // act on metrics from a scroll that fetched nothing.
    anchorRef.current = measurePageAnchor(el, transcriptRef.current?.firstElementChild ?? null);
    void loadOlderMessages(chat.id);
  };

  /** Explicit "load earlier" — a user action, so it ignores (and clears) the cap. */
  const loadOlderNow = () => {
    const el = scrollRef.current;
    if (!el) return;
    autoChainRef.current = 0;
    const page = useMessages.getState().pages[chat.id];
    if (!page?.hasMore || page.loadingOlder) return;
    anchorRef.current = measurePageAnchor(el, transcriptRef.current?.firstElementChild ?? null);
    void loadOlderMessages(chat.id);
  };

  /**
   * Re-check after every window change — a scroll event alone is not enough to
   * keep paging.
   *
   * Landing a page can leave the reader pinned at scrollTop 0: either the
   * transcript ends up SHORTER than before (an incoming `Task` row folds its
   * already-loaded child rows into one subagent card) or it still doesn't fill
   * the viewport. At scrollTop 0 the browser emits no scroll event no matter how
   * hard you scroll up, so without this the reader is stranded at the top with
   * history remaining and no way to ask for it. Chaining is capped, and the cap
   * resets once they've moved clear of the top (see onScroll).
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !hasMore || loadingOlder) return;
    maybeLoadOlder(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-check per loaded window
  }, [chat.id, hasMore, loadingOlder, messages]);

  // A chat switch re-anchors: the new transcript's first row isn't a "prepend".
  // Before the restore below, which would otherwise act on an anchor taken for a
  // page the PREVIOUS chat was still loading, and open this one mid-history.
  useLayoutEffect(() => {
    firstRowIdRef.current = undefined;
    anchorRef.current = null;
    autoChainRef.current = 0;
  }, [chat.id]);

  // Prepending rows above the viewport shifts everything down by the new
  // content's height; without this the reader gets yanked back to the top on
  // every page (and on iOS, which has no native scroll anchoring before Safari
  // 27, nothing else will correct it).
  useLayoutEffect(() => {
    const firstId = messages[0]?.id;
    const prevFirstId = firstRowIdRef.current;
    firstRowIdRef.current = firstId;
    // Still waiting. A page that came back empty never changes the first row but
    // does restore: it takes the loader grid away from above the reader. Either
    // way the anchor is spent, or a later trim would "restore" to it.
    if (!prevFirstId || (firstId === prevFirstId && loadingOlder)) return;
    const el = scrollRef.current;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!el || !anchor) return;
    const row = anchor.row?.isConnected ? anchor.row : null;
    const next = restoredScrollTop(anchor, {
      rowTop: row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    // What the restore BELIEVED, next to what it was working from. The `set`
    // entry that follows records whether the write survived.
    tracePage("restore", {
      to: Math.round(next),
      from: Math.round(el.scrollTop),
      rowAlive: !!row,
      h: el.scrollHeight,
      c: el.clientHeight,
      rows: messages.length,
    });
    el.scrollTop = next;
  }, [messages, loadingOlder]);

  // Which body the pane shows, and whether a failure needs saying beside the
  // rows. Extracted and unit-tested — see `transcriptView.ts` for the two cases
  // that were wrong when this logic lived inline here.
  const {
    view,
    banner: failedBanner,
    partial,
  } = transcriptView({
    rowCount: messages.length + ghostCount,
    running,
    load,
    loaded,
  });

  /** The first page is still on its way, with or without rows that beat it here. */
  const awaitingMessages = view === "loading" || partial;

  const leavingMessages = useTranscriptMotion({
    chatId: chat.id,
    scrollRef,
    columnRef,
    awaiting: awaitingMessages,
    loadingOlder,
    pin: followBottom,
  });

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-app">
      {/* header */}
      <div className="relative shrink-0">
        <div className="flex h-12 items-center gap-3 px-4 cm-hairline-b">
          <StatusDot tone={meta.tone} pulse={meta.pulse} size={8} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              {/* Which project this chat is in. On a phone the left sidebar is
                  off-canvas, so the header is the ONLY place the project name
                  can appear — without it a chat titled "Active Terminal Count"
                  says nothing about which repo it is about to change. Muted and
                  a size down, so the pair reads as `project | title` with the
                  title still the loud half, and capped at 40% so a long repo
                  name can't eat the title it's meant to qualify. */}
              {compact && projectName && !rename.editing && (
                <>
                  <span className="max-w-[40%] shrink-0 truncate text-sm font-medium text-muted">
                    {projectName}
                  </span>
                  <span className="shrink-0 text-sm text-faint">|</span>
                </>
              )}
              {rename.editing ? (
                <input
                  {...rename.inputProps}
                  aria-label="Rename chat"
                  className="w-[min(60vw,420px)] rounded-sm border border-accent-line bg-inset px-1.5 py-0.5 text-lg font-semibold tracking-tight text-primary outline-none"
                />
              ) : (
                <h1
                  onDoubleClick={rename.start}
                  title="Double-click to rename"
                  className={cn(
                    "min-w-0 truncate font-semibold tracking-tight text-primary",
                    compact ? "text-base" : "text-lg",
                  )}
                >
                  <TitleText title={chat.title} />
                </h1>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-xs text-muted">
              <span className={cn(running && "text-accent-hi")}>{meta.label}</span>
              <QueueOverride chatId={chat.id} />
              {activity?.label && (
                <>
                  <span className="text-faint">·</span>
                  <span className="truncate">{activity.label}</span>
                </>
              )}
            </div>
          </div>

          {/* No Stop here. It used to render alongside the composer's Stop, so
              a running turn showed two identical interrupts 600px apart. The
              composer keeps it: mid-turn that's where the eye already is, and
              it's beside Send where the turn was started. The header says what
              the turn IS doing; the composer is where you act on it. */}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <ChatHeaderBadges
              // A PR's modal links to its reviewer's chat. Without the key it
              // would still be open over that chat.
              key={chat.id}
              compact={compact}
              worktrees={headerWorktrees}
              prs={headerPrs}
              exemptions={exemptions}
              onRevokeExemption={revokeExemption}
              chatId={chat.id}
            />
            {/* Beside the options menu: both are about the chat as a whole,
                not this turn, and the right cluster is where the header keeps
                its handles. */}
            <AttachmentsMenu chatId={chat.id} compact={compact} />
            <Popover
              align="end"
              width={200}
              className="p-1"
              trigger={({ open, toggle }) => (
                <IconButton tip="Chat options" active={open} onClick={toggle}>
                  <MoreHorizontal />
                </IconButton>
              )}
            >
              {(close) => (
                <div className="flex flex-col">
                  <MenuItem
                    icon={<Search />}
                    hint={findChord || undefined}
                    onClick={() => {
                      openSearch();
                      close();
                    }}
                  >
                    Search transcript
                  </MenuItem>
                  <div className="my-1 h-px bg-line" />
                  {/* The writes in this menu are disabled for a viewer; the
                      reads (search, copy id, visibility, sent context, the
                      process roster) stay. */}
                  <ReadOnlyDisabled>
                  <MenuItem
                    icon={<Pencil />}
                    onClick={() => {
                      rename.start();
                      close();
                    }}
                  >
                    Rename
                  </MenuItem>
                  <MenuItem
                    icon={<RefreshCw />}
                    onClick={() => {
                      actions.regenerateTitle(chat.id);
                      close();
                    }}
                  >
                    Regenerate title
                  </MenuItem>
                  </ReadOnlyDisabled>
                  <div className="my-1 h-px bg-line" />
                  {/* The id used to ride in the header as a chip, which cost a
                      permanent slice of the title bar to show a string nobody
                      reads — only copies. Here it costs nothing until wanted.

                      Only the CHAT id. The harness session id sat beside it and
                      was the one people grabbed by mistake: nothing in Dispatch
                      takes it — `chat_read`/`chat_find` and the chat routes are
                      all keyed by `chat.id` — and it changes under you on a
                      resume or a harness move, so a copied one goes stale. */}
                  <MenuItem
                    icon={<Copy />}
                    onClick={() => {
                      copyId(chat.id, "Chat ID");
                      close();
                    }}
                  >
                    Copy chat ID
                  </MenuItem>
                  <div className="my-1 h-px bg-line" />
                  {/* Show what Dispatch sent on your behalf — per session the
                      whole system-prompt append, MCP servers and skills (on the
                      "Session started" row), per turn surfaced memories,
                      attachment notes, repo snapshots. Rendering only: the
                      model got the same context either way. Toggling here
                      overrides the project/app default for THIS chat. */}
                  <MenuItem
                    icon={injected.show ? <Eye className="text-accent-2" /> : <EyeOff />}
                    title={`Context visibility is set by ${
                      injected.source === "chat"
                        ? "this chat"
                        : injectedContextSourceLabel(injected.source)
                    }`}
                    onClick={() => {
                      toggleInjected();
                      close();
                    }}
                  >
                    {injected.show ? "Hide sent context" : "Show sent context"}
                  </MenuItem>
                  {/* Straight to the CURRENT session's context. The card hangs
                      off the session-start row, and in a long chat that row
                      is hundreds of rows up — out of the loaded window. Not
                      gated on the toggle: asking to see it is the opt-in. */}
                  <MenuItem
                    icon={<ScrollText />}
                    onClick={() => {
                      setSentContextOpen(true);
                      close();
                    }}
                  >
                    View sent context…
                  </MenuItem>
                  {injected.source === "chat" && (
                    <MenuItem
                      icon={<RotateCcw />}
                      title={`Inherit — ${injected.inherited ? "shown" : "hidden"} ${injectedContextSourceLabel(injected.inheritedSource)}`}
                      onClick={() => {
                        inheritInjected();
                        close();
                      }}
                    >
                      Inherit context visibility ({injected.inherited ? "shown" : "hidden"})
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<SlidersHorizontal />}
                    title={`${shellFilter.enabled.length} of ${SHELL_FILTER_OPTIONS.length} categories shown, set by ${shellFilterSourceLabel(shellFilter.source)}`}
                    onClick={() => {
                      setFilterOpen(true);
                      close();
                    }}
                  >
                    Transcript visibility ({shellFilter.enabled.length}/{SHELL_FILTER_OPTIONS.length})
                  </MenuItem>
                  <div className="my-1 h-px bg-line" />
                  <ReadOnlyDisabled><PauseChatMenuItem chatId={chat.id} onDone={close} /></ReadOnlyDisabled>
                  {/* A long chat can be holding several dev servers by now, on
                      ports nothing else in the UI mentions. The roster is the
                      safe door — it shows what would die before anything does —
                      so the kill below is deliberately the second item, and it
                      says how many so it is never a blind click. */}
                  <MenuItem
                    icon={<Activity />}
                    title={
                      chatProcessPids.length
                        ? `${chatProcessPids.length} running process${chatProcessPids.length === 1 ? "" : "es"}`
                        : "No running processes"
                    }
                    onClick={() => {
                      openOverlay("processes");
                      close();
                    }}
                  >
                    {chatProcessPids.length
                      ? `Running processes (${chatProcessPids.length})…`
                      : "No running processes"}
                  </MenuItem>
                  <ReadOnlyDisabled>
                  <MenuItem
                    icon={<Skull />}
                    className={cn(
                      chatProcessPids.length &&
                        "!text-danger hover:!text-danger hover:bg-danger/10 [&_span]:text-danger",
                    )}
                    disabled={chatProcessPids.length === 0}
                    onClick={() => {
                      void killChatProcesses();
                      close();
                    }}
                  >
                    {chatProcessPids.length
                      ? `Kill this chat's processes (${chatProcessPids.length})`
                      : "No processes to kill"}
                  </MenuItem>
                  <div className="my-1 h-px bg-line" />
                  <MenuItem
                    icon={<Trash2 />}
                    className="!text-danger hover:!text-danger hover:bg-danger/10 [&_span]:text-danger"
                    onClick={() => {
                      setConfirmDelete(true);
                      close();
                    }}
                  >
                    Delete chat
                  </MenuItem>
                  </ReadOnlyDisabled>
                </div>
              )}
            </Popover>
          </div>
        </div>
        {running && <div className="absolute inset-x-0 bottom-0 h-px cm-working-strip" />}
      </div>

      <TranscriptSearch
        open={searchOpen}
        rootRef={transcriptRef}
        scrollRef={scrollRef}
        revision={messages}
        loadingHistory={loadingSearchHistory}
        onClose={() => setSearchOpen(false)}
      />

      {/* live task list (agent TodoWrite/TaskCreate/TaskUpdate) */}
      <TodosStrip key={chat.id} messages={messages} />

      {/* transcript */}
      <div className="relative min-h-0 flex-1">
        <ScrollArea ref={scrollRef} onScroll={onScroll} data-transcript className="h-full">
          <div
            ref={columnRef}
            className={cn(
              "mx-auto max-w-[860px] py-2",
              // The skeleton takes the spare height, so it needs a column with some.
              awaitingMessages && "flex min-h-full flex-col",
            )}
          >
            {/* One place for both states: a row arriving turns "loading" into
                "partial", and a second loader mounting there blinked. */}
            {awaitingMessages && (
              <TranscriptSkeleton size="fill" active>
                <Spinner size={11} />
                {partial ? "Loading the rest of the messages…" : "Loading messages…"}
              </TranscriptSkeleton>
            )}
            {view === "loading" ? null : view === "failed" ? (
              <FailedTranscript onRetry={() => void reloadChatMessages(chat.id)} />
            ) : view === "empty" ? (
              <EmptyTranscript />
            ) : (
              <>
                {failedBanner && (
                  <FailedTranscriptBanner onRetry={() => void reloadChatMessages(chat.id)} />
                )}
                {/* Older-rows sentinel: pages the previous chunk in on approach. */}
                {/* Paging is automatic, but this stays clickable on purpose: at
                    scrollTop 0 the browser emits no scroll event however hard you
                    scroll up, so an explicit control is the one affordance that
                    can never leave the reader stranded at the top. */}
                {hasMore && !partial && (
                  <TranscriptSkeleton size="older" active={loadingOlder}>
                    <button
                      onClick={loadOlderNow}
                      disabled={loadingOlder}
                      className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs text-faint transition-colors hover:border-line-strong hover:text-secondary disabled:cursor-default disabled:hover:border-line disabled:hover:text-faint"
                    >
                      {loadingOlder ? (
                        <>
                          <Spinner size={10} />
                          Loading earlier messages…
                        </>
                      ) : (
                        "Load earlier messages"
                      )}
                    </button>
                  </TranscriptSkeleton>
                )}
                <div
                  ref={transcriptRef}
                  {...{ [ITEMS_ATTR]: "" }}
                  className="flex flex-col divide-y divide-line-soft/70"
                  onCopy={(e) => clampSelectionToMessage(e.currentTarget)}
                >
                  <MessageList chatId={chat.id} messages={messages} />
                  <PendingSendRows chatId={chat.id} />
                  <StreamingTail
                    chatId={chat.id}
                    running={running}
                    workingLabel={workingLabel}
                    onGrow={followBottom}
                  />
                </div>
              </>
            )}
          </div>
        </ScrollArea>
        {leavingMessages}

        {!atBottom && (
          <button
            onClick={() => scrollToBottom("smooth")}
            className={cn(
              "absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5",
              "rounded-full border border-line-strong bg-overlay px-2.5 py-1 text-xs font-medium text-secondary",
              "shadow-[var(--shadow-pop)] transition-colors hover:text-primary cm-anim-rise [&_svg]:size-3.5",
            )}
          >
            <ChevronDown />
            Jump to latest
          </button>
        )}
      </div>

      {/* composer — a viewer gets the reason instead of a box whose every send
          the server would refuse (viewer-policy.ts). Same bar, same column, so
          the transcript above keeps its footprint. */}
      {readOnly ? (
        <div className="border-t border-line bg-surface/80 px-4 py-3">
          <ReadOnlyHint className="mx-auto w-full max-w-[860px] justify-center py-1.5" />
        </div>
      ) : (
        <Composer chat={chat} agents={agents} modes={modes} />
      )}

      <DeleteChatDialog
        chatId={chat.id}
        title={chat.title}
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
      />

      {sentContextOpen && (
        <LatestSentContextModal chatId={chat.id} onClose={() => setSentContextOpen(false)} />
      )}

      <ShellFilterModal
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        chatId={chat.id}
        resolved={shellFilter}
      />
    </div>
  );
}
