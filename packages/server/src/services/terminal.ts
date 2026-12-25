/**
 * TerminalService — named, PERSISTENT shells for the agent.
 *
 * The Bash tool resets cwd/env every call. This service gives a chat a set of
 * long-lived shells (keyed by name) whose cwd + environment survive across
 * commands, exposed to the agent as `mcp__dispatch-workspace__terminal` and mirrored
 * read-only in the UI.
 *
 * ── Backend chosen: a long-lived shell reading a PIPED stdin ─────────────────
 * `powershell.exe -Command -` on Windows; `bash` (falling back to `sh`) on
 * macOS and Linux. The POSIX half was MISSING until the install smoke ran a
 * terminal on a macOS runner: every platform spawned `powershell.exe`, the
 * spawn failed with ENOENT, and the terminal tool, the Terminals panel and
 * `run_subapp`-adjacent shells all reported "Terminal has exited." on the two
 * OSes this repo had never run a terminal on. The protocol below is the same
 * on both — only the spawn and the probe line differ (see `shellFor`).
 *
 * ── Why this shape and not node-pty ─────────────────────────────────────────
 * We deliberately DID NOT use node-pty. Its native postinstall build is gated
 * off by pnpm's `allowBuilds` policy on this repo, and a real ConPTY stream
 * carries ANSI + prompt-echo + line-wrapping that has to be parsed back out —
 * fragile and hard to unit-test. A plain `child_process` shell reading a piped
 * stdin gives us everything we need and is trivially fakeable in tests:
 *
 *   • `powershell -NoLogo -NoProfile -Command -` reads stdin line-by-line and
 *     executes INCREMENTALLY (verified) — not buffered-until-EOF.
 *   • Piped stdin → NO prompt string, NO command echo: stdout is just the
 *     command's real output; errors land on stderr. cwd (`Set-Location`) and
 *     env (`$env:X=…`) persist between writes because it's one live process.
 *
 * Per command we append a unique SENTINEL probe line that prints the exit code,
 * `$?`, and `$PWD.Path`; when we see that marker on stdout the command is done
 * and we can report `{ output, exitCode, cwd }`. Runs on one terminal are
 * serialized so output attribution stays clean. The command itself runs with
 * its stdin cut off from that pipe (`commandWrite`), or a command that reads
 * stdin would eat the probe.
 *
 * The shell spawn is injected (`deps.spawn`) so tests drive a scripted fake
 * process — no real PowerShell, fully deterministic.
 *
 * ── Plugin terminal backends (#414) ─────────────────────────────────────────
 * A plugin can register somewhere ELSE for a chat's shells to run (a container,
 * a VM). The protocol above needs nothing but a line of text each way, so a
 * backend only answers "get me a shell over there" and everything else —
 * sentinel, scrollback, background runs, transcripts — stays here, unchanged.
 *
 * Two things differ. Provisioning is slow, so a backend's spawn is ASYNC: the
 * terminal registers at once with a placeholder process and its run queue
 * starts on the connect, so a command written meanwhile waits rather than
 * going to a shell that does not exist yet. And a backend fails — the
 * hypervisor API has had outages — so a spawn that rejects or overruns its
 * deadline brings up a LOCAL shell instead, and says so in the terminal, in
 * the chat and in the next tool result. A silent fallback would be worse than
 * none: the agent would believe its tests ran in the container.
 *
 * With no backend registered, `open()` takes the original synchronous path
 * and none of the backend fields below is ever set — "nothing changes" is
 * literal.
 *
 * ── Background commands, and why they belong HERE ────────────────────────────
 * A dev server can't run through the sentinel path: `vite --port …` never
 * returns, so the marker never lands and that shell is wedged for the rest of
 * the chat. Agents therefore reached for the harness's own
 * `Bash/PowerShell{run_in_background:true}`, which spawns a grandchild of the
 * `claude` subprocess that Dispatch has NO record of — invisible to the Ports &
 * processes panel and orphaned when the session goes away. (One `the-salesman`
 * chat left four Vite servers and four npc-sim servers on 478xx that way.)
 *
 * `run({background:true})` closes that hole: same named shell, same scrollback,
 * but the call returns as soon as the command is WRITTEN instead of waiting for
 * the marker. The shell stays registered, so its pid is a handle the panel can
 * list, attribute to a chat, and tree-kill.
 */
import { nanoid } from "nanoid";
import {
  applyRegistryQuery,
  LOCAL_TERMINAL_BACKEND,
  type RegistryQuery,
  type TerminalExitReason,
  type TerminalRunEvent,
  type TerminalRunFilter,
  type TerminalRunInFlight,
  type TerminalInfo,
  type TerminalOrigin,
  type TerminalRecord,
  type TerminalStallInfo,
} from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import { logger } from "../log.js";
import { IDLE_PARTIAL_CHARS, takeLines } from "./run-output.js";
import { outputLost, rowNotSaved } from "./terminal-write-fault.js";
import { BackgroundEnds } from "./terminal/background.js";
import { CommandRunner, DEFAULT_STALL_PAUSE_MAX_MS, type CommandDeps } from "./terminal/commands.js";
import { ShellConnector } from "./terminal/connect.js";
import { RunsInFlight } from "./terminal/runs.js";
import {
  defaultKillTree, defaultSpawnShell, shellFlavour,
  type KillTreeFn, type ShellFlavour, type ShellProcess, type SpawnShell,
} from "./terminal/shell.js";
import { ConnectingShell, terminalKey, type Terminal } from "./terminal/state.js";
import { endedPhrase, labelOf, seconds, truncate, unstalled } from "./terminal/text.js";
import type {
  BackgroundEnd, RunTerminalArgs, RunTerminalResult, TerminalBackendSource, TerminalLine, TerminalServiceOptions,
} from "./terminal/types.js";

