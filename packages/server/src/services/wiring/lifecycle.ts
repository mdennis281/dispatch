/**
 * What `services.start()`, `warm()` and `dispose()` do, and in what order.
 *
 * The order is the content of this file. Most steps depend on nothing, but the
 * ones that do fail silently when moved: a resume ticket taken a line late is
 * empty, a sweep armed before its setting is read runs on the wrong one. Each
 * says why where it stands, and container-wiring.test.ts pins those pairs.
 */
import type { Chat, ChatStatus } from "@dispatch/shared";
import { logger } from "../../log.js";
import type { Store } from "../../store/index.js";
import type { PluginCleanupQueue } from "../../plugins/cleanup.js";
import type { PluginSharedStore } from "../../plugins/shared-state.js";
import { hasOpenTicket } from "../broker/held-messages.js";
import type { PausableChat } from "../broker/pause-gate.js";
import type { Services } from "../container.js";
import type { McpPlacementService } from "../mcp/placement.js";
import type { TokenBackfill } from "../metrics-tokens-backfill.js";
import type { ProcTableReader } from "../proc-table-reader.js";
import type { TerminalExitNotices } from "../terminal-exit-notice.js";
import { runWarmPass } from "../warm-pass.js";

const log = logger("services");

/** How long one shutdown step may take before the log names it. */
const SLOW_STEP_MS = 3_000;

/** The services boot and shutdown touch, plus the parts no route or plugin ever sees. */
export type LifecycleDeps = Pick<
  Services,
  | "store" | "bus" | "harnesses" | "accountLogins" | "broker" | "secrets" | "sshKeys"
  | "terminals" | "terminalBackends" | "memory" | "memoryCommitter" | "projectConfig" | "title"
  | "checkpoints" | "worktreeDetector" | "worktreeReaper" | "retention" | "runner"
  | "processTracker" | "resourceHistory" | "notifier" | "webhooks" | "eventFeed" | "chatStream" | "push" | "attention"
  | "home" | "release" | "resume" | "restartResume" | "pause" | "chatMessenger"
  | "chatCompletionNotices" | "browserPreview" | "plugins" | "pluginUpdates" | "pluginCatalogs"
  | "metrics" | "metricsBackfill" | "metricsReader" | "limitSampler" | "prReviewWatcher"
  | "issueWatcher" | "scheduleRunner" | "chatWakes" | "prRegistry" | "prFlowCollector" | "workflowRunWatcher"
> & {
  mcpPlacement: McpPlacementService;
  /** Re-read which chats this instance has; the process tracker asks. */
  refreshKnownChats: () => Promise<void>;
  procTableReader: ProcTableReader;
  tokenBackfill: TokenBackfill;
  pluginCleanups: PluginCleanupQueue;
  /** Absent when the config has no directory to keep it in. */
  pluginShared: PluginSharedStore | undefined;
  terminalExitNotices: TerminalExitNotices;
};

/**
 * A hard process exit cannot run broker.dispose(), so any persisted live state
 * on the next boot represents an interrupted agent. Preserve completed/idle
 * colors, but turn orphaned running/waiting/queued records red.
 *
 * Red means a turn was cut off, so not a chat that was only waiting: one with
 * messages the boot pass will put back, or one a pause stopped (`cutOffByPause`)
 * and will brief when it lifts. A graceful stop left the latter `done`, which read
 * as finished.
 */
export async function recoverInterruptedChatStatuses(
  store: Store,
  cutOffByPause: (chat: PausableChat) => boolean = () => false,
): Promise<void> {
  const chats = (await store.listChats()) ?? [];
  const next = (chat: Chat): ChatStatus | undefined => {
    const live = ["running", "waiting", "queued", "awaiting-input"].includes(chat.status ?? "idle");
    if (!live && chat.status !== "done") return chat.status;
    if (!chat.archived && cutOffByPause({ chatId: chat.id, projectId: chat.projectId })) return "queued";
    if (!live || (chat.status === "queued" && hasOpenTicket(chat))) return chat.status;
    return "error";
  };
  await Promise.all(
    chats.flatMap((chat) => {
      const status = next(chat);
      return status === chat.status ? [] : [store.patchChat(chat.id, { status })];
    }),
  );
}

