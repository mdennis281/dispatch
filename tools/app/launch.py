#!/usr/bin/env python3
"""
Start Dispatch and open it in its own PWA window.

── What replaced Electron ──────────────────────────────────────────────────
Dispatch used to ship a branded Electron shell that did two unrelated jobs:
it was a browser window, and it was the server's supervisor. An installed PWA
does the first job better — Chromium gives the app its own window, taskbar
identity and icon, with no 270MB runtime copied per version and no rcedit
stamping. This script does the second, in about 200 lines.

Supervising still matters, and this is the part that is easy to get wrong.
Windows cannot deliver SIGTERM: `os.kill(pid, SIGTERM)` maps to
TerminateProcess, which kills abruptly and runs no handler. The server would
then never reach `services.dispose()` → `runner.stopAll()`, and every subApp
dev server it spawned would be left orphaned holding its port. The server's ONE
graceful path on Windows is the stdin protocol it already speaks
(DISPATCH_IPC=1, see packages/server/src/shutdown.ts) — and that needs a living
parent holding the pipe. So a supervisor process has to exist. It just doesn't
have to be 270MB.

── Lifecycle ───────────────────────────────────────────────────────────────
Closing the PWA window does NOT stop the server, deliberately: the old shell
hid its window on close for exactly this reason, because a reflex Alt-F4 must
not kill a long-running agent. Agents keep working; run with --stop when you
actually mean it.

Usage:
  launch.py                 start if needed, then open the app window
  launch.py --stop          ask the running server to shut down (stops agents)
  launch.py --status        report what is running, and exit
  launch.py --no-window     start the server without opening a window
  launch.py --app-dir DIR   run a checkout instead of the installed payload
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

# ---------------------------------------------------------------- paths
# MIRROR of tools/app/paths.mjs. Keep the two in sync — they are small on
# purpose, and publish.mjs reads the same runtime.json this writes.

EXE_SUFFIX = ".exe" if sys.platform == "win32" else ""
IS_WINDOWS = sys.platform == "win32"

#: Default port. 4318, not the server's own 4319: the installed app has to
#: coexist with a `pnpm dev` instance rather than fight it for a port.
DEFAULT_PORT = 4318
#: How far to scan for a free port before giving up.
PORT_SCAN = 10
#: How long to wait for the server to answer before calling the start failed.
START_TIMEOUT_S = 60
#: How much longer than the SUPERVISOR's deadline the parent waits.
#:
#: The two waits used to be the same 60s, started a fraction of a second apart —
#: so the parent's always expired FIRST. A boot that answered at 59.9s was
#: therefore reported as a failure by the parent while the supervisor went on to
#: write runtime.json and serve happily, and the installer rolled back a healthy
#: install over it. The parent must outlive the child it is waiting on; it now
#: learns of a failure from `Paths.boot_failure` rather than from a clock.
START_GRACE_S = 15
#: How long to give the server to tear down before we stop waiting on it.
#: Matches SHUTDOWN_GRACE_MS in packages/server/src/shutdown.ts, plus slack.
STOP_TIMEOUT_S = 25
#: Exit status that asks for a restart. MIRROR of RESTART_EXIT_CODE in
#: packages/server/src/shutdown.ts.
RESTART_EXIT_CODE = 75
#: The longest a restart can legitimately keep the port dark: the old server's
#: teardown, then the new one's boot, plus slack. A marker older than this
#: belongs to a restart that died, and stops counting as "running".
RESTART_WINDOW_S = STOP_TIMEOUT_S + START_TIMEOUT_S + 15


def desktop_root() -> Path:
    """Root of the installed deployment. DISPATCH_HOME overrides, as in paths.mjs."""
    home = os.environ.get("DISPATCH_HOME")
    if home:
        return Path(home).resolve()
    if IS_WINDOWS:
        local = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData/Local")
    elif sys.platform == "darwin":
        local = str(Path.home() / "Library/Application Support")
    else:
        local = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local/share")
    return Path(local) / "dispatch"


class Paths:
    def __init__(self, root: Path):
        self.root = root
        self.app = root / "app"
        self.data_dir = root / "data"
        self.config_dir = root / "config"
        self.backups = root / "backups"
        self.stamp = root / "current.json"
        self.runtime = root / "runtime.json"
        #: Written by tools/app/upgrade.mjs. Read here only to tell a user whose
        #: payload is missing what actually happened to it.
        self.upgrade_state = root / "upgrade.json"
        #: How `--stop` reaches a supervisor it has no handle on. A sentinel
        #: file is crude, but it is the one channel that works across detached
        #: processes on Windows without opening a control port on localhost.
        self.stop_request = root / "shutdown.request"
        #: Written BY THE SERVER the moment an in-app Restart begins (we hand it
        #: the path as DISPATCH_RESTART_MARKER). Its listener closes long before
        #: it exits, and then the next one takes seconds to boot. Without this,
        #: read_runtime() reads that whole gap as "not running".
        self.restart_marker = root / "restart.marker"
    # Both of the files below are keyed BY PORT, and that is load-bearing rather
    # than decorative. Two starts can overlap against one root — the liveness
    # check in `main` is not atomic, so a double-clicked shortcut can have two
    # instances get as far as `start()` on different ports — and a single shared
    # pair of files makes them lie to each other in both directions: one
    # instance's failure report is read by the other as its own, and the other's
    # pre-spawn cleanup deletes a genuine report before its owner has read it.
    # A port is the one thing that distinguishes the two, and every caller
    # already has it. The count is bounded by PORT_SCAN.

    def boot_log(self, port: int) -> Path:
        """
        The server's own stdout/stderr, for THIS boot on THIS port.

        The supervisor runs detached under pythonw and owns no console, so
        everything node printed used to go to the void — including the
        `[Dispatch] failed to start:` line that says why a boot died. Five
        installs on one machine failed with nothing but a 60s timeout to show
        for it. Truncated per boot, so it never accumulates across runs.
        """
        return self.root / f"boot-{port}.log"

    def boot_failure(self, port: int) -> Path:
        """
        How a DETACHED supervisor reports a failure to the parent that spawned it.

        The parent has no pipe to it and no exit code from it; without this file
        its only evidence is a clock running out, which is indistinguishable
        from a slow boot and reads as the wrong diagnosis.
        """
        return self.root / f"boot-failure-{port}.json"


# ---------------------------------------------------------------- probes


#: The addresses Node reads as "every interface" — mirrors WILDCARD in
#: packages/server/src/start.ts.
WILDCARD_HOSTS = {"0.0.0.0", "::", "::0"}


def bind_host() -> str:
    """The address the server is told to bind: the user's DISPATCH_HOST, else every interface."""
    return os.environ.get("DISPATCH_HOST") or "0.0.0.0"


