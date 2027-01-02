/**
 * AUTO-RESUME AFTER A DELIBERATE RESTART.
 *
 * Updating Dispatch stops every agent mid-sentence. Until now that was simply
 * the end of them: `UpdatingScreen` says so in static copy ("Agents that were
 * mid-run are stopped with the server; their transcripts are intact"), and a
 * chat that had been working for twenty minutes came back as a dead row with no
 * way to pick it up but to read the transcript and re-type the ask. Every piece
 * needed to do better already existed — `chat.sessionId` is durable, both
 * adapters implement resume, `ResumeScheduler` is a working template for
 * "continue this chat later" — and nothing at boot pulled the trigger.
 *
 * ── How it knows the restart was deliberate ─────────────────────────────────
 * It doesn't detect anything. {@link capture} runs from `services.dispose()`,
 * which ONLY executes on a graceful teardown, so writing a record at all is the
 * proof. A crash, an OOM or a `taskkill /F` runs no shutdown handler and leaves
 * no record, and {@link restore} then finds nothing to do — those chats keep
 * today's behaviour and come back red. No uptime heuristic and no crash counter.
 *
 * The exception is a chat that was only WAITING, behind a pause or the cap. The
 * broker writes its messages down as they arrive (`broker/held-messages.ts`),
 * because a Windows reboot runs no shutdown either, and resending to a chat whose
 * turn never started repeats nothing.
 *
 * That alone does NOT rule out a replay loop, and it is worth being exact about
 * why. It rules out a crash MINTING a ticket. It does not rule out a crash while
 * we are SPENDING tickets a graceful shutdown already wrote — an OOM partway
 * through the boot pass would otherwise leave the rest unsettled, to be resumed
 * again on the next boot, and the next, for a whole day. What closes that is
 * {@link RestartResumeService.settle} stamping the record BEFORE the send: a
 * ticket is spent when it is issued to a chat, not when the chat replies.
 *
 * "Was it an UPDATE specifically?" is answered separately and after the fact, by
 * comparing the build sha recorded at shutdown against the one now running. That
 * costs the stopping path no knowledge of why it was asked to stop — which is
 * what lets it cover `pnpm app:upgrade` (which tells the server nothing at all)
 * as well as the in-app installer.
 *
 * ── Why it is not part of ResumeScheduler ───────────────────────────────────
 * That service is a TIMER against a known future instant, persisted in the
 * single-slot `chat.resume`. This one has no instant to wait for (the moment is
 * "now, once we're listening") and must not fight it for that slot: a chat can
 * be waiting out a usage limit AND be interrupted by an update, and collapsing
 * the two would drop one of them.
 */
import {
  type Chat,
  type ChatInterruption,
  type MessagePart,
  type PeerSender,
  type ChannelSender,
  type RestartResumeStatus,
} from "@dispatch/shared";
import type { Store } from "../store/index.js";
import type { EventBus } from "../bus.js";
import { hasOpenTicket, type HeldMessage } from "./broker/held-messages.js";
import { readInstalledRelease } from "./release.js";
import { logger } from "../log.js";

const log = logger("restart-resume");

/**
 * How long an interruption stays resumable.
 *
 * A restart you watched happen is the case this exists for; a laptop that was
 * off for a week is not. Continuing a three-day-old turn means an agent acting
 * on a working tree that has since moved, against a PR that may already have
 * landed — worse than the dead row it replaced. Beyond this the record settles
 * as `skipped` and the chat is left exactly as it is today.
 */
export const RESUME_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Grace between the server answering and the first resumed turn.
 *
 * Resuming spawns agent process trees — a `claude` process plus its MCP children
 * each — and both `upgrade.mjs`'s health gate and `UpdatingScreen`'s reload poll
 * `/api/health`, so doing that with the port still closed reads as an update
 * that hung.
 *
 * `restore()` is therefore called from `start.ts` AFTER `app.listen()` resolves,
 * NOT from `services.start()`. Arming it inside `start()` did not hold: what
 * ran after it was unbounded — `runner.reconcile()` awaits a
 * `docker compose down` per persisted docker runner (routinely 5-30s), then the
 * terminal reconcile/sweep, then `seedDefaultsIfEmpty` and `ensureSetupState` —
 * and the timer fires from the event loop during any of those awaits. This
 * delay is breathing room ON TOP of a guarantee the CALL SITE provides.
 *
 * That unbounded work has since moved to `services.warm()`, which also runs
 * after `listen` — for the same reason, generalised, after it cost a large
 * install five rolled-back updates. The call site here is unchanged: `warm()`
 * is not awaited, so it is still `start.ts` that provides the guarantee.
 */
