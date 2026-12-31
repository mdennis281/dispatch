/**
 * A usage limit, end to end across the services that answer it: the real scheduler,
 * failover, login cache, run outcome and completion notice, over a real store. Only
 * the broker is stood in for, by the two things it does here (move a chat's account,
 * and refuse a turn on an account that is logged out).
 *
 * Together on purpose. Each of these was tested alone and passed on 2026-12-24, when
 * three chats were moved onto a logged-out account and sat there with no resume
 * armed, and the chat that had spawned two of them was told they had finished.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerProvider, type Chat, type ChatMessage, type ChatWake, type RuntimeLoginStatus } from "@dispatch/shared";
import { CLAUDE_PROVIDER } from "@dispatch/plugin-claude/descriptor";
import { EventBus } from "../bus.js";
import { HarnessRegistry, ProviderUnavailableError } from "../harness/index.js";
import type { Harness } from "../harness/types.js";
import { captureLogs } from "../log.js";
import { Store } from "../store/index.js";
import { ChatCompletionNotices, NOTICE_SETTLE_MS } from "./chat-completion-notice.js";
import { FailoverService } from "./failover.js";
import { accountRefused, isSignInFailure, isoTime } from "./limit-recovery.js";
import { ProviderLogins } from "./provider-logins.js";
import { FAILOVER_PROMPT, RESUME_PROMPT, ResumeScheduler } from "./resume-scheduler.js";
import { readRunOutcome } from "./run-outcome.js";
import { accountOf, chatSubscription } from "./subscriptions.js";
import { removeTemp } from "../temp.testkit.js";

registerProvider(CLAUDE_PROVIDER);

/** Verbatim from both stalled chats. */
const LIMIT = "You've hit your weekly limit · resets Dec 25, 11am (America/Chicago)";
const NOW = Date.parse("2026-12-24T15:30:42.000Z");
const RESET = Date.parse("2026-12-25T17:00:00.000Z");
/** Verbatim from Claude Code 2.x given a token that expired and will not refresh. */
const DEAD_LOGIN = "Failed to authenticate: OAuth session expired and could not be refreshed";

describe("judging a failed continuation", () => {
  it("knows a sign-in failure from an ordinary one", () => {
    expect(isSignInFailure(DEAD_LOGIN)).toBe(true);
    expect(isSignInFailure("Invalid API key · Please run /login")).toBe(true);
    expect(isSignInFailure("OAuth token has expired. Please obtain a new token")).toBe(true);
    expect(isSignInFailure("API Error: 529 Overloaded")).toBe(false);
    expect(isSignInFailure(LIMIT)).toBe(false);
    expect(isSignInFailure(undefined)).toBe(false);
  });

  it("blames the account only for what the account did", () => {
    const refusal = new ProviderUnavailableError({ code: "provider-unavailable", reason: "logged-out", message: "no" });
    expect(accountRefused(refusal)).toBe(true);
    expect(accountRefused(new Error("EBUSY: chat.json is locked"))).toBe(false);
  });

  it("does not throw on a reset time no date can hold", () => {
    expect(isoTime(RESET)).toBe("2026-12-25T17:00:00.000Z");
    expect(isoTime(Number.MAX_SAFE_INTEGER)).toBe(String(Number.MAX_SAFE_INTEGER));
    expect(isoTime(undefined)).toBeUndefined();
  });
});

