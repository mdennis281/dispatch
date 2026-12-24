import { describe, it, expect, vi } from "vitest";
import { captureLogs } from "../log.js";
import type { Chat, PeerSender, WsServerEvent } from "@dispatch/shared";
import type { ServerConfig } from "../config.js";
import type { Store } from "../store/index.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthoredConfigService } from "./authored-config.js";
import type { SessionBrokerAttachments } from "./broker/options.js";
import { EventBus } from "../bus.js";
import type { SpawnChatRequest } from "./mcp/manager-mcp.js";
import { createServices, type ServiceOverrides } from "./container.js";
import { recoverInterruptedChatStatuses } from "./wiring/lifecycle.js";
import { HarnessRegistry, type Harness } from "../harness/index.js";
import { CLAUDE_PROVIDER } from "@dispatch/plugin-claude/descriptor";
import { claudeTestHarness } from "../harness/registry.testkit.js";

/**
 * A stub whose every accessed member is an async no-op function, EXCEPT the
 * members supplied in `extra` (so a test can make one method throw or spy on it).
 * Returning a resolved promise keeps `await svc.start().catch(...)` call sites
 * happy regardless of which method boot invokes.
 */
function stub<T = unknown>(extra: Record<string, unknown> = {}): T {
  return new Proxy(extra, {
    get: (target, prop) =>
      typeof prop === "string" && prop in target
        ? (target as Record<string, unknown>)[prop]
        : () => Promise.resolve(),
  }) as T;
}

