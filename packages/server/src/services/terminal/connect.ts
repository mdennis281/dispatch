/**
 * Getting a shell for a terminal: resolving which machine the chat's shells belong
 * on, waiting for a plugin to start one there, and what happens when it cannot (a
 * local shell that says so, or none at all). And the other end of it: a machine
 * that is renamed, goes offline or goes away.
 */
import {
  UNREADABLE_TERMINAL_BACKEND_REASON,
  type TerminalBackendFallback, type TerminalExitReason, type TerminalStallInfo,
} from "@dispatch/shared";
import type { EventBus } from "../../bus.js";
import { logger } from "../../log.js";
import type { ShellFlavour, ShellProcess } from "./shell.js";
import { ConnectingShell, type Terminal } from "./state.js";
import { capitalize } from "./text.js";
import {
  DEFAULT_BACKEND_SPAWN_TIMEOUT_MS, MAX_BACKEND_SPAWN_TIMEOUT_MS,
  type TerminalBackendResolution, type TerminalBackendSource, type TerminalLine,
} from "./types.js";

const flushLog = logger("terminals");
const UNREADABLE_SELECTION = "Dispatch could not read which machine this chat's terminals run on";

/** What connecting a shell needs of the service. */
export interface ConnectDeps {
  terminals: ReadonlyMap<string, Terminal>;
  backends?: TerminalBackendSource;
  bus: EventBus;
  /** What a local shell speaks. */
  flavour: ShellFlavour;
  spawnLocal(cwd: string, chatId: string, projectId: string | undefined): ShellProcess;
  record(term: Terminal, stream: TerminalLine["stream"], chunk: string): void;
  publishUpdate(term: Terminal): void;
  onData(term: Terminal, stream: "stdout" | "stderr", chunk: string): void;
  onExit(term: Terminal, reason?: TerminalExitReason): void;
  onStall(term: Terminal, info?: TerminalStallInfo): void;
  onResume(term: Terminal): void;
}

/** The backend a local shell was to stand in for, and why it could not supply one. */
interface UnavailableBackend {
  backendId: string;
  label: string;
  reason: string;
}

export class ShellConnector {
  constructor(private readonly deps: ConnectDeps) {}

  /** Wire a live shell's streams into this terminal. */
  attach(term: Terminal, proc: ShellProcess): void {
    term.proc = proc;
    proc.stdout.on("data", (c) => this.deps.onData(term, "stdout", c.toString()));
    proc.stderr.on("data", (c) => this.deps.onData(term, "stderr", c.toString()));
    // On a BACKEND's handle an error is the transport failing, and it usually
    // arrives BEFORE the `exit` that would have said so — first one wins in
    // `onExit`, so without a reason here a dropped connection still read as a
    // quiet `exit=n/a` (review on #476). A local shell keeps the old meaning.
    const lost = (err: unknown): TerminalExitReason | undefined =>
      term.backend
        ? { kind: "transport-lost", detail: err instanceof Error && err.message ? err.message : "the connection failed" }
        : undefined;
    proc.on("error", (err) => this.deps.onExit(term, lost(err)));
    proc.on("exit", (_code, reason) => this.deps.onExit(term, exitReasonOf(reason)));
    // Only a backend handle emits these; a local child never does, so a local
    // shell's behaviour is untouched by listening.
    proc.on("stalled", (info) => this.deps.onStall(term, info));
    proc.on("resumed", () => this.deps.onResume(term));
    // stdin is its own emitter: writing to a shell that has already died raises
    // EPIPE/ERR_STREAM_DESTROYED ASYNCHRONOUSLY, which the try/catch around the
    // `.write()` calls in `run` cannot see. Unlistened, that 'error' event is an
    // uncaught exception — a dead terminal would have taken the server with it.
    proc.stdin.on?.("error", (err) => this.deps.onExit(term, lost(err)));
  }

