/**
 * What survives a shell: its row and what it printed. Output is written behind,
 * because a write per line would make the shell the slowest thing in the app, and
 * a store that fails never fails a command.
 */
import type { TerminalRecord } from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { logger } from "../../log.js";
import type { Store } from "../../store/index.js";
import { outputLost, rowNotSaved } from "../terminal-write-fault.js";
import type { Terminal } from "./state.js";

const flushLog = logger("terminals");

/** How long a terminal's transcript is kept before the sweep drops it. */
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** What keeping the transcripts needs of the service. */
export interface TranscriptDeps {
  terminals: ReadonlyMap<string, Terminal>;
  archived: Map<string, TerminalRecord>;
  /** A kill ends in a write, so a flush waits for these too. */
  pendingKills: ReadonlySet<Promise<unknown>>;
  /** Without one nothing is kept, and every method here does nothing. */
  store?: Store;
  bus: EventBus;
  now(): number;
  retentionMs: number;
  flushIntervalMs: number;
}

export class Transcripts {
  private flushTimer?: ReturnType<typeof setInterval>;
  /**
   * Writes started but not awaited — the row a shell writes when it opens, and
   * the archive a `kill` fires and forgets.
   *
   * Tracked so {@link flush} is a real BARRIER rather than "everything I knew
   * about a tick ago". Without it, "the transcript survived the kill" was true
   * only if you looked late enough, and teardown had no way to wait for the
   * tail of a dying shell to reach disk before the process went away.
   */
  private readonly pendingWrites = new Set<Promise<unknown>>();

  constructor(private readonly deps: TranscriptDeps) {}

