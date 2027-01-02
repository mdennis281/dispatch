/**
 * Shared boot sequence for both entrypoints. Builds one Fastify process that
 * serves the SPA + REST + the WebSocket event stream, seeds defaults on a fresh
 * dataDir, and listens. `dev: true` mounts Vite middleware so the SPA + HMR are
 * served from this same port (see index.ts vs dev.ts).
 */
import { networkInterfaces } from "node:os";
import { rm, writeFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { config, envVar } from "./config.js";
import { seedDefaultsIfEmpty } from "./seed.js";
import { ensureSetupState } from "./services/setup.js";
import { installShutdown } from "./shutdown.js";
import { installCrashNet, attachCrashBus } from "./crash-log.js";
import { configureLogging, logger } from "./log.js";
import { startLoopWatchdog } from "./loop-watchdog.js";
import { startExecHost } from "./services/exec-host.js";
import { dropInheritedTags } from "./services/owner-tags.js";

const log = logger("dispatch");

/** Wildcard binds that answer on every interface — print real addresses instead. */
const WILDCARD = new Set(["0.0.0.0", "::", "::0"]);

/**
 * The URL a human should actually open on THIS machine. Never the bind host: a
 * wildcard bind prints `http://0.0.0.0:4318`, which is not an address you can
 * browse to, and — more importantly — `localhost` is the only origin Chromium
 * treats as secure over plain HTTP, so it's the one that gets the service
 * worker, the install prompt and notifications.
 */
function localUrl(): string {
  const host = WILDCARD.has(config.host) ? "127.0.0.1" : config.host;
  return `http://${host.includes(":") ? `[${host}]` : host}:${config.port}`;
}

/** Non-loopback IPv4 addresses this box answers on, for the "open it on your phone" line. */
function lanUrls(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) out.push(`http://${a.address}:${config.port}`);
    }
  }
  return out;
}

