/**
 * Core's side of a terminal backend: the process a backend starts, and the url
 * it forwards a port to.
 */
import type { TerminalProcessHandle } from "@dispatch/shared";

/** Build a fake context. See the module comment for what it is and is not. */
/** A process started through `t.terminals.spawnProcess`, with core's side of the line protocol. */
export interface TestMcpProcess {
  handle: TerminalProcessHandle;
  /**
   * Send a JSON-RPC request; resolves with the reply (`result` or `error`).
   * Rejects after `timeoutMs` (default 5 s), or when the handle exits first.
   */
  request(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number },
  ): Promise<{ result?: unknown; error?: { code?: number; message?: string } }>;
  notify(method: string, params?: unknown): void;
  /** Requests and notifications the PROCESS sent toward the client, in order. */
  fromProcess: Array<Record<string, unknown>>;
  /** Lines on stdout that were not JSON. Core drops these; a test can assert there are none. */
  garbage: string[];
  /** The contract events the handle emitted, in order. */
  events: Array<{ event: TestMcpProcessEvent; args: unknown[] }>;
  /** Resolves with the arguments of the next `event` not yet consumed by an earlier `next`. */
  next(event: Exclude<TestMcpProcessEvent, "error">): Promise<unknown[]>;
}

export type TestMcpProcessEvent = "stalled" | "resumed" | "exit" | "error";

/** Mirror of shared `defaultForwardRemoteUrl`. */
export function testRemoteUrl(url: string, remotePort: number): string {
  const head = url.slice(0, 8).toLowerCase();
  const scheme = head.startsWith("https://") ? "https:" : head.startsWith("http://") ? "http:" : null;
  if (!scheme) return `http://localhost:${remotePort}`;
  const rest = url.slice(scheme.length + 2);
  let end = rest.length;
  for (const stop of ["/", "?", "#"]) {
    const at = rest.indexOf(stop);
    if (at !== -1 && at < end) end = at;
  }
  return `${scheme}//localhost:${remotePort}${rest.slice(end)}`;
}

/** Core's side of a `spawnProcess` handle: line framing, request ids, the contract events. */
export function testMcpProcess(handle: TerminalProcessHandle): TestMcpProcess {
  let buf = "";
  let seq = 0;
  let exited = false;
  const waiting = new Map<string, { resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const fromProcess: Array<Record<string, unknown>> = [];
  const garbage: string[] = [];
  const events: TestMcpProcess["events"] = [];
  /** Per event, how far into `events` an earlier `next` has already consumed. */
  const consumed = new Map<string, number>();
  const nextWaiters: Array<{ event: string; resolve: (a: unknown[]) => void }> = [];
  handle.stdout.on("data", (chunk) => {
    buf += String(chunk);
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        garbage.push(line);
        continue;
      }
      if (msg.method !== undefined) {
        fromProcess.push(msg);
        continue;
      }
      const w = waiting.get(String(msg.id));
      if (w) {
        waiting.delete(String(msg.id));
        w.resolve(msg);
      }
    }
  });
  const record =
    (event: TestMcpProcessEvent) =>
    (...args: unknown[]) => {
      events.push({ event, args });
      const w = nextWaiters.find((n) => n.event === event);
      if (w) {
        nextWaiters.splice(nextWaiters.indexOf(w), 1);
        consumed.set(event, events.length);
        w.resolve(args);
      }
      if (event === "exit") {
        exited = true;
        for (const [id, pending] of waiting) {
          waiting.delete(id);
          pending.reject(new Error("the process exited before replying"));
        }
      }
    };
  const on = handle.on as (event: string, listener: (...args: unknown[]) => void) => unknown;
  for (const e of ["stalled", "resumed", "exit", "error"] as const) on.call(handle, e, record(e));
  const write = (msg: unknown) => handle.stdin.write(JSON.stringify(msg) + "\n");
  return {
    handle,
    fromProcess,
    garbage,
    events,
    request: (method, params, opts = {}) =>
      new Promise((resolve, reject) => {
        if (exited) return reject(new Error("the process has exited"));
        const id = `test-${++seq}`;
        const ms = opts.timeoutMs ?? 5_000;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`no reply to ${method} within ${ms} ms`));
        }, ms);
        waiting.set(id, {
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m as { result?: unknown; error?: { code?: number; message?: string } });
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      }),
    notify: (method, params) => write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }),
    next: (event) => {
      const from = consumed.get(event) ?? 0;
      const at = events.findIndex((e, i) => i >= from && e.event === event);
      if (at !== -1) {
        consumed.set(event, at + 1);
        return Promise.resolve(events[at]!.args);
      }
      return new Promise((resolve) => nextWaiters.push({ event, resolve }));
    },
  };
}
