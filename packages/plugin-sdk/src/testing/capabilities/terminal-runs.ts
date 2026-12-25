/** `ctx.terminals.runs` and `onRun`: the commands in flight anywhere. */
import type { TerminalBackend, TerminalRunEvent, TerminalRunInFlight } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";

/** Adds `runs` and `onRun` to `api`. `terminalBackends` holds the plugin's own backends. */
export function fakeTerminalRuns(api: NonNullable<PluginContext["terminals"]>, terminalBackends: ReadonlyMap<string, TerminalBackend>) {
  // Runs in flight anywhere, as core would report them, and who is listening.
  const inFlight: TerminalRunInFlight[] = [];
  const runListeners = new Set<(e: TerminalRunEvent) => void>();
  // The host's rule: a run elsewhere is counted, but what it runs is not shown.
  const visibleRun = (run: TerminalRunInFlight): TerminalRunInFlight => {
    if (terminalBackends.has(run.backend)) return { ...run };
    const { command: _hidden, ...rest } = run;
    return rest;
  };
  const fireRun = (kind: TerminalRunEvent["kind"], run: TerminalRunInFlight): void => {
    const event: TerminalRunEvent = { kind, run: visibleRun(run), at: Date.now() };
    for (const fn of [...runListeners]) {
      try {
        fn(event);
      } catch {
        // As on the host: a listener's throw never reaches the run.
      }
    }
  };

  api.runs = (filter = {}) =>
    inFlight
      .filter(
        (r) =>
          (filter.chatId === undefined || r.chatId === filter.chatId) &&
          (filter.projectId === undefined || r.projectId === filter.projectId) &&
          (filter.backend === undefined || r.backend === filter.backend),
      )
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(visibleRun);
  api.onRun = (fn) => {
    runListeners.add(fn);
    return () => runListeners.delete(fn);
  };

  let runSeq = 0;
  /** One count for every run, so no two get the same id. */
  const nextRunId = () => `test-run-${++runSeq}`;

  const test: Pick<TestContext["terminals"], "startRun" | "endRun"> = {
    startRun: (run) => {
      const full: TerminalRunInFlight = {
        runId: nextRunId(),
        terminal: "main",
        backend: "local",
        cwd: "/repo",
        command: "true",
        background: false,
        startedAt: Date.now(),
        ...run,
      };
      if (inFlight.some((r) => r.runId === full.runId)) throw new Error(`run "${full.runId}" is already in flight`);
      inFlight.push(full);
      fireRun("started", full);
      return full;
    },
    endRun: (runId) => {
      const i = inFlight.findIndex((r) => r.runId === runId);
      if (i < 0) return false;
      const [run] = inFlight.splice(i, 1);
      fireRun("ended", run!);
      return true;
    },
  };

  return { nextRunId, test };
}
