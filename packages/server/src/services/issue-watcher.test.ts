import { describe, expect, it, vi } from "vitest";
import type { Issue, IssueClaim, IssueConfig, IssueWatch, Project } from "@dispatch/shared";
import type { AppSettings } from "../store/index.js";
import { EventBus } from "../bus.js";
import { captureLogs } from "../log.js";
import { CLAIM_GRACE_MS, IssueWatcher, type IssueWatcherOptions, type IssueWatcherSpawn } from "./issue-watcher.js";
import type { BoundIssueTracker } from "./issues/service.js";

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-09-15T12:00:00Z");

function issue(number: number, over: Partial<Issue> = {}): Issue {
  return {
    number,
    title: `Issue ${number}`,
    body: "body",
    state: "open",
    url: `https://github.com/acme/api/issues/${number}`,
    author: "alice",
    authorTrust: "owner",
    authorIsBot: false,
    labels: [],
    assignees: [],
    commentCount: 0,
    createdAt: new Date(T0 + number * 1000).toISOString(),
    updatedAt: new Date(T0 + number * 1000).toISOString(),
    ...over,
  };
}

/** The store surface the watcher uses, in memory. */
function fakeStore(over: { settings?: Partial<AppSettings>; projects?: string[] } = {}) {
  const claims = new Map<string, IssueClaim>();
  const watches = new Map<string, IssueWatch>();
  const store: IssueWatcherOptions["store"] = {
    listProjects: async () => (over.projects ?? ["p1"]).map((id) => ({ id, repoPath: "/r" }) as Project),
    getProject: async (id) => ({ id, repoPath: "/r" }) as Project,
    getSettings: async () => ({ ...(over.settings ?? {}) }) as AppSettings,
    listIssueClaims: async (projectId) => [...claims.values()].filter((c) => !projectId || c.projectId === projectId),
    claimIssues: async (rows) => {
      const taken: IssueClaim[] = [];
      for (const c of rows) {
        if (claims.has(c.key)) continue;
        claims.set(c.key, c);
        taken.push(c);
      }
      return taken;
    },
    deleteIssueClaim: async (key) => {
      claims.delete(key);
    },
    updateIssueClaim: async (key, update) => {
      const prev = claims.get(key);
      if (!prev) return null;
      const next = { ...prev, ...update };
      claims.set(key, next);
      return next;
    },
    getIssueWatch: async (projectId) => watches.get(projectId) ?? null,
    saveIssueWatch: async (w) => {
      watches.set(w.projectId, w);
      return w;
    },
  };
  return { store, claims, watches };
}

function fakeTracker(open: Issue[]) {
  const labels = new Map<number, Set<string>>();
  // Reads see the labels `update` wrote, the way GitHub's do: the watcher now
  // tells a parked issue from a working one by whether the claim label is
  // still on it, so a fake that forgot its own writes would park every claim.
  const live = (i: Issue): Issue => (labels.has(i.number) ? { ...i, labels: [...labels.get(i.number)!] } : i);
  const update = vi.fn(async (n: number, patch: { addLabels?: string[]; removeLabels?: string[] }) => {
    const set = labels.get(n) ?? new Set<string>(open.find((i) => i.number === n)?.labels ?? []);
    for (const l of patch.addLabels ?? []) set.add(l);
    for (const l of patch.removeLabels ?? []) set.delete(l);
    labels.set(n, set);
    const found = open.find((i) => i.number === n) ?? issue(n, { state: "closed" });
    return { ...found, labels: [...set] };
  });
  const tracker: BoundIssueTracker = {
    source: { provider: "github", repo: "acme/api" },
    from: "origin",
    list: vi.fn(async () => open.filter((i) => i.state === "open").map(live)),
    get: vi.fn(async (n: number) => {
      const found = open.find((i) => i.number === n);
      return found ? live(found) : null;
    }),
    comments: async () => [],
    comment: async (_n, body) => ({ id: "1", author: "bot", authorTrust: "owner" as const, body, createdAt: "" }),
    create: async () => {
      throw new Error("the watcher never opens issues");
    },
    update,
  };
  return { tracker, labels, update };
}