export const RESUME_START_DELAY_MS = 2_000;

/** Text sent when there is nothing of the human's left to replay. */
export function continuationPrompt(cause: "update" | "restart"): string {
  const why =
    cause === "update"
      ? "Dispatch was updated to a new build and restarted"
      : "The Dispatch server was restarted";
  return (
    `${why}, which cut your previous turn short part-way through. ` +
    "Before you continue: check the real state of whatever you had in flight — " +
    "files you were editing, a command you had just run, a PR you were opening — " +
    "because the last action may or may not have completed. " +
    "Then pick the task back up from where it actually stands, not from where you " +
    "assumed it was."
  );
}

export interface RestartResumeDeps {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  genId?: () => string;
  /** Build sha of the running payload; absent on a source checkout. */
  readSha?: () => string | undefined;
  startDelayMs?: number;
  maxAgeMs?: number;
}

export interface RestartResumeOpts {
  store: Store;
  bus: EventBus;
  /**
   * Deliver a message, ensuring a live session first — same seam and same
   * reason as `ResumeScheduler`: the subprocess is long gone by now, and how a
   * session gets rebuilt belongs to `ensureSession` in chat-creation.ts.
   */
  send: (
    chatId: string,
    text: string,
    opts?: { parts?: MessagePart[]; peer?: PeerSender; channel?: ChannelSender },
  ) => Promise<void>;
  /** Put messages that already have a transcript row back in the chat's outbox. */
  requeue: (chatId: string, held: (HeldMessage & { id: string })[]) => Promise<void>;
  /** Does a pause hold this chat? */
  isPaused: (chat: Pick<Chat, "id" | "projectId">) => boolean;
  /** Stop a resumed turn without tearing the session down (the undo button). */
  interrupt: (chatId: string) => Promise<void>;
  deps?: RestartResumeDeps;
}

/** One chat this boot acted on, for the banner. */
interface Settled {
  chatId: string;
  title: string;
  projectId: string;
  /** What it was doing when the server stopped. */
  was: ChatInterruption["status"];
  outcome: NonNullable<ChatInterruption["settledAs"]>;
}

export class RestartResumeService {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly send: RestartResumeOpts["send"];
  private readonly interrupt: RestartResumeOpts["interrupt"];
  private readonly requeue: RestartResumeOpts["requeue"];
  private readonly isPaused: RestartResumeOpts["isPaused"];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly genId: () => string;
  private readonly readSha: () => string | undefined;
  private readonly startDelayMs: number;
  private readonly maxAgeMs: number;

  /**
   * What this boot resumed. In memory on purpose — it describes THIS process's
   * startup, so a banner that outlived the process it is reporting on would be
   * lying. The durable half is `settledAt` on each chat.
   */
  private settled: Settled[] = [];
  /**
   * chatId -> the attention id we raised for it, until the human speaks.
   *
   * Nothing else would ever clear these. `attention-resolve` is published in
   * only three places — the broker's permission path, `resolveIdleAttention`
   * (which clears ONLY `session.idleAttentionId`), and chat deletion — and the
   * popover's rows navigate rather than dismiss. Without this edge a `question`
   * item raised here outlives the answer it asked for, and since `question`
   * counts as blocking it inflates the header badge for the life of the process.
   */
  private readonly pendingAttention = new Map<string, string>();
  private offChatMessage?: () => void;
  private cause: "update" | "restart" = "restart";
  private ranAt: number | null = null;
  private dismissed = false;
  private timer: unknown;
  private inflight: Promise<void> | null = null;
  private disposed = false;
  /** Set by {@link skipNextCapture}; see there. */
  private captureSkipped = false;
  /**
   * chatId -> the `at` of the ticket this process wrote for it. Lets a later
   * capture retract an earlier one; see {@link capture}.
   */
  private readonly captured = new Map<string, number>();
  /** The records the last process left, by chat id. See {@link prime}. */
  private primed?: Map<string, ChatInterruption>;