export { DEFAULT_STALL_PAUSE_MAX_MS } from "./terminal/commands.js";
export {
  commandWrite, defaultSpawnShell, probeLine, shellFlavour,
  type KillTreeFn, type ShellFlavour, type ShellProcess, type ShellReadable, type ShellStdin, type SpawnShell,
} from "./terminal/shell.js";
export {
  BACKGROUND_TAIL_LINES, DEFAULT_BACKEND_SPAWN_TIMEOUT_MS,
  type BackgroundEnd, type RunTerminalArgs, type RunTerminalResult, type TerminalBackendResolution, type TerminalBackendSource,
  type TerminalLine, type TerminalRanOn, type TerminalServiceDeps, type TerminalServiceOptions,
} from "./terminal/types.js";

const flushLog = logger("terminals");

/** How long a terminal's transcript is kept before the sweep drops it. */
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;

/* =============================================================== TerminalService */

export class TerminalService {
  private readonly bus: EventBus;
  private readonly spawn: SpawnShell;
  private readonly envFor?: TerminalServiceOptions["envFor"];
  private readonly flavour: ShellFlavour;
  private readonly genId: () => string;
  private readonly now: () => number;
  private readonly maxPerChat: number;
  private readonly scrollbackCap: number;
  private readonly killTree: KillTreeFn;

  private readonly store?: Store;
  private readonly backends?: TerminalBackendSource;
  private readonly retentionMs: number;
  private readonly flushIntervalMs: number;
  private readonly stallPauseMaxMs: number;

  private readonly terminals = new Map<string, Terminal>();
  private readonly inFlight: RunsInFlight;
  private readonly background: BackgroundEnds;
  private readonly commands: CommandRunner;
  private readonly connector: ShellConnector;
  /**
   * Rows whose shell this process does not own — restored at boot, or left
   * behind by a shell that has since exited. Readable, not runnable.
   */
  private readonly archived = new Map<string, TerminalRecord>();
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
  /** In-flight tree-kills, so {@link reap} can prove the trees actually went. */
  private readonly pendingKills = new Set<Promise<unknown>>();

  constructor(opts: TerminalServiceOptions) {
    this.bus = opts.bus;
    this.spawn = opts.deps?.spawn ?? defaultSpawnShell;
    this.envFor = opts.envFor;
    this.flavour = opts.deps?.flavour ?? shellFlavour;
    this.genId = opts.deps?.genId ?? (() => nanoid());
    this.now = opts.deps?.now ?? (() => Date.now());
    this.killTree = opts.deps?.killTree ?? defaultKillTree;
    this.maxPerChat = Math.max(1, opts.maxPerChat ?? 8);
    this.scrollbackCap = Math.max(1, opts.scrollbackCap ?? 500);
    this.store = opts.store;
    this.backends = opts.backends;
    this.retentionMs = Math.max(60_000, opts.retentionMs ?? DEFAULT_RETENTION_MS);
    this.flushIntervalMs = Math.max(100, opts.flushIntervalMs ?? 1_000);
    this.stallPauseMaxMs = Math.max(0, opts.stallPauseMaxMs ?? DEFAULT_STALL_PAUSE_MAX_MS);
    this.inFlight = new RunsInFlight(this.now);
    this.background = new BackgroundEnds(this.terminals, this.now);
    const { terminals, inFlight, background, backends, now, genId, stallPauseMaxMs, bus, flavour } = this;
    const record: CommandDeps["record"] = (term, stream, chunk) => this.record(term, stream, chunk);
    const publishUpdate: CommandDeps["publishUpdate"] = (term) => this.publishUpdate(term);
    this.commands = new CommandRunner({ terminals, inFlight, background, backends, now, genId, stallPauseMaxMs, record, publishUpdate });
    this.connector = new ShellConnector({
      terminals, backends, bus, flavour, record, publishUpdate,
      spawnLocal: (cwd, chatId, projectId) => this.spawnLocal(cwd, chatId, projectId),
      onData: (term, stream, chunk) => this.onData(term, stream, chunk),
      onExit: (term, reason) => this.onExit(term, reason),
      onStall: (term, info) => this.onStall(term, info),
      onResume: (term) => this.onResume(term),
    });
  }

  /* --------------------------------------------------------------- run */

  /**
   * Run `command` in the named persistent shell for `chatId`, spawning it lazily.
   * Resolves with the command's captured output, exit code, and the shell's cwd
   * AFTER the command (so `cd` is reflected and persists to the next call).
   */
  async run(args: RunTerminalArgs): Promise<RunTerminalResult> {
    const name = args.name.trim() || "main";
    const key = terminalKey(args.chatId, name);
    let term = this.terminals.get(key);

    if (!term || term.status === "exited") {
      // Enforce the cap whenever this is about to make a shell LIVE — which
      // includes reviving an exited one. `atCap` counts only live shells, so an
      // exited record is not occupying a slot; spawning into it while already at
      // cap is what puts the chat over. Guarding on `!term` alone let a chat
      // exceed `maxPerChat` by reopening exited names (review caught this).
      if (this.atCap(args.chatId)) {
        return {
          output: "",
          exitCode: null,
          cwd: args.cwd ?? "",
          error: this.capMessage(),
        };
      }
      // Reopening a name is NOT carrying on in the same shell: whatever the
      // agent `cd`'d into and exported went with the old one. Until this was
      // said, a shell that died between calls (a dropped connection, above all)
      // came back silently and the agent's next relative path ran in the wrong
      // directory.
      // A shell its backend refused never started, so there was no cwd or env
      // to lose, and its own error already said so.
      const replaced = term
        ? term.failure
          ? undefined
          : this.endedHow(term)
        : this.archived.has(key)
          ? "was closed, or Dispatch restarted"
          : undefined;
      term = this.open(key, name, args.cwd ?? process.cwd(), args);
      if (replaced) {
        term.respawnNotice =
          `Terminal '${name}' is a NEW shell: the one before it under this name ${replaced}. ` +
          `Nothing carried over — it starts in its default directory with a fresh environment, ` +
          `so \`cd\` and set any variables again.`;
      }
    } else {
      const moved = this.locationConflict(term, name, args.location);
      if (moved) return moved;
    }

    // A background command owns its shell until it exits. Queueing behind it
    // would silently hang the caller for as long as the dev server lives, so
    // refuse immediately and say which name is occupied — the agent's next move
    // is another terminal, not a ten-minute wait for a timeout.
    const held = this.backgroundBusy(term, name);
    if (held) return held;

    // Serialize behind any in-flight run on this terminal…
    const gate = term.queue.catch(() => {});
    // …and re-check AFTER the gate. Two calls can arrive before either has run:
    // the second passes the check above (the first hasn't written its command
    // yet, so `background` is still unset), then waits, and the first — which
    // resolves as soon as it is written — leaves the shell held. Without this
    // second look the queued caller falls into `exec` behind a dev server and
    // hangs for the full timeout, which is the exact failure this guards.
    //
    // The location is re-checked here too: a shell opened with no `location`
    // only learns where it runs once it has resolved, which is this gate.
    const run = gate.then(
      () =>
        this.locationConflict(term!, name, args.location) ??
        this.backgroundBusy(term!, name) ??
        this.commands.exec(term!, args),
    );
    term.queue = run.catch(() => {});
    return run;
  }