function watcher(input: {
  open: Issue[];
  config?: IssueConfig | null;
  settings?: Partial<AppSettings>;
  active?: boolean;
  spawn?: IssueWatcherOptions["spawn"];
  chatExists?: IssueWatcherOptions["chatExists"];
}) {
  const clock = { now: T0 };
  const { store, claims, watches } = fakeStore({ settings: input.settings });
  const { tracker, labels, update } = fakeTracker(input.open);
  const spawns: IssueWatcherSpawn[] = [];
  const spawn =
    input.spawn ??
    (async (s: IssueWatcherSpawn) => {
      spawns.push(s);
      return { chatId: `chat-${spawns.length}` };
    });
  const bus = new EventBus();
  const notices: string[] = [];
  bus.on("notice", (e) => notices.push(e.text));
  const w = new IssueWatcher({
    store,
    bus,
    configFor: () => input.config === undefined ? { enabled: true } : input.config,
    trackerFor: async () => tracker,
    spawn,
    chatExists: input.chatExists,
    active: () => input.active ?? true,
    now: () => clock.now,
    setTimer: () => 1,
    clearTimer: () => {},
  });
  /** Enrol: the first poll only sets the baseline. */
  const enrol = async () => {
    const r = await w.pollNow("p1");
    expect(r.skipped).toBe("baseline-set");
  };
  return { w, clock, store, claims, watches, tracker, labels, update, spawns, bus, notices, enrol };
}

