/**
 * The global pause: stop every chat, hold the queue shut, optionally kill the
 * processes the chats left behind, and on resume tell each interrupted chat
 * what happened. Per-project and per-chat pauses are the same thing scoped to
 * one project's chats or one chat; every pause is independent of the others.
 *
 * The broker owns the mechanism (the gate in `schedule`, the interrupts); this
 * owns everything around it — persistence across a restart, the kill sweep, and
 * the resume note — so the broker never needs to know about terminals or the
 * process table.
 *
 * PERSISTED, PER INSTANCE. The state lives in `dataDir`, not `configDir`: the
 * stable and dev instances share config, and a pause clicked in a dev build
 * must not stop the instance trusted with long work. It is persisted at all
 * because the most likely thing to happen during a pause is a restart — and a
 * restart that silently lifted it would hand every held chat to
 * `RestartResumeService`, which would then start them all.
 */
import {
  HttpError,
  pauseResumeNote,
  PauseFileSchema,
  PauseStateSchema,
  type MessagePart,
  type PauseFile,
  type PauseScope,
  type PauseState,
} from "@dispatch/shared";
import { readJson, writeJsonAtomic } from "../store/fsq.js";
import type { SessionBroker } from "./session-broker.js";
import type { PausableChat } from "./broker/pause-gate.js";
import { logger } from "../log.js";

const log = logger("pause");

const HALT_POLL_MS = 50;

export interface PauseServiceDeps {
  broker: SessionBroker;
  /** `<dataDir>/pause.json`. */
  file: string;
  /** Every chat currently holding processes (session or shells). */
  chatsWithProcesses: () => Promise<PausableChat[]>;
  /** Kill one chat's session subtree, shells and residue. */
  killChat: (chatId: string) => Promise<void>;
  /** Settle the process tally once the whole sweep is done. */
  afterKill?: (chatIds: string[]) => Promise<void>;
  /** Send to a chat, lazily re-creating its session (it may be long gone). */
  send: (chatId: string, text: string, opts: { parts: MessagePart[] }) => Promise<void>;
  now?: () => number;
  /** How long a halted turn has to end by itself before its runtime is ended under it. */
  haltWaitMs?: number;
}

export class PauseService {
  private readonly now: () => number;
  /**
   * The resume in progress. Two clients (a phone and a desktop) can both press
   * Resume during the seconds the note loop takes, and the broker's pause stays
   * set until the END of it — so without this both get past the guard and every
   * interrupted chat receives two briefs and acts on both.
   */
  private resuming?: Promise<{ notified: string[] }>;
  /** The same guard per project / chat pause, keyed `project:<id>` / `chat:<id>`. */
  private resumingScoped = new Map<string, Promise<{ notified: string[] }>>();

  constructor(private readonly deps: PauseServiceDeps) {
    this.now = deps.now ?? Date.now;
    deps.broker.onPauseChanged(() => this.persist());
  }

  /** Boot: re-arm a pause that outlived the last process. Never throws. */
  async restore(): Promise<void> {
    try {
      const raw = await readJson(this.deps.file);
      if (raw === undefined || raw === null) return;
      const parsed = PauseFileSchema.safeParse(raw);
      if (parsed.success) {
        if (parsed.data.global) this.deps.broker.restorePause(parsed.data.global);
        this.deps.broker.restoreProjectPauses(parsed.data.projects);
        this.deps.broker.restoreChatPauses(parsed.data.chats);
        return;
      }
      // Written before per-project pauses existed: a bare global PauseState.
      const legacy = PauseStateSchema.safeParse(raw);
      if (legacy.success) this.deps.broker.restorePause(legacy.data);
    } catch (err) {
      // An unreadable file must not wedge boot; an un-restored pause is
      // recoverable by clicking Pause again, a dead server is not.
      log.error("pause state unreadable (starting unpaused)", { err });
    }
  }

  snapshot() {
    return this.deps.broker.schedulerSnapshot();
  }

  /** Admit one queued chat past the cap — see `SessionBroker.runNow`. */
  runNow(chatId: string): boolean {
    return this.deps.broker.runNow(chatId);
  }

  async pause(): Promise<PauseState> {
    // Persisted the moment the gate shuts, not after the interrupts land —
    // see `pauseAll`'s `onArmed`.
    return this.deps.broker.pauseAll(() => this.persist());
  }