  /**
   * Resolve which backend this chat's shell belongs on and bring it up there,
   * falling back to a local shell — loudly — when that is not possible.
   * Never rejects: it IS the terminal's run queue.
   */
  async connect(
    term: Terminal,
    placeholder: ConnectingShell,
    ident: { chatId: string; projectId?: string },
    cwd: string,
    location?: string,
  ): Promise<void> {
    // Closed while connecting: `kill()` already took it off the map. Detached
    // (its backend went away) leaves it ON the map, and that one must end as an
    // exited shell rather than sit forever behind a placeholder.
    const abandoned = (): boolean => {
      if (!placeholder.killed) return false;
      if (this.deps.terminals.get(term.id) === term) this.deps.onExit(term);
      // The commands waiting for this shell go next, and one that found it still
      // "live" started: its updates put the closed terminal back in the panel.
      else term.status = "exited";
      return true;
    };
    let res: TerminalBackendResolution;
    try {
      res = await this.deps.backends!.resolve(ident, location);
    } catch (err) {
      // The selection could not be read (a locked or corrupt chat row), so this chat may be
      // pinned to a sandbox or another OS. Opening a local shell, as this used to, ran the
      // agent's commands on the host. `location: "local"` never gets here and still works.
      flushLog.warn("terminal location unreadable, no shell started", { chatId: term.chatId, err });
      if (!abandoned()) this.cannotStart(term, cwd, "refuse", location, location ?? "", UNREADABLE_SELECTION);
      return;
    }
    if (abandoned()) return;
    term.placement = res.requested;

    if (!res.backend) {
      if (res.offline) {
        this.cannotStart(term, cwd, res.fallback, res.requested, res.label ?? res.requested, res.offline);
      } else if (res.missing) {
        const label = res.label ?? res.requested;
        const named = label === res.requested ? `"${res.requested}"` : `"${res.requested}" (${label})`;
        this.cannotStart(
          term,
          cwd,
          res.fallback,
          res.requested,
          label,
          res.unreadable
            ? `the terminal backend ${named} is not one this version can use: ${UNREADABLE_TERMINAL_BACKEND_REASON}`
            : `the terminal backend ${named} is not installed, or its plugin is switched off`,
        );
      } else {
        const local = this.startLocal(term, cwd);
        if (local) this.attach(term, local);
      }
      return;
    }

    const backend = res.backend;
    // The label in force, not the registration's: `updateBackend` renames in place.
    const label = res.label ?? backend.label;
    term.location = { backend: backend.id, label, state: "connecting" };
    this.deps.record(term, "stderr", `[dispatch] Starting a shell on ${label}…`);
    this.deps.publishUpdate(term);

    const timeoutMs = Math.min(
      MAX_BACKEND_SPAWN_TIMEOUT_MS,
      Math.max(1_000, backend.spawnTimeoutMs ?? DEFAULT_BACKEND_SPAWN_TIMEOUT_MS),
    );
    let handle: ShellProcess;
    let remoteCwd: string | undefined;
    try {
      const spawned = Promise.resolve().then(
        () =>
          backend.spawn({
            chatId: ident.chatId,
            projectId: ident.projectId,
            name: term.name,
            cwd,
            repoPath: res.repoPath,
            ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
            ...(res.branch ? { branch: res.branch } : {}),
            signal: placeholder.abort.signal,
          }) as Promise<ShellProcess>,
      );
      const raw = await settleWithin(spawned, timeoutMs, placeholder.abort, (cut) => {
        term.cutConnect = cut;
      });
      // A backend reached through another plugin's API goes inert, not
      // throwing, once that plugin goes down (shared `createPluginMembrane`):
      // its `spawn` then hands back `undefined`, and reading `.cwd` off that
      // made the human's notice a TypeError.
      if (!raw || typeof raw !== "object") throw new Error("it handed back no shell");
      const declared = (raw as { cwd?: unknown }).cwd;
      remoteCwd = typeof declared === "string" && declared ? declared : undefined;
      handle = withoutPid(raw);
    } catch (err) {
      term.cutConnect = undefined;
      if (abandoned()) return;
      const why = err instanceof Error ? err.message : String(err);
      // Relabelled while connecting? Say the name the human sees now.
      const current = term.location?.label ?? label;
      this.cannotStart(
        term,
        cwd,
        res.fallback ?? backend.fallback,
        backend.id,
        current,
        `${current} could not start a shell: ${why}`,
      );
      return;
    }
    term.cutConnect = undefined;
    if (abandoned()) {
      try {
        handle.kill();
      } catch {
        /* already gone */
      }
      return;
    }
    term.flavour = backend.shell === "powershell" ? "powershell" : "posix";
    term.backendId = backend.id;
    term.backend = backend;
    if (remoteCwd) term.cwd = remoteCwd;
    term.location = { backend: backend.id, label: term.location?.label ?? label, state: "ready" };
    term.notice = res.note;
    this.attach(term, handle);
    this.deps.publishUpdate(term);
  }

  /** The backend could not supply a shell: fall back or refuse, as its policy says. */
  private cannotStart(
    term: Terminal,
    cwd: string,
    policy: TerminalBackendFallback | undefined,
    backendId: string | undefined,
    label: string,
    reason: string,
  ): void {
    if (policy === "refuse" || !backendId) this.refuse(term, backendId, label, reason);
    else this.fallBack(term, cwd, backendId, label, reason);
  }