describe("IssueWatcher", () => {
  it("takes nothing on the first poll after enrolment — the backlog stays where it is", async () => {
    const before = new Date(T0 - HOUR).toISOString();
    const t = watcher({ open: [issue(1, { createdAt: before }), issue(2, { createdAt: before })] });
    await t.enrol();
    expect(t.spawns).toHaveLength(0);
    expect(t.watches.get("p1")?.baselineAt).toBe(T0);
    // A later poll still refuses those two: they predate the baseline.
    t.clock.now = T0 + HOUR;
    const r = await t.w.pollNow("p1");
    expect(r.taken).toEqual([]);
    expect(r.seen.map((s) => s.reason)).toEqual(["opened before enrolment", "opened before enrolment"]);
  });

  it("claims, labels, and starts ONE chat for a batch of new issues", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 5 } });
    await t.enrol();
    t.clock.now = T0 + HOUR;
    open.push(issue(10, { createdAt: new Date(T0 + 10_000).toISOString() }), issue(11, { createdAt: new Date(T0 + 20_000).toISOString() }));
    const r = await t.w.pollNow("p1");
    expect(r.taken).toEqual([10, 11]);
    expect(r.chatId).toBe("chat-1");
    expect(t.spawns).toHaveLength(1);
    expect(t.spawns[0]!.issues.map((i) => i.number)).toEqual([10, 11]);
    expect(t.spawns[0]!.policy.mode).toBe("triage");
    // Both labelled BEFORE the spawn, and both rows point at the chat.
    expect([...t.labels.get(10)!]).toEqual(["dispatch:working"]);
    expect(t.claims.get("github:acme/api#10")).toMatchObject({ state: "working", chatId: "chat-1" });
    expect(t.notices).toEqual(["Started a chat for 2 new issues in github:acme/api"]);
  });

  it("never re-takes an issue it already holds, and skips one another instance labelled", async () => {
    const open = [issue(10, { createdAt: new Date(T0 + 1).toISOString() })];
    const t = watcher({ open });
    await t.enrol();
    t.clock.now = T0 + HOUR;
    expect((await t.w.pollNow("p1")).taken).toEqual([10]);
    open.push(issue(11, { createdAt: new Date(T0 + 2).toISOString(), labels: ["Dispatch:Working"] }));
    t.clock.now = T0 + 2 * HOUR;
    const r = await t.w.pollNow("p1");
    expect(r.taken).toEqual([]);
    expect(r.seen).toEqual([
      expect.objectContaining({ number: 10, reason: "working by this instance" }),
      expect.objectContaining({ number: 11, reason: "already claimed (dispatch:working)" }),
    ]);
    expect(t.spawns).toHaveLength(1);
  });

  it("honours the concurrency cap, oldest first, and the interval between polls", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 2, intervalMinutes: 30 } });
    await t.enrol();
    for (const n of [12, 11, 13]) open.push(issue(n, { createdAt: new Date(T0 + n * 1000).toISOString() }));
    t.clock.now = T0 + 10 * 60_000;
    // Ten minutes in: not due on the timer path...
    expect((await t.w.sweep())[0]!.skipped).toBe("not-due");
    // ...but "poll now" reads regardless.
    const r = await t.w.pollNow("p1");
    expect(r.taken).toEqual([11, 12]);
    expect(r.seen.find((s) => s.number === 13)?.reason).toBe("at capacity (2 in flight)");
    // Next poll: still full, nothing more taken.
    t.clock.now = T0 + HOUR;
    expect((await t.w.pollNow("p1")).skipped).toBe("at-capacity");
  });

  it("filters by the project's policy and says why for each issue", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, filters: { labels: ["agent"] } } });
    await t.enrol();
    open.push(
      issue(20, { createdAt: new Date(T0 + 1).toISOString() }),
      issue(21, { createdAt: new Date(T0 + 2).toISOString(), labels: ["agent"], author: "mallory", authorTrust: "none" }),
      issue(22, { createdAt: new Date(T0 + 3).toISOString(), labels: ["agent"] }),
    );
    t.clock.now = T0 + HOUR;
    const r = await t.w.pollNow("p1");
    expect(r.taken).toEqual([22]);
    expect(r.seen.find((s) => s.number === 20)?.reason).toContain("missing a required label");
    expect(r.seen.find((s) => s.number === 21)?.reason).toContain("mallory is none");
  });

  it("does nothing when the project is not enrolled, the master switch is off, or this instance is dev", async () => {
    const open = [issue(1)];
    expect((await watcher({ open, config: null }).w.pollNow("p1")).skipped).toBe("disabled");
    expect((await watcher({ open, settings: { issueWatcher: { enabled: false } } }).w.pollNow("p1")).skipped).toBe("disabled");
    const dev = watcher({ open, active: false });
    expect((await dev.w.pollNow("p1")).skipped).toBe("inactive");
    expect(dev.tracker.list).not.toHaveBeenCalled();
  });

  it("gives an issue back when the chat cannot be started — label off, row marked failed", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, spawn: async () => null });
    await t.enrol();
    open.push(issue(30, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    const r = await t.w.pollNow("p1");
    expect(r.taken).toEqual([]);
    expect(t.labels.get(30)?.size ?? 0).toBe(0);
    expect(t.claims.get("github:acme/api#30")).toMatchObject({ state: "failed" });
  });

  it("releases a deleted chat's claims and takes the label back, without re-taking the issue", async () => {
    const open: Issue[] = [];
    const t = watcher({ open });
    t.w.start();
    await t.enrol();
    open.push(issue(40, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    expect((await t.w.pollNow("p1")).taken).toEqual([40]);
    t.bus.publish({ type: "chat-deleted", chatId: "chat-1" });
    await t.w.drain();
    await new Promise((r) => setTimeout(r, 0));
    expect(t.claims.get("github:acme/api#40")).toMatchObject({ state: "released", note: "chat deleted" });
    expect(t.labels.get(40)?.has("dispatch:working")).toBe(false);
    t.clock.now = T0 + 2 * HOUR;
    const r = await t.w.pollNow("p1");
    expect(r.taken).toEqual([]);
    expect(r.seen[0]?.reason).toBe("released by this instance");
    t.w.dispose();
  });

  it("settles a working claim as done once its issue closes, and frees a slot for the next", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 1 } });
    await t.enrol();
    open.push(issue(50, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    expect((await t.w.pollNow("p1")).taken).toEqual([50]);
    open[0] = issue(50, { state: "closed" });
    open.push(issue(51, { createdAt: new Date(T0 + 2).toISOString() }));
    t.clock.now = T0 + 2 * HOUR;
    const r = await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#50")?.state).toBe("done");
    expect(r.taken).toEqual([51]);
  });

  it("parks a claim whose chat took the label off with the issue open, and frees its slot", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 1 } });
    await t.enrol();
    open.push(issue(70, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    expect((await t.w.pollNow("p1")).taken).toEqual([70]);
    // The chat stood down on a decision: needs-info on, claim label off, issue open.
    await t.tracker.update(70, { addLabels: ["needs-info"], removeLabels: ["dispatch:working"] });
    open.push(issue(71, { createdAt: new Date(T0 + 2).toISOString() }));
    t.clock.now = T0 + 2 * HOUR;
    const r = await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#70")?.state).toBe("parked");
    expect(r.taken).toEqual([71]);
    // Parked is not a vacancy: the poll never hands the same issue out again.
    expect(r.seen.find((s) => s.number === 70)).toMatchObject({ taken: false, reason: "parked by this instance" });
    expect(t.spawns).toHaveLength(2);
    expect((await t.w.listOpen("p1")).find((row) => row.issue.number === 70)?.reason).toBe(
      "parked — its chat is waiting on a person",
    );
    // The human answered and the chat re-labelled to resume: working again.
    await t.tracker.update(70, { addLabels: ["dispatch:working"] });
    t.clock.now = T0 + 3 * HOUR;
    await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#70")?.state).toBe("working");
    // And it settles once somebody closes it.
    open[0] = issue(70, { state: "closed" });
    t.clock.now = T0 + 4 * HOUR;
    await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#70")?.state).toBe("done");
  });

  it("keeps a claim working while its label is still on, however long the chat takes", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 1 } });
    await t.enrol();
    open.push(issue(80, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    await t.w.pollNow("p1");
    open.push(issue(81, { createdAt: new Date(T0 + 2).toISOString() }));
    t.clock.now = T0 + 5 * HOUR;
    const r = await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#80")?.state).toBe("working");
    expect(r.taken).toEqual([]);
  });

  it("drops a claim whose chat vanished without an event, so it stops holding a slot", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 1 }, chatExists: async () => false });
    await t.enrol();
    open.push(issue(60, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    expect((await t.w.pollNow("p1")).taken).toEqual([60]);
    open.push(issue(61, { createdAt: new Date(T0 + 2).toISOString() }));
    t.clock.now = T0 + 2 * HOUR;
    expect((await t.w.pollNow("p1")).taken).toEqual([61]);
    expect(t.claims.get("github:acme/api#60")).toMatchObject({ state: "released", note: "chat gone" });
  });

  it("drops a claim a restart left at claimed with no chat, and takes the issue again", async () => {
    const open: Issue[] = [];
    // A spawn that never returns: the process restarted mid-claim.
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 1 }, spawn: () => new Promise(() => {}) });
    await t.enrol();
    open.push(issue(70, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    void t.w.pollNow("p1");
    await new Promise((r) => setTimeout(r, 5));
    expect(t.claims.get("github:acme/api#70")).toMatchObject({ state: "claimed" });
    expect(t.labels.get(70)?.has("dispatch:working")).toBe(true);
    // A fresh watcher over the same store (the restarted process) reaps it once
    // the grace has passed — the slot frees, the label comes off, and it is retried.
    const spawns: IssueWatcherSpawn[] = [];
    const w2 = new IssueWatcher({
      store: t.store,
      bus: t.bus,
      configFor: () => ({ enabled: true, maxConcurrent: 1 }),
      trackerFor: async () => t.tracker,
      spawn: async (s) => {
        spawns.push(s);
        return { chatId: "chat-after-restart" };
      },
      now: () => T0 + HOUR + CLAIM_GRACE_MS + 1,
      setTimer: () => 1,
      clearTimer: () => {},
    });
    const r = await w2.pollNow("p1");
    expect(r.taken).toEqual([70]);
    expect(spawns).toHaveLength(1);
    expect(t.claims.get("github:acme/api#70")).toMatchObject({ state: "working", chatId: "chat-after-restart" });
  });

  it("does not reap a fresh claimed row — a slow spawn is not a dead one", async () => {
    const open: Issue[] = [];
    const t = watcher({ open, config: { enabled: true, maxConcurrent: 1 }, spawn: () => new Promise(() => {}) });
    await t.enrol();
    open.push(issue(71, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    void t.w.pollNow("p1");
    await new Promise((r) => setTimeout(r, 5));
    const w2 = new IssueWatcher({
      store: t.store,
      bus: t.bus,
      configFor: () => ({ enabled: true, maxConcurrent: 1 }),
      trackerFor: async () => t.tracker,
      spawn: async () => ({ chatId: "x" }),
      now: () => T0 + HOUR + 1000,
      setTimer: () => 1,
      clearTimer: () => {},
    });
    const r = await w2.pollNow("p1");
    expect(r.taken).toEqual([]);
    expect(r.seen[0]?.reason).toBe("claimed by this instance");
    expect(t.claims.get("github:acme/api#71")).toMatchObject({ state: "claimed" });
    expect(t.labels.get(71)?.has("dispatch:working")).toBe(true);
  });

  it("records a tracker failure on the watch row and warns, rather than throwing out of the sweep", async () => {
    const t = watcher({ open: [] });
    await t.enrol();
    (t.tracker.list as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("HTTP 401: Bad credentials"));
    t.clock.now = T0 + HOUR;
    const r = await t.w.pollNow("p1");
    expect(r.error).toContain("Bad credentials");
    expect(t.watches.get("p1")?.lastError).toContain("Bad credentials");
    expect(t.notices[0]).toContain("Issue poll failed");
  });

  describe("take — the human's hand-over", () => {
    it("takes backlog issues the poll would refuse, and skips nothing it was not asked for", async () => {
      const before = new Date(T0 - HOUR).toISOString();
      // Untrusted author + predates enrolment: the poll passes it over twice.
      const open = [issue(1, { createdAt: before, authorTrust: "none" }), issue(2, { createdAt: before })];
      const t = watcher({ open });
      await t.enrol();
      const r = await t.w.take("p1", [1]);
      expect(r.taken).toEqual([1]);
      expect(r.refused).toEqual([]);
      expect(r.chatId).toBe("chat-1");
      expect(t.spawns[0]!.issues.map((i) => i.number)).toEqual([1]);
      expect([...t.labels.get(1)!]).toEqual(["dispatch:working"]);
      expect(t.claims.get("github:acme/api#1")).toMatchObject({ state: "working", chatId: "chat-1" });
      expect(t.claims.has("github:acme/api#2")).toBe(false);
      expect(t.notices).toEqual(["Started a chat for issue #1 in github:acme/api"]);
    });

    it("works without enrolment and with handling switched off — the person is the switch", async () => {
      const t = watcher({ open: [issue(1)], config: { enabled: false } });
      const r = await t.w.take("p1", [1]);
      expect(r.taken).toEqual([1]);
      expect(t.watches.has("p1")).toBe(false);
    });

    it("refuses what is already held here or labelled elsewhere, and replaces a settled claim", async () => {
      const open = [issue(1), issue(2, { labels: ["dispatch:working"] }), issue(3), issue(4, { state: "closed" })];
      const t = watcher({ open });
      expect((await t.w.take("p1", [1])).taken).toEqual([1]);
      t.claims.set("github:acme/api#3", { ...t.claims.get("github:acme/api#1")!, key: "github:acme/api#3", number: 3, state: "done" });
      const r = await t.w.take("p1", [1, 2, 3, 4, 99]);
      expect(r.taken).toEqual([3]);
      expect(r.refused).toEqual([
        { number: 1, reason: "already working by this instance" },
        { number: 2, reason: "carries dispatch:working — being worked elsewhere" },
        { number: 4, reason: "closed" },
        { number: 99, reason: "not found (or a pull request)" },
      ]);
      expect(t.claims.get("github:acme/api#3")).toMatchObject({ state: "working", chatId: "chat-2" });
      expect(t.spawns).toHaveLength(2);
    });

    it("gives the issue back when the chat cannot be started", async () => {
      const t = watcher({ open: [issue(1)], spawn: async () => null });
      const r = await t.w.take("p1", [1]);
      expect(r.taken).toEqual([]);
      expect(r.refused[0]?.reason).toContain("chat could not be started");
      expect(t.claims.get("github:acme/api#1")?.state).toBe("failed");
      expect(t.labels.get(1)?.has("dispatch:working")).toBe(false);
    });
  });

  describe("listOpen", () => {
    it("annotates each open issue with the claim held here or the reason a poll would skip it", async () => {
      const before = new Date(T0 - HOUR).toISOString();
      const open = [issue(1, { createdAt: before }), issue(2, { createdAt: new Date(T0 + 1).toISOString(), authorTrust: "none" }), issue(3, { createdAt: new Date(T0 + 1).toISOString() })];
      const t = watcher({ open });
      expect((await t.w.listOpen("p1")).map((r) => r.reason)).toEqual(["not enrolled yet", "not enrolled yet", "not enrolled yet"]);
      await t.enrol();
      await t.w.take("p1", [1]);
      const rows = await t.w.listOpen("p1");
      expect(rows.map((r) => [r.issue.number, r.reason, r.claim?.state])).toEqual([
        [1, "working by this instance", "working"],
        [2, "author alice is none, not owner/member/collaborator", undefined],
        [3, undefined, undefined],
      ]);
    });

    it("applies the cap the way the poll would — oldest candidate first, the rest at capacity", async () => {
      const after = (s: number) => new Date(T0 + s * 1000).toISOString();
      const open = [issue(1, { createdAt: after(1) }), issue(2, { createdAt: after(30) }), issue(3, { createdAt: after(10) })];
      const t = watcher({ open, config: { enabled: true, maxConcurrent: 2 } });
      await t.enrol();
      await t.w.take("p1", [1]);
      // One slot left, two candidates: #3 (opened first) would go, #2 would wait.
      const rows = await t.w.listOpen("p1");
      expect(rows.map((r) => [r.issue.number, r.reason])).toEqual([
        [1, "working by this instance"],
        [2, "at capacity (2 in flight)"],
        [3, undefined],
      ]);
    });
  });
});