describe("a usage limit with a fallback account that will not work", () => {
  let dir: string;
  let store: Store;
  let bus: EventBus;
  let clock: number;
  let timers: Map<number, { fn: () => void; ms: number }>;
  let login: Record<string, RuntimeLoginStatus>;
  let sent: { chatId: string; account: string; text: string }[];
  let told: { to: string; message: string }[];
  /** Accounts a turn start refuses although the probe did not say they are logged out. */
  let refuses: Set<string>;
  /** What every send throws for a reason that is not the account's. */
  let breaks: string | undefined;
  /** Runs inside the login probe, i.e. while an account is being chosen. */
  let duringProbe: (() => void) | undefined;
  let logs: ReturnType<typeof captureLogs>;
  let resume: ResumeScheduler;
  let notices: ChatCompletionNotices;

  const IN: RuntimeLoginStatus = { checked: true, loggedIn: true };
  const OUT: RuntimeLoginStatus = { checked: true, loggedIn: false };
  const UNKNOWN: RuntimeLoginStatus = { checked: false, loggedIn: false };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-recovery-"));
    store = new Store(dir);
    bus = new EventBus();
    clock = NOW;
    timers = new Map();
    login = { claude1: IN, claude2: OUT };
    sent = [];
    told = [];
    refuses = new Set();
    breaks = undefined;
    duringProbe = undefined;
    logs = captureLogs({ level: "info" });
    let next = 1;
    const deps = {
      setTimer: (fn: () => void, ms: number) => (timers.set(next, { fn, ms }), next++),
      clearTimer: (h: unknown) => void timers.delete(h as number),
    };

    const subscriptions = ["claude1", "claude2"].map((id, i, all) => {
      const configDir = join(dir, id);
      mkdirSync(configDir, { recursive: true });
      // What Claude Code leaves behind when a refresh token dies: the file, with
      // nothing in it to log in with.
      writeFileSync(join(configDir, ".credentials.json"), "{}");
      return { id, name: id, provider: "claude" as const, configDir, fallbacks: [all[1 - i]!] };
    });
    await store.saveSettings({ ...(await store.getSettings()), subscriptions });

    const harness = {
      kind: "claude",
      capabilities: { usageLimits: false },
      runtime: () => ({ kind: "claude", source: "installed", available: true, path: process.execPath }),
      probeLogin: async (_exe: string, env: Record<string, string | undefined>) => {
        duringProbe?.();
        return login[String(env.CLAUDE_CONFIG_DIR).endsWith("claude2") ? "claude2" : "claude1"]!;
      },
    } as unknown as Harness;
    const harnesses = new HarnessRegistry({ providers: [{ harness, descriptor: CLAUDE_PROVIDER }] });
    const logins = new ProviderLogins({ harnesses, settings: () => store.getSettings(), now: () => clock });

    const failover = new FailoverService({
      store,
      bus,
      harnesses,
      logins,
      now: () => clock,
      // The broker's `setSubscription`: a new session, so the chat reads `idle`.
      switchTo: async (chatId, subscriptionId) => {
        await store.patchChat(chatId, { subscriptionId });
        bus.publish({ type: "chat-status", chatId, status: "idle" });
      },
    });
    resume = new ResumeScheduler({
      store,
      bus,
      failover,
      // The broker's `assertProviderAvailable`, then an accepted turn.
      send: async (chatId, text) => {
        if (breaks) throw new Error(breaks);
        const chat = (await store.getChat(chatId))!;
        const sub = chatSubscription(await store.getSettings(), { harness: "claude", subscriptionId: chat.subscriptionId });
        const probed = await logins.current("claude", accountOf(sub));
        const resolved = harnesses.resolve("claude", { login: refuses.has(sub.id) ? OUT : probed });
        if (!resolved.ok) throw new ProviderUnavailableError(resolved.unavailable);
        sent.push({ chatId, account: sub.id, text });
        bus.publish({ type: "chat-status", chatId, status: "running" });
      },
      deps: { ...deps, now: () => clock, genId: () => `n${next++}` },
    });
    notices = new ChatCompletionNotices({
      bus,
      getTarget: async (chatId) => (await store.getChat(chatId))?.notifyChatId,
      getOutcome: (chatId, status) => readRunOutcome(store, chatId, status),
      hasPendingWork: (chatId) => resume.isRecovering(chatId),
      send: async ({ to, message }) => void told.push({ to, message }),
      deps,
    });
    for (const id of ["child1", "child2"]) await store.saveChat(child(id));
  });

  afterEach(async () => {
    notices.dispose();
    resume.dispose();
    await resume.drain();
    logs.restore();
    store.close();
    await removeTemp(dir);
  });

  function child(id: string): Chat {
    return {
      id,
      projectId: "p1",
      title: "Work",
      harness: "claude",
      subscriptionId: "claude1",
      notifyChatId: "parent",
      worktrees: [],
      prs: [],
      createdAt: NOW - 60_000,
    };
  }

  /** A run that dies with `text`, reported the way the broker does. */
  async function runEndsWith(chatId: string, text: string) {
    notices.arm({ chatId, parentChatId: "parent" });
    bus.publish({ type: "chat-status", chatId, status: "running" });
    await store.appendMessage({
      kind: "result",
      id: `r${sent.length}-${chatId}-${clock}`,
      chatId,
      ts: clock,
      subtype: "success",
      isError: true,
      result: text,
    } as ChatMessage);
    const acted = resume.onTurnError(chatId, text);
    bus.publish({ type: "chat-status", chatId, status: "failed" });
    return acted;
  }

  function fireTimers(which: (ms: number) => boolean) {
    for (const [id, t] of [...timers]) {
      if (!which(t.ms)) continue;
      timers.delete(id);
      t.fn();
    }
  }
  function settle() {
    fireTimers((ms) => ms === NOTICE_SETTLE_MS);
  }
  async function reopen() {
    clock = RESET;
    fireTimers((ms) => ms !== NOTICE_SETTLE_MS);
    await resume.drain();
  }
  const chatOf = async (id: string) => (await store.getChat(id))!;
  const lines = (msg: string) => logs.records.filter((r) => r.msg === msg);

  it("replays 2026-12-24: nobody is moved to the logged-out account, and both resume at the reset", async () => {
    await Promise.all([runEndsWith("child1", LIMIT), runEndsWith("child2", LIMIT)]);
    for (const id of ["child1", "child2"]) {
      expect(await chatOf(id)).toMatchObject({ subscriptionId: "claude1", resume: { at: RESET, prompt: RESUME_PROMPT } });
      expect(resume.isArmed(id)).toBe(true);
    }
    expect(sent).toEqual([]);

    settle();
    // The notice reads the transcript first, which takes as long as the disk does.
    await vi.waitFor(() => expect(told).toHaveLength(2), { timeout: 10_000 });
    expect(told[0]!.message).toContain("stopped on a USAGE LIMIT before finishing the work");
    expect(told[0]!.message).toContain("weekly limit · resets Dec 25, 11am");
    expect(told[0]!.message).toContain("continues BY ITSELF at 2026-12-25T17:00:00.000Z");
    expect(told[0]!.message).not.toContain("finished a run");

    expect(lines("usage limit hit")).toHaveLength(2);
    expect(lines("usage limit hit")[0]).toMatchObject({
      scope: "failover",
      account: "claude1",
      resetsAt: "2026-12-25T17:00:00.000Z",
    });
    expect(lines("resume armed")).toHaveLength(2);
    expect(lines("resume armed")[0]).toMatchObject({ scope: "resume", account: "claude1", resumeAt: "2026-12-25T17:00:00.000Z" });

    await reopen();
    expect(sent.map((s) => [s.chatId, s.account, s.text]).sort()).toEqual([
      ["child1", "claude1", RESUME_PROMPT],
      ["child2", "claude1", RESUME_PROMPT],
    ]);
  });

  it("brings the chat back when the probe could not tell and the turn start refused it", async () => {
    // A probe that timed out while choosing, and answered when the turn started.
    login.claude2 = UNKNOWN;
    refuses.add("claude2");
    await runEndsWith("child1", LIMIT);
    expect(await chatOf("child1")).toMatchObject({ subscriptionId: "claude1", resume: { at: RESET } });
    expect(lines("chat could not be continued")).toMatchObject([{ level: "warn", chatId: "child1", account: "claude2" }]);
    expect(lines("chat returned to its own account")).toMatchObject([{ from: "claude2", to: "claude1" }]);
    expect((await store.readMessages("child1")).at(-1)).toMatchObject({
      kind: "notice",
      text: "No other account could take this chat. It stays on claude1 and continues by itself when the limit lifts.",
    });
    // The next chat, a moment later, is not sent to the account that just refused.
    clock += 20_000;
    await runEndsWith("child2", LIMIT);
    expect((await chatOf("child2")).subscriptionId).toBe("claude1");
    expect(lines("chat moved to a fallback account").map((r) => r.chatId)).toEqual(["child1"]);
    await reopen();
    expect(sent.map((s) => s.chatId).sort()).toEqual(["child1", "child2"]);
  });

  it("brings the chat back when its turn on the fallback cannot sign in", async () => {
    // The login the probe cannot see through: `loggedIn: true` for an expired token.
    login.claude2 = IN;
    expect(await runEndsWith("child1", LIMIT)).toBeNull();
    expect(sent).toMatchObject([{ account: "claude2", text: FAILOVER_PROMPT }]);
    clock += 900;
    await runEndsWith("child1", DEAD_LOGIN);
    expect(await chatOf("child1")).toMatchObject({ subscriptionId: "claude1", resume: { at: RESET } });
    expect(lines("fallback account could not sign in")).toMatchObject([{ chatId: "child1", account: "claude2" }]);
  });

  it("leaves a sign-in failure alone once somebody has moved the chat themselves", async () => {
    login.claude2 = IN;
    await runEndsWith("child1", LIMIT);
    await store.patchChat("child1", { subscriptionId: "claude1" });
    expect(await runEndsWith("child1", DEAD_LOGIN)).toBeNull();
    expect((await chatOf("child1")).resume).toBeUndefined();
  });

  it("forgets the move once a turn on the fallback has ended well", async () => {
    login.claude2 = IN;
    await runEndsWith("child1", LIMIT);
    bus.publish({
      type: "chat-message",
      chatId: "child1",
      message: { kind: "result", id: "ok", chatId: "child1", ts: clock, subtype: "success", isError: false } as ChatMessage,
    });
    // Days later that login dies. An ordinary failure: the chat stays where it is and is
    // not told to continue work it finished long ago.
    clock = RESET + 3 * 24 * 60 * 60_000;
    expect(await runEndsWith("child1", DEAD_LOGIN)).toBeNull();
    expect(await chatOf("child1")).toMatchObject({ subscriptionId: "claude2" });
    expect((await chatOf("child1")).resume).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("can still leave the fallback account when the continue there broke first", async () => {
    login.claude2 = IN;
    breaks = "EBUSY: resource busy or locked";
    const plan = await runEndsWith("child1", LIMIT);
    expect(plan).toMatchObject({ attempts: 1, prompt: FAILOVER_PROMPT });
    breaks = undefined;
    refuses.add("claude2");
    clock = plan!.at;
    fireTimers((ms) => ms !== NOTICE_SETTLE_MS);
    await resume.drain();
    // Back on its own account until the reset, not three more tries at a dead login.
    expect(await chatOf("child1")).toMatchObject({ subscriptionId: "claude1", resume: { at: RESET } });
    expect((await chatOf("child1")).resume?.attempts).toBeUndefined();
  });

  it("keeps the resume when the chat's record cannot be written", async () => {
    const save = vi.spyOn(store, "saveChat").mockRejectedValueOnce(new Error("EBUSY"));
    await runEndsWith("child1", LIMIT);
    expect(resume.isArmed("child1")).toBe(true);
    expect((await chatOf("child1")).resume).toBeUndefined();
    save.mockRestore();
    clock += 60_000;
    fireTimers((ms) => ms !== NOTICE_SETTLE_MS);
    await resume.drain();
    expect((await chatOf("child1")).resume?.at).toBe(RESET);
    // …and once more as it fires: a fire that could not be recorded has sent nothing.
    vi.spyOn(store, "saveChat").mockRejectedValueOnce(new Error("EBUSY"));
    await reopen();
    expect(sent).toEqual([]);
    clock += 60_000;
    fireTimers((ms) => ms !== NOTICE_SETTLE_MS);
    await resume.drain();
    expect(sent).toMatchObject([{ chatId: "child1", text: RESUME_PROMPT }]);
  });

  it("acts once on a limit that is reported twice", async () => {
    login.claude2 = IN;
    let second: Promise<unknown> | undefined;
    duringProbe = () => {
      duringProbe = undefined;
      second = resume.onTurnError("child1", LIMIT);
    };
    await runEndsWith("child1", LIMIT);
    expect(await second).toBeNull();
    expect(sent).toHaveLength(1);
    expect((await chatOf("child1")).resume).toBeUndefined();
  });

  it("does not call the run over while an account is still being chosen", async () => {
    login.claude2 = IN;
    duringProbe = () => {
      for (const t of [...timers.values()]) if (t.ms === NOTICE_SETTLE_MS) t.fn();
    };
    await runEndsWith("child1", LIMIT);
    await new Promise((r) => setTimeout(r, 25));
    expect(told).toEqual([]);
    // It is running again, on the other account.
    expect(sent).toMatchObject([{ account: "claude2" }]);
  });

  it("arms a resume for a moved chat that runs out again with no reset time", async () => {
    login.claude2 = IN;
    await runEndsWith("child1", LIMIT);
    clock += 60_000;
    const untimed = "You've hit your weekly limit";
    const plan = await resume.onTurnError("child1", untimed, { reason: untimed });
    expect(plan?.at).toBe(clock + 60 * 60_000);
    expect(resume.isArmed("child1")).toBe(true);
    // A FIRST limit with no time and nowhere to go still arms nothing, but says so.
    login.claude2 = OUT;
    expect(await resume.onTurnError("child2", untimed, { reason: untimed })).toBeNull();
    expect(lines("usage limit named no reset time, no resume armed")).toMatchObject([{ chatId: "child2" }]);
  });
});