  /** The refusal for a shell a background command holds, or null if it's free. */
  private backgroundBusy(term: Terminal, name: string): RunTerminalResult | null {
    if (!term.background) return null;
    return {
      output: "",
      exitCode: null,
      cwd: term.cwd,
      error:
        `Terminal '${name}' is busy running a background command ` +
        `(${truncate(term.background.command, 60)}). Use a different terminal name, ` +
        `read this one with terminal_output, or stop it from the Terminals tab.`,
    };
  }

  /**
   * The refusal for a `location` that differs from where this live shell runs,
   * or null. Refused rather than honoured by respawning (that would kill
   * whatever the shell holds — a cwd, an env, a dev server) or ignored (the
   * agent would believe the command ran where it asked).
   */
  private locationConflict(term: Terminal, name: string, location: string | undefined): RunTerminalResult | null {
    if (!location || term.status !== "live" || term.placement === undefined) return null;
    if (term.placement === location) return null;
    // A fallback keeps the id it ASKED for as its placement, but its commands
    // run here — naming the backend would tell the agent a falsehood about
    // where its last commands ran (review on #452).
    const where =
      term.location?.state === "fallback"
        ? `this machine (a fallback — ${term.location.label} could not start it)`
        : (term.location?.label ?? (term.placement === LOCAL_TERMINAL_BACKEND ? "this machine" : term.placement));
    return {
      output: "",
      exitCode: null,
      cwd: term.cwd,
      error:
        `Terminal '${name}' already runs on ${where} (\`${term.placement}\`); a terminal's location is ` +
        `fixed for its life. Use a different terminal name to run on \`${location}\`, or omit \`location\` ` +
        `to keep using this one.`,
    };
  }

  /** True when this chat already holds `maxPerChat` LIVE shells. */
  private atCap(chatId: string): boolean {
    const live = [...this.terminals.values()].filter(
      (t) => t.chatId === chatId && t.status === "live",
    ).length;
    return live >= this.maxPerChat;
  }

  private capMessage(): string {
    return `Terminal cap reached (${this.maxPerChat} shells for this chat). Reuse an existing terminal name.`;
  }

  /**
   * Open a named shell with NOTHING in it, and hand back its snapshot.
   *
   * `run()` already spawns lazily, which is all `mcp__dispatch-workspace__terminal` ever
   * needed — the agent always arrives with a command. A human pressing "New
   * shell" does not, and until this existed the only way to get a terminal at
   * all was to ask an agent for one, so the Terminals tab was permanently empty
   * for anyone who never had. Re-opening a name that is already live returns the
   * existing shell rather than a second one, so a double-click can't strand a
   * powershell process the UI has no handle on.
   */
  create(
    chatId: string,
    name: string,
    cwd: string,
    opts: { projectId?: string; origin?: TerminalOrigin } = {},
  ): { terminal?: TerminalInfo; error?: string } {
    const trimmed = name.trim() || "main";
    const key = terminalKey(chatId, trimmed);
    const existing = this.terminals.get(key);
    if (existing?.status === "live") return { terminal: this.view(existing) };
    // Same rule as `run()`: reviving an EXITED name still spawns a live shell,
    // so it has to clear the cap too — `atCap` counts live only.
    if (this.atCap(chatId)) return { error: this.capMessage() };
    return {
      terminal: this.view(
        this.open(key, trimmed, cwd, {
          chatId,
          projectId: opts.projectId,
          origin: opts.origin ?? "ui",
        }),
      ),
    };
  }

  /** A local shell, with the chat's env overlay when there is one. */
  private spawnLocal(cwd: string, chatId: string, projectId: string | undefined): ShellProcess {
    const env = this.envFor?.(chatId, projectId);
    return env && Object.keys(env).length ? this.spawn(cwd, env) : this.spawn(cwd);
  }