def local_host() -> str:
    """Where THIS machine reaches the server.

    Loopback under a wildcard bind, which is the default and what every probe
    and URL here assumed when the bind was hard-coded. Under a specific
    DISPATCH_HOST nothing may be listening on 127.0.0.1 at all, and a probe
    there would read a healthy server as dead and roll the install back.
    """
    host = bind_host()
    return "127.0.0.1" if host in WILDCARD_HOSTS else host


def local_url(port: int) -> str:
    host = local_host()
    return f"http://[{host}]:{port}" if ":" in host else f"http://{host}:{port}"


def port_alive(port: int, timeout: float = 1.5) -> bool:
    """Can we open a TCP connection to this port? (i.e. is something really up)"""
    try:
        with socket.create_connection((local_host(), port), timeout=timeout):
            return True
    except OSError:
        return False


def read_json(path: Path) -> dict | None:
    """Parse a small JSON file, or None if it's absent, truncated or not an object."""
    try:
        value = json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def read_runtime(paths: Paths) -> dict | None:
    """The live instance's advertisement, or None if absent/unreadable/stale."""
    rt = read_json(paths.runtime)
    if rt is None:
        return None
    port = rt.get("port")
    # runtime.json survives a hard crash, so the file alone proves nothing —
    # only a real connection does.
    if isinstance(port, int) and port_alive(port):
        return rt
    # A restart in progress: the port is dead on purpose, and the supervisor is
    # about to boot the next server onto it. Answering None here let the
    # shortcut start a second supervisor that raced it for the port, and let
    # `--stop` report "not running" and drop the stop on the floor. Bounded by
    # the marker's age, so a crash mid-restart can't make the claim permanent.
    if _restart_in_progress(paths):
        return rt
    return None


def _restart_in_progress(paths: Paths) -> bool:
    try:
        age = time.time() - paths.restart_marker.stat().st_mtime
    except OSError:
        return False
    return age < RESTART_WINDOW_S


def _restart_asked(paths: Paths, pid: int) -> bool:
    """
    Did the server with this pid ask to be restarted?

    The pid is checked because the caller may kill that server. The marker's
    path once leaked to everything the server spawned, so a dev instance run
    from an agent's shell could write one here on its own behalf, and two
    supervisors sharing a root share the file.
    """
    try:
        return paths.restart_marker.read_text("utf-8").strip() == str(pid)
    except (OSError, UnicodeDecodeError):
        return False