  /** Pause one project's chats — {@link pause}, scoped. */
  async pauseProject(projectId: string): Promise<PauseState> {
    return this.deps.broker.pauseProject(projectId, () => this.persist());
  }

  /** Pause one chat — {@link pause}, scoped to it alone. */
  async pauseChat(chatId: string): Promise<PauseState> {
    return this.deps.broker.pauseChat(chatId, () => this.persist());
  }

  /**
   * Halt a chat while a plugin it uses is updated, and let go of its runtime: the next
   * one is started with the tools and servers of the new version. One at rest has no turn
   * to cut short, and only holds what it is sent. Answers whether it is now ours to let
   * go on; one that somebody paused already is theirs. With `tell`, it is told when it
   * goes on even if it was at rest, because something else of its own ends here.
   */
  async haltForUpdate(chatId: string, plugin: string, tell = false): Promise<boolean> {
    const { broker } = this.deps;
    const state = await broker.pauseChat(chatId, () => this.persist(), { plugin });
    const ours = state.update?.plugin === plugin;
    if (ours && tell && !state.interrupted.includes(chatId)) {
      state.interrupted.push(chatId);
      await this.persist();
    }
    // The interrupt is accepted before the turn has ended. Ending the runtime in
    // between would end the chat as `done` instead of leaving it parked.
    const { haltWaitMs = 5_000 } = this.deps;
    for (let waited = 0; broker.getSession(chatId)?.working && waited < haltWaitMs; waited += HALT_POLL_MS) {
      await new Promise<void>((resolve) => setTimeout(resolve, HALT_POLL_MS));
    }
    await broker.stopKeepingQueued(chatId).catch(log.swallow("runtime of a halted chat not stopped", { chatId }));
    return state.update?.plugin === plugin;
  }

  /** Let the chats halted for an update go on, telling each what happened. Answers those that could not be told. */
  async resumeAfterUpdate(chatIds: string[], failed: boolean): Promise<string[]> {
    const missed = await Promise.all(chatIds.map(async (chatId) => {
      const state = this.deps.broker.chatPauseStates[chatId];
      // Paused by somebody meanwhile, which makes it theirs to resume.
      if (!state?.update) return [];
      if (failed) state.update.failed = true;
      const { notified } = await this.resumeOne("chat", chatId);
      return state.interrupted.includes(chatId) && !notified.includes(chatId) ? [chatId] : [];
    }));
    return missed.flat();
  }

  /** Boot, once the plugins are up: an update that the last process did not live to finish halted these. */
  async resumeLeftHalted(): Promise<void> {
    const halted = Object.entries(this.deps.broker.chatPauseStates).filter(([, state]) => state.update);
    await this.resumeAfterUpdate(halted.map(([id]) => id), false);
  }

  /** Lift one project's pause, briefing the chats it cut off. */
  resumeProject(projectId: string): Promise<{ notified: string[] }> {
    return this.resumeScoped("project", projectId);
  }

  /** Lift one chat's pause, briefing it if the pause cut a turn off. */
  resumeChat(chatId: string): Promise<{ notified: string[] }> {
    return this.resumeScoped("chat", chatId);
  }

  /**
   * The pause menu's "Resume all": every project and chat pause, never the
   * global one — that has its own Resume, and lifting it from a button about
   * projects would start every chat on the machine.
   */
  async resumeAllScoped(): Promise<{ notified: string[] }> {
    const results = await Promise.all([
      ...Object.keys(this.deps.broker.projectPauseStates).map((id) => this.resumeProject(id)),
      ...Object.keys(this.deps.broker.chatPauseStates).map((id) => this.resumeChat(id)),
    ]);
    return { notified: results.flatMap((r) => r.notified) };
  }

  private resumeScoped(scope: "project" | "chat", id: string): Promise<{ notified: string[] }> {
    // Halted for an update, a chat goes on when that is done. Before it, it would find its plugin gone.
    if (scope === "chat" && this.deps.broker.chatPauseStates[id]?.update) return Promise.resolve({ notified: [] });
    return this.resumeOne(scope, id);
  }

  private resumeOne(scope: "project" | "chat", id: string): Promise<{ notified: string[] }> {
    const key = `${scope}:${id}`;
    let pending = this.resumingScoped.get(key);
    if (!pending) {
      pending = this.resumeScopedOnce(scope, id).finally(() => {
        this.resumingScoped.delete(key);
      });
      this.resumingScoped.set(key, pending);
    }
    return pending;
  }

