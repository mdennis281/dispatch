/**
 * The shell under a terminal, and how core talks to it: the process surface a
 * terminal needs (a real child, a backend's handle or a test's fake), the default
 * spawn, and the two writes every command is made of. The header of `../terminal.ts`
 * says why this is a piped shell and not a pty.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import treeKill from "tree-kill";
import type { TerminalStallInfo } from "@dispatch/shared";
import { logger } from "../../log.js";

const spawnLog = logger("terminals");

/** The minimal writable-stdin stream surface we drive. */
export interface ShellStdin {
  write(chunk: string): void;
  end?(): void;
  /**
   * Optional because the test fakes are plain objects, but a REAL stdin is an
   * emitter that reports EPIPE / ERR_STREAM_DESTROYED asynchronously — and an
   * unlistened 'error' event is an uncaught exception that kills the server.
   */
  on?(event: "error", listener: (err: Error) => void): void;
}

/** The minimal readable stream surface we consume (stdout/stderr). */
export interface ShellReadable {
  on(event: "data", listener: (chunk: Buffer | string) => void): void;
}

/** The minimal child-process surface TerminalService depends on (real or fake). */
export interface ShellProcess {
  stdin: ShellStdin;
  stdout: ShellReadable;
  stderr: ShellReadable;
  kill(signal?: string): void;
  /**
   * `reason` is a {@link TerminalExitReason} from a backend handle — or, from a
   * real ChildProcess, the signal NAME string Node passes there. Only an
   * object with a `kind` counts (see `exitReasonOf`).
   */
  on(event: "exit", listener: (code: number | null, reason?: unknown) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  /** Backend handles only (see `TerminalBackendHandle`); a local shell never emits them. */
  on(event: "stalled", listener: (info?: TerminalStallInfo) => void): void;
  on(event: "resumed", listener: () => void): void;
  /**
   * Present on a real child process; absent on the test fakes. It is the handle
   * everything downstream hangs off — `ProcessService` walks the process table
   * DOWN from it to attribute a stray listener to this chat, and `kill()` tree-
   * kills it. Without it we could only kill the shell itself and would leave the
   * dev server it started running (the exact orphan this service exists to stop).
   */
  pid?: number;
}

/**
 * Factory for a shell process rooted at `cwd`. Defaults to piped PowerShell.
 * `env` overlays the server's environment (the chat's ssh-agent, today).
 */
export type SpawnShell = (cwd: string, env?: Record<string, string>) => ShellProcess;

/**
 * Which shell this platform drives, and how to ask it for the sentinel.
 *
 * Both shells execute a piped stdin INCREMENTALLY, line by line, which is what
 * the whole design rests on; both keep cwd and env across writes because they
 * are one live process. `bash` over `$SHELL` on purpose: zsh is the macOS
 * default and reads a pipe just as well, but the probe below is written once
 * and bash is the one shell present on every macOS and Linux box this can
 * land on (`sh` only as the last resort, where `$?` and `printf` still hold).
 */
export type ShellFlavour = "powershell" | "posix";
export const shellFlavour: ShellFlavour = process.platform === "win32" ? "powershell" : "posix";

/** Default shell: a persistent, stdin-piped PowerShell or bash (see file header). */
export const defaultSpawnShell: SpawnShell = (cwd, overlay) => {
  const env = overlay ? { ...process.env, ...overlay } : process.env;
  const child = shellFlavour === "powershell"
    ? nodeSpawn("powershell.exe", ["-NoLogo", "-NoProfile", "-Command", "-"], { cwd, windowsHide: true, env })
    : nodeSpawn(posixShell(), [], { cwd, env });
  // Most failures Node does not throw: it hands back a child without a pid and emits the
  // error a tick later. Taken for a shell, a terminal in a deleted worktree ended without
  // a word, and one standing in for a plugin's machine had just said it was running here.
  if (child.pid === undefined) {
    child.on("error", (err) => spawnLog.warn("local shell not started", { cwd, err }));
    throw new Error(whyNoShell(child, cwd));
  }
  return child as unknown as ShellProcess;
};

/** Why `child` never started. Node's own reason comes too late, and is ENOENT for a missing folder and program alike. */
function whyNoShell(child: ChildProcess, cwd: string): string {
  // Only EMFILE and ENFILE leave it without streams.
  if (!child.stdout) return "the host has too many open files";
  if (!existsSync(cwd)) return `the folder ${cwd} does not exist`;
  return `${child.spawnfile} could not be started (the server log has the error)`;
}

/** `bash` where it exists, else `sh`. Resolved per spawn: PATH can change. */
function posixShell(): string {
  const dirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const name of ["bash", "sh"]) {
    for (const dir of dirs) {
      try {
        if (statSync(join(dir, name)).isFile()) return join(dir, name);
      } catch {
        /* not here */
      }
    }
  }
  return "/bin/sh";
}

