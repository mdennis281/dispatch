import { describe, it, expect } from "vitest";
import type { MessagePart } from "@dispatch/shared";
import type { BackgroundEnd } from "./terminal.js";
import type { NoticeGate } from "./queued-notice.js";
import { EXIT_NOTICE_COALESCE_MS, TerminalExitNotices, exitNoticeMessage, formatDuration } from "./terminal-exit-notice.js";

function end(over: Partial<BackgroundEnd> = {}): BackgroundEnd {
  return {
    chatId: "c1",
    terminalId: "c1::bake",
    name: "bake",
    command: "node bake.ts",
    exitCode: 0,
    outcome: "finished",
    durationMs: 372_000,
    tail: "adult-male: clean\ndone in 371s",
    notify: true,
    claimed: false,
    ...over,
  };
}

/** A notifier with a hand-cranked timer, and the messages it sent. */
function harness(opts: { gate?: NoticeGate; midTurn?: boolean } = {}) {
  let emit: (e: BackgroundEnd) => void = () => {};
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const sent: { chatId: string; text: string; parts: MessagePart[] }[] = [];
  const notices = new TerminalExitNotices({
    onBackgroundEnd: (fn) => {
      emit = fn;
      return () => {
        emit = () => {};
      };
    },
    send: async (chatId, text, parts) => {
      sent.push({ chatId, text, parts });
    },
    gate: opts.gate,
    isMidTurn: () => opts.midTurn ?? false,
    deps: {
      setTimer: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimer: (h) => {
        (h as { cleared: boolean }).cleared = true;
      },
    },
  });
  /** Fire the coalesce window, then let the gate's await and the send land. */
  const tick = async (): Promise<void> => {
    for (const t of timers.splice(0)) if (!t.cleared) t.fn();
    await new Promise((r) => setImmediate(r));
  };
  return { notices, emit: (e: BackgroundEnd) => emit(e), tick, timers, sent };
}

describe("TerminalExitNotices", () => {
  it("wakes the chat with one line and the tail as context", async () => {
    const h = harness();
    h.emit(end());
    expect(h.timers[0].ms).toBe(EXIT_NOTICE_COALESCE_MS);
    await h.tick();
    expect(h.sent).toHaveLength(1);
    const [msg] = h.sent;
    expect(msg.chatId).toBe("c1");
    expect(msg.parts[0]).toMatchObject({ kind: "brief", label: "Background command finished" });
    expect(msg.parts[0].text).toContain("`bake` exited 0 after 6m 12s.");
    expect(msg.parts[1]).toMatchObject({ kind: "context", label: "bake — last lines" });
    // The model reads the composed text, tail included.
    expect(msg.text).toContain("done in 371s");
  });

  it("coalesces exits that land together into one message per chat", async () => {
    const h = harness();
    h.emit(end({ name: "bake-a" }));
    h.emit(end({ name: "bake-b", exitCode: 1 }));
    h.emit(end({ chatId: "c2", name: "other" }));
    await h.tick();
    expect(h.sent.map((m) => m.chatId).sort()).toEqual(["c1", "c2"]);
    const c1 = h.sent.find((m) => m.chatId === "c1")!;
    expect(c1.parts[0].label).toBe("Background commands finished");
    expect(c1.parts[0].text).toContain("- `bake-a` exited 0");
    expect(c1.parts[0].text).toContain("- `bake-b` exited 1");
  });

  it("stays quiet for an opt-out, a claimed end, and a terminal closed or stopped on purpose", async () => {
    const h = harness();
    h.emit(end({ notify: false }));
    h.emit(end({ claimed: true }));
    h.emit(end({ outcome: "closed", exitCode: null }));
    h.emit(end({ outcome: "stopped", exitCode: 1 }));
    await h.tick();
    expect(h.timers).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it("says a shell that died under its command has no exit code", () => {
    const { parts } = exitNoticeMessage([end({ outcome: "shell-exited", exitCode: null })]);
    expect(parts[0].text).toContain("its shell died under it");
  });

  it("drops the context part when the command printed nothing", () => {
    const { parts } = exitNoticeMessage([end({ tail: "" })]);
    expect(parts).toHaveLength(1);
  });

  it("dispose drops a pending wake", async () => {
    const h = harness();
    h.emit(end());
    h.notices.dispose();
    await h.tick();
    expect(h.sent).toHaveLength(0);
  });
});

describe("TerminalExitNotices gate", () => {
  it("hands the gate the ends and whether the chat is mid-turn, and honours a drop", async () => {
    let seen: unknown;
    const h = harness({
      midTurn: true,
      gate: (n) => {
        seen = n;
        return false;
      },
    });
    h.emit(end());
    await h.tick();
    expect(h.sent).toHaveLength(0);
    expect(seen).toMatchObject({ kind: "background-exit", chatId: "c1", midTurn: true });
  });

  it("delivers when the gate throws", async () => {
    const h = harness({
      gate: () => {
        throw new Error("triage model down");
      },
    });
    h.emit(end());
    await h.tick();
    expect(h.sent).toHaveLength(1);
  });
});

describe("formatDuration", () => {
  it("reads like a person would say it", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(360_000)).toBe("6m");
    expect(formatDuration(372_000)).toBe("6m 12s");
    expect(formatDuration(3_840_000)).toBe("1h 4m");
  });
});