  /** Spawn + register a shell for `key`. */
  private open(
    key: string,
    name: string,
    cwd: string,
    ident: { chatId: string; projectId?: string; origin?: TerminalOrigin; location?: string },
  ): Terminal {
    // A registered backend, or a pin to one that is not registered right now,
    // means this chat MIGHT run elsewhere — and finding out is async (the pin
    // is on disk). Otherwise spawn here and now, exactly as before backends
    // existed. Checking `size` alone let a chat pinned to the only backend
    // plugin, while it was off, get a local shell with no warning at all.
    //
    // An explicit `location` decides on its own: `local` is a plain local shell
    // even in a chat pinned elsewhere, and anything else must be resolved even
    // when the chat itself has no pin the sync cache would know about.
    const backends = this.backends;
    const location = ident.location || undefined;
    const resolveFirst = !backends
      ? false
      : location
        ? location !== LOCAL_TERMINAL_BACKEND
        : (backends.wantsResolve?.({ chatId: ident.chatId, projectId: ident.projectId }) ?? backends.size > 0);
    const connecting = resolveFirst ? new ConnectingShell() : undefined;
    const proc = connecting ?? this.spawnLocal(cwd, ident.chatId, ident.projectId);
    const now = this.now();
    // Re-opening a name whose transcript we still hold keeps writing to the SAME
    // log: a shell that died and was restarted under one name is one story, and
    // splitting it in two would lose exactly the "what happened before it died?"
    // the persistence is for.
    const prior = this.archived.get(key);
    const term: Terminal = {
      id: key,
      logId: prior?.logId ?? this.genId(),
      chatId: ident.chatId,
      projectId: ident.projectId ?? prior?.projectId,
      origin: ident.origin ?? "agent",
      name,
      cwd,
      status: "live",
      busy: false,
      lastExitCode: null,
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
      lastActivityAt: now,
      lines: prior?.lines ?? 0,
      bytes: prior?.bytes ?? 0,
      unflushed: [],
      proc,
      stdoutBuf: "",
      stderrBuf: "",
      scrollback: [],
      queue: Promise.resolve(),
      flavour: this.flavour,
      // Known up front for a local spawn or an explicit pick; otherwise learned
      // when `connect` resolves.
      placement: location ?? (connecting ? undefined : LOCAL_TERMINAL_BACKEND),
    };
    this.archived.delete(key);
    this.terminals.set(key, term);
    this.track(this.persist(term));

    if (connecting) {
      // The run queue STARTS on the connect, so `run()` — which chains onto
      // `term.queue` — writes nothing until there is a real shell to write to.
      // `connect` never rejects.
      term.queue = this.connector.connect(term, connecting, ident, cwd, location);
    } else {
      this.connector.attach(term, proc);
    }

    this.publishUpdate(term);
    return term;
  }

  /* ----------------------------------------------------- plugin machines */

  /** A registered backend's label or status changed. */
  backendChanged(backendId: string, change: { label: string; status?: { state: string; detail?: string } }): void {
    this.connector.backendChanged(backendId, change);
  }
  /** End every shell a backend is serving, because its plugin is going away. Returns how many it ended. */
  detachBackend(backendId: string, reason?: string): number {
    return this.connector.detachBackend(backendId, reason);
  }

  /* ------------------------------------------------------- stream handling */

  /** Buffer a stream chunk into whole lines; the marker line resolves the run. */
  private onData(term: Terminal, stream: "stdout" | "stderr", chunk: string): void {
    const bufKey = stream === "stdout" ? "stdoutBuf" : "stderrBuf";
    const { lines, cut, rest } = takeLines(term[bufKey] + chunk, term.pending?.output.partialChars ?? IDLE_PARTIAL_CHARS, term.pending?.marker);
    term[bufKey] = rest;
    for (const line of lines) this.onLine(term, stream, line);
    if (cut !== undefined) this.onLine(term, stream, cut, false); // a line still going: the result rejoins it
  }

  private onLine(term: Terminal, stream: "stdout" | "stderr", line: string, ended = true): void {
    const pending = term.pending;
    if (pending && stream === "stdout") {
      const at = line.indexOf(pending.marker);
      if (at >= 0) {
        // Everything before the marker on this line is still real output.
        const pre = line.slice(0, at);
        if (pre) {
          pending.output.push(pre);
          this.record(term, "stdout", pre);
        }
        const rest = line.slice(at + pending.marker.length);
        // rest == "|<exit>|<ok>|<cwd…>"
        const parts = rest.split("|");
        // parts[0] === "" (leading pipe), [1]=exit, [2]=ok, [3..]=cwd
        const exitRaw = parts[1] ?? "";
        const exitCode = exitRaw === "" ? null : Number.parseInt(exitRaw, 10);
        const cwd = parts.slice(3).join("|").trim();
        pending.resolve({
          exitCode: Number.isFinite(exitCode as number) ? (exitCode as number) : null,
          cwd,
        });
        return;
      }
      pending.output.push(line, ended);
    }
    this.record(term, stream, line);
  }

  /** Append to scrollback, queue it for the transcript, fan out the event. */
  private record(term: Terminal, stream: TerminalLine["stream"], chunk: string): void {
    const ts = this.now();
    term.scrollback.push({ stream, chunk, ts });
    if (term.scrollback.length > this.scrollbackCap) {
      term.scrollback.splice(0, term.scrollback.length - this.scrollbackCap);
    }
    term.lastActivityAt = ts;
    term.lines += 1;
    term.bytes += chunk.length;
    // Write-behind. A dev server can emit hundreds of lines a second and an
    // fsync per line would make the shell the slowest thing in the app; the
    // in-memory scrollback is what the UI reads live, so the transcript only has
    // to be eventually right.
    if (this.store) {
      term.unflushed.push({ stream, chunk, ts });
      // Only for a shell we still hold. `flush()` walks `this.terminals`, so a
      // killed one's buffer is drained by its own `archiveOnClose` instead —
      // arming the ticker for it would start a timer that can never empty this
      // particular buffer, and could re-arm the one `reap()` just cleared.
      if (this.terminals.has(term.id)) this.ensureFlushTimer();
    }
    this.bus.publish({
      type: "terminal-output",
      terminalId: term.id,
      chatId: term.chatId,
      stream,
      chunk,
      ts,
    });
  }

  /* --------------------------------------------------------- persistence */

