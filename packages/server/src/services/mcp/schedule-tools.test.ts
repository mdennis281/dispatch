import { describe, expect, it } from "vitest";
import type { Schedule, ScheduleInput, SchedulesResponse } from "@dispatch/shared";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { createScheduleTools, type ManagerMcpSchedules, type ScheduleConsentRequest } from "./schedule-tools.js";
import { createWakeTools } from "./wake-tools.js";

const NIGHTLY: Schedule = {
  id: "nightly", name: "Nightly", cron: "0 2 * * *", prompt: "Sweep.", model: "m1", enabled: true, catchUp: true, file: "nightly.md",
};

function setup(over: { approve?: boolean; onAsk?: () => void; schedules?: Schedule[]; errors?: SchedulesResponse["errors"] } = {}) {
  const asked: ScheduleConsentRequest[] = [];
  const written: ScheduleInput[] = [];
  const response = (schedules: Schedule[]): SchedulesResponse => ({
    schedules: schedules.map((schedule) => ({ schedule, state: null, nextRunAt: null, runs: [] })),
    active: true, serverTimeZone: "UTC", errors: over.errors ?? [],
  });
  const schedules: ManagerMcpSchedules = {
    list: async () => response(over.schedules ?? []),
    consent: async (r) => { asked.push(r); over.onAsk?.(); return { approved: over.approve ?? true, auto: false }; },
    write: async (s) => { written.push(s); return response([{ enabled: true, catchUp: true, file: `${s.id}.md`, ...JSON.parse(JSON.stringify(s)) }]); },
    remove: async () => response([]),
  };
  const edit = (s: Schedule[]) => { over.schedules = s; };
  const { scheduleWrite } = createScheduleTools({ chatId: "c1", schedules } as unknown as ManagerMcpContext);
  const write = async (args: Record<string, unknown>) => {
    const r = await scheduleWrite.handler(args as never, {});
    return { isError: r.isError, text: (r.content[0] as { text: string }).text };
  };
  return { asked, written, write, edit };
}

describe("schedule_write", () => {
  it("creates one after the human agrees", async () => {
    const t = setup();
    const r = await t.write({ id: "audit", cron: "0 9 * * *", prompt: "Audit.", reuseChat: true, reason: "asked" });
    expect(r.isError).toBeFalsy();
    expect(t.asked).toMatchObject([{ isNew: true, reason: "asked" }]);
    expect(t.written).toMatchObject([{ id: "audit", name: "audit", reuseChat: true }]);
  });

  it("writes nothing when they decline", async () => {
    const t = setup({ approve: false });
    const r = await t.write({ id: "audit", cron: "0 9 * * *", prompt: "Audit." });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("Do NOT retry");
    expect(t.written).toEqual([]);
  });

  it("keeps what a change leaves out, and clears what it nulls", async () => {
    const t = setup({ schedules: [NIGHTLY] });
    await t.write({ id: "nightly", enabled: false, model: null });
    expect(t.asked[0]!.isNew).toBe(false);
    expect(t.written[0]).toMatchObject({ name: "Nightly", cron: "0 2 * * *", prompt: "Sweep.", enabled: false });
    expect(t.written[0]!.model).toBeUndefined();
  });

  it("does not undo an edit made while the card was open", async () => {
    const t = setup({ schedules: [NIGHTLY], onAsk: () => t.edit([{ ...NIGHTLY, enabled: false }]) });
    expect((await t.write({ id: "nightly", prompt: "New." })).text).toContain("changed while the approval was open");
    expect(t.written).toEqual([]);
  });

  it("drops the old provider's model when only the provider changes", async () => {
    const t = setup({ schedules: [{ ...NIGHTLY, harness: "claude" }] });
    await t.write({ id: "nightly", provider: null });
    await t.write({ id: "nightly", provider: "claude" });
    await t.write({ id: "nightly", provider: null, model: "m2" });
    expect(t.written.map((s) => s.model)).toEqual([undefined, "m1", "m2"]);
  });

  it("refuses without a card: a bad cron, a missing prompt, a file that does not load", async () => {
    const t = setup({ errors: [{ file: "broken.md", message: "missing `cron`" }] });
    expect((await t.write({ id: "a", cron: "* * * * *", prompt: "x" })).isError).toBe(true);
    expect((await t.write({ id: "a", cron: "0 9 * * *" })).isError).toBe(true);
    expect((await t.write({ id: "broken", cron: "0 9 * * *", prompt: "x" })).text).toContain("does not load");
    expect(t.written).toEqual([]);
    expect(t.asked).toEqual([]);
  });
});

describe("chat_wake", () => {
  it("defaults to the calling chat, and holds other chats to the peer limit", async () => {
    const queued: unknown[] = [];
    const wakes = {
      queue: async (w: { to: string; message: string; at: number }) => {
        queued.push(w);
        return { ok: true as const, wake: { id: "w1", chatId: w.to, fromChatId: "c1", message: w.message, at: w.at, createdAt: 0 } };
      },
      list: async () => [], cancel: async () => true,
    };
    const { chatWake } = createWakeTools({ chatId: "c1", wakes, now: () => 0 } as unknown as ManagerMcpContext);
    await chatWake.handler({ message: "again", inSeconds: 3600 } as never, {});
    expect(queued).toEqual([{ to: "c1", message: "again", at: 3_600_000 }]);
    const long = "x".repeat(1000);
    expect((await chatWake.handler({ message: long, inSeconds: 3600, chatId: "c2" } as never, {})).isError).toBe(true);
    expect((await chatWake.handler({ message: long, inSeconds: 3600 } as never, {})).isError).toBeFalsy();
  });
});