describe("IssueWatcher — shutdown in the middle of a poll", () => {
  /** One new issue waiting for a watcher that is past its baseline. */
  async function withNewIssue() {
    const open: Issue[] = [];
    const t = watcher({ open });
    await t.enrol();
    open.push(issue(50, { createdAt: new Date(T0 + 1).toISOString() }));
    t.clock.now = T0 + HOUR;
    return { ...t, open };
  }
  const KEY = "github:acme/api#50";

  it("starts no chat when shutdown lands during the label write, and leaves what the next boot reaps", async () => {
    const t = await withNewIssue();
    const real = t.update.getMockImplementation()!;
    t.update.mockImplementationOnce(async (n, patch) => {
      t.w.dispose(); // `drain` gives up after 5 s; this write can take far longer
      return real(n, patch);
    });
    const r = await t.w.pollNow("p1");
    expect(t.spawns).toEqual([]);
    expect(r.taken).toEqual([]);
    const claim = t.claims.get(KEY)!;
    expect(claim.state).toBe("claimed");
    expect(claim.chatId).toBeUndefined();
  });

  it("claims nothing when shutdown lands while the open issues are being read", async () => {
    const t = await withNewIssue();
    vi.mocked(t.tracker.list).mockImplementationOnce(async () => {
      t.w.dispose();
      return t.open;
    });
    await t.w.pollNow("p1");
    expect(t.claims.size).toBe(0);
    expect(t.update).not.toHaveBeenCalled();
  });
});