  /** Start the write-behind timer on first output. `unref` — never holds the process open. */
  private ensureFlushTimer(): void {
    if (this.flushTimer || !this.store) return;
    this.flushTimer = setInterval(() => {
      void this.flush().catch(flushLog.swallow("terminal output flush failed", undefined, { every: 60_000 }));
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  /** Remember a fire-and-forget write so {@link flush} can wait for it. */
  private track(p: Promise<unknown>): void {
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
    if (!this.store) return;
    for (const term of this.terminals.values()) {
      if (term.unflushed.length === 0) continue;
      const batch = term.unflushed;
      term.unflushed = [];
      // A transcript we couldn't write is not worth failing a command over.
      await this.store.appendTerminalLines(term.logId, batch).catch(outputLost(term, batch.length));
      await this.persist(term);
    }
    // Kills too, not just writes: a kill ends in an `archiveOnClose`, so a
    // `flush()` that ignored them would return before the row it is responsible
    // for had been written. Looped, not a single await, because tracked work
    // can start more of it (a kill queues an archive; a purge kills then
    // deletes) and settling the set captured on entry would miss that.
    while (this.pendingWrites.size > 0 || this.pendingKills.size > 0) {
      await Promise.allSettled([...this.pendingWrites, ...this.pendingKills]);
    }
  }

  /** Write this terminal's row. Best-effort; the shell is unaffected either way. */
  private async persist(term: Terminal): Promise<void> {
    if (!this.store) return;
    await this.store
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
    if (!this.store) return;
    try {
      for (const rec of await this.store.listTerminalRecords()) {
        if (this.terminals.has(rec.id)) continue;
        this.archived.set(rec.id, rec);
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
  async sweep(nowMs = this.now()): Promise<{ pruned: number; dropped: number }> {
    if (!this.store) return { pruned: 0, dropped: 0 };
    const cutoff = nowMs - this.retentionMs;
    let pruned = 0;
    let dropped = 0;
    let records: TerminalRecord[];
    try {
      records = await this.store.listTerminalRecords();
    } catch (err) {
      flushLog.warn("terminal roster unreadable, nothing pruned", { err });
      return { pruned: 0, dropped: 0 };
    }
    for (const rec of records) {
      const live = this.terminals.get(rec.id);
      if (!live && rec.lastActivityAt < cutoff) {
        await this.store.deleteTerminalRecord(rec.id).catch(flushLog.fallback(null, "expired terminal not deleted", { chatId: rec.chatId, terminalId: rec.id }));
        this.archived.delete(rec.id);
        this.bus.publish({
          type: "terminal-closed",
          terminalId: rec.id,
          chatId: rec.chatId,
        });
        dropped += 1;
        continue;
      }
      const { lines, bytes } = await this.store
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
        this.archived.set(rec.id, next);
        await this.store.saveTerminalRecord(next).catch(flushLog.fallback(null, "terminal record not saved", { chatId: rec.chatId, terminalId: rec.id }));
      }
    }
    return { pruned, dropped };
  }

  /**
   * The backend's transport went quiet. The shell is NOT ended — the command
   * may well still be running over there — so core waits, with the running
   * command's deadline paused, and shows the shell as stalled.
   */
  private onStall(term: Terminal, info?: TerminalStallInfo): void {
    if (term.status !== "live") return;
    const raw = (info as { detail?: unknown } | undefined)?.detail;
    const detail = typeof raw === "string" && raw.trim() ? raw.trim() : term.stall?.detail;
    const first = !term.stall;
    term.stall = { since: term.stall?.since ?? this.now(), ...(detail ? { detail } : {}) };
    if (term.location && (term.location.state === "ready" || term.location.state === "stalled")) {
      term.location = {
        ...unstalled(term.location),
        state: "stalled",
        stalledSince: term.stall.since,
        ...(detail ? { stalled: detail } : {}),
      };
    }
    if (first) {
      this.record(
        term,
        "stderr",
        `[dispatch] ${labelOf(term)} stopped answering${detail ? ` (${detail})` : ""}; waiting for it. ` +
          `A running command's timeout is paused meanwhile.`,
      );
      term.pending?.pause?.();
    }
    this.publishUpdate(term);
  }

  /** The transport answers again after a stall. */
  private onResume(term: Terminal): void {
    const stall = term.stall;
    if (!stall || term.status !== "live") return;
    term.stall = undefined;
    if (term.location?.state === "stalled") term.location = unstalled(term.location);
    this.record(term, "stderr", `[dispatch] ${labelOf(term)} is answering again, after ${seconds(this.now() - stall.since)}.`);
    term.pending?.resume?.();
    this.publishUpdate(term);
  }

  /** How the shell a reopened name replaces ended, for the respawn notice. */
  private endedHow(term: Terminal): string {
    return term.exitReason ? endedPhrase(term, term.exitReason) : "exited";
  }

  private onExit(term: Terminal, reason?: TerminalExitReason): void {
    if (term.status === "exited") {
      // A reason that arrives after something else already ended the shell
      // (a handle that errors, THEN exits with why) can no longer change a
      // result that has resolved, but the respawn notice and the panel should
      // still tell the truth.
      if (reason && !term.exitReason) {
        term.exitReason = reason;
        if (this.terminals.get(term.id) === term) this.publishUpdate(term);
      }
      return;
    }
    term.status = "exited";
    term.busy = false;
    term.updatedAt = this.now();
    this.inFlight.settleRuns(term);
    if (reason) term.exitReason = reason;
    // An exited shell is not "stalled" any more, whatever it was a moment ago.
    if (term.stall) {
      term.stall = undefined;
      if (term.location?.state === "stalled") term.location = unstalled(term.location);
    }
    // Said in the transcript too: the human watching the panel otherwise sees
    // a shell that simply stopped.
    if (reason && reason.kind !== "exited") {
      this.record(term, "stderr", `[dispatch] This shell ${endedPhrase(term, reason)}. The next command starts a new one.`);
    }
    // Resolve any in-flight run so a caller never hangs on a dead shell — or on
    // a `beforeRun` preparing a command for a shell that is no longer there.
    if (term.pending) {
      term.pending.resolve({ exitCode: null, cwd: term.cwd, exited: true });
    }
    term.hookStop?.();
    this.publishUpdate(term);
    void this.flush().catch(flushLog.swallow("terminal output flush failed", undefined, { every: 60_000 }));
  }

  /* ----------------------------------------------------------- teardown */

  /**
   * Kill + forget ONE shell. `killChat` is chat-wide teardown; this is the
   * single-shell door a human needs, because a person who can open shells from
   * the UI can also reach the per-chat cap, and without this the only way back
   * under it would be to delete the chat.
   */
  kill(terminalId: string): boolean {
    return this.killAndWait(terminalId) !== undefined;
  }

  /**
   * {@link kill}, returning a promise that settles once the shell's tree-kill
   * has FINISHED (undefined when there was no such shell). The chat reap needs
   * it: what it does next is check which processes survived, and asking that
   * while `taskkill /T` is still walking the tree reports every one of them.
   */
  killAndWait(terminalId: string): Promise<void> | undefined {
    const term = this.terminals.get(terminalId);
    if (!term) return undefined;
    this.terminals.delete(terminalId);
    // Whatever it was running is over as far as anyone holding a lock is
    // concerned — the shell is going, and nothing more will be written to it
    // — except a run whose `afterRun` is still syncing, which ends when that does.
    this.inFlight.settleRuns(term, true);
    // A command still in `beforeRun` must not be written to a shell being
    // closed; its caller hears "Terminal has exited." now, not after the kill.
    term.hookStop?.();
    // Killing the shell does NOT discard what it printed. The row moves to the
    // archive and the transcript stays readable until retention takes it —
    // "close the terminal" and "forget what the build said" are different asks,
    // and conflating them is what made a failed run unrecoverable.
    //
    // Archived AFTER the process is actually dead, not alongside the kill. The
    // shell is off `this.terminals` from the line above and `flush()` only
    // walks the terminals it still holds, so anything the shell prints while
    // the tree-kill is in flight lands in a `term.unflushed` nothing else will
    // ever drain. Waiting means those lines are in the batch instead — and
    // they are the interesting ones, since they are what it said on the way
    // out.
    const killed = this.killProc(term);
    this.trackKill(killed.then(() => this.archiveOnClose(term)));
    this.bus.publish({ type: "terminal-closed", terminalId: term.id, chatId: term.chatId });
    return killed;
  }

  /** Flush a closed shell's tail and keep its row as an archived one. */
  private async archiveOnClose(term: Terminal): Promise<void> {
    if (!this.store) return;
    const batch = term.unflushed;
    term.unflushed = [];
    if (batch.length) await this.store.appendTerminalLines(term.logId, batch).catch(outputLost(term, batch.length));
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
      updatedAt: this.now(),
      lastActivityAt: term.lastActivityAt,
      lines: term.lines,
      bytes: term.bytes,
    };
    this.archived.set(rec.id, rec);
    await this.store.saveTerminalRecord(rec).catch(rowNotSaved(term));
  }

  /** Forget a shell AND its transcript outright (an explicit "delete this"). */
  async purge(terminalId: string): Promise<void> {
    this.kill(terminalId);
    this.archived.delete(terminalId);
    await this.store?.deleteTerminalRecord(terminalId).catch(flushLog.fallback(null, "terminal record not deleted", { terminalId }));
  }

  /**
   * Kill + forget every terminal owned by a chat (chat deleted / teardown).
   * Resolves once every tree-kill has finished; callers that don't care can
   * ignore the promise, exactly as they ignored the old `void`.
   */
  killChat(chatId: string): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const [key, term] of [...this.terminals.entries()]) {
      if (term.chatId !== chatId) continue;
      const killed = this.killAndWait(key);
      if (killed) waits.push(killed);
    }
    return Promise.all(waits).then(() => undefined);
  }

  /**
   * Live shells sitting at an empty prompt since before `cutoff`: nothing
   * running in them (not `busy`, not holding a `background` command, no run in
   * flight), and no output or command since.
   *
   * CANDIDATES, not a verdict. A shell can be idle by this definition while a
   * process it started with `Start-Process` or `&` still runs under it — the
   * reaper checks the process tree before it kills anything.
   */
  idleShells(cutoff: number): { terminalId: string; chatId: string; name: string; pid: number }[] {
    const out: { terminalId: string; chatId: string; name: string; pid: number }[] = [];
    for (const t of this.terminals.values()) {
      const pid = t.proc.pid;
      if (t.status !== "live" || t.busy || t.background || t.pending) continue;
      if (typeof pid !== "number" || pid <= 0) continue;
      if (t.lastActivityAt >= cutoff) continue;
      out.push({ terminalId: t.id, chatId: t.chatId, name: t.name, pid });
    }
    return out;
  }

  /**
   * REAP: get the tail of every shell onto disk, then kill every one of them.
   *
   * This is the awaitable form of {@link dispose}, and the one every stop path
   * should use. Two things it guarantees that `dispose()` cannot:
   *
   *   1. THE TAIL LANDS. Output is written behind a 1s timer, so a shell that
   *      printed the reason it is dying — the port conflict, the stack trace —
   *      loses exactly that in a fire-and-forget teardown. `flush()` is a real
   *      barrier, so awaiting this means the transcript agrees with what was on
   *      screen.
   *   2. THE ROWS ARCHIVE. `kill()` keeps each transcript readable rather than
   *      dropping the shell on the floor; reaping is about PROCESSES, never
   *      about forgetting output.
   *
   * Idempotent — a second call finds nothing to do — so the belt-and-braces
   * callers on the shutdown path can't double-charge for it.
   */
  async reap(): Promise<number> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    // BEFORE the kills: a killed shell's stdout never arrives, so anything not
    // yet buffered is gone either way — but everything already buffered has to
    // get out while there is still a process to write it.
    await this.flush().catch(flushLog.swallow("terminal output flush failed"));
    const ids = [...this.terminals.keys()];
    for (const id of ids) this.kill(id);
    // Wait for the tree walks to COMPLETE. `taskkill /T` is a spawned process,
    // so returning before it has run means returning before anything died —
    // and the caller's next move is usually to exit, taking the pending walk
    // with it. This is what makes "the port is free" true on return.
    while (this.pendingKills.size > 0) {
      await Promise.allSettled([...this.pendingKills]);
    }
    // The kills queued their own archive writes. Wait for those too, or the
    // process can exit between "row archived in memory" and "row on disk".
    await this.flush().catch(flushLog.swallow("terminal output flush failed"));
    return ids.length;
  }

  /**
   * Kill every terminal, synchronously (process teardown).
   *
   * Kept for the callers that genuinely cannot await — Fastify's `onClose` runs
   * behind three slower awaits and a grace timer that can cut it off, which is
   * why {@link reap} exists and runs FIRST. This stays as the backstop for a
   * teardown that reached here anyway.
   */
  dispose(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    // Fire-and-forget: teardown can't await, but the queued tail is usually the
    // most interesting part of the transcript — it's what was on screen when
    // whatever prompted the shutdown happened.
    void this.flush().catch(flushLog.swallow("terminal output flush failed", undefined, { every: 60_000 }));
    // `killProc` never rejects (see its docblock), so floating it here is safe —
    // and floating is all a synchronous teardown can do. `reap()` is the caller
    // that gets to wait for the trees to actually go.
    for (const term of this.terminals.values()) void this.killProc(term);
    this.terminals.clear();
  }

  /**
   * Kill a shell AND everything it started.
   *
   * `proc.kill()` alone only reaps the powershell: a shell that launched a dev
   * server leaves that server holding its port, which is precisely the orphan
   * the Ports & processes panel was built to clean up after. So tree-kill by
   * pid (same primitive RunnerService uses), and keep `proc.kill()` as the
   * fallback for a shell with no pid — every test fake, and any spawn that
   * failed before the OS gave it one.
   *
   * ── The ORDER is the whole thing ────────────────────────────────────────────
   * These two used to run back to back, tree-kill first: `tree-kill` SPAWNS
   * `taskkill /pid <pid> /T /F` and reports through a callback, so it had not
   * even started when the `proc.kill()` on the next line ran `TerminateProcess`
   * on the shell. Windows then reparents the shell's children, and a `/T` walk
   * that arrives at a dead parent finds nothing to descend into. The dev server
   * survived every kill, every dispose and every shutdown.
   *
   * Measured 2026-08-17: a background shell started `node …listen(4455)`; after
   * a clean `POST /api/shutdown` the powershell was gone and node was still
   * listening on 4455. So the direct kill now waits for the tree walk to
   * finish, and is belt-and-braces rather than a race against it.
   */
  private killProc(term: Terminal): Promise<void> {
    const hardKill = (): void => {
      try {
        term.proc.kill();
      } catch {
        /* already dead */
      }
    };
    const pid = term.proc.pid;
    if (typeof pid === "number" && pid > 0) {
      try {
        // Never rejects: both arms of `then` are `hardKill`, so a killTree that
        // fails still gets the direct kill and still settles. Callers can
        // therefore chain onto it without a second error path.
        return Promise.resolve(this.killTree(pid)).then(hardKill, hardKill);
      } catch {
        /* a killTree that threw synchronously — fall through */
      }
    }
    hardKill();
    return Promise.resolve();
  }

  /** Remember an in-flight tree-kill so {@link reap} can wait for it. */
  private trackKill(p: Promise<unknown>): void {
    const done = p.catch(() => {});
    this.pendingKills.add(done);
    void done.finally(() => this.pendingKills.delete(done));
  }

  /* -------------------------------------------------------- introspection */

  /** Shells this process owns. Live-only — `catalog()` is the fuller view. */
  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((t) => this.view(t));
  }