export async function start({ dev = false }: { dev?: boolean } = {}): Promise<void> {
  // Before anything here can start a process.
  dropInheritedTags();
  // The log before the crash net, so the net's very first record also reaches
  // server.log. Here and only here: buildApp() never configures it, which is
  // what keeps the test suite's many apps from writing log files (see log.ts).
  configureLogging({ dataDir: config.dataDir });
  // FIRST, before anything can reject: a stray unhandled rejection used to kill
  // the whole process (and every live session with it) leaving no record at all.
  // See crash-log.ts for the 2026-08-07 double crash this was written for.
  installCrashNet({ dataDir: config.dataDir });

  // Printed BEFORE `buildApp()`, and it is load-bearing rather than chatty.
  // Everything from here to `listen` is silent, so a boot that was merely slow
  // reached `launch.py`'s 60s timeout as "the server printed nothing" — a
  // message that cannot be told apart from node dying before it ran a line of
  // our code. One line means an empty boot log now genuinely means the latter.
  const bootStarted = Date.now();
  // The pid in the MESSAGE, not just the record: the console format leaves the
  // record's `pid` out, and this is the line a boot log is read for.
  log.info(`starting (pid ${process.pid})`, { node: process.version, dev });

  // Before anything below runs git, so none of it does so on this thread. Here
  // and not in buildApp(), or every app a test builds would come with a process.
  startExecHost();
  // Boot itself is watched: it is the longest single stretch of work there is.
  startLoopWatchdog();

  const app = await buildApp({ config, dev });
  // The net had to go up before buildApp(), so this is the earliest the bus can
  // exist to bind. Without it the net's publish is a permanent no-op and a
  // survived crash is visible only in crash.log — never in the UI.
  attachCrashBus(app.cm.bus);
  // Seed default modes/agents on a fresh dataDir. No project — a first project
  // is made through the setup wizard, against a directory that exists on THIS
  // machine (see seed.ts). No-op once anything exists.
  await seedDefaultsIfEmpty(app.cm.store).catch(log.swallow("seed skipped"));
  // Decide once, here, whether this install still owes its owner the setup
  // wizard — and write the answer down. It has to happen at boot and it has to
  // happen AFTER the seed is attempted but while `isFreshInstall()` still
  // remembers what the data root looked like before it. See services/setup.ts.
  await ensureSetupState(app.cm.store).catch(log.swallow("setup state unresolved"));
  // Wire teardown BEFORE listening, so a signal arriving during boot still runs
  // `services.dispose()` instead of orphaning whatever already started.
  installShutdown(app);

  const recoveryLock = app.cm.store.authRecoveryLockFile();
  await writeFile(recoveryLock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n", { mode: 0o600 });
  app.addHook("onClose", async () => { await rm(recoveryLock, { force: true }); });

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (error) {
    await rm(recoveryLock, { force: true });
    throw error;
  }
  // Continue the chats the last DELIBERATE shutdown cut short. Armed here, not
  // in `services.start()`, because each resume spawns an agent process tree and
  // `upgrade.mjs`'s `/api/health` gate reads a boot that forks with the port
  // closed as an update that hung. `listen` has resolved, so it is answering.
  app.services.restartResume.restore();

  // The rest of boot, now that the port is open: the PR catalog backfill, the
  // runner and terminal reconciles, worktree detection, auto-resume re-arming.
  // Deliberately NOT awaited — the whole point is that none of it holds the
  // port, because `launch.py` gates a start on a 60s port probe and
  // `install.mjs` rolls an update back when that expires. See `warm()`.
  void app.services.warm();

  const address = app.server.address();
  const listeningPort = typeof address === "object" && address ? address.port : config.port;
  const managerHost = WILDCARD.has(config.host) ? "127.0.0.1" : config.host;
  app.services.managerMcp.setOrigin(
    `http://${managerHost.includes(":") ? `[${managerHost}]` : managerHost}:${listeningPort}`,
  );
  const url = localUrl();
  log.info("listening", {
    url,
    ms: Date.now() - bootStarted,
    dataDir: config.dataDir,
    ...(config.configDir ? { configDir: config.configDir } : {}),
    ...(dev ? { note: "SPA + HMR served here" } : {}),
  });
  if (WILDCARD.has(config.host)) {
    const lan = lanUrls();
    const authEnabled = await app.auth.enabled();
    if (lan.length === 0) {
      log.info("host mode: bound to every interface, but this box has no non-loopback IPv4 address");
    } else if (authEnabled) {
      log.info("host mode: also reachable on the LAN (sign-in enabled)", { lan });
    } else {
      // Bound to every interface even so, so that turning sign-in on opens
      // the LAN without a restart. Until then the gate in app.ts refuses
      // every non-local peer — see local-only.ts.
      log.warn("host mode: sign-in is OFF, so connections from other devices are refused " +
        "until it is turned on in Settings", { lan });
    }
  }
  // Only when it is on. Worth a line because it decides whether the addresses in
  // the session list are the client's or the proxy's, and because trusting the
  // wrong upstream is the kind of thing you want to see printed at boot.
  const trustProxy = await app.auth.trustProxy();
  if (trustProxy.active) log.info("trusting X-Forwarded-For", { from: trustProxy.active });
  // Which binary each provider's sessions run on. Worth a line: it decides which
  // models the picker can offer, so "why is Opus 5 missing" is answered here.
  // Every registered provider, the default included — Claude used to be logged
  // from its own module on a separate line, which a third provider would have
  // silently not had.
  for (const runtime of app.services.harnesses.runtimes()) {
    log.info("runtime", {
      kind: runtime.kind,
      version: runtime.version ?? "unknown",
      source: runtime.source,
      ...(runtime.path ? { path: runtime.path } : {}),
    });
  }
  // The desktop shell waits for this exact line before showing its window. A
  // protocol message on stdout, not a log record — so not through the logger,
  // whose console format is free to change.
  if (envVar(process.env, "IPC") === "1") {
    // eslint-disable-next-line no-console
    console.log(`[dispatch] ready ${url}`);
  }
}