describe("IssueWatcher: a read that fails is not an answer", () => {
  const fail = async (): Promise<never> => {
    throw new Error("EBUSY");
  };
  /** Enrolled, one issue taken by chat-1, an hour on. */
  async function working(over: Partial<Parameters<typeof watcher>[0]> = {}) {
    const open = [issue(10, { createdAt: new Date(T0 + 1).toISOString() })];
    const t = watcher({ open, ...over });
    await t.enrol();
    t.clock.now = T0 + HOUR;
    await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#10")?.state).toBe("working");
    t.clock.now = T0 + 2 * HOUR;
    return { ...t, open };
  }

  it("does not poll on unreadable settings, where the master switch may be off", async () => {
    const t = watcher({ open: [issue(10, { createdAt: new Date(T0 + 1).toISOString() })] });
    await t.enrol();
    t.clock.now = T0 + HOUR;
    t.store.getSettings = fail;
    expect((await t.w.pollNow("p1")).error).toMatch(/could not read the watcher's state/);
    expect(t.spawns).toHaveLength(0);
  });

  it("keeps the baseline when the watch row is unreadable, so no issue is skipped", async () => {
    const t = watcher({ open: [issue(10, { createdAt: new Date(T0 + 1).toISOString() })] });
    await t.enrol();
    t.clock.now = T0 + HOUR;
    const read = t.store.getIssueWatch;
    t.store.getIssueWatch = fail;
    expect((await t.w.pollNow("p1")).error).toBeDefined();
    expect(t.watches.get("p1")?.baselineAt).toBe(T0);
    t.store.getIssueWatch = read;
    expect((await t.w.pollNow("p1")).taken).toEqual([10]);
  });

  it("takes nothing more while the claims are unreadable, whatever the cap", async () => {
    const t = await working({ config: { enabled: true, maxConcurrent: 1 } });
    t.open.push(issue(11, { createdAt: new Date(T0 + 2).toISOString() }));
    t.store.listIssueClaims = fail;
    expect((await t.w.pollNow("p1")).error).toBeDefined();
    expect(t.spawns).toHaveLength(1);
  });

  it("keeps a claim whose chat cannot be read, and records why", async () => {
    const t = await working({ chatExists: fail });
    const logs = captureLogs();
    try {
      await t.w.pollNow("p1");
      expect(logs.records.map((r) => [r.msg, r.chatId])).toEqual([["chat unreadable, issue claim kept", "chat-1"]]);
    } finally {
      logs.restore();
    }
    expect(t.claims.get("github:acme/api#10")?.state).toBe("working");
  });

  it("does not call a claim done because the tracker could not be asked", async () => {
    const t = await working();
    t.open.length = 0; // off the open list, so the watcher asks for it by number
    t.tracker.get = fail;
    await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#10")?.state).toBe("working");
    // Asked and told it is gone: that IS done.
    t.tracker.get = async () => null;
    t.clock.now += HOUR;
    await t.w.pollNow("p1");
    expect(t.claims.get("github:acme/api#10")?.state).toBe("done");
  });
});
