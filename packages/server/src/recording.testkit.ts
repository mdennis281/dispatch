/**
 * Test-only: what every recording of a service needs, whatever the service.
 *
 * A recording pins everything a service does while a story drives it by hand
 * (`services/terminal-recording.testkit.ts`, `plugins/service-recording.testkit.ts`).
 * The fakes and the tape are each service's own. The clock, the log and the
 * promise nobody handled are the same for all of them.
 *
 * Loaded from the test files' `vi.mock` factories, so nothing here may import a
 * module those files mock.
 */
import { createHash } from "node:crypto";
import { vi } from "vitest";
import { captureLogs, resetLoggingForTest } from "./log.js";

/** Put one thing on the tape: in full, and as the word the pinned outline has for it. */
export type Note = (full: string, short?: string) => void;

/** Text on the tape. A long one is its length, a digest and its two ends: any change to it still shows. */
export function shorten(s: string): string {
  if (s.length <= 1200) return s;
  const digest = createHash("sha1").update(s).digest("hex").slice(0, 12);
  return `${s.slice(0, 40)}…<${s.length} characters, ${digest}>…${s.slice(-40)}`;
}

/** One turn of the event loop. */
export const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

/**
 * Fake timers from `now` on, with every one that is set, cleared or let go of on
 * the tape. Intervals are left real unless asked for.
 * Returns the way back. `vi.useRealTimers()` alone does not know the wrappers for
 * its own and DELETES the globals, so its own are put back first.
 */
export function recordTimers(note: Note, now: number, opts: { intervals?: boolean } = {}): () => void {
  vi.useFakeTimers({
    now,
    toFake: ["setTimeout", "clearTimeout", ...(opts.intervals ? (["setInterval", "clearInterval"] as const) : []), "Date"],
  });
  const names = new Map<unknown, string>();
  let n = 0;
  const faked = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const set = (how: "setTimeout" | "setInterval") => (fn: () => void, ms?: number): unknown => {
    const word = how === "setTimeout" ? "timer" : "interval";
    const name = `${word} ${++n}`;
    note(`${name} set, ${ms}ms`, `${word}:${ms}`);
    const t = faked[how](() => {
      note(`${name} fires`, "fires");
      fn();
    }, ms);
    names.set(t, name);
    const unref = t.unref.bind(t);
    t.unref = () => {
      note(`${name} does not hold the process`, "unref");
      return unref();
    };
    return t;
  };
  const clear = (how: "clearTimeout" | "clearInterval") => (t: unknown): void => {
    if (names.has(t)) note(`${names.get(t)} cleared`, "clear");
    faked[how](t as never);
  };
  globalThis.setTimeout = set("setTimeout") as never;
  globalThis.clearTimeout = clear("clearTimeout") as never;
  if (opts.intervals) {
    globalThis.setInterval = set("setInterval") as never;
    globalThis.clearInterval = clear("clearInterval") as never;
  }
  return () => {
    Object.assign(globalThis, faked);
    vi.useRealTimers();
  };
}

/**
 * Every log line on the tape, and every rejection nobody handled: one of those
 * would take the server down. Returns the way back.
 */
export function recordOutput(
  note: Note,
  show: (value: unknown) => string,
  /** The outline's word for a line. */
  word: (rec: { level?: string; msg?: string }) => string,
): () => void {
  resetLoggingForTest();
  const logs = captureLogs();
  const { push } = logs.records;
  logs.records.push = (...records) => {
    for (const { time: _time, pid: _pid, err, ...rec } of records as Array<{ time: unknown; pid: unknown; err?: { message?: string } }>) {
      note(`log ${show({ ...rec, ...(err ? { err: err.message } : {}) })}`, word(rec));
    }
    return push.apply(logs.records, records);
  };
  const others = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (err) => note(`UNHANDLED REJECTION ${show(err)}`, "UNHANDLED"));
  return () => {
    process.removeAllListeners("unhandledRejection");
    for (const fn of others) process.on("unhandledRejection", fn);
    logs.restore();
  };
}
