/** The scheduler's rules, asked about states written out by hand: who holds a slot, who goes next, and why. */
import { describe, expect, it } from "vitest";
import type { ChatStatus, PauseState } from "@dispatch/shared";
import type { LiveSession, QueueEntry } from "./live-session.js";
import { SlotRules } from "./slot-rules.js";

interface ChatShape {
  status?: ChatStatus;
  /** Is it doing something, rather than blocked? */
  busy?: boolean;
  reserved?: boolean;
  onLoan?: boolean;
  reviewOf?: string;
  waitsOn?: string[];
  waitsOnPr?: number;
  project?: string;
  outbox?: number;
}
interface World {
  chats?: Record<string, ChatShape>;
  queue?: (Partial<QueueEntry> & { chatId: string })[];
  cap?: number;
  reviewersSkipCap?: boolean;
  uncappedProjects?: string[];
  paused?: PauseState;
  projectPauses?: Record<string, PauseState>;
  chatPauses?: Record<string, PauseState>;
}

const chat = (chatId: string, c: ChatShape): LiveSession =>
  ({
    chatId,
    projectId: c.project ?? "p1",
    status: c.status ?? "running",
    activity: { occupied: c.busy ?? false },
    slotReserved: c.reserved,
    onLentSlot: c.onLoan,
    reviewOf: c.reviewOf,
    waitingOn: {
      chats: new Map((c.waitsOn ?? []).map((id) => [id, 1])),
      prs: new Map(c.waitsOnPr === undefined ? [] : [[c.waitsOnPr, 1]]),
    },
    outbox: Array.from({ length: c.outbox ?? 0 }, () => ({})),
  }) as unknown as LiveSession;

function rules(world: World) {
  const sessions = new Map(Object.entries(world.chats ?? {}).map(([id, c]) => [id, chat(id, c)]));
  const queue = (world.queue ?? []).map((e, i): QueueEntry => ({ kind: "start", since: i, human: false, ...e }));
  const projectPauses = new Map(Object.entries(world.projectPauses ?? {}));
  const chatPauses = new Map(Object.entries(world.chatPauses ?? {}));
  const slots = new SlotRules({
    sessions,
    queue: () => queue,
    cap: () => world.cap ?? 1,
    reviewersSkipCap: () => world.reviewersSkipCap ?? false,
    uncappedProjects: () => new Set(world.uncappedProjects),
    pauseState: () => world.paused,
    projectPauses: () => projectPauses,
    chatPauses: () => chatPauses,
  });
  return {
    slots,
    session: (id: string) => sessions.get(id)!,
    entry: (id: string) => queue.find((e) => e.chatId === id)!,
  };
}

const pause = (...interrupted: string[]): PauseState => ({ since: 1, interrupted });

describe("who holds a slot", () => {
  it("a chat that is working or has been promised one, while its turn is open", () => {
    const { slots, session } = rules({
      chats: {
        working: { busy: true }, reserved: { reserved: true }, blocked: { status: "waiting" },
        asking: { status: "awaiting-input" }, settled: { status: "idle", busy: true }, queued: { status: "queued", reserved: true },
      },
    });
    const holds = ["working", "reserved", "blocked", "asking", "settled", "queued"].filter((id) => slots.holdsSlot(session(id)));
    expect(holds).toEqual(["working", "reserved"]);
    expect(slots.activeCount()).toBe(2);
    expect(["blocked", "asking", "settled", "queued"].map((id) => slots.isTurnLive(session(id)))).toEqual([true, true, false, false]);
  });

  it("a reviewer counts only while reviewers are inside the cap", () => {
    const chats = { rev: { busy: true, reviewOf: "o/r#7" }, me: { busy: true } };
    expect(rules({ chats }).slots.activeCount()).toBe(2);
    const outside = rules({ chats, reviewersSkipCap: true });
    expect(outside.slots.activeCount()).toBe(1);
    expect(outside.slots.admission("rev")).toBe("slot");
    expect(outside.slots.admission("me")).toBeUndefined();
  });

  it("a chat of an uncapped project never counts and is always admitted", () => {
    const chats = { light: { busy: true, project: "p2" }, heavy: { busy: true }, next: { status: "queued" } } as const;
    expect(rules({ chats: chats as never }).slots.activeCount()).toBe(2);
    const outside = rules({ chats: chats as never, uncappedProjects: ["p2"] });
    expect(outside.slots.activeCount()).toBe(1);
    expect(outside.slots.admission("light")).toBe("slot");
    expect(outside.slots.admission("next")).toBeUndefined();
  });
});

