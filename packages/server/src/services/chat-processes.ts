/**
 * ChatProcessService — how many OS processes each chat is holding, and the ONE
 * way to hand them back.
 *
 * WHY THE SIDEBAR NEEDS THIS. A chat's cost is not the `claude` process; it is
 * that process's whole TREE. Every MCP server a session runs is a child of it,
 * and on a real install that measured ~9 processes and ~1.3 GB per chat. The
 * number goes on the row so whoever sees it can decide; the button beside it
 * reaps.
 *
 * WHERE THE NUMBERS COME FROM. The {@link ProcessTracker}, which sweeps in the
 * background and owns the chat → pid attribution for everything in Dispatch —
 * this, the Resources page, and the kill below all read the same ownership, so
 * they cannot disagree about what a chat holds.
 *
 * TWO HALVES, by what started the process:
 *   • its session: the harness runtime, every MCP server and every command it ran
 *   • everything else: its terminals and its sub-apps, which are spawned off the
 *     SERVER, not off the session
 */
import type { StopProcessesResult } from "@dispatch/shared";
import type { KillResult, KillTreeFor, ProcRow } from "./processes.js";
import { pidAlive } from "@dispatch/cli/core";
import { isUpdater } from "./process-ownership.js";
import { descendantsOf, sameProcess, type ProcessSnapshot, type ProcessTracker } from "./process-tracker.js";
import { readingOf } from "./resources.js";
import type { StoppedProcess } from "./terminal.js";

/** What one chat is holding, split as `ChatOwnership` splits it. */
export interface ChatProcessTally {
  session: number;
  shells: number;
}

/**
 * How far a release reaches.
 *
 * `everything` is for a person who asked for the chat's processes to go: its
 * session, terminals, sub-apps, and detached leftovers nothing leads to any more.
 *
 * `attached` is for cleanup nobody is watching: the session, the terminals, and
 * what is still under them. A detached process may have been detached on purpose
 * to outlive the chat, and only a person can say it was not.
 */
export type ReleaseScope = "everything" | "attached";

/** Per-chat process totals, and when they were taken. */
export interface ChatProcessCounts {
  byChat: Record<string, ChatProcessTally>;
  at: number;
}

/** What a release did. */
export interface ReleaseResult {
  /** Processes the chats held that are gone now. */
  freed: number;
  /** Processes that outlived the session stop and the shell kills and were killed directly. */
  orphans: number;
  /** Processes left running on purpose: a program with a window, or Dispatch's updater. */
  spared: number;
}

export interface ChatProcessDeps {
  tracker: ProcessTracker;
  /** Kill every shell a chat owns, resolving once the tree-kills have FINISHED. */
  killShells: (chatId: string, killTreeFor?: KillTreeFor) => void | Promise<void>;
  /** Stop every sub-app a chat started. */
  stopSubApps?: (chatId: string, killTreeFor?: KillTreeFor) => Promise<void>;
  /** Tree-kill by pid. Usually `ProcessService.killPids`. */
  killPids: (pids: number[]) => Promise<KillResult[]>;
  /** Kill exactly these, and nothing under them. */
  killEach?: (pids: number[]) => Promise<void>;
  /** Told before one is killed on purpose, and again with what is gone. See `TerminalService.stopping`. */
  stopping?: (processes: StoppedProcess[]) => (gone: ReadonlySet<number>) => void;
  /** Is this pid still running? Defaults to a signal-0 probe. */
  alive?: (pid: number) => boolean;
}

export class ChatProcessService {
  private readonly tracker: ProcessTracker;
  private readonly killShells: ChatProcessDeps["killShells"];
  private readonly stopSubApps: NonNullable<ChatProcessDeps["stopSubApps"]>;
  private readonly killPids: ChatProcessDeps["killPids"];
  private readonly killEach: NonNullable<ChatProcessDeps["killEach"]>;
  private readonly stopping: ChatProcessDeps["stopping"];
  private readonly alive: (pid: number) => boolean;

  constructor(deps: ChatProcessDeps) {
    this.tracker = deps.tracker;
    this.killShells = deps.killShells;
    this.stopSubApps = deps.stopSubApps ?? (async () => {});
    this.killPids = deps.killPids;
    this.stopping = deps.stopping;
    this.alive = deps.alive ?? pidAlive;
    this.killEach = deps.killEach ?? ((pids) => killEachPid(pids, this.alive));
  }

  /** Every chat's process total, from the latest background sweep. */
  async counts(): Promise<ChatProcessCounts> {
    const snap = await this.tracker.read();
    const byChat: Record<string, ChatProcessTally> = {};
    for (const [chatId, own] of snap.owners) {
      byChat[chatId] = { session: own.session.size, shells: own.shells.size };
    }
    return { byChat, at: snap.at };
  }