def _restart_overdue(paths: Paths, pid: int) -> bool:
    """Has its restart been tearing down for longer than any teardown may take?"""
    if not _restart_asked(paths, pid):
        return False
    try:
        return time.time() - paths.restart_marker.stat().st_mtime > STOP_TIMEOUT_S
    except OSError:
        return False


def find_free_port(start: int) -> int:
    for port in range(start, start + PORT_SCAN):
        if not port_alive(port, timeout=0.4):
            return port
    raise SystemExit(f"no free port in {start}..{start + PORT_SCAN - 1}")


def resolve_app_dir(paths: Paths, override: str | None) -> Path:
    if override:
        app = Path(override).resolve()
    else:
        app = paths.app
    entry = app / "packages" / "server" / "dist" / "index.js"
    if not entry.exists():
        raise SystemExit(f"no built server at {entry}\n{_missing_payload_remedy(paths, app)}")
    return app


def _missing_payload_remedy(paths: Paths, app: Path) -> str:
    """
    What to actually do about a missing payload.

    The generic advice is worse than useless after an interrupted upgrade: a
    swap killed mid-move leaves app/ ABSENT with the only good build under
    backups/, and `pnpm app:publish` would see no payload, clone a fresh one,
    cold-build for ten minutes and silently abandon the good one sitting right
    there. So when there is evidence of an upgrade, point at the backup.
    """
    if app == paths.app:
        state = read_json(paths.upgrade_state) or {}
        backup = state.get("backup")
        if not (isinstance(backup, str) and Path(backup).exists()):
            found = sorted(
                (d for d in paths.backups.glob("app-*") if d.is_dir()),
                key=lambda d: d.name,
            )
            backup = str(found[-1]) if found else None
        if backup:
            return (
                f"  An upgrade left this install mid-swap (phase: {state.get('phase', 'unknown')}).\n"
                f"  The previous payload is still here:\n"
                f"    {backup}\n"
                f"  Put it back:  pnpm app:upgrade -- --recover\n"
                f"  Do NOT run `pnpm app:publish` first - it would clone a fresh payload\n"
                f"  and leave that one stranded."
            )
    return (
        "  Publish the payload first:  pnpm app:publish\n"
        "  Or point at a checkout:     launch.py --app-dir <repo>"
    )


# ---------------------------------------------------------------- supervise


def tail_boot_log(paths: Paths, port: int, limit: int = 40) -> list[str]:
    """The last few lines the server printed, for a failure report."""
    try:
        lines = paths.boot_log(port).read_text("utf-8", errors="replace").splitlines()
    except OSError:
        return []
    return [line for line in lines if line.strip()][-limit:]


def report_boot_failure(paths: Paths, port: int, reason: str, exit_code: int | None) -> None:
    """
    Leave the parent something better than a stopwatch.

    Best-effort by design: this runs on the failure path, and a supervisor that
    cannot write its own postmortem must still exit rather than raise over it.
    The parent falls back to the timeout message it has always printed.
    """
    try:
        paths.root.mkdir(parents=True, exist_ok=True)
        paths.boot_failure(port).write_text(
            json.dumps(
                {
                    "supervisor": os.getpid(),
                    # Also checked by the reader. The filename already separates
                    # two concurrent starts; this catches the case the name
                    # cannot — a file left by an older layout, or hand-copied.
                    "port": port,
                    "reason": reason,
                    "exitCode": exit_code,
                    "failedAt": int(time.time() * 1000),
                    "log": tail_boot_log(paths, port),
                },
                indent=2,
            ),
            "utf-8",
        )
    except OSError:
        pass