describe("admission", () => {
  it("an uncapped waiter has no slot to lend, but still moves its target up the queue", () => {
    const world: World = {
      chats: { busy: { busy: true }, light: { status: "waiting", waitsOn: ["heavy"], project: "p2" }, heavy: { status: "queued" } },
      queue: [{ chatId: "heavy" }],
    };
    expect(rules(world).slots.admission("heavy")).toBe("lent");
    const { slots, entry } = rules({ ...world, uncappedProjects: ["p2"] });
    expect(slots.admission("heavy")).toBeUndefined();
    expect(slots.tierOf(entry("heavy"))).toBe(1);
  });

  it("takes a free slot before a loan", () => {
    const chats = { boss: { status: "waiting", waitsOn: ["kid"] }, kid: { status: "queued" }, other: { busy: true } } as const;
    expect(rules({ chats: chats as never, cap: 2 }).slots.admission("kid")).toBe("slot");
    expect(rules({ chats: chats as never, cap: 1 }).slots.admission("kid")).toBe("lent");
  });

  it("lends one slot per blocked waiter, by chat or through the PR a reviewer is on", () => {
    const base = { other: { busy: true }, boss: { status: "waiting", waitsOn: ["kid"], waitsOnPr: 7 } } as const;
    const by = (more: Record<string, ChatShape>, id: string) =>
      rules({ chats: { ...(base as never as Record<string, ChatShape>), ...more } }).slots.admission(id);
    expect(by({ kid: { status: "queued" } }, "kid")).toBe("lent");
    expect(by({ rev: { status: "queued", reviewOf: "o/r#7" } }, "rev")).toBe("lent");
    expect(by({ rev: { status: "queued", reviewOf: "o/r#8" } }, "rev")).toBeUndefined();
    expect(by({ stranger: { status: "queued" } }, "stranger")).toBeUndefined();
    // Already lending to the reviewer, so it has nothing left for the child.
    expect(by({ kid: { status: "queued" }, rev: { busy: true, onLoan: true, reviewOf: "o/r#7" } }, "kid")).toBeUndefined();
    // The reviewer is running on an ordinary slot: that is not a loan.
    expect(by({ kid: { status: "queued" }, rev: { busy: true, reviewOf: "o/r#7" } }, "kid")).toBe("lent");
  });

  it("does not lend from a waiter that is still working, and counts load net of loans", () => {
    const working = rules({ chats: { boss: { busy: true, waitsOn: ["kid"] }, kid: { status: "queued" } } });
    expect(working.slots.admission("kid")).toBeUndefined();
    const net = rules({ cap: 2, chats: { a: { busy: true }, b: { busy: true, onLoan: true }, next: { status: "queued" } } });
    expect([net.slots.activeCount(), net.slots.lentCount(), net.slots.admission("next")]).toEqual([2, 1, "slot"]);
  });
});