  /**
   * Stop these chats' sessions, kill their shells, and kill whatever survived
   * both — the one path the kill button, Pause's "kill processes", the
   * integration `release`, and chat deletion all go through. See
   * {@link ReleaseScope} for which of them reach how far.
   *
   * What follows describes `attached`; `everything` is {@link releaseEverything}.
   *
   * NO SCAN ON THE HAPPY PATH. It used to be: one fresh process-table read per
   * chat to find what to kill, another inside `killPids` to prune descendants,
   * and a third when the client repainted — each a `powershell.exe` CIM query,
   * 21 s end to end on a loaded box, and a second click during that wait looked
   * like the button had died. Now:
   *
   *   1. What each chat holds comes from the tracker's latest snapshot.
   *   2. The session stops and the shells are tree-killed through the HANDLES
   *      Dispatch already holds — no pid lookup involved. The shell kill is
   *      AWAITED: it used to be fire-and-forget, so the residual scan raced it
   *      and issued a second `taskkill` against trees already dying.
   *   3. Anything from step 1 still alive is an orphan (a Codex-launched
   *      browser MCP, a child that escaped its tree). Only THEN is a fresh
   *      sweep taken, and an orphan is killed only if the fresh row is the same
   *      process — same name, same start time — so a pid Windows recycled since
   *      the snapshot is never signalled.
   *   4. The dead pids are dropped from the snapshot at once, so the row
   *      repaints with the real number on the client's very next read.
   *
   * `stopSession` is the caller's because the callers differ: Pause must keep
   * what is queued behind it (`broker.stopKeepingQueued`), everything else
   * uses `broker.stop`.
   */
  async release(
    chatIds: readonly string[],
    stopSession: (chatId: string) => Promise<void>,
    scope: ReleaseScope = "attached",
  ): Promise<ReleaseResult> {
    if (scope === "everything") return this.releaseEverything(chatIds, stopSession);
    // Never scans when a sweep already exists; the very first one after boot
    // is the only time this waits.
    if (!this.tracker.latest()) await this.tracker.read().catch(() => undefined);
    // Which read the pids were captured from — the fresh sweep below has to
    // be a LATER read to count as evidence at all.
    const capturedSeq = this.tracker.latest()?.seq ?? 0;
    const captured = new Map<number, ProcRow>();
    for (const id of chatIds) {
      for (const row of this.tracker.owned(id)) {
        const heldBy = this.tracker.latest()?.attributions.get(row.pid)?.heldBy;
        if (heldBy === "session" || heldBy === "terminal") captured.set(row.pid, row);
      }
    }

    // Settled, not all: one chat failing to stop must not abandon the rest.
    await Promise.allSettled(
      chatIds.map(async (id) => {
        await stopSession(id).catch(() => {});
        await Promise.resolve(this.killShells(id)).catch(() => {});
      }),
    );

    let orphans = 0;
    const survivors = [...captured.values()].filter((r) => this.alive(r.pid));
    if (survivors.length > 0) {
      const fresh = await this.tracker.sweep();
      // A sweep whose read FAILED (CIM timeout, a dead worker — the loaded box
      // this exists for) hands back the previous snapshot, and comparing a
      // captured row against the very snapshot it came from is no identity
      // check at all: a recycled pid would sail through and get killed. No new
      // table, no orphan kill — the next click, or the next sweep, gets them.
      const reread = fresh.seq > capturedSeq;
      const targets = reread
        ? survivors.filter((r) => sameProcess(r, fresh.byPid.get(r.pid))).map((r) => r.pid)
        : [];
      if (targets.length > 0) {
        orphans = targets.length;
        await this.killPids(targets).catch(() => []);
        // A signal is delivered before the process is gone. Counted too early it
        // is not forgotten, and the row goes on showing what was just killed.
        await waitGone(targets, this.alive);
      }
    }

    const gone = [...captured.keys()].filter((pid) => !this.alive(pid));
    this.tracker.forget(gone);
    return { freed: gone.length, orphans, spared: 0 };
  }