def supervise(paths: Paths, app: Path, port: int) -> int:
    """
    Run the server as a child and hold its stdin, so shutdown can be graceful.

    This is the blocking half, re-launched detached by `start()`. It owns
    runtime.json for its whole lifetime: written once the port answers, removed
    on the way out IF IT IS STILL OURS (see _release_runtime), so publish.mjs
    never sees a live app as stale (or the reverse).

    A restart (Settings -> System -> Restart) starts the server again in THIS
    process. RESTART_EXIT_CODE is how the server asks, and the restart marker is
    the proof it was asked for if the server dies or hangs before it can exit
    with that code; see _supervise_once(). The restart has to happen here because
    nothing the server spawns can do it: its teardown tree-kills its own
    children. runtime.json stays in place across the gap, and the server's
    restart marker makes read_runtime() count the gap as running. Together they
    stop the Start-menu shortcut, clicked mid-restart, from starting a second
    supervisor that fights this one for the port.
    """
    # Once per supervisor, NOT per boot. A --stop sent during a restart's boot
    # must survive into the poll loop that acts on it; clearing it on every
    # relaunch would swallow it.
    paths.stop_request.unlink(missing_ok=True)
    paths.restart_marker.unlink(missing_ok=True)
    try:
        while True:
            code = _supervise_once(paths, app, port)
            if code != RESTART_EXIT_CODE:
                return code
            # A --stop that landed while the old server was tearing down was
            # meant for the instance, not for the half that happened to be exiting.
            if paths.stop_request.exists():
                _release_runtime(paths)
                return 0
    finally:
        paths.restart_marker.unlink(missing_ok=True)