  listChat(chatId: string): TerminalInfo[] {
    return this.list().filter((t) => t.chatId === chatId);
  }

  /**
   * The CATALOG: this process's shells plus every archived row, filtered by the
   * shared registry predicate — the same one the REST route parses and the
   * Workspace view drives its controls from, so "what the modal shows" and "what
   * an agent's `list` returns" cannot disagree.
   *
   * Ordering is the query's now (default: most-recently-active first) rather
   * than a `.sort()` bolted on here, so the caller can ask for something else
   * and get it.
   */
  catalog(query: RegistryQuery): TerminalInfo[] {
    const all = [
      ...this.list(),
      ...[...this.archived.values()]
        .filter((r) => !this.terminals.has(r.id))
        .map((r) => this.archivedView(r)),
    ];
    return applyRegistryQuery(all, query, {
      text: (t) => [t.name, t.cwd, t.lastCommand],
      touchedAt: (t) => t.lastActivityAt ?? t.updatedAt ?? t.createdAt,
      createdAt: (t) => t.createdAt,
      name: (t) => t.name,
      origin: (t) => t.origin,
      facets: {
        // Deliberately the same bar as `isActiveTerminal` in
        // packages/client/src/stores/terminals.ts, and narrower than "live":
        // a shell stays live for the rest of the chat after its one `npm
        // install` finished, so filtering on liveness returns mostly idle
        // prompts. If that definition changes, change it in both places.
        active: (t) => t.status === "live" && Boolean(t.busy || t.background),
        archived: (t) => Boolean(t.archived),
      },
    });
  }