  /**
   * Stop everything these chats started, except what a person can see: a
   * program with a visible window and whatever is under it, and Dispatch's own
   * updater, which half-killed leaves no working install.
   *
   * READS FIRST, unlike the path above, because both exceptions depend on what
   * is true now: a window opened since the last sweep would be killed with the
   * shell it was started from. A native read is ~50 ms.
   *
   * ONE PID AT A TIME wherever something is spared, because `taskkill /T` on a
   * shell takes the editor it opened along with it. Trees with nothing to spare
   * still go the usual way, through the handle.
   */
  private async releaseEverything(
    chatIds: readonly string[],
    stopSession: (chatId: string) => Promise<void>,
  ): Promise<ReleaseResult> {
    const seqBefore = this.tracker.latest()?.seq ?? 0;
    const snap = await this.tracker.sweep();
    const reread = snap.seq > seqBefore;
    const spared = sparedIn(snap, chatIds);
    const captured = new Map<number, ProcRow>();
    for (const row of ownedIn(snap, chatIds)) if (!spared.has(row.pid)) captured.set(row.pid, row);

    const killTreeFor: KillTreeFor = (root) => {
      // Without a fresh table only the root is known to still be itself: it is
      // held by handle. Nor can the old table say nothing under it has opened a
      // window since, so never the whole tree. The rest waits for the read below.
      if (!reread) return () => this.killEach([root]);
      const tree = [...descendantsOf([root], snap.children)];
      if (!tree.some((pid) => spared.has(pid))) return undefined;
      return () => this.killEach(killable(tree, snap, spared));
    };
    // Settled, not all: one chat failing to stop must not abandon the rest.
    await Promise.allSettled(
      chatIds.map(async (id) => {
        await stopSession(id).catch(() => {});
        await Promise.allSettled([
          Promise.resolve(this.killShells(id, killTreeFor)),
          this.stopSubApps(id, killTreeFor),
        ]);
      }),
    );

    let orphans = 0;
    const condemned = new Set(captured.keys());
    if ([...captured.keys()].some((pid) => this.alive(pid))) {
      const fresh = await this.tracker.sweep();
      // A failed read hands back the old snapshot, which proves nothing about
      // who holds these pids now. See the same check above.
      if (fresh.seq > snap.seq) {
        const keep = sparedIn(fresh, chatIds, captured);
        const targets = ownedIn(fresh, chatIds).filter((row) => {
          const was = captured.get(row.pid);
          if (was && sameProcess(was, row)) return true;
          // Started while this ran. Under a live handle it is a session or a
          // terminal the chat has opened since, and not what was asked about.
          return fresh.attributions.get(row.pid)?.heldBy === undefined;
        });
        const pids = killable(targets.map((r) => r.pid), fresh, keep);
        orphans = pids.length;
        // Some started while this ran, and the read that found them is the one on show.
        for (const pid of pids) condemned.add(pid);
        if (pids.length > 0) await this.killEach(pids);
      }
    }

    const gone = [...condemned].filter((pid) => !this.alive(pid));
    this.tracker.forget(gone);
    return { freed: gone.length, orphans, spared: [...spared].filter((pid) => this.alive(pid)).length };
  }

  /**
   * Stop single processes, each named by its `TrackedProcess.id`, and nothing
   * under them. `onlyOf` is for a chat's own agent: only what that chat holds, and
   * not the runtime the agent is asking from.
   *
   * READS FIRST, for the reason above and for identity: an id carries the start
   * time, so a pid that is another process by now matches nothing. Without a new
   * table there is no telling, and then nothing is killed.
   */
  async stopProcesses(ids: readonly string[], onlyOf?: string): Promise<StopProcessesResult> {
    const wanted = [...new Set(ids)];
    const seqBefore = this.tracker.latest()?.seq ?? 0;
    const snap = await this.tracker.sweep();
    if (snap.seq <= seqBefore) {
      return { stopped: [], failed: wanted.map((id) => ({ id, error: "The process list could not be read, so nothing was stopped." })) };
    }
    const { owned, unowned } = readingOf(snap, this.tracker.serverPid);
    const byId = new Map([...owned, ...unowned].map((p) => [p.id, p.pid]));
    // Whoever owns them, and with everything under them: an update started from
    // Settings has no chat, and stopping the build it runs fails it all the same.
    // Not `sparedIn`, which also keeps what MIGHT have a window where nobody can
    // tell. That is for a kill nobody picks through; here a person picked this one.
    const rows = [...owned, ...unowned].filter((p) => p.pid !== this.tracker.serverPid);
    const under = (is: (row: ProcRow) => boolean | undefined): Set<number> =>
      descendantsOf(rows.map((p) => p.pid).filter((pid) => is(snap.byPid.get(pid)!)), snap.children);
    const updating = under(isUpdater);
    const windowed = under((row) => row.windowed);
    const refusal = (id: string): string | undefined => {
      const pid = byId.get(id);
      if (pid === undefined) return "It is not running any more.";
      const { chatId, role } = snap.attributions.get(pid)!;
      if (onlyOf !== undefined && chatId !== onlyOf) return "It does not belong to this chat.";
      if (onlyOf !== undefined && role === "runtime") return "It is the agent itself.";
      // With no start time the id is a bare pid, which names whoever has it now.
      if (snap.byPid.get(pid)!.startedAt === undefined) return "This system does not say when it started, so it cannot be told from another process.";
      if (chatId === undefined && isDispatchs(snap, pid)) return "It is part of Dispatch itself.";
      if (updating.has(pid)) return "It is updating Dispatch.";
      if (windowed.has(pid)) return "It has a window open, or was started by something that does.";
      return killable([pid], snap, windowed).length === 0 ? "It is a console that other programs are running in." : undefined;
    };
    const failed: StopProcessesResult["failed"] = [];
    const targets = new Map<number, string>();
    for (const id of wanted) {
      const error = refusal(id);
      if (error) failed.push({ id, error });
      else targets.set(byId.get(id)!, id);
    }
    if (targets.size > 0) await this.onPurpose([...targets.keys()], () => this.killEach([...targets.keys()]), snap).catch(() => undefined);
    const dead = [...targets.keys()].filter((pid) => !this.alive(pid));
    this.tracker.forget(dead);
    for (const [pid, id] of targets) if (!dead.includes(pid)) failed.push({ id, error: "It did not stop." });
    return { stopped: dead.map((pid) => targets.get(pid)!), failed };
  }