  constructor(opts: RestartResumeOpts) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.send = opts.send;
    this.interrupt = opts.interrupt;
    this.requeue = opts.requeue;
    this.isPaused = opts.isPaused;
    this.now = opts.deps?.now ?? (() => Date.now());
    this.setTimer =
      opts.deps?.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        // A pending resume must never be the reason the process won't exit.
        (t as unknown as { unref?: () => void }).unref?.();
        return t;
      });
    this.clearTimer =
      opts.deps?.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.genId = opts.deps?.genId ?? (() => Math.random().toString(36).slice(2, 11));
    this.readSha = opts.deps?.readSha ?? (() => readInstalledRelease()?.sha ?? undefined);
    this.startDelayMs = opts.deps?.startDelayMs ?? RESUME_START_DELAY_MS;
    this.maxAgeMs = opts.deps?.maxAgeMs ?? RESUME_MAX_AGE_MS;
  }

  /* ------------------------------------------------------------- shutdown */

  /**
   * Make the coming shutdown write no tickets, so the next boot resumes nothing.
   *
   * The in-app Restart's "resume agents" switch, turned off. Restarting to pick
   * up a config change is not always a moment you want every agent to carry on
   * in — the restart may be precisely to stop a run that is going wrong — and
   * without this the only restart that came back quiet was a crash.
   *
   * One-way and per process: the process is about to end, and a flag that
   * could be un-set would let a second request race the first's teardown.
   */
  skipNextCapture(): void {
    this.captureSkipped = true;
  }

  /**
   * Persist a resume ticket for every chat that was mid-flight.
   *
   * MUST be called before `broker.dispose()`, with a snapshot taken from
   * `broker.interruptionSnapshot()`: teardown overwrites each status with `done`
   * and empties every outbox, so afterwards there is nothing left to record.
   *
   * Best-effort per chat. One unwritable record must not stop the other chats
   * getting theirs, and none of it may stop the shutdown — this runs inside the
   * 20s grace window that also has to tree-kill subApps and flush transcripts.
   *
   * CALLED TWICE per shutdown: once provisionally at the top of
   * `services.dispose()`, so the tickets exist even if a slow drain gets the
   * process killed, and once authoritatively just before `broker.dispose()`.
   * The later call overwrites every chat it still sees live, and retracts any
   * ticket an earlier call wrote for a chat that has since come to rest.
   * Otherwise a chat whose turn ended naturally during the drains would be told
   * on the next boot that a restart cut it short, and would set off again.
   */
  async capture(
    live: Array<{
      chatId: string;
      status: string;
      pending: NonNullable<ChatInterruption["pending"]>;
      clearContext?: boolean;
    }>,
  ): Promise<number> {
    if (this.captureSkipped) {
      // The queued chats' records are on disk already, and would resume them.
      for (const { chatId } of live) {
        await this.store
          .patchChat(chatId, (chat) =>
            chat.interruption?.held && hasOpenTicket(chat)
              ? { interruption: { ...chat.interruption, settledAt: this.now(), settledAs: "skipped" } }
              : {},
          )
          .catch(log.swallow("held messages not dropped, chat will resume", { chatId }));
      }
      return 0;
    }
    const sha = safely(() => this.readSha());
    const at = this.now();
    let written = 0;
    const earlier = new Map(this.captured);
    for (const entry of live) {
      const status = asInterruptedStatus(entry.status);
      if (!status) continue;
      // Still live, so never retracted. Taken out here and not on a successful
      // write: if this re-write fails (a busy database), the provisional ticket
      // is the one it has, and retracting that would throw away exactly what the
      // early capture exists to protect.
      earlier.delete(entry.chatId);
      try {
        const chat = await this.store.getChat(entry.chatId);
        if (!chat || chat.archived) continue;
        const interruption: ChatInterruption = {
          at,
          status,
          pending: entry.pending,
          ...(entry.clearContext ? { clearContext: true } : {}),
          ...(sha ? { sha } : {}),
        };
        // `patchChat`, never a get-then-save of the whole record: this runs
        // BEFORE `broker.dispose()`, so a live session's `writeChain` may still
        // be flushing `status` / `lastUserMessageAt` patches. A whole-file
        // rewrite from out here would put the pre-flush record back.
        //
        // No bus publish: every client is being told the server is going away,
        // and a `chat-update` racing the socket close is noise at best.
        if (await this.store.patchChat(entry.chatId, { interruption })) {
          written += 1;
          this.captured.set(entry.chatId, at);
        }
      } catch (err) {
        // One unwritable record must not cost the others theirs.
        log.warn("restart ticket not written, chat will not resume", { chatId: entry.chatId, err });
      }
    }
    // Whatever is left in `earlier` is absent from `live`, i.e. it came to rest
    // since that capture: its ticket
    // is retracted, settled as `skipped` so the boot pass leaves it alone.
    for (const [chatId, earlierAt] of earlier) {
      try {
        const record = (await this.store.getChat(chatId))?.interruption;
        // Only OUR ticket, and only if nothing has spent it.
        if (record?.at !== earlierAt || record.settledAt !== undefined) continue;
        await this.store.patchChat(chatId, {
          interruption: { ...record, settledAt: at, settledAs: "skipped" },
        });
        this.captured.delete(chatId);
      } catch {
        /* worst case is the old behaviour for this one chat: a spurious resume */
      }
    }
    return written;
  }

  /* ----------------------------------------------------------------- boot */

  /**
   * Read what the last process left, before anything can send. A scheduled wake
   * landing ahead of the boot pass queues its chat, and that writes the chat's
   * record afresh, over the messages the pass had yet to put back.
   */
  async prime(): Promise<void> {
    const chats = await this.store.listReadableChats();
    this.primed = new Map(chats.filter(hasOpenTicket).map((c) => [c.id, c.interruption!]));
    for (const [chatId, record] of this.primed) {
      if (!record.clearContext) continue;
      await this.store
        .patchChat(chatId, { sessionId: undefined, costBaselineUsd: undefined, tokenBaseline: undefined })
        .catch(log.swallow("cleared context not forgotten, chat resumes it", { chatId }));
    }
  }

  /**
   * Arm the boot pass. Returns immediately — the work happens on a short timer
   * so the server is listening before any agent subprocess is spawned (see
   * {@link RESUME_START_DELAY_MS}).
   */
  restore(): void {
    if (this.disposed) return;
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      // `.catch` on the promise itself, not around an await: this runs from a
      // timer with no caller, so an unhandled rejection here would be fatal to
      // the process. `drain()` only attaches a handler later, if ever.
      this.inflight = this.run()
        .catch(log.swallow("resume after restart failed"))
        .finally(() => {
          this.inflight = null;
        });
    }, this.startDelayMs);
  }

  /** Wait for an armed boot pass to finish (tests + shutdown). */
  async drain(): Promise<void> {
    while (this.inflight) await this.inflight;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.offChatMessage?.();
    this.offChatMessage = undefined;
    this.pendingAttention.clear();
  }

  /* --------------------------------------------------------------- banner */

  /** What this boot did, for the banner. `null` once there is nothing to say. */
  status(): RestartResumeStatus | null {
    if (this.dismissed || this.ranAt === null) return null;
    const resumed = this.settled.filter((s) => s.outcome === "resumed");
    const needsInput = this.settled.filter((s) => s.outcome === "needs-input");
    if (resumed.length === 0 && needsInput.length === 0) return null;
    return {
      at: this.ranAt,
      cause: this.cause,
      resumed: resumed.map(toEntry),
      needsInput: needsInput.map(toEntry),
    };
  }

  /** Hide the banner for the rest of this process's life. */
  dismiss(): void {
    this.dismissed = true;
    this.publish();
  }

  /**
   * The undo: stop every turn this boot started on its own.
   *
   * `interrupt`, not `stop` — the point is to take back the continuation WE
   * sent, not to tear down a session the human may now want to steer by hand.
   * Returns the chat ids it interrupted.
   */
  async stopResumed(): Promise<string[]> {
    const ids = this.settled.filter((s) => s.outcome === "resumed").map((s) => s.chatId);
    for (const id of ids) {
      await this.interrupt(id).catch(log.swallow("auto-resumed chat not interrupted", { chatId: id }));
      await this.notice(id, "Auto-resume stopped — this chat is yours again.");
    }
    this.dismissed = true;
    this.publish();
    return ids;
  }

  /* ------------------------------------------------------------ internals */

  private async run(): Promise<void> {
    if (this.disposed) return;
    this.ranAt = this.now();
    // `listReadableChats`: `listChats` rejects over a single corrupt record, and catching
    // that here meant one bad chat.json cost EVERY interrupted chat its resume, in silence.
    const chats = await this.store
      .listReadableChats()
      .catch(log.fallback([] as Chat[], "no chats could be listed, nothing resumed"));
    const primed = this.primed;
    const pending = primed
      ? chats.filter((c) => primed.has(c.id)).map((c) => ({ ...c, interruption: primed.get(c.id) }))
      : chats.filter(hasOpenTicket);
    if (pending.length === 0) return;

    // Derived once, from any record: they all come from the same shutdown, so
    // one comparison answers it for the whole batch.
    const sha = safely(() => this.readSha());
    const recorded = pending.find((c) => c.interruption?.sha)?.interruption?.sha;
    this.cause = sha && recorded && sha !== recorded ? "update" : "restart";

    // Sequential, not `Promise.all`. Each resume spawns an agent process tree
    // (~1.3 GB with its MCP children), and `sendMessage` does real async work
    // before the spawn — memory surfacing, config reads. The broker's own cap
    // parks the overflow as `queued`, but starting fifteen of these in the same
    // tick is how a boot turns into a swap storm on the way to that cap.
    for (const chat of pending) {
      if (this.disposed) return;
      await this.settle(chat).catch(log.swallow("resume after restart failed", { chatId: chat.id }));
    }
    this.publish();
  }

  private async settle(chat: Chat): Promise<void> {
    const record = chat.interruption;
    if (!record) return;
    const paused = this.isPaused(chat);
    const outcome = this.classify(chat, record, paused);

    if (outcome === "needs-input") {
      await this.mark(chat.id, record, "needs-input");
      this.remember(chat, record, "needs-input");
      await this.notice(
        chat.id,
        "This chat was waiting on you when Dispatch restarted, so it was not " +
          "continued automatically — the prompt it was blocked on is gone. " +
          "Send a message to pick it back up.",
      );
      // The Attention Queue is the app's whole answer to "which chat needs you",
      // and this chat needs a human by construction. `question` rather than
      // `idle`: it is unfinished work blocked on a person, which is what that
      // weight means, and it must not sort below a finished-turn notice.
      const attentionId = `interrupted:${chat.id}:${record.at}`;
      this.pendingAttention.set(chat.id, attentionId);
      this.watchForReplies();
      this.bus.publish({
        type: "attention-add",
        item: {
          id: attentionId,
          chatId: chat.id,
          projectId: chat.projectId,
          kind: "question",
          summary: "Interrupted by a restart while waiting on you",
          createdAt: this.now(),
        },
      });
      return;
    }

    if (outcome === "skipped") {
      await this.mark(chat.id, record, "skipped");
      await this.unqueue(chat);
      return;
    }

    // Stamp BEFORE the send, not after. The module docstring's safety claim —
    // a crash can never write the ticket for the next round — covers a crash on
    // a boot with NO pre-existing record. It does not cover this: the tickets
    // were written by the graceful shutdown at T0, and a non-graceful death
    // while we are spending them (an OOM partway through a sequential run of
    // ~1.3 GB process trees is the realistic one) leaves them unsettled with
    // their original `at`. The next boot would find the same records, still
    // inside RESUME_MAX_AGE_MS, and resume every one of them again — including
    // the chat whose turn had already started — once per boot for 24h.
    //
    // Except behind a pause, where no turn starts. Stamping it there is what lost
    // messages: an update resent them into the pause, a reboot a second later
    // found every ticket spent, and the only other copy was in memory. Parking
    // the chat rewrites the record instead.
    if (!paused) await this.mark(chat.id, record, "resumed");
    try {
      await this.resume(chat, record, paused);
      // Nothing is running, so the banner has nothing to report or to stop.
      if (!paused) this.remember(chat, record, "resumed");
    } catch (err) {
      await this.mark(chat.id, record, "failed");
      await this.notice(
        chat.id,
        `Could not continue automatically after the restart: ${
          err instanceof Error ? err.message : String(err)
        }`,
        "error",
      );
      await this.unqueue(chat);
    }
  }

  /** A chat left `queued` for this pass, which is not going to run after all. */
  private async unqueue(chat: Chat): Promise<void> {
    if (chat.status !== "queued") return;
    // Nothing was lost if all it held was a "Clear context", which is already done.
    const status = chat.interruption?.held && chat.interruption.pending.length === 0 ? "idle" : "error";
    const saved = await this.store
      .patchChat(chat.id, { status })
      .catch(log.fallback(null, "chat still reads as queued", { chatId: chat.id }));
    if (saved) this.bus.publish({ type: "chat-update", chat: saved });
  }

  private classify(
    chat: Chat,
    record: ChatInterruption,
    paused: boolean,
  ): "resumed" | "needs-input" | "skipped" {
    // Archived since the shutdown — somebody has already decided this is over.
    if (chat.archived) return "skipped";
    // A pause is how long the human meant it to wait, however long that is.
    if (!paused && this.now() - record.at > this.maxAgeMs) return "skipped";
    // Blocked on a human. The permission prompt / question it was waiting on
    // died with the process, so "continue" would mean answering a question that
    // no longer exists — and the agent could re-take an action it believed had
    // been approved. Hand it back instead.
    if (record.status === "awaiting-input") return "needs-input";
    // Nothing to resume INTO and nothing of the human's to replay: a bare
    // "carry on" to a model with no context is noise, not a continuation.
    if (!chat.sessionId && record.pending.length === 0) return "skipped";
    return "resumed";
  }

  private async resume(chat: Chat, record: ChatInterruption, paused: boolean): Promise<void> {
    const cause = this.cause;
    const what = cause === "update" ? "Dispatch updated and restarted" : "Dispatch restarted";
    const rows = record.pending.filter((m): m is HeldMessage & { id: string } => m.id !== undefined);
    if (rows.length > 0 && rows.length === record.pending.length) {
      // Silent behind a pause: nothing has changed for this chat, and every
      // restart during it would add another line saying so.
      if (!paused) {
        await this.notice(
          chat.id,
          `${what} before the agent got the ${rows.length === 1 ? "message" : "messages"} above — continuing with ${rows.length === 1 ? "it" : "them"} now.`,
        );
      }
      await this.requeue(chat.id, rows);
      return;
    }
    // From here on: no messages, or ones recorded before rows were noted.
    // A replayed message is ALREADY in the transcript: `sendMessage` emits the
    // `user` row BEFORE pushing to the outbox (which is why a `queued` session
    // has a populated outbox at all), so the replay appends a second, identical
    // row. Say so, or the human sees their own sentence twice with nothing to
    // mark which copy the agent never got.
    await this.notice(
      chat.id,
      record.pending.length > 0
        ? what +
            (record.pending.length === 1
              ? " — the message above never reached the agent, so it is being sent again."
              : " — the messages above never reached the agent, so they are being sent again.")
        : what + " — continuing this chat automatically.",
    );

    // A message already sent but never received is a better continuation than
    // anything we could compose, so replay it verbatim and as its AUTHOR's: the
    // human's stays bare text, and one the app composed keeps its `parts`.
    if (record.pending.length > 0) {
      for (const item of record.pending) {
        // `peer` carried through, not dropped. Without it a `chat_send` from
        // another chat lands in the human's own speech bubble and reaches the
        // model with no `<system-reminder>` naming the sender — and a captured
        // `chat_ask` loses the `askId`, so the resumed agent cannot reply even
        // if the asker is still waiting. Same misattribution the `brief` below
        // exists to avoid, in the other direction. `parts` likewise: a wake or
        // a scheduled run replayed without them read as typed by the human.
        await this.send(chat.id, item.text, {
          ...(item.peer ? { peer: item.peer } : item.channel ? { channel: item.channel } : {}),
          ...(item.parts ? { parts: item.parts } : {}),
        });
      }
      return;
    }

    const prompt = continuationPrompt(cause);
    // A `brief`, not bare text: nobody typed this. Rendered flat it lands in the
    // human's speech bubble and the chat reads as though they came back and
    // asked it to carry on. A lone brief composes to its own text, so the model
    // receives exactly the prompt above.
    await this.send(chat.id, prompt, {
      parts: [
        {
          kind: "brief",
          label: cause === "update" ? "Resumed after update" : "Resumed after restart",
          text: prompt,
        },
      ],
    });
  }

  /**
   * Resolve our attention item the moment the human answers.
   *
   * Subscribed lazily — a boot that resumed everything raises no items and pays
   * for no listener — and torn down again once the last one clears, so it never
   * outlives the thing it is watching for.
   */
  private watchForReplies(): void {
    if (this.offChatMessage || this.disposed) return;
    this.offChatMessage = this.bus.on("chat-message", (evt) => {
      if (evt.message?.kind !== "user") return;
      const id = this.pendingAttention.get(evt.chatId);
      if (!id) return;
      this.pendingAttention.delete(evt.chatId);
      this.bus.publish({ type: "attention-resolve", id, chatId: evt.chatId });
      if (this.pendingAttention.size === 0) {
        this.offChatMessage?.();
        this.offChatMessage = undefined;
      }
    });
  }

  private remember(
    chat: Chat,
    record: ChatInterruption,
    outcome: Settled["outcome"],
  ): void {
    this.settled.push({
      chatId: chat.id,
      title: chat.title,
      projectId: chat.projectId,
      was: record.status,
      outcome,
    });
  }

  /**
   * Stamp the record settled. Durable and BEFORE the send where it matters:
   * an unsettled record is replayed by the next boot, so a resume that starts a
   * turn and then loses the process would otherwise send its continuation twice.
   */
  private async mark(
    chatId: string,
    record: ChatInterruption,
    settledAs: NonNullable<ChatInterruption["settledAs"]>,
  ): Promise<void> {
    try {
      // `patchChat` merges under the chat's lock. A get-then-save pair here
      // races the resume we just started: `sendMessage` returns WITHOUT awaiting
      // its own writes — it queues `patchChat({ lastUserMessageAt })` and
      // `setStatus(running)` onto the session's `writeChain` — so a whole-record
      // rewrite from out here can land on top and persist `status: "done"` for
      // a chat whose turn is actually running.
      const saved = await this.store.patchChat(chatId, {
        interruption: { ...record, settledAt: this.now(), settledAs },
      });
      if (saved) this.bus.publish({ type: "chat-update", chat: saved });
    } catch {
      /* the resume itself already happened; a lost stamp costs a re-run at most */
    }
  }

  /** Drop a transcript marker so a self-started turn has a visible cause. */
  private async notice(
    chatId: string,
    text: string,
    level: "info" | "error" = "info",
  ): Promise<void> {
    try {
      const row = await this.store.appendMessage({
        kind: "notice",
        id: this.genId(),
        chatId,
        ts: this.now(),
        level,
        text,
      });
      this.bus.publish({ type: "chat-message", chatId, message: row });
    } catch {
      /* a missing transcript must not break the resume itself */
    }
  }

  private publish(): void {
    this.bus.publish({ type: "restart-resume", status: this.status() });
  }
}

/* ------------------------------------------------------------------ helpers */

function toEntry(s: Settled): RestartResumeStatus["resumed"][number] {
  return { chatId: s.chatId, title: s.title, projectId: s.projectId, was: s.was };
}

/** Narrow a broker status string to the four an interruption can record. */
function asInterruptedStatus(s: string): ChatInterruption["status"] | null {
  return s === "running" || s === "waiting" || s === "awaiting-input" || s === "queued"
    ? s
    : null;
}

/** `readSha` reads the filesystem; a missing manifest must not fail a shutdown. */
function safely<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
