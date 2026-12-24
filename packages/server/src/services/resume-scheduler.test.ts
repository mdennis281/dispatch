import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLimitSentence, parseSessionLimit, composeMessageText, type Chat, type MessagePart } from "@dispatch/shared";
import { Store } from "../store/index.js";
import { EventBus } from "../bus.js";
import { captureLogs } from "../log.js";
import { RETRY_DELAYS_MS } from "./limit-recovery.js";
import { ResumeScheduler, RESUME_PROMPT, RESUME_READ_RETRY_MS, FAILOVER_PROMPT } from "./resume-scheduler.js";

/** The sentence the SDK actually ends the turn with (verbatim from a transcript). */
const LIMIT = "You've hit your session limit · resets 4:50pm (America/Chicago)";

describe("parseSessionLimit", () => {
  // 2026-08-01T18:00:00Z = 1:00pm America/Chicago (CDT, UTC-5).
  const NOON_CT = Date.parse("2026-08-01T18:00:00.000Z");

  it("resolves the named zone's next occurrence of the clock time", () => {
    const limit = parseSessionLimit(LIMIT, NOON_CT)!;
    expect(limit).not.toBeNull();
    expect(limit.timeZone).toBe("America/Chicago");
    expect(limit.clock).toBe("4:50pm");
    // 4:50pm CDT the same day.
    expect(limit.resetsAt).toBe(Date.parse("2026-08-01T21:50:00.000Z"));
  });

  it("rolls to TOMORROW when the clock time has already passed today", () => {
    // 11pm CT — 4:50pm is behind us, so the next 4:50pm is the next day.
    const lateNight = Date.parse("2026-08-02T04:00:00.000Z");
    const limit = parseSessionLimit(LIMIT, lateNight)!;
    expect(limit.resetsAt).toBe(Date.parse("2026-08-02T21:50:00.000Z"));
    expect(limit.resetsAt).toBeGreaterThan(lateNight);
  });

  it("handles a 24h clock, a bare hour, and midnight/noon meridiems", () => {
    const at = (s: string) => parseSessionLimit(s, NOON_CT)?.resetsAt;
    // 16:50 with no zone → the host zone; assert only that it parsed + is ahead.
    expect(at("You've hit your usage limit · resets at 23:30")).toBeGreaterThan(NOON_CT);
    expect(at("You've reached your weekly limit · resets 5pm (America/Chicago)")).toBe(
      Date.parse("2026-08-01T22:00:00.000Z"),
    );
    // 12am is midnight, not noon.
    expect(at("You've hit your session limit · resets 12am (America/Chicago)")).toBe(
      Date.parse("2026-08-02T05:00:00.000Z"),
    );
    expect(at("You've hit your session limit · resets 12pm (America/Chicago)")).toBe(
      Date.parse("2026-08-02T17:00:00.000Z"),
    );
  });

  it("returns null for anything that isn't a limit notice with a time", () => {
    expect(parseSessionLimit(undefined, NOON_CT)).toBeNull();
    expect(parseSessionLimit("Error: connection reset", NOON_CT)).toBeNull();
    // A limit sentence with no reset time can't be scheduled.
    expect(parseSessionLimit("You've hit your session limit", NOON_CT)).toBeNull();
    // Garbage clock values don't produce a bogus instant.
    expect(parseSessionLimit("You've hit your session limit · resets 99:99", NOON_CT)).toBeNull();
  });

  it("survives an unrecognised zone instead of throwing", () => {
    const limit = parseSessionLimit(
      "You've hit your session limit · resets 4:50pm (Mars/Olympus)",
      NOON_CT,
    );
    expect(limit?.resetsAt).toBeGreaterThan(NOON_CT);
  });

  it("reads the WEEKLY sentence, which puts a date before the clock", () => {
    // Verbatim from a chat that failed instead of falling back: the regex
    // wanted a digit straight after "resets" and saw "Nov".
    const weekly = "You've hit your weekly limit · resets Nov 11, 6pm (America/Chicago)";
    // Seen on 2026-11-07 at 2:18pm CST (UTC-6).
    const seen = Date.parse("2026-11-07T20:18:00.000Z");
    const limit = parseSessionLimit(weekly, seen)!;
    expect(limit).not.toBeNull();
    expect(limit.clock).toBe("6:00pm");
    expect(limit.timeZone).toBe("America/Chicago");
    // The named day, not the next 6pm — that would resume four days early.
    expect(limit.resetsAt).toBe(Date.parse("2026-11-12T00:00:00.000Z"));
  });

  it("accepts the dated shape's variants and rolls a past date into next year", () => {
    const at = (s: string, now = NOON_CT) => parseSessionLimit(s, now)?.resetsAt;
    expect(at("You've hit your weekly limit · resets Aug 4, 9:30am (America/Chicago)")).toBe(
      Date.parse("2026-08-04T14:30:00.000Z"),
    );
    expect(at("You've hit your weekly limit · resets August 4 at 9:30am (America/Chicago)")).toBe(
      Date.parse("2026-08-04T14:30:00.000Z"),
    );
    // Dec 30 CST, resetting Jan 2: the sentence has no year, so it's next year's.
    const dec30 = Date.parse("2026-12-30T18:00:00.000Z");
    expect(at("You've hit your weekly limit · resets Jan 2, 6pm (America/Chicago)", dec30)).toBe(
      Date.parse("2027-01-03T00:00:00.000Z"),
    );
    // A word that isn't a month is not a date to schedule against.
    expect(at("You've hit your weekly limit · resets Soon 5, 6pm (America/Chicago)")).toBeUndefined();
  });

  it("calls a sentence a limit even when its reset time won't read", () => {
    expect(isLimitSentence("You've hit your weekly limit · resets whenever")).toBe(true);
    expect(isLimitSentence("Error: connection reset")).toBe(false);
    expect(isLimitSentence(undefined)).toBe(false);
  });

  it("stays linear on a long whitespace run (CodeQL polynomial-redos)", () => {
    const tabs = "\t".repeat(50_000);
    const started = performance.now();
    isLimitSentence(`hit your${tabs}x`);
    parseSessionLimit(`You've hit your weekly limit · resets${tabs}x`, NOON_CT);
    parseSessionLimit(`You've hit your weekly limit · resets Nov 11,${tabs}x`, NOON_CT);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("ResumeScheduler", () => {
  let dir: string;
  let store: Store;
  let bus: EventBus;
  /** Pending fake timers: fire them by hand so nothing waits on wall-clock. */
  let timers: { id: number; fn: () => void; ms: number }[];
  let clock: number;
  let sent: { chatId: string; text: string; parts?: MessagePart[] }[];
  let sendFails: string | null;

  const NOW = Date.parse("2026-08-01T18:00:00.000Z");

  function makeScheduler() {
    let nextId = 1;
    return new ResumeScheduler({
      store,
      bus,
      send: async (chatId, text, parts) => {
        if (sendFails) throw new Error(sendFails);
        sent.push({ chatId, text, parts });
      },
      deps: {
        now: () => clock,
        setTimer: (fn, ms) => {
          const id = nextId++;
          timers.push({ id, fn, ms });
          return id;
        },
        clearTimer: (h) => {
          timers = timers.filter((t) => t.id !== h);
        },
        genId: () => `n${nextId++}`,
      },
    });
  }

  /** Run every armed timer (like the wall clock reaching them) and let it land. */
  async function tick(s: ResumeScheduler) {
    const due = timers;
    timers = [];
    for (const t of due) t.fn();
    await s.drain();
  }

  function chat(id: string): Chat {
    return {
      id,
      projectId: "p1",
      title: "Work",
      modeId: "auto",
      effort: "medium",
      worktrees: [],
      prs: [],
      createdAt: NOW - 60_000,
    };
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-resume-"));
    store = new Store(dir);
    bus = new EventBus();
    timers = [];
    clock = NOW;
    sent = [];
    sendFails = null;
    await store.saveChat(chat("c1"));
  });

  it("ignores an error that isn't a usage limit", async () => {
    const s = makeScheduler();
    expect(await s.onTurnError("c1", "Error: ECONNRESET")).toBeNull();
    expect(s.isArmed("c1")).toBe(false);
    expect((await store.getChat("c1"))?.resume).toBeUndefined();
  });

  /* ------------------------------------------------------ the resume path */

  it("plans, persists, and fires the continuation when the limit lifts", async () => {
    const s = makeScheduler();
    const updates: Chat[] = [];
    bus.on("chat-update", (e) => updates.push(e.chat));

    const plan = await s.onTurnError("c1", LIMIT);
    expect(plan).toMatchObject({ reason: LIMIT, prompt: RESUME_PROMPT });
    expect(plan!.at).toBe(Date.parse("2026-08-01T21:50:00.000Z"));
    // Persisted (a restart must be able to re-arm it) and broadcast.
    expect((await store.getChat("c1"))?.resume?.at).toBe(plan!.at);
    expect(updates.at(-1)?.resume?.at).toBe(plan!.at);
    expect(s.isArmed("c1")).toBe(true);
    // Armed for exactly the remaining wait, not some fixed retry interval.
    expect(timers[0]!.ms).toBe(plan!.at - NOW);

    clock = plan!.at;
    await tick(s);

    // Sent as a Dispatch `brief`, not as words the human typed: a chat that
    // resumed itself must not read as though they came back and asked it to.
    // The composed text is unchanged, so the model gets the same prompt.
    expect(sent).toEqual([
      {
        chatId: "c1",
        text: RESUME_PROMPT,
        parts: [
          { kind: "brief", label: "Usage limit lifted — continuing", text: RESUME_PROMPT },
        ],
      },
    ]);
    expect(composeMessageText(sent[0]!.parts!)).toBe(RESUME_PROMPT);
    // Marked fired so a later restore() can't send it a second time.
    expect((await store.getChat("c1"))?.resume?.firedAt).toBe(clock);
    // …and the transcript explains where the new turn came from.
    const rows = await store.readMessages("c1");
    expect(rows.at(-1)).toMatchObject({
      kind: "notice",
      level: "info",
      text: "Usage limit lifted — continuing automatically.",
    });
  });

  it("puts the resume back when the chat cannot be read, instead of dropping it", async () => {
    const s = makeScheduler();
    const plan = await s.onTurnError("c1", LIMIT);
    clock = plan!.at;
    const read = store.getChat.bind(store);
    store.getChat = async () => {
      throw new Error("EBUSY");
    };
    await tick(s);
    expect(sent).toEqual([]);
    expect(s.isArmed("c1")).toBe(true);
    expect(timers[0]!.ms).toBe(RESUME_READ_RETRY_MS);

    store.getChat = read;
    clock += RESUME_READ_RETRY_MS;
    await tick(s);
    expect(sent.map((m) => m.chatId)).toEqual(["c1"]);
  });

  it("re-arms the readable chats at boot when another record is corrupt", async () => {
    await makeScheduler().onTurnError("c1", LIMIT);
    mkdirSync(join(dir, "chats", "broken"), { recursive: true });
    writeFileSync(join(dir, "chats", "broken", "chat.json"), "{");
    const rebooted = makeScheduler();
    await rebooted.restore();
    expect(rebooted.isArmed("c1")).toBe(true);
  });

  it("re-sleeps instead of firing early when the timer wakes ahead of time", async () => {
    const s = makeScheduler();
    await s.onTurnError("c1", LIMIT);
    // Wake with an hour still to go (the clamped-long-sleep case).
    clock = Date.parse("2026-08-01T20:50:00.000Z");
    await tick(s);
    expect(sent).toEqual([]);
    expect(s.isArmed("c1")).toBe(true);
    expect((await store.getChat("c1"))?.resume?.firedAt).toBeUndefined();
  });

  it("reports a failed continuation in the transcript instead of failing silently", async () => {
    const s = makeScheduler();
    const plan = await s.onTurnError("c1", LIMIT);
    sendFails = "session is gone";
    clock = plan!.at;
    await tick(s);
    const rows = await store.readMessages("c1");
    expect(rows.at(-1)).toMatchObject({
      kind: "notice",
      level: "error",
      text: "Could not continue automatically: session is gone",
    });
  });

  it("tries a failed continuation again, a bounded number of times, and says when it stops", async () => {
    const s = makeScheduler();
    const logs = captureLogs({ level: "info" });
    try {
      const plan = await s.onTurnError("c1", LIMIT);
      sendFails = "session is gone";
      clock = plan!.at;
      await tick(s);
      for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
        expect(s.isArmed("c1")).toBe(true);
        expect(timers[0]!.ms).toBe(delay);
        // Persisted un-fired, so a restart between two tries keeps both the plan
        // and the count.
        const saved = (await store.getChat("c1"))?.resume;
        expect(saved).toMatchObject({ attempts: i + 1, at: clock + delay });
        expect(saved?.firedAt).toBeUndefined();
        clock += delay;
        await tick(s);
      }
      expect(s.isArmed("c1")).toBe(false);
      expect((await store.readMessages("c1")).at(-1)).toMatchObject({
        level: "error",
        text: expect.stringContaining("Gave up continuing automatically"),
      });
      expect(logs.records.filter((r) => r.msg === "gave up continuing the chat")).toMatchObject([
        { level: "error", chatId: "c1" },
      ]);
    } finally {
      logs.restore();
    }
  });

  it("continues on the retry once the fault has cleared", async () => {
    const s = makeScheduler();
    const plan = await s.onTurnError("c1", LIMIT);
    sendFails = "EBUSY";
    clock = plan!.at;
    await tick(s);
    sendFails = null;
    clock += RETRY_DELAYS_MS[0]!;
    await tick(s);
    expect(sent).toMatchObject([{ chatId: "c1", text: RESUME_PROMPT, parts: [{ label: "Trying again to continue" }] }]);
    expect(s.isArmed("c1")).toBe(false);
  });

  it("drops a retry when somebody has already picked the chat up", async () => {
    const s = makeScheduler();
    const plan = await s.onTurnError("c1", LIMIT);
    sendFails = "EBUSY";
    clock = plan!.at;
    await tick(s);
    sendFails = null;
    // What `sendMessage` stamps when it accepts a message.
    await store.patchChat("c1", { lastUserMessageAt: clock + 5_000 });
    clock += RETRY_DELAYS_MS[0]!;
    await tick(s);
    expect(sent).toEqual([]);
    expect((await store.getChat("c1"))?.resume?.cancelledAt).toBe(clock);
  });

  /* ------------------------------------------------------ the cancel path */

  it("cancels: disarms the timer, records it, and never sends", async () => {
    const s = makeScheduler();
    const plan = await s.onTurnError("c1", LIMIT);

    const saved = await s.cancel("c1");
    expect(saved?.resume).toMatchObject({ at: plan!.at, cancelledAt: NOW });
    expect(s.isArmed("c1")).toBe(false);
    expect(timers).toHaveLength(0);

    // Even if a stray timer did fire, the persisted cancel is the gate.
    clock = plan!.at;
    await tick(s);
    expect(sent).toEqual([]);
  });

  it("cancel is a no-op (409-able) with nothing pending, or after firing", async () => {
    const s = makeScheduler();
    expect(await s.cancel("c1")).toBeNull();

    const plan = await s.onTurnError("c1", LIMIT);
    clock = plan!.at;
    await tick(s);
    expect(sent).toHaveLength(1);
    // Already fired → nothing left to cancel.
    expect(await s.cancel("c1")).toBeNull();
    // …and cancelling twice doesn't re-write the record.
    await s.onTurnError("c1", LIMIT);
    expect(await s.cancel("c1")).not.toBeNull();
    expect(await s.cancel("c1")).toBeNull();
  });

  /* ------------------------------------------------------------- restart */

  it("re-arms pending plans on restore and skips cancelled/fired ones", async () => {
    await store.saveChat({
      ...chat("c2"),
      resume: { at: NOW + 5_000, reason: LIMIT, prompt: RESUME_PROMPT },
    });
    await store.saveChat({
      ...chat("c3"),
      resume: { at: NOW + 5_000, reason: LIMIT, prompt: RESUME_PROMPT, cancelledAt: NOW },
    });
    await store.saveChat({
      ...chat("c4"),
      resume: { at: NOW - 5_000, reason: LIMIT, prompt: RESUME_PROMPT, firedAt: NOW },
    });

    const s = makeScheduler();
    await s.restore();
    expect(s.isArmed("c2")).toBe(true);
    expect(s.isArmed("c3")).toBe(false);
    expect(s.isArmed("c4")).toBe(false);

    clock = NOW + 5_000;
    await tick(s);
    expect(sent).toMatchObject([{ chatId: "c2", text: RESUME_PROMPT }]);
  });

  it("fires straight away for a plan whose reset passed while the server was down", async () => {
    await store.saveChat({
      ...chat("c5"),
      resume: { at: NOW - 60 * 60_000, reason: LIMIT, prompt: RESUME_PROMPT },
    });
    const s = makeScheduler();
    await s.restore();
    expect(timers.find((t) => t.ms === 0)).toBeTruthy();
    await tick(s);
    expect(sent).toMatchObject([{ chatId: "c5", text: RESUME_PROMPT }]);
  });

  it("dispose drops every armed timer", async () => {
    const s = makeScheduler();
    await s.onTurnError("c1", LIMIT);
    s.dispose();
    expect(timers).toHaveLength(0);
    expect(s.isArmed("c1")).toBe(false);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));
});

describe("ResumeScheduler — falling back instead of waiting", () => {
  // Re-declared rather than shared with the block above: these cases all turn
  // on the failover seam, which the other block deliberately leaves unwired so
  // it keeps asserting the pre-failover behaviour.
  let dir: string;
  let store: Store;
  let bus: EventBus;
  let timers: { id: number; fn: () => void; ms: number }[];
  let sent: { text: string; parts?: MessagePart[] }[];
  let calls: { reason: string; resetsAt: number | undefined }[];
  let result: { to: { id: string; name: string } } | null;
  const NOW = Date.parse("2026-08-01T18:00:00.000Z");
  const LIMIT_SENTENCE = "You've hit your session limit · resets 4:50pm (America/Chicago)";
  const RESET = Date.parse("2026-08-01T21:50:00.000Z");

  function make() {
    let nextId = 1;
    return new ResumeScheduler({
      store,
      bus,
      send: async (_chatId, text, parts) => void sent.push({ text, parts }),
      failover: {
        onLimit: async (_chatId, reason, resetsAt) => {
          calls.push({ reason, resetsAt });
          return result as never;
        },
        onContinueFailed: async () => null,
        currentAccount: async () => null,
      },
      deps: {
        now: () => NOW,
        setTimer: (fn, ms) => {
          const id = nextId++;
          timers.push({ id, fn, ms });
          return id;
        },
        clearTimer: (h) => {
          timers = timers.filter((t) => t.id !== h);
        },
        genId: () => `n${nextId++}`,
      },
    });
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-resume-fo-"));
    store = new Store(dir);
    bus = new EventBus();
    timers = [];
    sent = [];
    calls = [];
    result = { to: { id: "claude2", name: "Two" } };
    await store.saveChat({
      id: "c1",
      projectId: "p1",
      title: "Work",
      worktrees: [],
      prs: [],
      createdAt: NOW - 60_000,
    } as Chat);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("prefers a fallback account over waiting out the window", async () => {
    const s = make();
    // No plan: there is nothing to wait for, so nothing is persisted or armed.
    expect(await s.onTurnError("c1", LIMIT_SENTENCE)).toBeNull();
    expect(s.isArmed("c1")).toBe(false);
    expect((await store.getChat("c1"))?.resume).toBeUndefined();
    // It continued immediately, as a brief rather than the human's own bubble.
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe(FAILOVER_PROMPT);
    expect(sent[0]!.parts?.[0]).toMatchObject({ kind: "brief" });
    expect(sent[0]!.parts?.[0]).toMatchObject({ label: expect.stringContaining("Two") });
  });

  it("hands the parsed reset time to the failover so it can mark the account dead", async () => {
    const s = make();
    await s.onTurnError("c1", LIMIT_SENTENCE);
    expect(calls).toEqual([{ reason: LIMIT_SENTENCE, resetsAt: RESET }]);
  });

  it("falls back on WAITING when there is nowhere to fall back to", async () => {
    result = null;
    const s = make();
    const plan = await s.onTurnError("c1", LIMIT_SENTENCE);
    expect(plan?.at).toBe(RESET);
    expect(plan?.prompt).toBe(RESUME_PROMPT);
    expect(s.isArmed("c1")).toBe(true);
    expect(sent).toEqual([]);
  });

  it("never consults the failover for an error that isn't a limit", async () => {
    const s = make();
    expect(await s.onTurnError("c1", "Error: ECONNRESET")).toBeNull();
    expect(calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("acts on a runtime-reported limit the Claude sentence regex cannot read", async () => {
    // Codex reports a code plus an exact timestamp. Before the hit was
    // forwarded this fell through as an ordinary error and did nothing at all.
    const s = make();
    expect(
      await s.onTurnError("c1", "usage_limit_reached", {
        reason: "usage_limit_reached",
        resetsAt: RESET,
      }),
    ).toBeNull();
    expect(calls).toEqual([{ reason: "usage_limit_reached", resetsAt: RESET }]);
    expect(sent).toHaveLength(1);
  });

  it("waits out a runtime-reported limit when no fallback is available", async () => {
    result = null;
    const s = make();
    const plan = await s.onTurnError("c1", "usage_limit_reached", {
      reason: "usage_limit_reached",
      resetsAt: RESET,
    });
    expect(plan?.at).toBe(RESET);
  });

  it("leaves a limit with no readable reset as an ordinary error", async () => {
    // Nowhere to go AND no instant to wake at — there is nothing to schedule.
    result = null;
    const s = make();
    expect(await s.onTurnError("c1", "You've hit your session limit")).toBeNull();
    expect(s.isArmed("c1")).toBe(false);
  });

  it("treats a failover that throws as no fallback at all", async () => {
    const s = new ResumeScheduler({
      store,
      bus,
      send: async (_c, text, parts) => void sent.push({ text, parts }),
      failover: {
        onLimit: async () => {
          throw new Error("usage endpoint down");
        },
        onContinueFailed: async () => null,
        currentAccount: async () => null,
      },
      deps: { now: () => NOW, setTimer: () => 1, clearTimer: () => {}, genId: () => "n1" },
    });
    const plan = await s.onTurnError("c1", LIMIT_SENTENCE);
    expect(plan?.at).toBe(RESET);
    expect(sent).toEqual([]);
  });
});
