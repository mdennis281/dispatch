/**
 * Chats that stopped before they were done, and what picks them up again: a
 * usage limit (another account, or a resume when the window reopens), a
 * deliberate restart, and the global pause. All three send through a session
 * they may first have to rebuild.
 */
import type { ServiceOverrides, Services } from "../container.js";
import { FailoverService } from "../failover.js";
import { PauseService } from "../pause.js";
import type { PausableChat } from "../broker/pause-gate.js";
import { RestartResumeService } from "../restart-resume.js";
import { ResumeScheduler } from "../resume-scheduler.js";

export type RecoveryWiringDeps = Pick<Services, "store" | "bus" | "harnesses" | "logins" | "broker" | "chatProcesses"> & {
  overrides: Pick<ServiceOverrides, "failover" | "resume" | "restartResume">;
  ensureSession: (chatId: string) => Promise<unknown>;
};

/**
 * The chats with anything running, for a pause to stop.
 *
 * Intersected with THIS instance's chats. The process scan is machine-wide
 * and attributes by a per-chat marker, so its tally includes the chats of the
 * other instance running beside this one — a dev build's Pause must not reach
 * over and kill stable's shells. Seen on the first live run of this.
 */
export async function chatsWithProcesses(
  { store, chatProcesses }: {
    store: Pick<Services["store"], "listChats">;
    chatProcesses: Pick<Services["chatProcesses"], "counts">;
  },
): Promise<PausableChat[]> {
  const [counts, chats] = await Promise.all([chatProcesses.counts(), store.listChats()]);
  return chats.filter((c) => c.id in counts.byChat).map((c) => ({ chatId: c.id, projectId: c.projectId }));
}

export function wireRecovery(
  { store, bus, harnesses, logins, broker, chatProcesses, overrides, ensureSession }: RecoveryWiringDeps,
): Pick<Services, "failover" | "resume" | "restartResume" | "pause"> {
  // Usage-limit auto-resume. Constructed AFTER the broker (it sends through it)
  // and attached to it in broker.ts, since a limit is only visible on the broker's
  // errored turn-end. `send` goes through the same lazy session path the routes
  // use — by the time a limit lifts the subprocess is long gone.
  // Falling back to another login when one runs out, which the scheduler
  // prefers over waiting a window out. `switchTo` is the broker's own account
  // move — the one the composer's account picker calls — so a failover and a
  // hand switch cannot diverge in how they carry (or hand off) the session.
  const failover =
    overrides.failover ??
    new FailoverService({
      store,
      bus,
      harnesses,
      switchTo: (chatId, subscriptionId) => broker.setSubscription(chatId, subscriptionId),
      logins,
    });
  const resume =
    overrides.resume ??
    new ResumeScheduler({
      store,
      bus,
      send: async (chatId, text, parts) => {
        await ensureSession(chatId);
        await broker.sendMessage(chatId, text, { parts });
      },
      failover,
    });
  // Auto-resume across a DELIBERATE restart — an update, `app:stop`, Settings →
  // Stop. Same lazy-session `send` as above for the same reason. `interrupt`
  // rather than `stop` backs the undo button: taking back a continuation we sent
  // must not also tear down a session the human may now want to steer by hand.
  const restartResume =
    overrides.restartResume ??
    new RestartResumeService({
      store,
      bus,
      send: async (chatId, text, opts) => {
        await ensureSession(chatId);
        await broker.sendMessage(chatId, text, opts ?? {});
      },
      requeue: async (chatId, held) => {
        await ensureSession(chatId);
        broker.requeue(chatId, held);
      },
      isPaused: (chat) => broker.isPaused({ chatId: chat.id, projectId: chat.projectId }),
      interrupt: async (chatId) => {
        await broker.interrupt(chatId);
      },
    });
  const pause = new PauseService({
    broker,
    file: store.pauseFile(),
    chatsWithProcesses: () => chatsWithProcesses({ store, chatProcesses }),
    // The same reap as `POST /api/chats/processes/kill`, except that the
    // session stop keeps what is queued behind the pause — see
    // `stopKeepingQueued` for why a plain `stop()` would lose it. No settle
    // loop afterwards: `release` awaits the shell kills and drops the dead
    // pids from the tracker itself. (The loop it replaces re-scanned up to
    // twenty times.)
    killChat: async (chatId) => {
      await chatProcesses.release([chatId], (id) => broker.stopKeepingQueued(id), "everything");
    },
    send: async (chatId, text, opts) => {
      await ensureSession(chatId);
      await broker.sendMessage(chatId, text, opts);
    },
  });
  return { failover, resume, restartResume, pause };
}