  /**
   * Kill every LIVE shell the query selects, and report what went.
   *
   * The selection runs through `catalog()`, so this reaps exactly the rows the
   * Workspace view is showing when a human presses the button — including its
   * scope invariants: `scope: "chat"` with no `chatId` selects nothing rather
   * than quietly widening to every shell on the machine, which is the one
   * mistake a bulk kill must not make.
   *
   * `kill()`, never `purge()`: each row archives and its transcript stays
   * readable. Reclaiming a port and forgetting what the dev server printed on
   * its way out are different asks.
   */
  killMatching(query: RegistryQuery): { killed: number; ids: string[] } {
    const ids = this.catalog(query)
      .filter((t) => t.status === "live" && !t.archived)
      .map((t) => t.id);
    const killed = ids.filter((id) => this.kill(id));
    return { killed: killed.length, ids: killed };
  }

  /**
   * Retained scrollback for a terminal (reconnect hydration).
   *
   * In-memory for a live shell — that buffer is the freshest and is capped for a
   * reason. For an archived one it comes off disk, which is the whole point of
   * persisting it: a shell whose process is long gone can still be read.
   */
  async scrollback(
    terminalId: string,
    opts: { tail?: number; since?: number; q?: string; stream?: TerminalLine["stream"] } = {},
  ): Promise<TerminalLine[]> {
    const live = this.terminals.get(terminalId);
    if (live) return filterLines(live.scrollback, opts);
    const rec = this.archived.get(terminalId);
    if (!rec || !this.store) return [];
    try {
      return await this.store.readTerminalLines(rec.logId, opts);
    } catch {
      return [];
    }
  }