describe("createServices().start() resilience", () => {
  it("marks live statuses left by a killed process as errors on restart", async () => {
    const patchChat = vi.fn(async () => null);
    const store = stub<Store>({
      listChats: async () => [
        { id: "running", status: "running" },
        { id: "waiting", status: "waiting" },
        { id: "idle", status: "idle" },
        { id: "done", status: "done" },
      ],
      patchChat,
    });

    await recoverInterruptedChatStatuses(store);

    expect(patchChat).toHaveBeenCalledTimes(2);
    expect(patchChat).toHaveBeenCalledWith("running", { status: "error" });
    expect(patchChat).toHaveBeenCalledWith("waiting", { status: "error" });
  });

  it("still wires the AI-title trigger when a best-effort service throws on start", async () => {
    const bus = new EventBus();
    const maybeGenerateInitialTitle = vi.fn(async () => {});

    // attention.start() blows up — the failure must NOT abort boot and skip the
    // title-trigger wiring that runs after it.
    const overrides: ServiceOverrides = {
      broker: stub(),
      terminals: stub(),
      memory: stub(),
      projectConfig: stub(),
      projectConfigArchive: stub(),
      title: stub({ maybeGenerateInitialTitle }),
      checkpoints: stub(),
      worktrees: stub(),
      worktreeDetector: stub(),
      worktreeReaper: stub(),
      runner: stub(),
      github: stub(),
      notifier: stub(),
      // Stubbed like the rest: the real PushService resolves its two file paths
      // from `config`, and this test's config is a bare `{ maxActiveSessions }`.
      push: stub(),
      secrets: stub(),
      sshKeys: stub(),
      attention: stub({
        start: () => {
          throw new Error("attention boom");
        },
      }),
    };

    // The guard records "attention.start() failed" in the log; capture it.
    const logs = captureLogs({ level: "error" });

    const services = createServices(
      { config: { maxActiveSessions: 4 } as unknown as ServerConfig, store: stub<Store>(), bus },
      overrides,
    );

    // Boot must resolve despite the throwing service.
    await expect(services.start()).resolves.toBeUndefined();

    // The title trigger is wired: a first user message drives title generation.
    bus.publish({
      type: "chat-message",
      chatId: "c1",
      message: { id: "m1", chatId: "c1", ts: 1, kind: "user", text: "hi" },
    } as unknown as WsServerEvent);

    expect(maybeGenerateInitialTitle).toHaveBeenCalledWith("c1");
    // The failure was surfaced (logged), not swallowed silently.
    logs.restore();
    expect(logs.records).toContainEqual(expect.objectContaining({
      scope: "services", msg: "service start failed (continuing)", service: "attention",
    }));
  });

  it("applies the SAVED concurrency cap at boot, over the env default", async () => {
    // `createServices` is synchronous and the setting lives behind an async store
    // read, so the broker is constructed on the env default and corrected here.
    // start() runs before the server listens, so nothing can be admitted against
    // the wrong number in between.
    const bus = new EventBus();
    const setCap = vi.fn();
    const services = createServices(
      {
        config: { maxActiveSessions: 4 } as unknown as ServerConfig,
        store: stub<Store>({
          getSettings: async () => ({ theme: "dark", maxActiveSessions: 9 }),
        }),
        bus,
      },
      {
        broker: stub({ setCap }),
        terminals: stub(),
        memory: stub(),
        projectConfig: stub(),
        projectConfigArchive: stub(),
        title: stub(),
        checkpoints: stub(),
        worktrees: stub(),
        worktreeDetector: stub(),
        worktreeReaper: stub(),
        runner: stub(),
        github: stub(),
        notifier: stub(),
        push: stub(),
        secrets: stub(),
        sshKeys: stub(),
        attention: stub(),
      },
    );

    await services.start();

    expect(setCap).toHaveBeenCalledWith(9);
  });

  it("captures interruptions BEFORE the broker tears the sessions down", async () => {
    // The whole feature rests on this ordering, and no unit test of the service
    // can see it: `broker.dispose()` overwrites every status with `done` and
    // empties every outbox, so a capture that runs one line later reads an empty
    // snapshot and auto-resume is silently dead. Assert the sequence itself.
    const order: string[] = [];
    const capture = vi.fn(async (_live: unknown) => 1);
    const services = createServices(
      {
        config: { maxActiveSessions: 4 } as unknown as ServerConfig,
        store: stub<Store>(),
        bus: new EventBus(),
      },
      {
        broker: stub({
          interruptionSnapshot: () => {
            order.push("snapshot");
            return [{ chatId: "c1", status: "running", pending: [{ text: "keep going" }] }];
          },
          dispose: async () => {
            order.push("broker.dispose");
          },
        }),
        restartResume: stub({
          dispose: () => order.push("restartResume.dispose"),
          drain: async () => {},
          capture: async (live: unknown) => {
            order.push("capture");
            return capture(live);
          },
        }),
        terminals: stub(),
        memory: stub(),
        projectConfig: stub(),
        projectConfigArchive: stub(),
        title: stub(),
        checkpoints: stub(),
        worktrees: stub(),
        worktreeDetector: stub(),
        worktreeReaper: stub(),
        runner: stub(),
        github: stub(),
        notifier: stub(),
        push: stub(),
        secrets: stub(),
        sshKeys: stub(),
        attention: stub(),
      },
    );

    await services.dispose();

    expect(order).toEqual([
      // Our own boot timer is disarmed first: a shutdown seconds after boot must
      // not fire a resume into a server that is going away.
      "restartResume.dispose",
      // Provisional, before any drain can wait...
      "snapshot",
      "capture",
      // ...and authoritative, the last thing before the broker goes.
      "snapshot",
      "capture",
      "broker.dispose",
    ]);
    // And it received the live sessions, not an empty list.
    expect(capture).toHaveBeenCalledWith([
      { chatId: "c1", status: "running", pending: [{ text: "keep going" }] },
    ]);
  });

  it("writes resume tickets even when a drain ahead of the broker never finishes", async () => {
    // What an update on a loaded box looked like: a PR sweep stuck behind 18s
    // `gh` calls held teardown past the 20s grace timer, the process
    // `exit(1)`ed with no tickets, and every running chat came back as `error`.
    const capture = vi.fn(async (_live: unknown) => 1);
    const services = createServices(
      {
        config: { maxActiveSessions: 4 } as unknown as ServerConfig,
        store: stub<Store>(),
        bus: new EventBus(),
      },
      {
        broker: stub({
          interruptionSnapshot: () => [{ chatId: "c1", status: "running", pending: [] }],
        }),
        restartResume: stub({ dispose: () => {}, capture }),
        prReviewWatcher: stub({ dispose: () => {}, drain: () => new Promise<void>(() => {}) }),
        terminals: stub(),
        memory: stub(),
        projectConfig: stub(),
        projectConfigArchive: stub(),
        title: stub(),
        checkpoints: stub(),
        worktrees: stub(),
        worktreeDetector: stub(),
        worktreeReaper: stub(),
        runner: stub(),
        github: stub(),
        notifier: stub(),
        push: stub(),
        secrets: stub(),
        sshKeys: stub(),
        attention: stub(),
      },
    );

    void services.dispose();

    await vi.waitFor(() =>
      expect(capture).toHaveBeenCalledWith([{ chatId: "c1", status: "running", pending: [] }]),
    );
  });
});