describe("readRunOutcome", () => {
  const rows = (...r: Partial<ChatMessage>[]) => r as ChatMessage[];
  const store = (messages: ChatMessage[], chat: Partial<Chat> = {}, wakes: ChatWake[] = []) => ({
    readMessages: async () => messages,
    chatOrNull: async () => chat as Chat,
    listChatWakes: async () => wakes,
  });
  const limit = { kind: "result", isError: true, result: LIMIT } as const;

  it("tells a limit from an error from a finished run, whatever the status says", async () => {
    expect(await readRunOutcome(store(rows(limit)), "c", "idle")).toMatchObject({ ended: "limit", reason: LIMIT });
    expect(await readRunOutcome(store(rows({ kind: "result", isError: true, result: "boom" })), "c", "idle")).toEqual({ ended: "error" });
    expect(await readRunOutcome(store(rows({ kind: "result", isError: false, result: "done" })), "c", "idle")).toEqual({ ended: "ok" });
  });

  it("does not blame this run for how an earlier one ended", async () => {
    const later = rows(limit, { kind: "user" }, { kind: "notice" });
    expect(await readRunOutcome(store(later), "c", "error")).toEqual({ ended: "error" });
  });

  it("reports a wake the chat queued for itself, not one another chat queued", async () => {
    const done = rows({ kind: "result", isError: false, result: "done" });
    const wake = (fromChatId: string, at: number): ChatWake => ({ id: fromChatId, chatId: "c", fromChatId, message: "m", at, createdAt: NOW });
    expect(await readRunOutcome(store(done, {}, [wake("other", 5), wake("c", 9)]), "c", "idle")).toEqual({ ended: "ok", resumesAt: 9 });
    expect(await readRunOutcome(store(done, {}, [wake("other", 5)]), "c", "idle")).toEqual({ ended: "ok" });
  });

  it("reports a resume only while it is still going to happen", async () => {
    const plan = { at: RESET, reason: LIMIT, prompt: RESUME_PROMPT };
    expect(await readRunOutcome(store(rows(limit), { resume: plan }), "c", "failed")).toMatchObject({ resumesAt: RESET });
    // A retry is dropped when the chat has accepted a message since, so it is not coming.
    const retry = { ...plan, attempts: 1 };
    const talkedTo = { resume: retry, lastUserMessageAt: RESET - 1_000 };
    const done = rows({ kind: "result", isError: false, result: "done" });
    expect(await readRunOutcome(store(done, talkedTo), "c", "idle")).toEqual({ ended: "ok" });
    expect(await readRunOutcome(store(rows(limit), { resume: retry }), "c", "idle")).toMatchObject({ resumesAt: RESET });
    for (const spent of [{ cancelledAt: NOW }, { firedAt: NOW }]) {
      expect((await readRunOutcome(store(rows(limit), { resume: { ...plan, ...spent } }), "c", "failed")).resumesAt).toBeUndefined();
    }
  });
});