def _supervise_once(paths: Paths, app: Path, port: int) -> int:
    node = shutil.which("node")
    if not node:
        raise SystemExit("node is not on PATH - install Node 24+ and retry")

    paths.data_dir.mkdir(parents=True, exist_ok=True)
    paths.config_dir.mkdir(parents=True, exist_ok=True)

    env = {
        **os.environ,
        # Makes the server read stdin for "shutdown" — the only graceful stop
        # available on Windows. Without it this supervisor has no polite verb.
        "DISPATCH_IPC": "1",
        # Tells the server that exiting RESTART_EXIT_CODE gets it started again,
        # so it may offer Restart. A server under anything else (pnpm dev, an
        # older launcher) doesn't offer it, because nobody would bring it back.
        "DISPATCH_RESTART": "1",
        # ...and where to say "I'm restarting" before its port goes dark. See
        # Paths.restart_marker.
        "DISPATCH_RESTART_MARKER": str(paths.restart_marker),
        "DISPATCH_PORT": str(port),
        # Installed Dispatch binds every interface by default so it can be
        # reached on the LAN once sign-in is on — with sign-in off the server
        # refuses every non-local peer, and turning it on needs no rebind.
        # Health probes and the PWA URL below stay loopback so localhost
        # remains the secure browser origin. A DISPATCH_HOST the user set wins:
        # this used to overwrite it, so `DISPATCH_HOST=127.0.0.1` did nothing.
        "DISPATCH_HOST": bind_host(),
        "DISPATCH_DATA_DIR": str(paths.data_dir),
        "DISPATCH_CONFIG_DIR": str(paths.config_dir),
    }

    node_kwargs: dict = {}
    if IS_WINDOWS:
        # CREATE_NO_WINDOW, and it is the difference between a console window
        # sitting on the desktop for the entire life of the app and no window at
        # all. This supervisor is started DETACHED_PROCESS under pythonw, so it
        # owns no console — and a console-subsystem child spawned from a
        # console-less parent gets a NEW one, with a visible window, which is
        # then the thing that "sticks around after an upgrade". Note this cannot
        # be fixed at the supervisor: it is node, not python, that Windows is
        # allocating the console for.
        #
        # Nothing is lost — see the boot log below for where the output goes.
        # The constants only exist on Windows, which is what the guard buys us.
        node_kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW

    # Capture node's stdout/stderr to a FILE rather than inheriting them.
    #
    # Inheriting was the same as discarding: this process is detached under
    # pythonw and has no console, so a boot that threw printed its reason into
    # the void and the only surviving evidence was the parent's timeout. A
    # server that dies on `app.listen` says exactly why on stderr — that line is
    # the whole diagnosis, and it was being thrown away.
    #
    # "w", so each boot replaces the last rather than growing a log nobody
    # rotates. The failure report below copies the tail out before anyone can
    # overwrite it.
    try:
        paths.root.mkdir(parents=True, exist_ok=True)
        boot_log = paths.boot_log(port).open("w", encoding="utf-8", errors="replace")
    except OSError:
        # An unwritable root must not be the reason the app won't start. Fall
        # back to the old behaviour: no log, but still a server.
        boot_log = None

    try:
        proc = subprocess.Popen(
            [node, "dist/index.js"],
            cwd=str(app / "packages" / "server"),
            env=env,
            stdin=subprocess.PIPE,
            stdout=boot_log or subprocess.DEVNULL,
            stderr=subprocess.STDOUT if boot_log else subprocess.DEVNULL,
            **node_kwargs,
        )
    finally:
        # The child holds its own duplicate of the handle; ours would otherwise
        # keep the file open for the entire life of the app.
        if boot_log is not None:
            boot_log.close()

    # This boot gets to speak for itself: a report left by a PREVIOUS failed
    # start on this port must not be read as this one's.
    paths.boot_failure(port).unlink(missing_ok=True)

    url = local_url(port)
    stranded = False
    restarting = False
    stopping = False
    # Inside the try, so a failed boot releases runtime.json too. On a first
    # boot there is none of ours to release. On a restart there is: the last
    # instance's, deliberately kept across the gap (see supervise()), and a
    # restart that fails to boot must not leave it advertising a dead server.
    try:
        deadline = time.monotonic() + START_TIMEOUT_S
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                # Never RESTART_EXIT_CODE here: a server that can't finish
                # booting asking to be booted again is a loop, not a restart.
                code = proc.returncode or 1
                if code == RESTART_EXIT_CODE:
                    code = 1
                report_boot_failure(paths, port, "the server exited during boot", code)
                return code
            if port_alive(port, timeout=0.5):
                break
            time.sleep(0.25)
        else:
            proc.kill()
            report_boot_failure(
                paths, port, f"the server did not answer on {port} within {START_TIMEOUT_S}s", None
            )
            raise SystemExit(f"server did not answer on {port} within {START_TIMEOUT_S}s")

        paths.root.mkdir(parents=True, exist_ok=True)
        paths.runtime.write_text(
            json.dumps(
                {
                    "pid": proc.pid,
                    "supervisor": os.getpid(),
                    "url": url,
                    "port": port,
                    "appDir": str(app),
                    "startedAt": int(time.time() * 1000),
                },
                indent=2,
            ),
            "utf-8",
        )
        # The port answers again, so the restart (if this was one) is over.
        paths.restart_marker.unlink(missing_ok=True)

        while proc.poll() is None:
            if paths.stop_request.exists():
                paths.stop_request.unlink(missing_ok=True)
                stopping = True
                _ask_to_stop(proc)
                break
            # A restart gets the same limit as a stop. The server's own grace
            # timer should fire first, but it cannot if the event loop is what
            # hung, and nothing else would ever end that wait.
            if _restart_overdue(paths, proc.pid):
                break
            time.sleep(1.0)
        # Either it exited on its own or we just asked it to; either way give
        # teardown its grace window before abandoning the wait.
        try:
            proc.wait(timeout=STOP_TIMEOUT_S if stopping else 0)
        except subprocess.TimeoutExpired:
            if not _kill_tree(proc):
                # We could not prove the server is dead, so we must not behave
                # as though it is. Reporting a clean stop here is the exact
                # failure _release_runtime() exists to prevent, reached from the
                # other end: runtime.json would go, `--status` and publish.mjs
                # would report NOT RUNNING, and publish.mjs would rebuild the
                # payload underneath a live process. A stale runtime.json is the
                # milder failure, every time.
                stranded = True
                print(
                    f"could not kill server pid {proc.pid} - it is STILL RUNNING.\n"
                    f"  Leaving {paths.runtime} in place so nothing treats this box as idle.\n"
                    f"  Kill it by hand:  taskkill /PID {proc.pid} /T /F"
                    if IS_WINDOWS
                    else f"could not kill server pid {proc.pid} - it is STILL RUNNING.\n"
                    f"  Leaving {paths.runtime} in place so nothing treats this box as idle.\n"
                    f"  Kill it by hand:  kill -9 {proc.pid}",
                    file=sys.stderr,
                )
                return 1
        # The marker counts as much as the exit code. It is written when the
        # restart is asked for and cleared once a server answers, so finding it
        # here means THIS server died part-way through one. Going by the code
        # alone turned every restart that did not end cleanly into a stop.
        # A stop asked for meanwhile wins: it was the later request.
        asked = proc.returncode == RESTART_EXIT_CODE or _restart_asked(paths, proc.pid)
        restarting = asked and not stopping
        if restarting:
            return RESTART_EXIT_CODE
        return 0 if asked else proc.returncode or 0
    finally:
        # A restart keeps runtime.json; supervise() is about to boot the next
        # server and overwrite it. Everything else releases.
        if not stranded and not restarting:
            _release_runtime(paths)


