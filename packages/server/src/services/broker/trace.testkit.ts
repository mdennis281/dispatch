/**
 * What a broker call does, in the order it does it: calls to the runtime, writes to the chat record, and what is
 * published. For pinning a sequence a person can see (which notice comes first, whether a restart is announced) before
 * the code behind it moves.
 */
import { vi } from "vitest";
import type { Chat, WsServerEvent } from "@dispatch/shared";
import { Store } from "../../store/index.js";
import { ScriptedSession, type ScriptedBroker } from "./scripted-harness.testkit.js";

const RUNTIME_CALLS = ["send", "setPermissionMode", "setModel", "setEffort", "compact", "interrupt", "dispose"] as const;

/** Written on the session's own write chain, so where they land between other steps is up to the disk. */
const OFF_THE_CHAIN = new Set(["status", "lastUserMessageAt"]);

const shown = (value: unknown): string => (value === undefined ? "-" : JSON.stringify(value));

function saved(patch: Partial<Chat>): string[] {
  const keys = Object.keys(patch).filter((k) => k !== "updatedAt") as (keyof Chat)[];
  if (keys.every((k) => OFF_THE_CHAIN.has(k))) return [];
  return [`save ${keys.map((k) => `${k}=${shown(patch[k])}`).join(" ")}`];
}

function published(event: WsServerEvent, rows: boolean): string[] {
  if (rows && event.type === "chat-message") return [`row ${event.message.kind}`];
  if (rows && event.type === "attention-resolve") return ["attention resolved"];
  switch (event.type) {
    case "chat-status": return [`status ${event.status}`];
    case "chat-update": return ["chat-update"];
    case "notice": return [`notice: ${event.text}`];
    case "error": return [`error: ${event.message}${event.detail ? ` (${event.detail})` : ""}`];
    case "attention-add": return [`attention ${event.item.kind}`];
    default: return [];
  }
}

export interface Trace {
  /** Every step since the last call, once nothing is being read or written any more. */
  take(): Promise<string[]>;
  /** The same wait, for a test that only needs things to have settled. */
  settled(): Promise<void>;
}

/**
 * Call `vi.restoreAllMocks()` afterwards: the runtime's methods are watched on their class. `rows` adds the transcript
 * rows and the attention items taken back, for code that waits for its own row before it goes on.
 */
export function traceOf(t: ScriptedBroker, { rows = false } = {}): Trace {
  let steps: string[] = [];
  let busy = 0;
  // Every store call is counted, so "settled" is a fact about the store and not a guess at how long a disk takes.
  const store = t.store as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(Store.prototype)) {
    const real = Object.getOwnPropertyDescriptor(Store.prototype, name)?.value as unknown;
    if (name === "constructor" || typeof real !== "function") continue;
    store[name] = (...args: unknown[]) => {
      if (name === "patchChat") steps.push(...saved(args[1] as Partial<Chat>));
      if (name === "saveChat") steps.push("save the whole chat");
      const result = (real as (...a: unknown[]) => unknown).apply(t.store, args);
      if (!(result instanceof Promise)) return result;
      busy++;
      return result.finally(() => busy--);
    };
  }
  for (const name of RUNTIME_CALLS) {
    const real = ScriptedSession.prototype[name] as (...a: unknown[]) => unknown;
    vi.spyOn(ScriptedSession.prototype, name).mockImplementation(function (this: ScriptedSession, ...args: unknown[]) {
      const [first, ...rest] = args;
      const said = name === "send" ? [(first as { text: string }).text] : [first, ...rest].filter((a) => a !== undefined).map(shown);
      steps.push(["runtime", name, ...said].join(" "));
      return real.apply(this, args);
    } as never);
  }
  t.bus.subscribe((event) => steps.push(...published(event, rows)));
  const settled = async (): Promise<void> => {
    for (let quiet = 0; quiet < 10; ) {
      await new Promise((r) => setImmediate(r));
      quiet = busy ? 0 : quiet + 1;
    }
  };
  return {
    settled,
    async take() {
      await settled();
      const taken = steps;
      steps = [];
      return taken;
    },
  };
}