describe("the order of the queue", () => {
  it("a human's answer, then a chat being waited on, then a resume, then a start; oldest first in each", () => {
    const { slots, entry } = rules({
      chats: {
        boss: { status: "waiting", waitsOn: ["kid"], waitsOnPr: 7 }, kid: { status: "queued" }, late: { status: "queued" }, early: { status: "queued" },
        back: { status: "waiting" }, answered: { status: "waiting" }, rev: { status: "queued", reviewOf: "o/r#7" },
      },
      queue: [
        { chatId: "late", since: 9 }, { chatId: "early", since: 1 }, { chatId: "back", kind: "resume", since: 8 },
        { chatId: "kid", since: 10 }, { chatId: "answered", kind: "resume", human: true, since: 11 }, { chatId: "rev", since: 12 },
      ],
    });
    expect(slots.orderedQueue().map((e) => [e.chatId, slots.tierOf(e)])).toEqual([
      ["answered", 0], ["kid", 1], ["rev", 1], ["back", 2], ["early", 3], ["late", 3],
    ]);
    // The same objects, because the scheduler removes the one it picked by identity.
    expect(slots.orderedQueue()[0]).toBe(entry("answered"));
    // "Human" says nothing about a start.
    expect(slots.tierOf({ chatId: "early", kind: "start", human: true })).toBe(3);
    expect([slots.isQueuedToStart("kid"), slots.isQueuedToStart("back")]).toEqual([true, false]);
  });

  it("a newcomer waits behind its own tier and above, but not behind a paused project or itself", () => {
    const queue = [{ chatId: "parked" }];
    const chats = { parked: { status: "queued" as const, project: "p2" }, me: { status: "queued" as const } };
    const start = (chatId: string) => ({ chatId, kind: "start" as const, human: false });
    expect(rules({ chats, queue }).slots.outranked(start("me"))).toBe(true);
    expect(rules({ chats, queue }).slots.outranked({ ...start("me"), kind: "resume" })).toBe(false);
    expect(rules({ chats, queue }).slots.outranked(start("parked"))).toBe(false);
    expect(rules({ chats, queue, projectPauses: { p2: pause() } }).slots.outranked(start("me"))).toBe(false);
  });
});

describe("pauses", () => {
  it("the widest pause answers for a chat, and every pause that cut it off still owes it", () => {
    const [all, project, mine] = [pause("a"), pause("b"), pause("c")];
    const chats = { a: { status: "idle" as const }, b: { status: "idle" as const }, c: { status: "idle" as const, project: "p2" } };
    const full = rules({ chats, paused: all, projectPauses: { p1: project }, chatPauses: { c: mine } });
    expect(full.slots.pauseFor(full.session("b"))).toBe(all);
    expect(["a", "b", "c"].map((id) => full.slots.interruptedByPause(full.session(id)))).toEqual([true, true, true]);
    const partial = rules({ chats, projectPauses: { p1: project }, chatPauses: { a: mine, c: mine } });
    expect(["a", "b", "c"].map((id) => partial.slots.pauseFor(partial.session(id)))).toEqual([project, project, mine]);
    expect(partial.slots.interruptedByPause(partial.session("a"))).toBe(false);
    expect([partial.slots.pauseFor(undefined), full.slots.pauseFor(undefined)]).toEqual([undefined, all]);
  });

  it("parks a settling chat only when it has work and the runtime holds none", () => {
    const { slots, session } = rules({
      chats: { work: { outbox: 1 }, cut: {}, clean: {}, free: { outbox: 1, project: "p2" } },
      projectPauses: { p1: pause("cut") },
    });
    const held = (id: string, pending = 0) => slots.holdsForPause(session(id), pending);
    expect([held("work"), held("cut"), held("clean"), held("free"), held("work", 1)]).toEqual([true, true, false, false, false]);
  });
});

describe("the snapshot", () => {
  it("shows live turns, and only the parked chats that are still parked", () => {
    const { slots } = rules({
      cap: 1, reviewersSkipCap: true,
      chats: {
        boss: { status: "waiting", waitsOn: ["kid"] }, kid: { busy: true, onLoan: true }, rev: { busy: true, reviewOf: "o/r#7" },
        next: { status: "queued" }, moved: { status: "idle" }, back: { status: "waiting" },
      },
      queue: [{ chatId: "next" }, { chatId: "moved" }, { chatId: "back", kind: "resume" }],
      chatPauses: { next: pause() },
    });
    expect(slots.schedulerSnapshot()).toEqual({
      paused: null, projectPauses: {}, chatPauses: { next: pause() }, cap: 1, lent: 1,
      running: [
        { chatId: "boss", status: "waiting", occupied: false, uncapped: false },
        { chatId: "kid", status: "running", occupied: true, uncapped: false },
        { chatId: "rev", status: "running", occupied: true, uncapped: true },
        { chatId: "back", status: "waiting", occupied: false, uncapped: false },
      ],
      queued: [{ chatId: "back", kind: "resume", tier: 2 }, { chatId: "next", kind: "start", tier: 3 }],
    });
  });
});