def _release_runtime(paths: Paths) -> None:
    """
    Drop runtime.json only if it is still OURS.

    An unconditional unlink here was the worst bug in the upgrade path. Our
    teardown runs for up to STOP_TIMEOUT_S AFTER the server stopped listening,
    and an upgrade that watched the port (rather than this process) would by
    then have started a whole new instance — which had written its own
    runtime.json. Deleting it left a live, healthy server that `--stop`,
    `--status` and publish.mjs all reported as NOT RUNNING, and publish.mjs
    would then happily rebuild the payload in place underneath it.

    The file already carries the pid that wrote it, so this is just a
    compare-and-delete - and it deletes only on PROOF of ownership, never on a
    failed read: an unreadable runtime.json is a file some other process is
    halfway through writing at least as often as it is garbage, and leaving a
    stale one behind is a far milder failure than deleting a live one.

    Same reasoning for the stop sentinel: a stop aimed at the next instance must
    not be swallowed by our exit. (A leftover sentinel is harmless - supervise()
    clears it before starting anything.)
    """
    rt = read_json(paths.runtime)
    if rt is None or rt.get("supervisor") != os.getpid():
        return
    paths.runtime.unlink(missing_ok=True)
    paths.stop_request.unlink(missing_ok=True)


def _exited(proc: subprocess.Popen, timeout_s: float) -> bool:
    """Did it actually go? Reaps the child on the way, so no zombie is left."""
    try:
        proc.wait(timeout=timeout_s)
        return True
    except subprocess.TimeoutExpired:
        return False


def _kill_tree(proc: subprocess.Popen) -> bool:
    """
    Last resort: kill the server AND everything under it. True if it is GONE.

    `proc.kill()` is `TerminateProcess` on Windows and it kills exactly one
    process. The server is the parent of every `powershell.exe` the persistent
    terminals run in, and those are the parents of the dev servers agents start
    — so a bare kill here left the whole subtree alive, each piece still holding
    its port, with the one process that knew they existed now gone. That is the
    same orphaning the background-shell guard exists to prevent, arriving
    through the supported stop path.

    Only reached when the server ignored the polite stop for STOP_TIMEOUT_S, so
    by definition its own teardown is not going to do this for us.

    The RETURN VALUE is load-bearing: what taskkill printed is not evidence, and
    the caller is about to decide whether to delete runtime.json on the strength
    of it. Only "the process object says it exited" counts.
    """
    if IS_WINDOWS:
        try:
            # /T = the tree, /F = force.
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                timeout=15,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            pass  # nothing to report yet — the check below is the report
        # Deliberately not `returncode == 0`: taskkill exits non-zero for "no
        # such process", which is a SUCCESS here, and can exit zero having
        # killed only part of a tree. Ask the OS instead.
        if _exited(proc, 10):
            return True
        # taskkill failed, or finished the children and not the parent. Fall
        # through to the single-process kill rather than give up.

    # POSIX comes straight here, and Windows arrives as the escalation.
    #
    # NOT a process-group kill. `start()` gives this SUPERVISOR its own session
    # and the server inherits that group, so `killpg` would take us down with it
    # — before the `finally` that releases runtime.json, which is how a live
    # instance ends up reported as not running. POSIX also needs the tree walk
    # far less: SIGTERM is really delivered there, so the server's own handler
    # runs and reaps its shells before we ever get here.
    try:
        proc.kill()
    except OSError:
        pass  # already gone, most likely — `_exited` settles it
    return _exited(proc, 5)


def _ask_to_stop(proc: subprocess.Popen) -> None:
    """Politely: this is what runs runner.stopAll() and kills every subApp."""
    try:
        assert proc.stdin is not None
        proc.stdin.write(b"shutdown\n")
        proc.stdin.flush()
    except (OSError, ValueError, AssertionError):
        # stdin already gone — nothing polite left to try; the caller's
        # wait/kill below is the backstop.
        pass


# ---------------------------------------------------------------- commands


def boot_failure_message(paths: Paths, port: int) -> str | None:
    """This start's postmortem, rendered for a terminal — or None if there isn't one."""
    report = read_json(paths.boot_failure(port))
    if report is None:
        return None
    # Belt and braces over the per-port filename: a report that does not name
    # OUR port is not ours, and aborting this start over another instance's
    # failure would be a worse lie than the timeout this replaced.
    if report.get("port") != port:
        return None
    reason = report.get("reason") or "the server failed to start"
    code = report.get("exitCode")
    head = f"Dispatch failed to start on {port}: {reason}"
    if isinstance(code, int):
        head += f" (exit code {code})"
    lines = [head]
    log = report.get("log")
    if isinstance(log, list) and log:
        lines.append("  the server's last words:")
        lines += [f"    {str(line)}" for line in log]
    else:
        lines.append(f"  the server printed nothing. Full output: {paths.boot_log(port)}")
    return "\n".join(lines)