  /**
   * Start NOTHING in place of a backend that refuses a local fallback, end the
   * terminal, and say why everywhere {@link fallBack} would. A Mac's
   * `xcodebuild` or a POSIX `rm -rf` handed to PowerShell on this host is what
   * it prevents; a refused run costs only a retry. The terminal ends EXITED, so
   * the next command on its name opens a fresh one and asks the backend again.
   */
  private refuse(term: Terminal, backendId: string | undefined, label: string, reason: string): void {
    const why = backendId ? `${label} never falls back to a shell on the Dispatch host` : "the Dispatch host may be the wrong machine";
    const text = `${capitalize(reason)}. Nothing was run: ${why}.`;
    if (backendId) term.location = { backend: backendId, label, state: "failed", error: reason };
    term.failure = backendId
      ? `Terminal '${term.name}' did not start on ${label} (\`${backendId}\`): ${reason}. Nothing ran — ` +
        `${label} does not fall back to a local shell. Run the command again to retry ${label}.`
      : `Terminal '${term.name}' did not start: ${reason}. Nothing ran. Run the command again to retry.`;
    this.endUnstarted(term, text);
  }

  /** End a terminal that never got a shell, and say why in it and in the chat. */
  private endUnstarted(term: Terminal, text: string): void {
    this.deps.record(term, "stderr", `[dispatch] ${text}`);
    this.deps.bus.publish({ type: "notice", chatId: term.chatId, level: "error", text: `Terminal '${term.name}': ${text}` });
    this.deps.onExit(term);
  }

  /**
   * Spawn a local shell, or end the terminal and return undefined. A spawn can throw,
   * and nobody awaits `connect` for a terminal opened from the UI: it stayed "live" for
   * good with no shell behind it.
   */
  private startLocal(term: Terminal, cwd: string, insteadOf?: UnavailableBackend): ShellProcess | undefined {
    try {
      return this.deps.spawnLocal(cwd, term.chatId, term.projectId);
    } catch (err) {
      this.localFailed(term, err, insteadOf);
      return undefined;
    }
  }

  /** End a terminal whose local shell could not be spawned, saying why. */
  localFailed(term: Terminal, err: unknown, insteadOf?: UnavailableBackend): void {
    const failed = `the Dispatch host could not start a shell: ${err instanceof Error ? err.message : String(err)}`;
    const reason = insteadOf ? `${insteadOf.reason}, and ${failed}` : failed;
    if (insteadOf) term.location = { backend: insteadOf.backendId, label: insteadOf.label, state: "failed", error: reason };
    term.failure = `Terminal '${term.name}' did not start: ${reason}. Nothing ran. Run the command again to retry.`;
    this.endUnstarted(term, `${capitalize(reason)}. Nothing was run.`);
  }

  /** Bring up a LOCAL shell in place of the backend the chat asked for, and say so everywhere. */
  private fallBack(term: Terminal, cwd: string, backendId: string, label: string, reason: string): void {
    // Before anything says it is running here, because it may not be.
    const local = this.startLocal(term, cwd, { backendId, label, reason });
    if (!local) return;
    const text = `${capitalize(reason)}. This shell is running LOCALLY on the Dispatch host instead.`;
    term.flavour = this.deps.flavour;
    term.location = { backend: backendId, label, state: "fallback", fallback: reason };
    term.notice =
      `WARNING: ${text} Commands in terminal '${term.name}' run on this machine, not on ${label}; ` +
      `close it and open a new one to retry.`;
    this.deps.record(term, "stderr", `[dispatch] ${text}`);
    this.deps.bus.publish({
      type: "notice",
      chatId: term.chatId,
      level: "warn",
      text: `Terminal '${term.name}': ${text}`,
    });
    this.attach(term, local);
    this.deps.publishUpdate(term);
  }

  /**
   * A registered backend's label or status changed. Its shells' rows take the
   * new label — a renamed machine is the same machine, so nothing is
   * restarted. And a spawn still waiting on a backend that just went OFFLINE
   * is cut short now, under its fallback policy, rather than left to time out.
   * A shell already running there is left alone: its own transport reports
   * trouble (`stalled`, `exit`), and an offline flag may be wrong about it.
   */
  backendChanged(backendId: string, change: { label: string; status?: { state: string; detail?: string } }): void {
    for (const term of this.deps.terminals.values()) {
      if (term.status !== "live" || term.location?.backend !== backendId) continue;
      if (term.location.label !== change.label) {
        term.location = { ...term.location, label: change.label };
        this.deps.publishUpdate(term);
      }
      if (change.status?.state === "offline" && term.location.state === "connecting" && term.cutConnect) {
        const detail = change.status.detail ? ` (${change.status.detail})` : "";
        term.cutConnect(`it went offline${detail} while the shell was starting`);
      }
    }
  }