  /**
   * The last `lines` of a named shell's output — how the agent reads a command
   * it backgrounded. Without this a background start would be write-only: the
   * output goes to the Terminals tab, which the agent cannot see.
   *
   * `grep`/`since`/`stream` exist because a watcher's tail is mostly noise: the
   * question is almost always "did it print an error since I last looked", and
   * answering it by returning 50 lines and hoping wastes a turn.
   */
  async tail(
    chatId: string,
    name: string,
    lines = 50,
    opts: { q?: string; since?: number; stream?: TerminalLine["stream"] } = {},
  ): Promise<{ output: string; found: boolean }> {
    const id = terminalKey(chatId, name.trim() || "main");
    if (!this.terminals.has(id) && !this.archived.has(id)) {
      return { output: "", found: false };
    }
    const n = Math.max(1, Math.min(lines, this.scrollbackCap));
    // Window AFTER dropping the echoed commands, so `lines: 50` means fifty
    // lines of OUTPUT rather than fifty rows of which some are the input.
    const rows = (await this.scrollback(id, opts)).filter((l) => l.stream !== "command");
    return {
      output: rows.slice(-n).map((l) => l.chunk).join("\n"),
      found: true,
    };
  }

  /**
   * Live shell pids, with the chat that owns them — the roots `ProcessService`
   * walks DOWN from to attribute a listener on any port to a chat. A shell whose
   * spawn never got a pid is simply absent (nothing to attribute through).
   */
  livePids(): { chatId: string; name: string; terminalId: string; pid: number }[] {
    const out: { chatId: string; name: string; terminalId: string; pid: number }[] = [];
    for (const t of this.terminals.values()) {
      const pid = t.proc.pid;
      if (t.status === "live" && typeof pid === "number" && pid > 0) {
        out.push({ chatId: t.chatId, name: t.name, terminalId: t.id, pid });
      }
    }
    return out;
  }

  private view(t: Terminal): TerminalInfo {
    return {
      id: t.id,
      chatId: t.chatId,
      projectId: t.projectId,
      origin: t.origin,
      name: t.name,
      cwd: t.cwd,
      status: t.status,
      busy: t.busy,
      lastCommand: t.lastCommand,
      lastExitCode: t.lastExitCode,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      lastActivityAt: t.lastActivityAt,
      lines: t.lines,
      bytes: t.bytes,
      ...(t.background ? { background: t.background } : {}),
      ...(typeof t.proc.pid === "number" ? { pid: t.proc.pid } : {}),
      ...(t.location ? { location: t.location } : {}),
      ...(t.exitReason ? { exitReason: t.exitReason } : {}),
    };
  }

  /** A row with no process behind it: readable, marked, never `busy`. */
  private archivedView(r: TerminalRecord): TerminalInfo {
    return {
      id: r.id,
      chatId: r.chatId,
      projectId: r.projectId,
      origin: r.origin,
      name: r.name,
      cwd: r.cwd,
      status: "exited",
      archived: true,
      lastCommand: r.lastCommand,
      lastExitCode: r.lastExitCode,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastActivityAt: r.lastActivityAt,
      lines: r.lines,
      bytes: r.bytes,
    };
  }

  private publishUpdate(term: Terminal): void {
    // Every change to `busy` is published through here, so this is where a run
    // is noticed ending — whichever of the half-dozen ways freed the shell.
    this.inFlight.settleRuns(term);
    this.bus.publish({ type: "terminal-update", terminal: this.view(term) });
  }

  /* ------------------------------------------- runs, and background endings */

  /** Every run a managed shell has taken that is not over yet, on any location. */
  runs(filter?: TerminalRunFilter): TerminalRunInFlight[] {
    return this.inFlight.runs(filter);
  }
  /** Hear every run start and end. Returns the unsubscribe. A throwing listener is isolated. */
  onRun(fn: (e: TerminalRunEvent) => void): () => void {
    return this.inFlight.onRun(fn);
  }

  /** Hear every `background` command end, after its {@link waitForBackground} callers. Returns the unsubscribe. */
  onBackgroundEnd(fn: (e: BackgroundEnd) => void): () => void {
    return this.background.onBackgroundEnd(fn);
  }
  /**
   * Resolve when the `background` command holding `chatId`'s terminal `name` ends, or at once with
   * `null` when that terminal holds none, or when `signal` aborts.
   */
  waitForBackground(chatId: string, name: string, signal?: AbortSignal): Promise<BackgroundEnd | null> {
    return this.background.waitForBackground(chatId, name, signal);
  }
  /** The `background` command a chat's terminal holds right now, if any. */
  backgroundOf(chatId: string, name: string): { command: string; since: number } | undefined {
    return this.background.backgroundOf(chatId, name);
  }
}

/** Apply the same line filters in memory that the store applies on disk. */
function filterLines(
  lines: TerminalLine[],
  opts: { tail?: number; since?: number; q?: string; stream?: TerminalLine["stream"] },
): TerminalLine[] {
  let out = lines;
  if (opts.since !== undefined) out = out.filter((l) => l.ts >= opts.since!);
  if (opts.stream) out = out.filter((l) => l.stream === opts.stream);
  if (opts.q) {
    const needle = opts.q.toLowerCase();
    out = out.filter((l) => l.chunk.toLowerCase().includes(needle));
  }
  return opts.tail && opts.tail > 0 ? out.slice(-opts.tail) : out.slice();
}