export function createLifecycle(d: LifecycleDeps): Pick<Services, "start" | "warm" | "dispose"> {
  const {
    store, bus, harnesses, accountLogins, broker, secrets, sshKeys, terminals, terminalBackends,
    memory, memoryCommitter, projectConfig, title, checkpoints, worktreeDetector, worktreeReaper,
    retention, runner, processTracker, resourceHistory, notifier, webhooks, eventFeed, chatStream, push, attention,
    home, release, resume, restartResume, pause, chatMessenger, chatCompletionNotices,
    browserPreview, plugins, pluginUpdates, pluginCatalogs, metrics, metricsBackfill, metricsReader,
    limitSampler, prReviewWatcher, issueWatcher, scheduleRunner, chatWakes, prRegistry, mcpPlacement,
    refreshKnownChats, procTableReader, tokenBackfill, pluginCleanups, pluginShared,
    terminalExitNotices, prFlowCollector, workflowRunWatcher,
  } = d;
  /** Retention sweep handle, armed in `start()` and cleared in `dispose()`. */
  let terminalSweep: ReturnType<typeof setInterval> | undefined;
  // How often the terminal retention sweep runs. Hourly: the window it enforces
  // is measured in days, so anything tighter is just disk churn.
  const TERMINAL_SWEEP_MS = 60 * 60_000;
  // How often the unattended worktree sweep runs. Hourly for the same reason,
  // plus one this timer alone doesn't carry: the chat-idle trigger already
  // removes a landed tree seconds after its owner stops, so by the time this
  // fires there is usually nothing left for it to find. It exists for the trees
  // whose chat never came back.
  const WORKTREE_SWEEP_MS = 60 * 60_000;

  let offCheckpoint: (() => void) | undefined;
  let offTitle: (() => void) | undefined;
  let offReap: (() => void) | undefined;
  let offMemoryMigrate: (() => void) | undefined;
  /** Set by `dispose()`. Read between every await in `warm()` — see both. */
  let disposed = false;
  /** The in-flight `warm()`, so `dispose()` can wait for it to unwind. */
  let warming: Promise<void> | undefined;

  // Arms one best-effort background service. A throw in any ONE of them must
  // not abort boot and silently skip the wiring AFTER it — that ordering once
  // risked leaving AI titles + auto-checkpoints un-wired with no error at all.
  // Isolate + LOG each failure so it's visible, never a silent cascade.
  // Out here rather than inside `start()` because `warm()` needs it too.
  const safeStart = (label: string, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      log.error("service start failed (continuing)", { service: label, err });
    }
  };

  // The two kinds of step in `dispose()`. Each runs whatever the ones before it
  // did. A synchronous throw used to end the teardown right there, before
  // `runner.stopAll()` and the resume tickets, and without a word: app.ts
  // swallows what `dispose()` rejects with. `x.drain().catch()` does not cover
  // it, because a `drain` that throws never returns a promise to catch on.
  const stepFailed = (step: string, err: unknown): void =>
    log.warn("shutdown step failed (continuing)", { step, err });
  const step = (name: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      stepFailed(name, err);
    }
  };
  // Named WHILE it is stuck, not when it returns: a step that outlasts the grace
  // window never returns, and all the log said then was that teardown ran out of
  // time, with ~20 awaits it could have been.
  const finish = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
    const slow = setTimeout(
      () => log.warn("shutdown step still running", { step: name, afterMs: SLOW_STEP_MS }),
      SLOW_STEP_MS,
    );
    slow.unref?.();
    try {
      await fn();
    } catch (err) {
      stepFailed(name, err);
    } finally {
      clearTimeout(slow);
    }
  };

  /**
   * The body of `services.warm()`. Out here, not in the object literal, so
   * `warm()` can memoise it into `warming` and `dispose()` can await that.
   */
  const warmOnce = (): Promise<void> => runWarmPass({
    worktreeDetector,
    resume,
    terminals,
    prRegistry,
    runner,
    plugins,
    pause,
    isDisposed: () => disposed,
    armTerminalSweep: () => {
      terminalSweep = setInterval(() => {
        void terminals.sweep().catch(log.swallow("terminal retention sweep failed"));
      }, TERMINAL_SWEEP_MS);
      // So a timer can never be the reason the process won't exit.
      terminalSweep.unref?.();
    },
    // The PR watcher notices review rounds on PRs chats own — the half of the
    // loop that doesn't require an agent to keep asking — and keeps the catalog current.
    startWatchers: () => {
      safeStart("prReviewWatcher", () => prReviewWatcher.start());
      safeStart("workflowRunWatcher", () => workflowRunWatcher.start());
      safeStart("browserPreview", () => browserPreview.start());
      safeStart("issueWatcher", () => issueWatcher.start());
      safeStart("scheduleRunner", () => scheduleRunner.start());
      safeStart("chatWakes", () => chatWakes.start());
    },
  });

  return {
    async start(): Promise<void> {
      const started = Date.now();
      // Before any session is built: a placed server's shim attaches here.
      // Failing to listen costs placement (every server stays local), never the boot.
      await mcpPlacement.start().catch((err) => {
        log.error("MCP placement relay failed to start; every MCP server stays local", { err });
      });

      // Before anything can send: `restartResume.restore()` (start.ts) and the
      // usage-limit resumes would otherwise start turns the pause was holding.
      // And before the statuses below, which depend on who it holds.
      await pause.restore();
      await restartResume.prime().catch(log.swallow("restart tickets not read before boot"));

      // This runs before clients hydrate. Graceful shutdowns have already
      // persisted `done`; only a killed/crashed process leaves a live status.
      await recoverInterruptedChatStatuses(store, (chat) => broker.cutOffByPause(chat)).catch((err) => {
        log.error("chat status recovery failed (continuing)", { err });
      });

      // Before the port opens, so before anything can open a shell: which chats are pinned to a
      // terminal backend, so one whose plugin is off or not up yet waits, falls back loudly or is
      // refused. Read after `listen`, a chat pinned to a Mac quietly ran in PowerShell instead.
      try {
        terminalBackends.seed(await store.listChats());
      } catch (err) {
        // Never the boot. An unreadable chat may be pinned, so every shell now asks `resolve`,
        // which reads its own chat and refuses one it cannot read, instead of coming up local.
        log.warn("not every chat's terminal location could be read", { err });
        terminalBackends.seed([], false);
      }
      // The concurrency cap is an app SETTING; `config.maxActiveSessions` (the
      // env var) is only its default. Applied here rather than in the broker's
      // constructor because reading it is async and `buildServices` is not —
      // and `start()` still runs before the server listens, so no turn can be
      // admitted against the boot default first.
      await store
        .getSettings()
        .then((s) => {
          broker.setCap(s.maxActiveSessions);
          broker.setCapExemptions(s);
          broker.setIdleTimeout(s.idleSessionMinutes);
          // Same arrangement for the Attention Queue filter: the push service
          // holds it (its bus handler is synchronous), `PUT /api/settings` hands
          // it over on every save, and this is where it starts out.
          push.setQueueFilter(s.attentionQueue);
        })
        // Best-effort: an unreadable config leaves the env/default cap in force.
        .catch(log.swallow("boot settings not applied"));

      // After the idle window is applied: the tracker's first sweeps run the
      // idle-shell reaper, which reads it.
      await refreshKnownChats();
      processTracker.start();

      // One-time transparent memory migration: when a project has (or gains) a
      // `.dispatch/` config, copy any legacy `.data` memories into the
      // repo `memory/` source of truth. Subscribed BEFORE `projectConfig.start()`
      // so the per-project load events it fires drive migration on boot too.
      // Idempotent + best-effort.
      offMemoryMigrate = bus.on("project-config-update", (evt) => {
        if (evt.config) void memory.migrateProject(evt.projectId)
          .catch(log.swallow("memory migration failed", { projectId: evt.projectId }));
      });

      // Discover + sync every project's `.dispatch/` config FIRST so the
      // store reflects authored overrides before the detector/broker read it.
      // Best-effort — a bad config surfaces as a structured error, never a block.
      // Before project config: its first load expands `${secret:NAME}`.
      await secrets.start({ watch: true });
      await sshKeys.start().catch((err) => {
        log.warn("SSH keys failed to start", { err });
      });
      await projectConfig.start().catch(log.swallow("project config failed to start", undefined, { level: "error" }));

      // The usage ledger's flush timer. Rows buffer whether or not it is armed,
      // so nothing is lost before this — it only decides how promptly the buffer
      // reaches the disk.
      safeStart("metrics", () => metrics.start());
      // AFTER metrics.start(): crash recovery has closed the last run's open
      // spans by now, so the rollup build begins from a settled ledger. The
      // thread starts the background rollup build straight away; reads fall
      // back to raw rows for whatever it hasn't reached.
      safeStart("metrics reader", () => metricsReader.start());
      // Reconstruct history from the transcripts, ONCE (see MetricsBackfill
      // for the three guards). Deliberately not awaited: on a long-lived install
      // this walks every chat that ever existed, and boot must not wait for it.
      // The `catch` is on the whole pass, so it also covers a throw from what
      // follows the import: a handler beside it would not, and an unhandled
      // rejection is fatal to the process.
      void (async () => {
        const r = await metricsBackfill.run();
        if (!r.ran) return;
        log.info("metrics backfill imported rows", { rows: r.rows, chats: r.chats });
        // The homepage warm-up below starts while this is still importing,
        // so whatever it cached was taken mid-import — on a fresh install,
        // of an empty ledger. The page fetches once on arrival and never
        // polls, so that snapshot is what the first visitor would see and
        // keep seeing for the whole TTL. Throw it away now that the real
        // history is in.
        home.invalidate();
      })().catch((err: unknown) => log.error("metrics backfill failed", { err }));
      // Same deal for token history, under its own watermark. Not awaited.
      void (async () => {
        const r = await tokenBackfill.run();
        if (r.ran) {
          log.info("token backfill imported rows", { rows: r.rows, chats: r.chats });
        }
        // After the import, so rows it just wrote are already complete and
        // only older live rows are left to fill.
        // Its own catch, so the log says which of the two failed.
        try {
          const n = await tokenBackfill.fillDurations();
          if (n) log.info("token backfill filled durations", { rows: n });
        } catch (err) {
          log.error("token duration backfill failed", { err });
        }
      })().catch((err: unknown) => log.error("token backfill failed", { err }));

      safeStart("attention", () => attention.start());
      // Warms the default window so the first visit to the homepage doesn't
      // pay for the cold read. Fire-and-forget inside; boot never waits.
      safeStart("home", () => home.start());
      safeStart("memoryCommitter", () => memoryCommitter.start());
      safeStart("notifier", () => notifier.start());
      // Resumes deliveries a shutdown left pending. Async, but awaited inside
      // safeStart's try so a corrupt row is logged rather than fatal.
      safeStart("webhooks", () => void webhooks.start().catch((err: unknown) =>
        log.error("webhooks failed to start", { err })));
      // Seeds each tracked PR's last state first, so a boot never announces
      // every open PR as newly opened.
      safeStart("eventFeed", () => void eventFeed.start().catch((err: unknown) =>
        log.error("event feed failed to start", { err })));
      safeStart("chatStream", () => chatStream.start());
      safeStart("push", () => push.start());
      // Ahead of the limit sampler, so its first pass already sees the
      // built-in providers' accounts.
      //
      // Discovery — a readdir and a YAML parse per plugin, so it is bounded
      // and `GET /api/plugins` can answer from the first request. No
      // INSTALLED plugin's code runs until `warm()`.
      await plugins.load().catch((err: unknown) => {
        log.error("plugin discovery failed (continuing)", { err });
      });
      // The other instance shares config/: a plugin setting it stores must
      // reach this one's `ctx.settings.get()` without a restart.
      safeStart("pluginSettingsWatch", () => plugins.watchSettings());
      // The built-in providers (Claude, Codex, goose) register HERE, before listen —
      // see the header of plugins/service.ts. A failure is the plugin's row,
      // not the boot's: chats on it show "provider unavailable", the pane says why.
      await plugins.activateShipped().catch((err: unknown) => {
        log.error("built-in plugin activation failed (continuing)", { err });
      });
      // Every account's limit windows, on one schedule — which is also what
      // keeps the header meter's usage snapshots fresh (a missing token /
      // offline just yields an "unavailable" snapshot the meter hides on).
      safeStart("prFlow", () => prFlowCollector.start());
      safeStart("limitSampler", () => limitSampler.start());
      // Release polling. A no-op unless this payload came from a release, and
      // its first check is deferred so an unreachable GitHub delays no boot.
      // Hydrate the channel FIRST — a check that ran before the subscription
      // loaded would ask the stable endpoint on behalf of an unstable install.
      await release.hydrate().catch(log.swallow("release channel could not be loaded"));
      safeStart("release", () => release.start());
      // Same shape as release polling: deferred first pass, unref'd interval.
      safeStart("pluginUpdates", () => pluginUpdates.start());
      safeStart("pluginCatalogs", () => pluginCatalogs.start());
      // Backoff retries of failed plugin cleanups. Each plugin's own rows are
      // also retried right after it activates (see `PluginService.reconcileOne`).
      safeStart("pluginCleanups", () => pluginCleanups.start());
      // AI title: generate one from the first user message IFF the chat is still
      // on its default "New chat" title. We fire as soon as the user's prompt
      // lands (`user` row) so a new chat is named right after the first send
      // rather than only once the whole turn finishes; we also retry on `result`
      // to cover a first prompt that carried no text (image-only). The service
      // self-gates on the default title + dedupes in-flight runs, so this is
      // effectively once. Purely best-effort — a failure just leaves the default.
      offTitle = bus.on("chat-message", (evt) => {
        if (evt.message.kind !== "user" && evt.message.kind !== "result") return;
        // Caught, unlike every other `void` in this file, because it wasn't: a
        // rejection here had no handler, and an unhandled rejection is fatal to
        // the whole process. Titling is best-effort; it must never be terminal.
        void title.maybeGenerateInitialTitle(evt.chatId)
          .catch(log.swallow("initial title failed", { chatId: evt.chatId }));
      });

      // Auto-checkpoint: after each assistant message, snapshot the owning
      // chat's worktree (if any) keyed to that message id, anchoring the SDK
      // fork target to the message uuid. Purely best-effort — no worktree or a
      // git failure just means no rollback point for that message.
      offCheckpoint = bus.on("chat-message", (evt) => {
        const msg = evt.message;
        if (msg.kind !== "assistant" || !msg.uuid) return;
        void (async () => {
          try {
            const chat = await store.getChat(evt.chatId);
            const worktreePath = chat?.worktrees[0];
            if (!worktreePath) return;
            await checkpoints.snapshot({
              chatId: evt.chatId,
              messageId: msg.id,
              worktreePath,
              sessionMessageUuid: msg.uuid,
            });
          } catch {
            /* best-effort: rollback simply won't have a point here */
          }
        })();
      });

      // NOTE: everything whose cost scales with the SIZE of this install —
      // `resume.restore()`, the PR catalog backfill, worktree detection, the
      // runner and terminal reconciles — has moved to `warm()`, which runs
      // after `app.listen()`. See the comment on `warm` for the rollback that
      // forced the split.

      // Data retention: checkpoints on removed worktrees, settled reviewer
      // chats, old tool-output images. Hourly, and NOT at boot like the terminal
      // sweep in `warm()` — its first pass on an install with a backlog deletes
      // thousands of refs and reads transcripts, which has no business racing
      // startup. See RETENTION_FIRST_SWEEP_MS. Only the timer is armed here, so
      // this stays on the bounded side of the split.
      retention.start();

      // Worktree cleanup, on two triggers that share one gate.
      //
      // The hourly sweep is the backstop — it catches trees whose owning chat
      // never came back, and drains a backlog a few at a time (its probe is the
      // expensive part; see WorktreeReaper's cost model).
      //
      // The chat-idle sweep is the one you actually feel: the moment a turn
      // ends, that chat's own landed worktrees go. It is deliberately NOT
      // wired to the merge itself — `approve_pr` runs mid-turn with the agent's
      // cwd inside the very tree that just became disposable, so removing it
      // there would pull the floor out from under a live session.
      // Both triggers are armed unconditionally; the reaper's own `policy` hook
      // decides at fire time whether cleanup is on. Gating the WIRING on the
      // setting would mean enabling it in Settings did nothing until a restart.
      worktreeReaper.start(WORKTREE_SWEEP_MS);
      offReap = bus.on("chat-status", (evt) => {
        if (evt.status !== "idle" && evt.status !== "done") return;
        void worktreeReaper.sweepChat(evt.chatId)
          .catch(log.swallow("worktree cleanup for chat failed", { chatId: evt.chatId }));
      });
      log.info("services started", { ms: Date.now() - started });
    },

    /**
     * The half of boot whose cost scales with the install, run AFTER the port
     * is answering.
     *
     * This exists because of a specific failure, five times on one machine:
     * `tools/app/launch.py` gates a start on a port probe with a 60s clock
     * (`START_TIMEOUT_S`), and `tools/install.mjs` treats that expiry as a bad
     * payload and rolls the update back. `buildApp()` awaits `start()` before
     * `start.ts` calls `app.listen()`, so every await in here used to hold the
     * port shut — and none of these is bounded by anything but how much the
     * install contains: the PR backfill walks every chat (1618 of them, 4GB of
     * transcripts, on the install this was diagnosed on), `worktreeDetector`
     * spawns git per project, `runner.reconcile()` awaits a
     * `docker compose down` per persisted docker runner (routinely 5-30s).
     * A perfectly healthy build therefore answered at >60s, got killed, and was
     * rolled back — reported as "the server printed nothing", because the first
     * `console.log` is after `listen` too.
     *
     * `restartResume.restore()` was moved out for exactly this reason already
     * (see RESUME_START_DELAY_MS); this generalises it. The rule for deciding
     * where something belongs: `start()` is for work that is BOUNDED and that
     * the very first request would be wrong without — chat status recovery, the
     * session cap, authored config, bus subscriptions. Everything else warms.
     *
     * The cost is a brief window after boot where the terminal roster and the PR
     * catalog read empty and fill in moments later. That is strictly better than
     * a closed port, which the updater cannot tell apart from a hung build.
     */
    warm(): Promise<void> {
      // Memoised, so a second caller joins the first pass rather than running a
      // second one — and so `dispose()` has a handle to wait on no matter who
      // called it.
      //
      // The `catch` is the contract, not politeness: `start.ts` calls this as
      // `void services.warm()`, and a rejection on a floating promise is an
      // unhandled rejection — which is fatal to the process, taking every live
      // session with it (see crash-log.ts). Every step below already handles its
      // own failure; this covers whatever none of them anticipated.
      warming ??= warmOnce().catch((err: unknown) => {
        log.error("warm boot pass failed (server stays up)", { err });
      });
      return warming;
    },

    async dispose(): Promise<void> {
      // Before awaiting anything: every `if (disposed) return` in `warm()` is
      // reading this, and a warm still in flight would otherwise arm services
      // (and spawn git) on the far side of the teardown that was meant to stop
      // them. Then wait for it to actually unwind, so no subprocess outlives
      // the store it was spawned against — same reasoning as the `drain()`
      // calls below.
      disposed = true;
      const disposing = Date.now();
      log.info("services disposing");
      // Resume tickets FIRST, provisionally, before anything below can wait.
      // The authoritative capture sits just before `broker.dispose()`. Everything
      // ahead of it is an unbounded drain: the warm pass, PR and issue sweeps,
      // memory commits, plugin teardown, `runner.stopAll()`. On a box already
      // taking 18s per `gh` call, those drains outlasted the 20s grace timer, so
      // the process `exit(1)`ed with no tickets written and every running chat
      // came back from the update as `error` with nothing to resume it. The
      // later capture overwrites these records and retracts any chat that
      // finished in between (see `RestartResumeService.capture`). Disarm our own
      // boot timer first: a shutdown seconds after boot must not fire a resume
      // into a server that is going away.
      step("restartResume.dispose", () => restartResume.dispose());
      await finish("restartResume.capture", () =>
        restartResume.capture(broker.interruptionSnapshot()).catch(log.swallow("restart tickets not written")));
      // Stopped before the wait, not after: a first heal reading a large store
      // would otherwise hold this shutdown until the grace timer killed it.
      step("worktreeDetector.stop", () => worktreeDetector.stop());
      await finish("warm", async () => warming);
      step("secrets.stop", () => secrets.stop());
      step("offCheckpoint", () => offCheckpoint?.());
      offCheckpoint = undefined;
      step("offTitle", () => offTitle?.());
      offTitle = undefined;
      step("offReap", () => offReap?.());
      offReap = undefined;
      step("worktreeReaper.stop", () => worktreeReaper.stop());
      // Let an in-flight sweep land rather than tearing the store out from
      // under a removal that is halfway through updating the registry.
      await finish("worktreeReaper.drain", () => worktreeReaper.drain());
      // Same shape: disarm, then let an in-flight pass finish deleting rather
      // than closing the store under a half-retired checkpoint batch.
      step("retention.stop", () => retention.stop());
      await finish("retention.drain", () => retention.drain());
      step("offMemoryMigrate", () => offMemoryMigrate?.());
      offMemoryMigrate = undefined;
      // Unsubscribe FIRST (so broker teardown's `done` events don't enqueue new
      // detection), then drain any in-flight pass so no `git` subprocess outlives
      // the dataDir/worktree it was spawned against.
      step("worktreeDetector.stop", () => worktreeDetector.stop());
      await finish("worktreeDetector.drain", () => worktreeDetector.drain());
      step("projectConfig.stop", () => projectConfig.stop());
      // Unsubscribe first, then let an in-flight memory commit finish so no
      // `git` subprocess outlives the repo it was spawned against.
      step("memoryCommitter.stop", () => memoryCommitter.stop());
      await finish("memoryCommitter.drain", () => memoryCommitter.drain());
      step("notifier.stop", () => notifier.stop());
      // Clears every retry timer; pending rows are resumed by the next boot.
      step("webhooks.dispose", () => webhooks.dispose());
      step("eventFeed.dispose", () => eventFeed.dispose());
      step("chatStream.dispose", () => chatStream.dispose());
      step("push.stop", () => push.stop());
      step("attention.stop", () => attention.stop());
      // Unsubscribe first, then let an in-flight sweep land rather than yanking
      // the store out from under it.
      step("prReviewWatcher.dispose", () => prReviewWatcher.dispose());
      await finish("prReviewWatcher.drain", () => prReviewWatcher.drain());
      step("workflowRunWatcher.dispose", () => workflowRunWatcher.dispose());
      await finish("workflowRunWatcher.drain", () => workflowRunWatcher.drain());
      step("issueWatcher.dispose", () => issueWatcher.dispose());
      await finish("issueWatcher.drain", () => issueWatcher.drain());
      step("scheduleRunner.dispose", () => scheduleRunner.dispose());
      await finish("scheduleRunner.drain", () => scheduleRunner.drain());
      step("chatWakes.dispose", () => chatWakes.dispose());
      await finish("chatWakes.drain", () => chatWakes.drain());
      step("prFlow.stop", () => prFlowCollector.stop());
      step("limitSampler.stop", () => limitSampler.stop());
      step("release.stop", () => release.stop());
      // An auto-update mid-copy finishes rather than leaving a half-renamed slot.
      step("pluginUpdates.stop", () => pluginUpdates.stop());
      await finish("pluginUpdates.drain", () => pluginUpdates.drain());
      step("pluginCatalogs.stop", () => pluginCatalogs.stop());
      await finish("pluginCatalogs.drain", () => pluginCatalogs.drain());
      // Rows not yet retried stay in state.db; the next boot picks them up.
      step("pluginCleanups.stop", () => pluginCleanups.stop());
      await finish("pluginCleanups.drain", () => pluginCleanups.drain());
      // Disarm first so nothing new fires, then let an in-flight resume land
      // before the broker goes away under it.
      step("resume.dispose", () => resume.dispose());
      await finish("resume.drain", () => resume.drain());
      // Releases every chat blocked in `chat_ask`. Before the broker goes away,
      // so a waiting session is told the answer is not coming rather than
      // hanging on a promise nothing is left to resolve.
      // Plugins go BEFORE the messenger and the broker: a `deactivate` may
      // still want to send a last message or read a chat, and their bus
      // listeners should be gone before the broker's teardown floods the bus.
      // Placed MCP processes first, while the plugins whose transports carry
      // them are still up to deliver the stdin EOF that lets a browser close.
      await finish("mcpPlacement.dispose", () => mcpPlacement.dispose());
      await finish("plugins.dispose", () => plugins.dispose());
      step("pluginShared.close", () => pluginShared?.close());
      step("chatMessenger.dispose", () => chatMessenger.dispose());
      step("chatCompletionNotices.dispose", () => chatCompletionNotices.dispose());
      step("terminalExitNotices.dispose", () => terminalExitNotices.dispose());
      await finish("browserPreview.dispose", () => browserPreview.dispose());
      // A sign-in CLI left running would hold its account's credentials file
      // open with nobody to finish it.
      step("accountLogins.dispose", () => accountLogins.dispose());
      await finish("runner.stopAll", () =>
        runner.stopAll().catch(log.swallow("sub-apps not all stopped")));
      // ORDER IS LOAD-BEARING: this must read the broker's live sessions BEFORE
      // `dispose()` tears them down. Teardown overwrites every status with
      // `done` and empties every outbox, so one line later there is nothing left
      // to record and auto-resume is silently a no-op.
      //
      // Reaching `dispose()` at all is also the entire proof that the stop was
      // deliberate — a crash runs none of this and therefore, correctly, resumes
      // nothing. (The boot timer was disarmed at the top, with the provisional
      // capture.)
      await finish("restartResume.drain", () => restartResume.drain());
      await finish("restartResume.capture", () =>
        restartResume.capture(broker.interruptionSnapshot()).catch(log.swallow("restart tickets not written")));
      await finish("broker.dispose", () =>
        broker.dispose().catch(log.swallow("sessions not all closed")));
      // After the broker: its sessions' shells were the agents' only clients.
      await finish("sshKeys.dispose", () => sshKeys.dispose());
      await finish("harnesses.dispose", () => harnesses.dispose());
      // AFTER the broker: it is the thing still recording, and disarming the
      // flush earlier would strand the last turn's rows in the buffer. This only
      // flushes + disarms — the database handle belongs to `Store`, which closes
      // it in its own teardown.
      step("metrics.dispose", () => metrics.dispose());
      // After the final flush, so nothing is left for it to read; awaited so the
      // thread and its two connections are gone before `Store` closes the file
      // (an open handle makes `data/` unmovable on Windows).
      await finish("metricsReader.dispose", () => metricsReader.dispose());
      if (terminalSweep) clearInterval(terminalSweep);
      terminalSweep = undefined;
      // Before the shells are reaped below: a sweep landing mid-teardown would
      // run the idle reaper against a terminal service that is shutting down.
      step("processTracker.stop", () => processTracker.stop());
      // No sweep comes after that one, so this is the last there is to write.
      step("resourceHistory.stop", () => resourceHistory.stop());
      step("procTableReader.dispose", () => procTableReader.dispose());
      // Kill any lingering persistent shells after the broker unwinds — flushing
      // their queued output first, because the tail of a transcript is usually
      // the part that explains why anyone is reading it.
      //
      // Normally a no-op by the time we get here: `installShutdown` reaps the
      // shells BEFORE `app.close()` precisely because this position — last,
      // behind three slower awaits, inside a 20s grace window — is the one that
      // gets cut off and leaves a dev server holding its port. This stays for
      // the teardowns that don't come through there (a test's `dispose()`, an
      // embedded server), and `reap()` is idempotent.
      await finish("terminals.reap", () =>
        terminals.reap().catch(log.swallow("shells not all reaped")));
      log.info("services disposed", { ms: Date.now() - disposing });
    },
  };
}