  /**
   * Run a kill somebody asked for by pid. A terminal command that ends because of
   * it does not wake its chat: whoever did this knows.
   */
  async onPurpose<T>(pids: readonly number[], kill: () => Promise<T>, snap = this.tracker.latest()): Promise<T> {
    const done = this.stopping?.(pids.flatMap((pid) => {
      const { chatId, role, label, heldBy } = snap?.attributions.get(pid) ?? {};
      if (chatId === undefined || label === undefined || (heldBy !== "terminal" && role !== "terminal")) return [];
      const { ppid, startedAt } = snap!.byPid.get(pid)!;
      return [{ chatId, terminal: label, pid, ppid, startedAt }];
    }));
    try {
      const result = await kill();
      // On POSIX a kill is over once the signal is sent, before the process is gone.
      if (done) await waitGone(pids, this.alive);
      return result;
    } finally {
      done?.(new Set(pids.filter((pid) => !this.alive(pid))));
    }
  }
}

/** Dispatch and its helpers, and the runtime every Codex chat shares: stopping one breaks more than it frees. */
function isDispatchs(snap: ProcessSnapshot, pid: number): boolean {
  const { role } = snap.attributions.get(pid)!;
  return role === "dispatch" || role === "runtime";
}

/** Every row these chats own in one snapshot. */
function ownedIn(snap: ProcessSnapshot, chatIds: readonly string[]): ProcRow[] {
  const ids = new Set(chatIds);
  return snap.rows.filter((row) => {
    const chatId = snap.attributions.get(row.pid)?.chatId;
    return chatId !== undefined && ids.has(chatId);
  });
}

/**
 * What a kill of these chats has to leave running. `condemned` is what an earlier
 * look already decided to stop: its parents are gone by now, because this stopped
 * them, and that must not turn it into a leftover.
 */
function sparedIn(
  snap: ProcessSnapshot,
  chatIds: readonly string[],
  condemned: ReadonlyMap<number, ProcRow> = new Map(),
): Set<number> {
  const keep = ownedIn(snap, chatIds).filter((row) => {
    if (row.windowed || isUpdater(row)) return true;
    // Where windows cannot be seen (macOS, a Linux desktop) a leftover might be
    // somebody's editor. Nothing killed those before, so nothing does now.
    if (row.windowed !== undefined || condemned.has(row.pid)) return false;
    return snap.attributions.get(row.pid)?.heldBy === undefined;
  });
  return descendantsOf(keep.map((r) => r.pid), snap.children);
}

/** Windows' console host. It exits by itself with its last program, and killing it kills them all. */
const CONSOLE_HOST = /^(?:conhost|openconsole)\.exe$/i;

function killable(pids: number[], snap: ProcessSnapshot, spared: ReadonlySet<number>): number[] {
  return pids.filter((pid) => !spared.has(pid) && !CONSOLE_HOST.test(snap.byPid.get(pid)?.name ?? ""));
}

const KILL_WAIT_MS = 2_000;

/** Kill exactly these and wait for them to go. On POSIX politely first, as `tree-kill` does. */
async function killEachPid(pids: number[], alive: (pid: number) => boolean): Promise<void> {
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGKILL"] : ["SIGTERM", "SIGKILL"];
  for (const signal of signals) {
    const left = pids.filter(alive);
    if (left.length === 0) return;
    for (const pid of left) {
      try {
        process.kill(pid, signal);
      } catch {
        // Gone already, or not ours to signal. The caller counts what is left.
      }
    }
    await waitGone(left, alive);
  }
}

async function waitGone(pids: readonly number[], alive: (pid: number) => boolean): Promise<void> {
  for (const until = Date.now() + KILL_WAIT_MS; Date.now() < until && pids.some(alive); ) {
    await new Promise((r) => setTimeout(r, 25));
  }
}