/**
 * What the probe prints on stderr, before its line on stdout. The two streams
 * arrive separately, so a command's last error could land after its stdout
 * marker and be missing from its result. Not a digit after the `|`, so that no
 * reader takes it for the marker line itself where a shell merges the streams.
 */
export function stderrEnd(marker: string): string {
  return `${marker}|stderr`;
}

/** Finds a {@link stderrEnd} line; its first group is the marker. */
export const STDERR_END = /(CMTERMSENTINEL_[A-Za-z0-9_-]+)\|stderr$/;

/**
 * The probe line for one flavour: prints `<marker>|<exit>|<ok>|<cwd>` on
 * stdout right after the command, so `onLine` can resolve the run, and before
 * it {@link stderrEnd} on stderr. Exported for the unit tests, which drive a
 * fake shell and only need the text.
 */
export function probeLine(marker: string, flavour: ShellFlavour = shellFlavour): string {
  if (flavour === "powershell") {
    // Capture $?/$LASTEXITCODE before anything else can change them — the
    // stdin restore included (see `commandWrite`).
    // `[Console]::Out.Flush` is implicit for Write-Output; the piped shell
    // flushes per line.
    return (
      `$__cm_ok = $?; $__cm_ec = $LASTEXITCODE; ${PS_STDIN_RESTORE}; ` +
      `try { [Console]::Error.WriteLine("${stderrEnd(marker)}") } catch { }; ` +
      `Write-Output ("${marker}|" + $(if ($null -ne $__cm_ec) { $__cm_ec } ` +
      `elseif ($__cm_ok) { 0 } else { 1 }) + "|" + $__cm_ok + "|" + $PWD.Path)`
    );
  }
  // `$?` first, on the same line, before any other command can overwrite it.
  // `True`/`False` to match PowerShell's `$?` spelling, so the parser is one.
  return (
    `__cm_ec=$?; printf '%s\\n' '${stderrEnd(marker)}' >&2; printf '%s|%s|%s|%s\\n' '${marker}' "$__cm_ec" ` +
    `"$([ "$__cm_ec" -eq 0 ] && echo True || echo False)" "$PWD"`
  );
}

/**
 * The PowerShell half of {@link commandWrite}: a kernel32 helper that points
 * the process's standard-input handle somewhere else and back. One line of C#
 * inside a single-quoted PowerShell string, so it may contain no `'`. Every
 * call is caught, because a stdin that cannot be moved must never fail the
 * command.
 *
 * `Detach` → NUL: the command reads EOF. `Hold` → a pipe nobody ever writes
 * to, whose write end this process keeps: the command reads nothing and never
 * EOF (see `commandWrite` on background runs). `Restore` closes whichever it was.
 */
const PS_STDIN_TYPE = "DispatchTerminal.Stdin";
const PS_STDIN_CS = [
  "using System; using System.Runtime.InteropServices;",
  "namespace DispatchTerminal { public static class Stdin {",
  '[DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);',
  '[DllImport("kernel32.dll")] static extern bool SetStdHandle(int n, IntPtr h);',
  '[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
  '[DllImport("kernel32.dll")] static extern bool CreatePipe(out IntPtr r, out IntPtr w, ref SA sa, int size);',
  '[DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr h, int mask, int flags);',
  "[StructLayout(LayoutKind.Sequential)] struct SA { public int n; public IntPtr d; public int inherit; }",
  '[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string f, uint a, uint s, ref SA sa, uint c, uint fl, IntPtr t);',
  "static bool swapped; static IntPtr saved, mine, held;",
  // INHERITABLE: a child inherits the process's std handles, not .NET's.
  "static SA Inheritable() { var sa = new SA(); sa.n = Marshal.SizeOf(sa); sa.inherit = 1; return sa; }",
  "static void Swap(IntPtr h) { mine = h; saved = GetStdHandle(-10); swapped = SetStdHandle(-10, h); }",
  // NUL: GENERIC_READ, share read|write, OPEN_EXISTING.
  "public static void Detach() { Restore(); try { var sa = Inheritable();",
  ' var h = CreateFileW("NUL", 0x80000000, 3, ref sa, 3, 0, IntPtr.Zero); if (h == IntPtr.Zero || h == new IntPtr(-1)) return;',
  " Swap(h); } catch { } }",
  // The write end stays here and out of the child (HANDLE_FLAG_INHERIT off):
  // while this process holds it, a read on the other end waits, never EOF.
  "public static void Hold() { Restore(); try { var sa = Inheritable(); IntPtr r, w;",
  " if (!CreatePipe(out r, out w, ref sa, 0)) return; SetHandleInformation(w, 1, 0); held = w; Swap(r); } catch { } }",
  "public static void Restore() { try { if (swapped) SetStdHandle(-10, saved);",
  " if (mine != IntPtr.Zero) CloseHandle(mine); if (held != IntPtr.Zero) CloseHandle(held); } catch { }",
  " swapped = false; saved = IntPtr.Zero; mine = IntPtr.Zero; held = IntPtr.Zero; }",
  "} }",
].join(" ");
/** Compiles the helper — once per shell, and only on Windows. A failure (constrained language mode) is silent. */
const PS_STDIN_SETUP =
  `try { if (-not ('${PS_STDIN_TYPE}' -as [type]) -and [Environment]::OSVersion.Platform -eq 'Win32NT') ` +
  `{ Add-Type -TypeDefinition '${PS_STDIN_CS}' -ErrorAction Stop } } catch { }`;