/**
 * `services.start()` is awaited by `buildApp()` BEFORE `app.listen()`, so
 * anything it awaits holds the port shut. `launch.py` gates a start on a 60s
 * port probe and `install.mjs` rolls an update back when that expires — which
 * is exactly what happened, five times, on an install with 1618 chats: a
 * healthy build got killed mid-boot and reverted. The install-scaling work
 * therefore lives in `warm()`, which runs after the port answers.
 *
 * These tests exist because the regression is invisible: moving an await back
 * into `start()` breaks nothing a functional test would notice. It just makes
 * big installs un-updatable.
 */
describe("the boot split: start() vs warm()", () => {
  function overridesRecording(order: string[], extra: ServiceOverrides = {}): ServiceOverrides {
    return {
      broker: stub(),
      memory: stub(),
      projectConfig: stub(),
      projectConfigArchive: stub(),
      title: stub(),
      checkpoints: stub(),
      worktrees: stub(),
      worktreeReaper: stub(),
      github: stub(),
      notifier: stub(),
      push: stub(),
      secrets: stub(),
      sshKeys: stub(),
      attention: stub(),
      // The five that scale with the size of the install.
      worktreeDetector: stub({
        start: async () => void order.push("worktreeDetector.start"),
        heal: async () => void order.push("worktreeDetector.heal"),
      }),
      resume: stub({ restore: async () => void order.push("resume.restore") }),
      terminals: stub({
        reconcile: async () => void order.push("terminals.reconcile"),
        sweep: async () => {},
      }),
      prRegistry: stub({ backfill: async () => void order.push("prRegistry.backfill") }),
      runner: stub({ reconcile: async () => void order.push("runner.reconcile") }),
      ...extra,
    };
  }

  function build(order: string[], extra: ServiceOverrides = {}) {
    return createServices(
      {
        config: { maxActiveSessions: 4 } as unknown as ServerConfig,
        store: stub<Store>(),
        bus: new EventBus(),
      },
      overridesRecording(order, extra),
    );
  }

  it("does not touch any install-scaling work until warm() runs", async () => {
    const order: string[] = [];
    const services = build(order);

    await services.start();
    // The whole point: boot got to `listen` without awaiting ANY of these.
    expect(order).toEqual([]);

    await services.warm();
    // Every one of them ran. What waits for what is warm-pass.test.ts's subject;
    // only the ends are pinned here: the baseline is asked for first (a resumed
    // turn is what could otherwise finish ahead of it), and the heal, whose cost
    // is the size of the store, holds nothing up.
    expect(order[0]).toBe("worktreeDetector.start");
    expect(order.at(-1)).toBe("worktreeDetector.heal");
    expect([...order].sort()).toEqual([
      "prRegistry.backfill",
      "resume.restore",
      "runner.reconcile",
      "terminals.reconcile",
      "worktreeDetector.heal",
      "worktreeDetector.start",
    ]);
  });

  it("knows every chat's terminal-backend pin before the port opens — in start(), not warm()", async () => {
    // Seeded in warm() (after `listen`), a shell opened in between for a chat
    // pinned to a backend whose plugin was off took the plain local path with
    // no warning — and ignored a `fallback: "refuse"` policy entirely.
    const services = createServices(
      {
        config: { maxActiveSessions: 4 } as unknown as ServerConfig,
        store: stub<Store>({
          listChats: async () => [{ id: "pinned", terminalBackend: "cvx-mac" }, { id: "plain" }],
        }),
        bus: new EventBus(),
      },
      overridesRecording([]),
    );
    await services.start();
    expect(services.terminalBackends.wantsResolve({ chatId: "pinned" })).toBe(true);
    expect(services.terminalBackends.wantsResolve({ chatId: "plain" })).toBe(false);
  });

  it("gives the terminals a chat read that fails as a failure, and still boots over an unreadable chat", async () => {
    // `chatOrNull` here turned a locked chat row into "no pin", which is a local shell: the
    // refusal in TerminalService never saw a fault to refuse.
    const store = stub<Store>({
      listChats: async () => Promise.reject(new Error("one bad row")),
      getChat: async () => Promise.reject(new Error("EBUSY")),
      chatOrNull: async () => null,
    });
    const services = createServices(
      { config: { maxActiveSessions: 4 } as unknown as ServerConfig, store, bus: new EventBus() },
      overridesRecording([]),
    );
    await services.start();
    expect(services.terminalBackends.wantsResolve({ chatId: "unknown" })).toBe(true);
    await expect(services.terminalBackends.resolve({ chatId: "c1" })).rejects.toThrow("EBUSY");
  });

  it("runs the warm pass once however many callers ask for it", async () => {
    const order: string[] = [];
    const services = build(order);
    await services.start();

    await Promise.all([services.warm(), services.warm()]);
    await services.warm();

    expect(order.filter((step) => step === "runner.reconcile")).toHaveLength(1);
  });

  it("keeps the server up when a warm step fails in a way nothing anticipated", async () => {
    // `start.ts` calls this as `void services.warm()`. A rejection on a
    // floating promise is an unhandled rejection, which is fatal to the whole
    // process and takes every live session with it (see crash-log.ts) — so the
    // one thing warm() must never do is reject.
    //
    // Every step in the pass guards its OWN failure, so this has to break
    // something between two of them: arming the terminal sweep's timer, which is
    // the first `setInterval` after the sweep step.
    const order: string[] = [];
    const logs = captureLogs({ level: "error" });
    const services = build(order, {
      terminals: stub({
        sweep: async () => {
          vi.spyOn(globalThis, "setInterval").mockImplementationOnce(() => {
            throw new Error("no timers left");
          });
        },
      }),
    });
    await services.start();

    await expect(services.warm()).resolves.toBeUndefined();
    vi.restoreAllMocks();
    // Surfaced, not swallowed: a skipped warm pass must be findable in the log.
    logs.restore();
    expect(logs.records.some((r) => r.msg === "warm boot pass failed (server stays up)")).toBe(true);
  });

  it("abandons an in-flight warm when the server shuts down under it", async () => {
    // A shutdown arriving seconds after boot — an update restart is exactly
    // this — used to be impossible to race, because warm's work was finished
    // before the port even opened. Now it can be mid-flight, and arming a
    // detector or a sweep timer AFTER dispose() has torn them down leaves git
    // subprocesses and timers outliving the store they were spawned against.
    const order: string[] = [];
    let release!: () => void;
    const parked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const services = build(order, {
      worktreeDetector: stub({
        start: async () => {
          order.push("worktreeDetector.start");
          await parked;
        },
        stop: () => void order.push("worktreeDetector.stop"),
        heal: async () => void order.push("worktreeDetector.heal"),
      }),
      terminals: stub({
        reconcile: async () => {
          order.push("terminals.reconcile");
          await parked;
        },
      }),
    });
    await services.start();

    const warm = services.warm();
    // Hand the loop over so both halves of warm reach their first step and park.
    await Promise.resolve();
    expect(order).toEqual(["worktreeDetector.start", "terminals.reconcile"]);

    const disposed = services.dispose();
    // Told to stop while warm is still in flight. Waiting first would hold the
    // shutdown for as long as a first heal takes to read the store.
    await vi.waitFor(() => expect(order).toContain("worktreeDetector.stop"));
    release();
    await disposed;
    await warm;

    // Everything past the first guards was skipped — nothing armed itself on
    // the far side of the teardown.
    expect(order.filter((s) => s !== "worktreeDetector.stop")).toEqual([
      "worktreeDetector.start",
      "terminals.reconcile",
    ]);
  });

  it("waits for the in-flight warm before tearing services down", async () => {
    // `dispose()` must not close the store while a backfill is still reading it.
    const order: string[] = [];
    let releaseBackfill!: () => void;
    const parked = new Promise<void>((resolve) => {
      releaseBackfill = resolve;
    });
    const services = build(order, {
      prRegistry: stub({
        backfill: async () => {
          order.push("prRegistry.backfill");
          await parked;
          order.push("prRegistry.backfill done");
        },
      }),
    });
    await services.start();

    const warm = services.warm();
    await vi.waitFor(() => expect(order).toContain("prRegistry.backfill"));

    let settled = false;
    const disposed = services.dispose().then(() => {
      settled = true;
      order.push("dispose");
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseBackfill();
    await disposed;
    await warm;

    expect(order.indexOf("prRegistry.backfill done")).toBeLessThan(order.indexOf("dispose"));
  });
});

/**
 * A spawned chat's opening prompt is written by an AGENT, not by the human — the
 * human only approved the spawn. Unstamped it landed as the new chat's opening
 * SPEECH BUBBLE, the most prominent row in a transcript that had nothing else in
 * it, attributed to someone who never typed a word of it. The `peer` stamp is
 * what the transcript renders a card from, and what `peerReminder` tells the
 * model it heard from a colleague.
 */
describe("broker.spawnChat attribution", () => {
  const PARENT = "parent_chat";

  async function spawn(
    parent: Partial<Chat> | Error | null,
    request: SpawnChatRequest = {
      prompt: "Migrate the cloud save slots.",
      title: "save migration",
    },
  ) {
    // Typed args, not `vi.fn(async () => {})`: an inferred empty tuple makes
    // every `mock.calls[0][n]` read a type error.
    const sendMessage =
      vi.fn(async (_chatId: string, _text: string, _opts?: { peer?: PeerSender }) => {});
    const saved: Chat[] = [];
    let attached: SessionBrokerAttachments | undefined;
    createServices(
      {
        config: { maxActiveSessions: 4 } as unknown as ServerConfig,
        store: stub<Store>({
          getProject: async () => ({ id: "p1", name: "Hivebreak" }),
          projectOrNull: async () => ({ id: "p1", name: "Hivebreak" }),
          projectConfigDir: () => join(tmpdir(), "dispatch-no-personas-spawn-config"),
          // A default provider, as setup leaves one — `createChat` refuses a
          // chat nothing names a provider for (#426).
          getSettings: async () => ({ harness: { defaultHarness: "claude", defaults: {} } }),
          settingsOrNull: async () => ({ harness: { defaultHarness: "claude", defaults: {} } }),
          saveChat: async (c: Chat) => {
            saved.push(c);
            return c;
          },
          // Two callers with different needs: `ensureSession` looks up the chat
          // just created, the peer stamp looks up its parent.
          getChat: async (id: string) => {
            if (id !== PARENT) return saved.find((c) => c.id === id) ?? null;
            if (parent instanceof Error) throw parent;
            return parent;
          },
          chatOrNull: async (id: string) =>
            id !== PARENT ? (saved.find((c) => c.id === id) ?? null) : parent instanceof Error ? null : parent,
        }),
        bus: new EventBus(),
      },
      {
        // `has: true` so `ensureSession` short-circuits instead of trying to
        // start a real subprocess.
        broker: stub({
          has: () => true,
          sendMessage,
          attach: (late: SessionBrokerAttachments) => { attached = late; },
        }),
        // Claude (the app default here) and Codex registered, as their plugins
        // would: a spawn onto a provider nothing registered waits for plugin
        // activation and is then refused, rather than created dead.
        harnesses: new HarnessRegistry({
          providers: [
            { harness: claudeTestHarness(), descriptor: CLAUDE_PROVIDER },
            {
              harness: {
                kind: "codex",
                capabilities: {},
                runtime: () => ({ kind: "codex", source: "installed", available: true }),
              } as unknown as Harness,
              descriptor: { ...CLAUDE_PROVIDER, id: "codex", label: "Codex", shortLabel: "Codex" },
            },
          ],
        }),
        authored: new AuthoredConfigService({ globalRoot: join(tmpdir(), "dispatch-no-personas-spawn-global") }),
        terminals: stub(),
        memory: stub(),
        projectConfig: stub(),
        projectConfigArchive: stub(),
        title: stub(),
        checkpoints: stub(),
        worktrees: stub(),
        worktreeDetector: stub(),
        worktreeReaper: stub(),
        runner: stub(),
        github: stub(),
        notifier: stub(),
        push: stub(),
        secrets: stub(),
        sshKeys: stub(),
        attention: stub(),
      },
    );
    await attached!.spawnChat({
      request,
      project: { id: "p1", name: "Hivebreak" },
      parentChatId: PARENT,
    });
    return { sendMessage, saved };
  }

  it.each([false, true])("keeps persona explicit for spawned chats (detached=%s)", async (detached) => {
    const parent = { id: PARENT, projectId: "p1", personaId: "product-owner" };
    const off = await spawn(parent, { prompt: "Implement", detached });
    expect(off.saved[0]!.personaId).toBeUndefined();
    const selected = await spawn(parent, { prompt: "Own scope", detached, personaId: "product-owner" });
    expect(selected.saved[0]!.personaId).toBe("product-owner");
    expect(selected.saved[0]!.parentChatId).toBe(detached ? undefined : PARENT);
  });

  /**
   * Persisted so every run reports back after a restart too — and on a detached
   * spawn, which has no `parentChatId` but still asked to hear back.
   */
  it.each([false, true])("records who to tell about each run (detached=%s)", async (detached) => {
    const parent = { id: PARENT, projectId: "p1" };
    const on = await spawn(parent, { prompt: "Do it", detached, notifyWhenComplete: true });
    expect(on.saved[0]!.notifyChatId).toBe(PARENT);
    const off = await spawn(parent, { prompt: "Do it", detached, notifyWhenComplete: false });
    expect(off.saved[0]!.notifyChatId).toBeUndefined();
  });

  it("stamps the opening prompt as coming from the chat that spawned it", async () => {
    const { sendMessage } = await spawn({
      id: PARENT,
      title: "Steam cloud save",
      projectId: "hivebreak",
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]![1]).toBe("Migrate the cloud save slots.");
    expect(sendMessage.mock.calls[0]![2]).toEqual({
      // Denormalised, per PeerSenderSchema: the parent may be renamed or deleted
      // before anyone reads the row, and a transcript can't be rewritten.
      peer: { chatId: PARENT, title: "Steam cloud save", projectId: "hivebreak" },
    });
  });

  it("refuses the spawn when the parent's record is unreadable, rather than guessing its mode", async () => {
    await expect(spawn(new Error("EBUSY"))).rejects.toThrow("EBUSY");
  });

  it("still stamps the sender when the parent can no longer be read", async () => {
    // An unreadable parent must cost the row its TITLE, never its attribution —
    // falling back to an unstamped send would put the words back in the human's
    // mouth for the one case nobody can check afterwards.
    const { sendMessage } = await spawn(null);

    expect(sendMessage.mock.calls[0]![2]).toEqual({
      peer: { chatId: PARENT, title: undefined, projectId: undefined },
    });
  });

  it("inherits the parent chat's current provider and model by default", async () => {
    const { saved } = await spawn({
      id: PARENT,
      title: "Review repair",
      projectId: "hivebreak",
      harness: "codex",
      model: "gpt-5.6-sol",
    });

    expect(saved[0]).toMatchObject({
      harness: "codex",
      model: "gpt-5.6-sol",
    });
  });

  it("does not carry a model across an explicit provider change", async () => {
    const { saved } = await spawn(
      {
        id: PARENT,
        title: "Review repair",
        projectId: "hivebreak",
        harness: "claude",
        model: "claude-opus-5",
      },
      {
        prompt: "Fix PR #54.",
        title: "PR #54",
        provider: "codex",
      },
    );

    expect(saved[0]).toMatchObject({ harness: "codex" });
    expect(saved[0]?.model).toBeUndefined();
  });

  it("creates the child on the explicitly selected provider and model", async () => {
    const { saved } = await spawn(
      { id: PARENT, title: "Review repair", projectId: "hivebreak" },
      {
        prompt: "Fix PR #54.",
        title: "PR #54",
        provider: "codex",
        model: "gpt-5.6-sol",
      },
    );

    expect(saved[0]).toMatchObject({
      harness: "codex",
      model: "gpt-5.6-sol",
    });
  });
});