def start(paths: Paths, app: Path, port: int) -> None:
    """Re-launch this script detached, as the supervisor, and wait for the port."""
    interpreter = sys.executable
    if IS_WINDOWS:
        # pythonw keeps a console window from flashing up when the Start-menu
        # shortcut fires. Fall back to python.exe if this build lacks it.
        cand = Path(interpreter).with_name("pythonw.exe")
        if cand.exists():
            interpreter = str(cand)

    argv = [interpreter, str(Path(__file__).resolve()), "--supervise", "--port", str(port)]
    argv += ["--app-dir", str(app)]
    # The supervisor owns runtime.json, so it must resolve the SAME root we did
    # — otherwise `--target` would start a server whose advertisement lands
    # somewhere `--stop` and publish.mjs never look.
    argv += ["--target", str(paths.root)]

    kwargs: dict = {"cwd": str(app)}
    if IS_WINDOWS:
        # Outlive this shell, and don't take a stray Ctrl-C aimed at whoever
        # launched us. Note DETACHED_PROCESS means this supervisor gets NO
        # console — which is why the node it spawns needs CREATE_NO_WINDOW of
        # its own; see supervise().
        kwargs["creationflags"] = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
        # Let go of the caller's stdio. A new session does not close inherited
        # descriptors, so the supervisor — and the node it spawns, which
        # inherits from it — kept holding whatever stdout/stderr THIS process
        # was given. From a terminal that is invisible; from anything that
        # captures the installer's output (`out=$(sh install.sh …)`, a CI step,
        # the smoke that found this) the pipe never reaches EOF and the caller
        # waits on a finished install until it times out. Windows never had the
        # problem: DETACHED_PROCESS gives the child no console handles at all.
        # What this costs: the supervisor's one stderr message (the stranded-pid
        # warning on a failed stop) no longer reaches a terminal — but a
        # detached process's terminal has usually moved on by then, and the
        # runtime.json it deliberately leaves behind is the durable signal.
        kwargs["stdin"] = subprocess.DEVNULL
        kwargs["stdout"] = subprocess.DEVNULL
        kwargs["stderr"] = subprocess.DEVNULL

    # Clear the last start's postmortem BEFORE spawning, so a stale one can
    # never be mistaken for this boot's — the supervisor clears it too, but only
    # once it gets as far as spawning node, and everything before that (a
    # missing payload, no node on PATH) would leave the old file standing.
    paths.boot_failure(port).unlink(missing_ok=True)

    subprocess.Popen(argv, **kwargs)

    # Wait for runtime.json, NOT merely for the port. Both processes are
    # watching the same port, so returning on that alone lets this one win the
    # race and hand back an instance that `--stop` and `--status` — which read
    # runtime.json — would report as not running.
    #
    # START_GRACE_S longer than the supervisor's own deadline: see the constant.
    # A deadline that expires first turns every marginal boot into a phantom
    # failure over a server that is about to come up.
    deadline = time.monotonic() + START_TIMEOUT_S + START_GRACE_S
    while time.monotonic() < deadline:
        if read_runtime(paths):
            return
        # The supervisor is detached — this file is the only way it can tell us
        # it has given up, and it is why the wait above can afford to be
        # generous. A real failure is reported the moment it happens, with the
        # server's own reason, instead of being sat out to the deadline and
        # reported as a timeout it wasn't.
        failure = boot_failure_message(paths, port)
        if failure:
            raise SystemExit(failure)
        time.sleep(0.25)
    raise SystemExit(
        f"server did not come up on {port} within {START_TIMEOUT_S + START_GRACE_S}s.\n"
        f"  The supervisor never reported why — check {paths.boot_log(port)}"
    )


def open_window(url: str) -> None:
    try:
        from pwa_launcher import open_pwa
    except ImportError:
        # Release installs intentionally require only Python itself. A dedicated
        # PWA window is nicer, but the standard-library browser fallback keeps a
        # Start-menu/PATH launcher useful on every supported platform.
        if not webbrowser.open(url):
            print(f"Dispatch is running; open {url}", file=sys.stderr)
        return

    from pwa_launcher import ChromiumNotFoundError

    try:
        # A dedicated profile under the app root, NOT auto_profile: the app is
        # long-lived and its window state, zoom and granted mic permission
        # should persist across launches rather than land in a fresh temp dir
        # every time.
        open_pwa(url, user_data_dir=desktop_root() / "browser-profile")
    except ChromiumNotFoundError:
        if not webbrowser.open(url):
            print(f"Dispatch is running; open {url}", file=sys.stderr)