// `try` because a locked-down shell may refuse even the type lookup, and that
// must not print an error on every command.
const psStdin = (call: "Detach" | "Hold"): string =>
  `try { if ('${PS_STDIN_TYPE}' -as [type]) { [${PS_STDIN_TYPE}]::${call}() } } catch { }`;
const PS_STDIN_RESTORE = `try { if ('${PS_STDIN_TYPE}' -as [type]) { [${PS_STDIN_TYPE}]::Restore() } } catch { }`;

/**
 * The command as written to the shell, with its stdin cut off from the
 * shell's own.
 *
 * Everything core writes goes down ONE pipe: the command, its probe, then the
 * next command. A program the command started inherited that pipe as its
 * stdin, so anything that reads stdin — `cat` with no file, `ssh`, a `git`
 * credential prompt, `python` with no script, bash's `read` — ate the probe
 * and whatever came after it. The marker never printed, the run sat out its
 * whole timeout, and the agent's NEXT command arrived as that program's input
 * instead of the shell's. Nothing in Dispatch feeds a running command (a run
 * holds its shell until the marker lands, and a backgrounded shell refuses new
 * runs), so a command gets EOF instead.
 *
 * NOT a `background` one. EOF is the signal a watcher like `esbuild --watch`
 * takes to quit, so the dev loop `background: true` exists for died on the
 * spot. A background command gets a stdin that never ends and never carries
 * anything instead — and its probe still has to get past it:
 * - posix: no redirect. The write ends WITHOUT a newline, so the probe (the
 *   next write) finishes the same line. bash reads a whole line before it runs
 *   any of it, so the probe is out of the pipe before the command starts, and
 *   core writes nothing more while the run holds the shell.
 * - PowerShell: `Hold` instead of `Detach` (see {@link PS_STDIN_CS}).
 *
 * - posix: `eval '<command>' </dev/null`. `eval` is a builtin, so `cd` and
 *   `export` persist and `$?` is the command's, and the redirect holds for
 *   everything it runs. It is `eval` and not a `{ …; }` group because a group
 *   is PARSED whole before any of it runs: `shopt -s extglob` on one line and
 *   `ls !(x)` on the next was a syntax error, and a top-level syntax error ends
 *   a non-interactive bash — the shell died with the run. `eval` parses one
 *   command at a time, as the shell reading lines did, and a syntax error in
 *   it (an unclosed quote included) is exit 2 with the shell still alive. The
 *   newline before the closing quote lets a command end in a comment or a `\`.
 * - PowerShell has no redirection for that: a native child inherits the
 *   PROCESS's standard-input handle. So the line before the command points
 *   that handle at NUL, and the probe puts it back once it has read `$?`.
 *   PowerShell's own reading of the pipe is unaffected; it keeps the reader
 *   it opened at start-up. `firstOnShell` adds the helper's compile (~250 ms,
 *   once). Where it can't compile, commands run as they always did.
 *
 * The probe stays a SEPARATE write after this one: backend plugins have told
 * the two apart by the probe's prefix since before `beforeRun` existed.
 */
export function commandWrite(
  command: string,
  flavour: ShellFlavour,
  firstOnShell: boolean,
  background = false,
): string {
  if (flavour === "powershell") {
    const stdin = psStdin(background ? "Hold" : "Detach");
    return `${firstOnShell ? `${PS_STDIN_SETUP}; ` : ""}${stdin}\n${command}\n`;
  }
  // Single-quoted, so nothing in it expands early; a `'` closes, escapes, reopens.
  const quoted = `'${command.replace(/'/g, "'\\''")}\n'`;
  return background ? `eval ${quoted} ; ` : `eval ${quoted} </dev/null\n`;
}

/**
 * Tree-kills a process and every descendant (Windows-safe).
 *
 * Returns a promise where the caller needs to know the tree walk has FINISHED —
 * see the ordering note in `killProc`, where not knowing that was letting a dev
 * server outlive the shell that started it. Allowed to return `void` so a test
 * fake can stay a one-liner.
 */
export type KillTreeFn = (pid: number) => void | Promise<void>;

/** Default: `tree-kill`, same primitive RunnerService and ProcessService use. */
export const defaultKillTree: KillTreeFn = (pid) =>
  new Promise<void>((resolve) => treeKill(pid, "SIGTERM", () => resolve()));