  /** Start the write-behind timer on first output. `unref` — never holds the process open. */
  ensureFlushTimer(): void {
    if (this.flushTimer || !this.deps.store) return;
    this.flushTimer = setInterval(() => {
      void this.flush().catch(flushLog.swallow("terminal output flush failed", undefined, { every: 60_000 }));
    }, this.deps.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  /** Remember a fire-and-forget write so {@link flush} can wait for it. */
  track(p: Promise<unknown>): void {
    const done = p.catch(() => {});
    this.pendingWrites.add(done);
    void done.finally(() => this.pendingWrites.delete(done));
  }

  /**
   * Drain every terminal's queued output to its transcript and refresh its row,
   * then wait for the writes nobody awaited.
   *
   * Public so teardown and the tests can force a settled state — and it has to
   * be a real barrier for either to mean anything: teardown flushes so the tail
   * of a dying dev server reaches disk before the process exits.
   */
  async flush(): Promise<void> {
    if (!this.deps.store) return;
    for (const term of this.deps.terminals.values()) {
      if (term.unflushed.length === 0) continue;
      const batch = term.unflushed;
      term.unflushed = [];
      // A transcript we couldn't write is not worth failing a command over.
      await this.deps.store.appendTerminalLines(term.logId, batch).catch(outputLost(term, batch.length));
      await this.persist(term);
    }
    // Kills too, not just writes: a kill ends in an `archiveOnClose`, so a
    // `flush()` that ignored them would return before the row it is responsible
    // for had been written. Looped, not a single await, because tracked work
    // can start more of it (a kill queues an archive; a purge kills then
    // deletes) and settling the set captured on entry would miss that.
    while (this.pendingWrites.size > 0 || this.deps.pendingKills.size > 0) {
      await Promise.allSettled([...this.pendingWrites, ...this.deps.pendingKills]);
    }
  }

  /** Write this terminal's row. Best-effort; the shell is unaffected either way. */
  async persist(term: Terminal): Promise<void> {
    if (!this.deps.store) return;
    await this.deps.store
      .saveTerminalRecord({
        id: term.id,
        logId: term.logId,
        chatId: term.chatId,
        projectId: term.projectId,
        name: term.name,
        cwd: term.cwd,
        origin: term.origin,
        lastCommand: term.lastCommand,
        lastExitCode: term.lastExitCode,
        createdAt: term.createdAt,
        updatedAt: term.updatedAt,
        lastActivityAt: term.lastActivityAt,
        lines: term.lines,
        bytes: term.bytes,
      })
      .catch(rowNotSaved(term));
  }

  /**
   * Adopt the persisted roster at boot.
   *
   * Every row loads as ARCHIVED: this process owns no shells yet, and a pid from
   * a previous run is somebody else's process now. The transcripts are readable
   * immediately, which is the point — a build that failed before a restart is
   * still there to read. Same swallow-everything posture as
   * `RunnerService.reconcile`: a corrupt roster must never block boot.
   */
  async reconcile(): Promise<void> {
    if (!this.deps.store) return;
    try {
      for (const rec of await this.deps.store.listTerminalRecords()) {
        if (this.deps.terminals.has(rec.id)) continue;
        this.deps.archived.set(rec.id, rec);
      }
    } catch (err) {
      flushLog.warn("terminal roster unreadable, starting with none", { err });
    }
  }

  /**
   * Drop transcript lines past the retention window, and forget rows whose whole
   * transcript has aged out. A LIVE shell keeps its row however old it is —
   * retention is about output nobody will read again, not about closing shells
   * out from under their owner.
   */
  async sweep(nowMs = this.deps.now()): Promise<{ pruned: number; dropped: number }> {
    if (!this.deps.store) return { pruned: 0, dropped: 0 };
    const cutoff = nowMs - this.deps.retentionMs;
    let pruned = 0;
    let dropped = 0;
    let records: TerminalRecord[];
    try {
      records = await this.deps.store.listTerminalRecords();
    } catch (err) {
      flushLog.warn("terminal roster unreadable, nothing pruned", { err });
      return { pruned: 0, dropped: 0 };
    }
    for (const rec of records) {
      const live = this.deps.terminals.get(rec.id);
      if (!live && rec.lastActivityAt < cutoff) {
        await this.deps.store.deleteTerminalRecord(rec.id).catch(flushLog.fallback(null, "expired terminal not deleted", { chatId: rec.chatId, terminalId: rec.id }));
        this.deps.archived.delete(rec.id);
        this.deps.bus.publish({
          type: "terminal-closed",
          terminalId: rec.id,
          chatId: rec.chatId,
        });
        dropped += 1;
        continue;
      }
      const { lines, bytes } = await this.deps.store
        .pruneTerminalLog(rec.logId, cutoff)
        .catch(flushLog.fallback({ lines: rec.lines, bytes: rec.bytes }, "terminal transcript not pruned", { chatId: rec.chatId, terminalId: rec.id }));
      if (lines === rec.lines) continue;
      pruned += rec.lines - lines;
      if (live) {
        live.lines = lines;
        live.bytes = bytes;
        await this.persist(live);
      } else {
        const next = { ...rec, lines, bytes };
        this.deps.archived.set(rec.id, next);
        await this.deps.store.saveTerminalRecord(next).catch(flushLog.fallback(null, "terminal record not saved", { chatId: rec.chatId, terminalId: rec.id }));
      }
    }
    return { pruned, dropped };
  }

  /** Flush a closed shell's tail and keep its row as an archived one. */
  async archiveOnClose(term: Terminal): Promise<void> {
    if (!this.deps.store || term.purged) return;
    const batch = term.unflushed;
    term.unflushed = [];
    if (batch.length) await this.deps.store.appendTerminalLines(term.logId, batch).catch(outputLost(term, batch.length));
    const rec: TerminalRecord = {
      id: term.id,
      logId: term.logId,
      chatId: term.chatId,
      projectId: term.projectId,
      name: term.name,
      cwd: term.cwd,
      origin: term.origin,
      lastCommand: term.lastCommand,
      lastExitCode: term.lastExitCode,
      createdAt: term.createdAt,
      updatedAt: this.deps.now(),
      lastActivityAt: term.lastActivityAt,
      lines: term.lines,
      bytes: term.bytes,
    };
    this.deps.archived.set(rec.id, rec);
    await this.deps.store.saveTerminalRecord(rec).catch(rowNotSaved(term));
  }

  /** No more writing behind: whoever calls this flushes once more itself. */
  stopTimer(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
  }
}