  /**
   * End every shell a backend is serving — its plugin is going away, and with
   * it whatever was carrying the stdio. Each says so in its transcript and ends
   * as an exited shell, so the next command on that name re-resolves (local,
   * or wherever the chat points now) instead of writing into a dead channel.
   * Returns how many it ended.
   */
  detachBackend(backendId: string, reason = "its plugin was switched off"): number {
    let n = 0;
    for (const term of [...this.deps.terminals.values()]) {
      if (term.status !== "live") continue;
      const connectingThere =
        term.location?.backend === backendId && term.location.state === "connecting";
      if (term.backendId !== backendId && !connectingThere) continue;
      n += 1;
      // A placeholder's kill only flags it — `connect` ends it. A live handle
      // whose plugin is gone may never emit `exit`, so end it here, and FIRST:
      // a handle that does emit on `kill()` would otherwise end it with no
      // reason. Whatever was running went with the transport, so its outcome
      // is unknown.
      const proc = term.proc;
      if (proc instanceof ConnectingShell) {
        this.deps.record(term, "stderr", `[dispatch] The terminal backend "${backendId}" went away (${reason}); this shell has ended.`);
      } else {
        this.deps.onExit(term, { kind: "transport-lost", detail: `the terminal backend "${backendId}" went away: ${reason}` });
      }
      try {
        proc.kill();
      } catch {
        /* the backend may already have torn its transport down */
      }
    }
    return n;
  }
}

/**
 * The handle's `exit` reason, if it gave one. Only an object with a known
 * `kind` counts: a real ChildProcess passes the SIGNAL NAME there ("SIGTERM"),
 * and reading that as a reason would turn every local shell's death into a
 * failed command.
 */
function exitReasonOf(raw: unknown): TerminalExitReason | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { kind, detail } = raw as { kind?: unknown; detail?: unknown };
  if (kind !== "exited" && kind !== "transport-lost" && kind !== "killed") return undefined;
  return typeof detail === "string" && detail.trim() ? { kind, detail: detail.trim() } : { kind };
}

/**
 * A backend handle re-shaped so it CANNOT carry a pid. Core reads `pid` as a
 * local process it may tree-kill and walk the process table under; a remote
 * shell's number would name some unrelated process on this machine.
 */
function withoutPid(h: ShellProcess): ShellProcess {
  return {
    stdin: h.stdin,
    stdout: h.stdout,
    stderr: h.stderr,
    kill: (signal?: string) => h.kill(signal),
    // Every event passes through — `stalled` / `resumed` included, which a
    // backend's handle emits through this same `on`.
    on: ((event: "exit" | "error" | "stalled" | "resumed", listener: (...args: never[]) => void) => {
      h.on(event as "exit", listener as (code: number | null) => void);
    }) as ShellProcess["on"],
  };
}

/**
 * `p`, or a rejection once `ms` passes or `abort` fires. Either way the
 * signal is aborted so the backend can stop provisioning, and a handle that
 * arrives LATE is killed rather than leaked — the terminal has already moved
 * on to a local shell and nothing else holds a reference to it.
 */
function settleWithin(
  p: Promise<ShellProcess>,
  ms: number,
  abort: AbortController,
  /** Handed a way to give up early, with a reason — the backend went offline. */
  onCut?: (cut: (why: string) => void) => void,
): Promise<ShellProcess> {
  return new Promise<ShellProcess>((resolve, reject) => {
    let done = false;
    const giveUp = (why: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", onAbort);
      if (!abort.signal.aborted) abort.abort();
      reject(new Error(why));
    };
    const onAbort = (): void => giveUp("the terminal was closed while connecting");
    const timer = setTimeout(() => giveUp(`no shell after ${Math.round(ms / 1000)}s`), ms);
    timer.unref?.();
    abort.signal.addEventListener("abort", onAbort);
    // A handle that lands after a cut is killed below, like one after the timeout.
    onCut?.(giveUp);
    p.then(
      (h) => {
        if (done) {
          try {
            h.kill();
          } catch {
            /* nothing to leak */
          }
          return;
        }
        done = true;
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", onAbort);
        resolve(h);
      },
      (err: unknown) => giveUp(err instanceof Error ? err.message : String(err)),
    );
  });
}