def stop(paths: Paths) -> int:
    rt = read_runtime(paths)
    if not rt:
        print("Dispatch is not running.")
        return 0

    paths.root.mkdir(parents=True, exist_ok=True)
    paths.stop_request.write_text("stop", "utf-8")
    print(f"asked Dispatch to stop (pid {rt.get('pid')}) - stopping agents and subApps...")

    # Wait for the SUPERVISOR to let go, not merely for the port. The listener
    # closes FIRST and teardown (services.dispose -> runner.stopAll) runs after
    # it, with the supervisor holding a cwd inside app/ for the whole grace
    # window - so a dead port is the start of the shutdown, not the end. Both
    # `app:publish` and the upgrade's swap act on this answer.
    sup = rt.get("supervisor")
    deadline = time.monotonic() + STOP_TIMEOUT_S + 10
    while time.monotonic() < deadline:
        current = read_json(paths.runtime)
        # Its owner deletes it on the way out; a different owner means ours is
        # already gone and something new has taken the port.
        if current is None or (sup is not None and current.get("supervisor") != sup):
            print("stopped.")
            return 0
        # A payload older than the `supervisor` field: the port is all we have.
        if sup is None and not port_alive(rt["port"], timeout=0.5):
            print("stopped.")
            return 0
        time.sleep(0.5)

    print(
        f"still up after {STOP_TIMEOUT_S + 10}s - teardown may be wedged on a hung child.\n"
        f"  Check the Ports & processes panel, or kill pid {rt.get('pid')} by hand.",
        file=sys.stderr,
    )
    return 1


def status(paths: Paths) -> int:
    rt = read_runtime(paths)
    if not rt:
        print("Dispatch: not running")
        if paths.runtime.exists():
            print("  (a stale runtime.json is on disk - the app is not reachable)")
        return 1
    print(f"Dispatch: running at {rt['url']}")
    print(f"  pid       {rt.get('pid')}")
    print(f"  payload   {rt.get('appDir')}")
    if paths.stamp.exists():
        try:
            st = json.loads(paths.stamp.read_text("utf-8"))
            print(f"  published {str(st.get('sha'))[:12]}  \"{st.get('subject')}\"")
        except (OSError, ValueError):
            pass
    return 0


def drop_owner_tags() -> None:
    """Forget which chat this was started from, when it was started from one.

    The tags are inherited, so every process under the server would otherwise be
    counted, and killed, as that chat's.
    """
    for name in [n for n in os.environ if n.upper().startswith("DISPATCH_OWNER_")]:
        del os.environ[name]


def main() -> int:
    ap = argparse.ArgumentParser(description="Start Dispatch and open its PWA window.")
    ap.add_argument("--stop", action="store_true", help="stop the running server")
    ap.add_argument("--status", action="store_true", help="report what is running")
    ap.add_argument("--no-window", action="store_true", help="start without opening a window")
    ap.add_argument("--app-dir", help="run this checkout instead of the installed payload")
    ap.add_argument("--port", type=int, help=f"port to serve on (default {DEFAULT_PORT})")
    ap.add_argument("--target", help="deployment root (overrides DISPATCH_HOME)")
    # Internal: the detached half. Not in the docstring because you never type it.
    ap.add_argument("--supervise", action="store_true", help=argparse.SUPPRESS)
    args = ap.parse_args()

    drop_owner_tags()
    paths = Paths(Path(args.target).resolve() if args.target else desktop_root())

    if args.status:
        return status(paths)
    if args.stop:
        return stop(paths)

    if args.supervise:
        port = args.port or DEFAULT_PORT
        # A supervisor that dies BEFORE it spawns node — no node on PATH, no
        # payload to run — has no console to complain to and no report written
        # yet, so the parent would sit out its whole deadline and then blame a
        # timeout for what was a one-line, immediately-fixable problem.
        try:
            app = resolve_app_dir(paths, args.app_dir)
            return supervise(paths, app, port)
        except SystemExit as exit_error:
            reason = str(exit_error.code) if exit_error.code not in (None, 0) else ""
            if reason:
                report_boot_failure(paths, port, reason, None)
            raise

    running = read_runtime(paths)
    if running:
        url = running["url"]
        print(f"Dispatch already running at {url}")
    else:
        app = resolve_app_dir(paths, args.app_dir)
        port = args.port or find_free_port(DEFAULT_PORT)
        print(f"starting Dispatch on {port}...")
        start(paths, app, port)
        url = local_url(port)
        print(f"Dispatch is up at {url}")

    if not args.no_window:
        open_window(url)
    return 0


if __name__ == "__main__":
    sys.exit(main())