  private async resumeScopedOnce(scope: "project" | "chat", id: string): Promise<{ notified: string[] }> {
    const { broker } = this.deps;
    const state = (scope === "project" ? broker.projectPauseStates : broker.chatPauseStates)[id];
    if (!state) return { notified: [] };
    const notified = await this.brief(state, scope, (first) =>
      scope === "project" ? broker.resumeProject(id, first) : broker.resumeChat(id, first),
    );
    await this.persist();
    return { notified };
  }

  /**
   * Kill the processes of every PAUSED chat: all of them under a global pause,
   * else those of each paused project and chat. Only while paused: killing a
   * RUNNING chat's subprocess is just a crash with extra steps, and the resume
   * note is what tells the agent its shells are gone — without a pause there is
   * no resume.
   */
  async killProcesses(): Promise<{ chatIds: string[] }> {
    const { broker } = this.deps;
    const scoped = { ...broker.projectPauseStates, ...broker.chatPauseStates };
    if (!broker.pause && Object.keys(scoped).length === 0) {
      throw new HttpError(409, "Pause the chats before killing their processes.");
    }
    // Asked after the scan, which can take seconds: a project resumed meanwhile is running again.
    const chats = (await this.deps.chatsWithProcesses()).filter(
      (c) => broker.pause ?? broker.projectPauseStates[c.projectId] ?? broker.chatPauseStates[c.chatId],
    );
    const ids = chats.map((c) => c.chatId);
    // Settled, not all: one chat that won't die must not spare the rest.
    await Promise.allSettled(ids.map((id) => this.deps.killChat(id)));
    await this.deps.afterKill?.(ids);
    if (broker.markKilled(chats)) await this.persist();
    return { chatIds: ids };
  }

  /**
   * Lift the pause. The notes are sent while the gate is still shut so they
   * park as `queued` like everything else, then `resumeAll` moves those chats
   * to the head of the queue and opens it — the cap still applies, so twenty
   * interrupted chats do not all restart at once.
   */
  resume(): Promise<{ notified: string[] }> {
    this.resuming ??= this.resumeOnce().finally(() => {
      this.resuming = undefined;
    });
    return this.resuming;
  }

  private async resumeOnce(): Promise<{ notified: string[] }> {
    const state = this.deps.broker.pause;
    if (!state) return { notified: [] };
    const notified = await this.brief(state, "all", (first) => this.deps.broker.resumeAll(first));
    await this.persist();
    return { notified };
  }

  /**
   * Send the resume note to every chat this pause cut off, then `lift` it;
   * returns who got one. The list can GROW during the sends — a subagent
   * reporting back is cut off while the gate is still shut — so the loop walks
   * the live array, and lifts in the same tick it runs out.
   */
  private async brief(state: PauseState, scope: PauseScope, lift: (notified: string[]) => void): Promise<string[]> {
    const now = this.now();
    const notified: string[] = [];
    for (const chatId of state.interrupted) {
      const text = pauseResumeNote(state, chatId, now, scope);
      try {
        // A `brief`, not bare text: nobody typed this, and rendered flat it
        // would sit in the human's speech bubble as though they wrote it.
        await this.deps.send(chatId, text, {
          parts: [{ kind: "brief", label: state.update ? "Resumed after plugin update" : "Resumed after pause", text }],
        });
        notified.push(chatId);
      } catch (err) {
        // A deleted chat, or one whose project is gone. Resuming the rest
        // matters more than this one note.
        log.warn("resume note failed", { chatId, err });
      }
    }
    lift(notified);
    return notified;
  }

  /**
   * Write the WHOLE picture every time — global and every project. Two pauses
   * share one file, and writing only the half that changed would let a
   * project pause's persist erase a global pause armed a moment earlier.
   */
  private async persist(): Promise<void> {
    const file: PauseFile = {
      global: this.deps.broker.pause ?? null,
      projects: this.deps.broker.projectPauseStates,
      chats: this.deps.broker.chatPauseStates,
    };
    await writeJsonAtomic(this.deps.file, file).catch(
      log.swallow("failed to persist pause state", undefined, { level: "error" }),
    );
  }
}
