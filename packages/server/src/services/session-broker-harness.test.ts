import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Harness,
  HarnessEvent,
  HarnessInput,
  HarnessPermissionResolution,
  HarnessQuestionAnswer,
  HarnessSession,
  HarnessSessionSpec,
} from "../harness/types.js";
import { HarnessRegistry } from "../harness/index.js";
import { claudeTestHarness } from "../harness/registry.testkit.js";
// The real descriptors, because these suites assert on what a Codex or goose
// chat gets — its efforts, skills dir and account env all come from them.
import { CLAUDE_PROVIDER } from "@dispatch/plugin-claude/descriptor";
import { CODEX_PROVIDER } from "@dispatch/plugin-codex/descriptor";
import { GOOSE_PROVIDER } from "@dispatch/plugin-goose/descriptor";
import { Store } from "../store/index.js";
import { EventBus } from "../bus.js";
import { AuthoredConfigService } from "./authored-config.js";
import { SessionBroker } from "./session-broker.js";
import { ProviderLogins } from "./provider-logins.js";
import { ManagerMcpBridge } from "./mcp/manager-http.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { GLOBAL_MODE_ID, GLOBAL_PROJECT_ID, resolveWorkflow } from "@dispatch/shared";
import type { ContextUsage, WsServerEvent } from "@dispatch/shared";
import { EXEMPTION_ANSWERS } from "./mcp/manager-mcp.js";
import { backgroundShellRefusal } from "./shell-guard.js";
import { removeTemp } from "../temp.testkit.js";

let transfers: unknown[][] = [];
/**
 * The fake runtime's capabilities, mutable so a test can model a DIFFERENT
 * runtime's. The global-chat suite needs one that can veto a tool call before
 * it runs, because the broker refuses a protected posture on one that can't —
 * and the default here models Codex, which can't.
 */
let caps: { preToolGuard: boolean; guardsMcpToolNames: boolean } & Record<string, unknown>;
let transferResult: Promise<boolean> = Promise.resolve(false);
let specs: HarnessSessionSpec[];

async function waitUntil(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition did not become true");
}

class FakeHarnessSession implements HarnessSession {
  private queue: HarnessEvent[] = [];
  private wake?: () => void;
  private ended = false;
  private initialized = false;
  private failure?: Error;
  readonly sent: HarnessInput[] = [];

  constructor(
    private readonly manual = false,
    private readonly endOnDispose = true,
  ) {}

  get events(): AsyncIterable<HarnessEvent> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<HarnessEvent>> => {
          while (!this.queue.length && !this.ended && !this.failure) {
            await new Promise<void>((resolve) => (this.wake = resolve));
          }
          if (this.failure) throw this.failure;
          const value = this.queue.shift();
          return value ? { value, done: false } : { value: undefined as never, done: true };
        },
      }),
    };
  }

  send(input: HarnessInput): void {
    this.sent.push(input);
    if (this.manual) return;
    if (!this.initialized) {
      this.initialized = true;
      this.emit({ type: "init", sessionId: "codex-thread-1", model: "gpt-test" });
    }
    this.emit(
      { type: "delta", id: "assistant-1", channel: "text", delta: "hello" },
      { type: "assistant", id: "assistant-1", text: "hello", model: "gpt-test" },
      { type: "usage", contextTokens: 42, contextWindow: 1_000 },
      { type: "turn-end", ok: true, subtype: "success", result: "hello" },
    );
  }

  emit(...events: HarnessEvent[]) {
    this.queue.push(...events);
    this.wake?.();
    this.wake = undefined;
  }

  fail(error: Error) {
    this.failure = error;
    this.wake?.();
    this.wake = undefined;
  }

  pending() { return 0; }
  interrupts = 0;
  async interrupt() {
    this.interrupts++;
  }
  async setPermissionMode() {}
  async setModel() {}
  readonly efforts: string[] = [];
  async setEffort(effort: string) {
    this.efforts.push(effort);
  }
  readonly compactions: (string | undefined)[] = [];
  /** Make `compact` end a turn of its own, the way a real runtime's does. */
  compactEndsTurn = false;
  async compact(focus?: string) {
    this.compactions.push(focus);
    // No `usage` event: a compaction that had nothing to do leaves the reading
    // where it was — the Claude CLI's "Not enough messages to compact".
    if (this.compactEndsTurn) {
      this.emit({ type: "turn-end", ok: true, subtype: "success", result: "Not enough messages to compact." });
    }
  }
  readonly resolutions: [string, HarnessPermissionResolution][] = [];
  resolvePermission(id: string, resolution: HarnessPermissionResolution) {
    this.resolutions.push([id, resolution]);
  }
  resolveQuestion(_id: string, _answers: HarnessQuestionAnswer[]) {}
  async contextWindow() { return 1_000; }
  /** Optional on the interface; a test installs them to model a runtime that has them. */
  clear?: () => Promise<void>;
  contextUsage?: () => Promise<ContextUsage | undefined>;
  setContextTokenLimit?: (limit: number | undefined, window?: number) => Promise<void>;
  async dispose() {
    if (!this.endOnDispose) return;
    this.ended = true;
    this.wake?.();
  }
}

describe("SessionBroker neutral harness path", () => {
  let dir: string;
  let store: Store;
  let broker: SessionBroker;
  let session: FakeHarnessSession;
  let bus: EventBus;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dispatch-harness-broker-"));
    store = new Store(dir);
    await store.init();
    session = new FakeHarnessSession();
    specs = [];
    caps = {
      toolPermissions: false,
      questions: true,
      subagents: false,
      skills: true,
      compaction: true,
      fork: true,
      usageLimits: true,
      liveModelSwitch: true,
      nativeContextLimit: true,
      livePermissionSwitch: true,
      efforts: ["low", "medium", "high"],
      preToolGuard: false,
      guardsMcpToolNames: true,
      managerTransport: "http",
    };
    const codex: Harness = {
      kind: "codex",
      capabilities: caps as unknown as Harness["capabilities"],
      runtime: () => ({ kind: "codex", source: "installed", available: true }),
      listModels: async () => [],
      readLimits: async () => null,
      generateText: async () => "title",
      createSession: (spec: HarnessSessionSpec) => { specs.push(spec); return session; },
      transferSession: (...args) => {
        transfers.push(args);
        return transferResult;
      },
    };
    transfers = [];
    transferResult = Promise.resolve(false);
    broker = new SessionBroker({
      store,
      bus: (bus = new EventBus()),
      // Claude beside Codex, as the shipped plugins register them: every
      // provider switch below needs a registered target, and Claude stopped
      // being one for free when it left the server (#428).
      harnesses: new HarnessRegistry({
        providers: [
          { harness: codex, descriptor: CODEX_PROVIDER },
          { harness: claudeTestHarness(), descriptor: CLAUDE_PROVIDER },
        ],
      }),
      authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
      deps: { stopTimeoutMs: 5 },
    });
  });

  afterEach(async () => {
    await broker.dispose();
    store.close();
    // The broker appends transcript rows fire-and-forget (`void this.emit`), so
    // a test whose assertions finish first can leave an append in flight; a
    // single rmdir then loses the race with ENOTEMPTY and fails a release run
    // (#582). Retrying is the backstop — tests that know which write is
    // pending should still wait for it.
    await removeTemp(dir);
  });

  it("injects the selected persona for Codex and keeps it through provider switching", async () => {
    const chat = await store.saveChat({ id: "persona", projectId: "p1", title: "PO", modeId: "plan", effort: "low", harness: "codex", personaId: "product-owner", worktrees: [], prs: [], createdAt: 1 });
    broker.create(chat);
    await broker.sendMessage(chat.id, "verify requirements");
    await broker.waitFor(chat.id, "idle");
    expect(specs[0]!.systemPromptAppends.join("\n")).toContain("principal-level product owner");
    expect(specs[0]!.agent).toBeUndefined();
    await broker.setHarness(chat.id, "claude");
    expect((await store.getChat(chat.id))!.personaId).toBe("product-owner");
  });

  describe("Dispatch's own tools", () => {
    // Handed over explicitly — the neutral servers and the context they close
    // over — rather than recovered off Claude-SDK config objects, which is what
    // tied a Codex or goose chat's toolbox to the Claude SDK (#423).
    let bridge: ManagerMcpBridge;

    beforeEach(async () => {
      await broker.dispose();
      bridge = new ManagerMcpBridge("http://127.0.0.1:4319");
      const codex: Harness = {
        kind: "codex",
        capabilities: caps as unknown as Harness["capabilities"],
        runtime: () => ({ kind: "codex", source: "installed", available: true }),
        listModels: async () => [],
        readLimits: async () => null,
        generateText: async () => "title",
        createSession: (spec: HarnessSessionSpec) => { specs.push(spec); return session; },
      };
      broker = new SessionBroker({
        store,
        bus,
        harnesses: new HarnessRegistry({ providers: [{ harness: codex, descriptor: CODEX_PROVIDER }] }),
        authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
        managerMcp: bridge,
        deps: { stopTimeoutMs: 5 },
      });
    });

    async function run(id: string): Promise<HarnessSessionSpec> {
      const chat = await store.saveChat({ id, projectId: "p1", title: "t", modeId: "plan", effort: "low", harness: "codex", worktrees: [], prs: [], createdAt: 1 });
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");
      return specs.at(-1)!;
    }

    it("mints an HTTP grant against the session's own context, one URL per built category", async () => {
      const spec = await run("http");
      const manager = spec.managerMcp;
      if (manager?.transport !== "http") throw new Error(`expected http, got ${manager?.transport}`);
      expect(Object.keys(manager.urls)).toEqual(
        expect.arrayContaining(["dispatch-chat", "dispatch-confirm", "dispatch-session"]),
      );
      expect(manager.urls["dispatch-session"]).toBe("http://127.0.0.1:4319/api/mcp/manager/session");
      const grant = bridge.resolve(`Bearer ${manager.token}`);
      expect(grant?.chatId).toBe("http");
      expect(grant?.context().chatId).toBe("http");
    });

    it("hands an in-process runtime plain MCP-SDK servers, not Claude configs", async () => {
      caps.managerTransport = "in-process";
      const spec = await run("inproc");
      const manager = spec.managerMcp;
      if (manager?.transport !== "in-process") throw new Error(`expected in-process, got ${manager?.transport}`);
      expect(Object.keys(manager.servers)).toEqual(
        expect.arrayContaining(["dispatch-chat", "dispatch-confirm", "dispatch-session"]),
      );
      for (const server of Object.values(manager.servers)) expect(server).toBeInstanceOf(McpServer);
      // No grant: an in-process runtime never dials the bridge.
      expect(bridge.size()).toBe(0);
    });
  });

  it("refuses a send on a provider nothing registers — no switch to Claude, no row, harness untouched (#426)", async () => {
    // This used to run the turn on Claude, toast "gemini is unavailable; using
    // claude", and write `harness: "claude"` onto the row for good.
    const repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await store.saveProject({ id: "p-ghost", name: "Ghost", repoPath: repo, worktreeRoot: join(dir, "trees"), subApps: [], createdAt: 1 });
    const claudeSpecs: HarnessSessionSpec[] = [];
    const claude: Harness = {
      kind: "claude",
      capabilities: caps as unknown as Harness["capabilities"],
      runtime: () => ({ kind: "claude", source: "installed", available: true }),
      listModels: async () => [],
      readLimits: async () => null,
      generateText: async () => "title",
      createSession: (spec: HarnessSessionSpec) => { claudeSpecs.push(spec); return new FakeHarnessSession(); },
    };
    const ghostBroker = new SessionBroker({
      store,
      bus: new EventBus(),
      harnesses: new HarnessRegistry({ providers: [{ harness: claude, descriptor: CLAUDE_PROVIDER }] }),
      authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
      deps: { stopTimeoutMs: 5 },
    });
    try {
      const chat = await store.saveChat({ id: "ghost", projectId: "p-ghost", title: "Ghost", modeId: "plan", effort: "low", harness: "gemini", worktrees: [], prs: [], createdAt: 1 });
      ghostBroker.create(chat);
      await expect(ghostBroker.sendMessage(chat.id, "hello")).rejects.toMatchObject({
        code: "provider-unavailable",
        unavailable: { provider: "gemini", reason: "unregistered" },
      });
      expect(claudeSpecs).toHaveLength(0);
      expect((await store.getChat(chat.id))!.harness).toBe("gemini");
      // Refused before the user row was written: no unanswered message.
      expect(await store.readMessages(chat.id)).toEqual([]);
      await expect(readdir(join(repo, ".claude"))).rejects.toThrow();
    } finally {
      await ghostBroker.dispose();
    }
  });

  it("refuses a send while its account is logged out, then runs once a probe sees the login (#428)", async () => {
    // Without the reason, a chat on a provider with no login started its turn
    // and failed mid-way on the runtime's own auth error.
    const loginSpecs: HarnessSessionSpec[] = [];
    let login = { checked: true, loggedIn: false };
    let probes = 0;
    const lonely: Harness = {
      kind: "claude",
      capabilities: caps as unknown as Harness["capabilities"],
      runtime: () => ({ kind: "claude", source: "installed", available: true, path: process.execPath }),
      listModels: async () => [],
      readLimits: async () => null,
      generateText: async () => "title",
      probeLogin: async () => {
        probes += 1;
        return login;
      },
      createSession: (spec: HarnessSessionSpec) => { loginSpecs.push(spec); return new FakeHarnessSession(); },
    };
    const registry = new HarnessRegistry({ providers: [{ harness: lonely, descriptor: CLAUDE_PROVIDER }] });
    const logins = new ProviderLogins({ harnesses: registry, settings: () => store.getSettings() });
    const loginBroker = new SessionBroker({
      store,
      bus: new EventBus(),
      harnesses: registry,
      logins,
      authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
      deps: { stopTimeoutMs: 5 },
    });
    try {
      await logins.refresh("claude");
      const chat = await store.saveChat({ id: "logged-out", projectId: "p1", title: "L", modeId: "plan", effort: "low", harness: "claude", worktrees: [], prs: [], createdAt: 1 });
      loginBroker.create(chat);
      await expect(loginBroker.sendMessage(chat.id, "hello")).rejects.toMatchObject({
        code: "provider-unavailable",
        unavailable: { provider: "claude", reason: "logged-out" },
      });
      expect(loginSpecs).toHaveLength(0);
      expect(await store.readMessages(chat.id)).toEqual([]);
      // A cached negative is confirmed before it refuses anything.
      expect(probes).toBe(2);

      // The user logs in elsewhere. Nothing calls refresh: the next send alone
      // must notice, or "log in, then send again" would be a lie for as long
      // as the cache holds (#440 review).
      login = { checked: true, loggedIn: true };
      await loginBroker.sendMessage(chat.id, "hello again");
      await loginBroker.waitFor(chat.id, "idle");
      expect(loginSpecs).toHaveLength(1);
      expect(probes).toBe(3);

      // Logged in, a send reads the cache and never probes.
      await loginBroker.sendMessage(chat.id, "and again");
      await loginBroker.waitFor(chat.id, "idle");
      expect(probes).toBe(3);
    } finally {
      await loginBroker.dispose();
    }
  });

  it("runs again by itself once the provider is registered — nothing on the chat to clear", async () => {
    const backSpecs: HarnessSessionSpec[] = [];
    const back: Harness = {
      kind: "back",
      capabilities: caps as unknown as Harness["capabilities"],
      runtime: () => ({ kind: "back", source: "installed", available: true }),
      listModels: async () => [],
      readLimits: async () => null,
      generateText: async () => "title",
      createSession: (spec: HarnessSessionSpec) => { backSpecs.push(spec); return new FakeHarnessSession(); },
    };
    const registry = new HarnessRegistry({});
    const backBroker = new SessionBroker({
      store,
      bus: new EventBus(),
      harnesses: registry,
      authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
      deps: { stopTimeoutMs: 5 },
    });
    try {
      const chat = await store.saveChat({ id: "back-chat", projectId: "p1", title: "Back", modeId: "plan", effort: "low", harness: "back", worktrees: [], prs: [], createdAt: 1 });
      backBroker.create(chat);
      await expect(backBroker.sendMessage(chat.id, "hello")).rejects.toMatchObject({ code: "provider-unavailable" });
      // The plugin is switched back on.
      registry.register(back, { ...CODEX_PROVIDER, id: "back", label: "Back" });
      await backBroker.sendMessage(chat.id, "hello again");
      await backBroker.waitFor(chat.id, "idle");
      expect(backSpecs).toHaveLength(1);
      expect((await store.getChat(chat.id))!.harness).toBe("back");
    } finally {
      await backBroker.dispose();
    }
  });

  it("refuses a switch onto a provider nothing registers, leaving the chat where it was", async () => {
    const chat = await store.saveChat({ id: "stay", projectId: "p1", title: "Stay", modeId: "plan", effort: "low", harness: "codex", worktrees: [], prs: [], createdAt: 1 });
    broker.create(chat);
    await expect(broker.setHarness(chat.id, "gemini")).rejects.toMatchObject({ code: "provider-unavailable" });
    expect((await store.getChat(chat.id))!.harness).toBe("codex");
  });

  it("waits for an installed provider plugin to activate instead of refusing", async () => {
    // Installed plugins activate in `warm()`, after listen. A chat on one that
    // is sent to in that window must wait, not be refused as "unregistered"
    // for a provider that is a moment away from registering.
    const lateSpecs: HarnessSessionSpec[] = [];
    const late: Harness = {
      kind: "late",
      capabilities: caps as unknown as Harness["capabilities"],
      runtime: () => ({ kind: "late", source: "installed", available: true }),
      listModels: async () => [],
      readLimits: async () => null,
      generateText: async () => "title",
      createSession: (spec: HarnessSessionSpec) => { lateSpecs.push(spec); return new FakeHarnessSession(); },
    };
    const registry = new HarnessRegistry({ providers: [{ harness: { ...late, kind: "codex" }, descriptor: CODEX_PROVIDER }] });
    const lateBroker = new SessionBroker({
      store,
      bus: new EventBus(),
      harnesses: registry,
      authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
      deps: { stopTimeoutMs: 5 },
    });
    Object.assign(lateBroker, { plugins: {
      modes: () => [],
      mcpServers: () => [],
      // Activation lands while the chat is waiting on it.
      activationSettled: async () => {
        registry.register(late, { ...CODEX_PROVIDER, id: "late", label: "Late" });
      },
    } });
    try {
      const chat = await store.saveChat({ id: "late-chat", projectId: "p1", title: "Late", modeId: "plan", effort: "low", harness: "late", worktrees: [], prs: [], createdAt: 1 });
      lateBroker.create(chat);
      await lateBroker.sendMessage(chat.id, "hello");
      await lateBroker.waitFor(chat.id, "idle");
      expect(lateSpecs).toHaveLength(1);
      expect((await store.getChat(chat.id))!.harness).toBe("late");
    } finally {
      await lateBroker.dispose();
    }
  });

  it("pays off a mid-turn policy switch once the turn settles, not 'eventually'", async () => {
    // The catalogue a runtime is built with is fixed, so a policy change owes
    // it a restart — and `setMode` cannot take one on the spot, because
    // `chat_set_mode` is a tool the agent can call on its own chat and
    // `stop()` would wait on the run loop waiting on that handler. Skipping it
    // is only safe if something later actually does it: otherwise a chat
    // switched OUT of a restrictive mode keeps its newly allowed tools
    // unregistered for the rest of the runtime's life.
    session = new FakeHarnessSession(true);
    await store.saveMode({
      id: "audit",
      name: "Audit",
      permissionMode: "default",
      disallowedTools: ["Bash"],
      scope: "global",
    });
    const chat = await store.saveChat({
      id: "policy-switch",
      projectId: "p1",
      title: "Audit",
      modeId: "audit",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "look around");
    await waitUntil(() => specs.length === 1);
    expect(specs[0]!.disallowedTools).toContain("Bash");
    expect(broker.getSession(chat.id)?.status).toBe("running");

    // Mid-turn: the runtime must survive the switch rather than be torn down
    // under the turn it is serving.
    await broker.setMode(chat.id, "plan");
    expect(broker.getSession(chat.id)?.started).toBe(true);

    session.emit({ type: "turn-end", ok: true, subtype: "success", result: "done" });
    await waitUntil(() => broker.getSession(chat.id)?.started === false);
    // And the next turn is built without the denylist it was carrying.
    await broker.sendMessage(chat.id, "again");
    await waitUntil(() => specs.length === 2);
    expect(specs[1]!.disallowedTools).toBeUndefined();
  });

  /**
   * The global chat's posture, proven rather than asserted.
   *
   * These go through the real broker: a chat whose `projectId` is the reserved
   * id resolves the `global` mode through the ordinary posture chain, and the
   * session spec it produces is what any runtime receives. The guard is called
   * the way a PreToolUse hook calls it.
   */
  describe("the global chat", () => {
    // The fake runtime models Codex, which cannot veto a call before it runs
    // — and the broker refuses a protected posture there (see below, and
    // `requiresPreToolGuard` in the broker). Every other test in this suite
    // wants a runtime that CAN, so it is granted here rather than globally.
    beforeEach(() => {
      caps.preToolGuard = true;
      caps.guardsMcpToolNames = true;
    });

    const globalChat = () =>
      store.saveChat({
        id: "global-1",
        projectId: GLOBAL_PROJECT_ID,
        title: "Global",
        harness: "codex",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });

    it("lands in the global mode with nothing pinned, and can be moved off it", async () => {
      const chat = await globalChat();
      broker.create(chat);
      // Deliberately NOT asserted after a turn: `setMode(null)` walks the same
      // posture chain `buildOptions` does, synchronously, so this proves the
      // resolution without depending on how long a fake turn takes to settle.
      await broker.setMode(chat.id, null);
      expect(broker.getSession(chat.id)?.modeId).toBe(GLOBAL_MODE_ID);
      // The global chat used to refuse this outright, which left its prompts
      // impossible to turn down. It is a pin like any other chat's now.
      await broker.setMode(chat.id, "plan");
      expect(broker.getSession(chat.id)?.modeId).toBe("plan");
      await vi.waitFor(async () => expect((await store.getChat(chat.id))?.modeId).toBe("plan"));
      await broker.setMode(chat.id, null);
      expect(broker.getSession(chat.id)?.modeId).toBe(GLOBAL_MODE_ID);
      // `setMode` persists the pin fire-and-forget; let the row settle so the
      // write doesn't race the temp dir's removal in afterEach (ENOTEMPTY).
      await vi.waitFor(async () => expect((await store.getChat(chat.id))?.modeId).toBeUndefined());
    });

    it("inherits globalChatModeId from the app settings as its project default", async () => {
      await store.saveSettings({ ...(await store.getSettings()), globalChatModeId: "plan" });
      const chat = await globalChat();
      broker.create(chat);
      await broker.setMode(chat.id, null);
      expect(broker.getSession(chat.id)?.modeId).toBe("plan");
    });

    it("falls back to global when globalChatModeId names a mode that no longer exists", async () => {
      // Fail closed: a deleted custom mode resolves to null, and a null mode
      // stamps NO denylist — the chat would come up with shells merely prompted.
      await store.saveSettings({ ...(await store.getSettings()), globalChatModeId: "deleted-mode" });
      const chat = await globalChat();
      broker.create(chat);
      await broker.setMode(chat.id, null);
      expect(broker.getSession(chat.id)?.modeId).toBe(GLOBAL_MODE_ID);
    });

    it("denies the agent chat_set_mode, so it cannot leave the posture on its own", async () => {
      const chat = await globalChat();
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await broker.waitFor(chat.id, "idle");
      expect(
        await specs[0]!.toolGuard!("mcp__dispatch-chat__chat_set_mode", { modeId: "yolo" }, {}),
      ).toMatch(/not available in Global mode/);
    });

    it("hands the runtime a denylist, so the tools are never offered at all", async () => {
      const chat = await globalChat();
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await broker.waitFor(chat.id, "idle");
      const denied = specs[0]!.disallowedTools ?? [];
      expect(denied).toContain("Bash");
      expect(denied).toContain("Edit");
      expect(denied).toContain("mcp__dispatch-workspace__worktree");
      expect(denied).toContain("mcp__dispatch-github__approve_pr");
      expect(denied).not.toContain("mcp__dispatch-chat__spawn_chat");
    });

    it("refuses a worktree, a merge and an edit at the guard — and lets a spawn through", async () => {
      const chat = await globalChat();
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await broker.waitFor(chat.id, "idle");
      const guard = specs[0]!.toolGuard!;

      // The three the posture exists to stop…
      expect(await guard("mcp__dispatch-workspace__worktree", { action: "create" }, {})).toMatch(
        /not available in Global mode/,
      );
      expect(await guard("mcp__dispatch-github__approve_pr", { number: 1 }, {})).toMatch(
        /not available in Global mode/,
      );
      expect(await guard("Edit", { file_path: "C:/x.ts" }, {})).toMatch(/not available in Global mode/);
      // …and the shell, which is otherwise all three in one command.
      expect(await guard("Bash", { command: "echo hi" }, {})).toMatch(/not available in Global mode/);

      // …and the one it exists to ENABLE.
      expect(await guard("mcp__dispatch-chat__spawn_chat", { prompt: "go" }, {})).toBeNull();
      expect(await guard("Read", { file_path: "C:/x.ts" }, {})).toBeNull();
    });

    it("honours a mode pinned on the row", async () => {
      const chat = await store.saveChat({
        id: "global-pinned",
        projectId: GLOBAL_PROJECT_ID,
        title: "Global",
        harness: "codex",
        modeId: "plan",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      expect(broker.getSession(chat.id)?.modeId).toBe("plan");
    });

    it("refuses a runtime that cannot name an MCP call, even if it vetoes in time", async () => {
      // The two capabilities fail independently. ACP is the real case: it
      // refuses BEFORE the call, but its permission requests carry no server
      // name, so `mcp__dispatch-workspace__worktree` never matches — and
      // nearly everything this posture denies is namespaced. In time but
      // unnamed is not enforcement.
      caps.preToolGuard = true;
      caps.guardsMcpToolNames = false;
      const chat = await globalChat();
      const errors: string[] = [];
      bus.subscribe((e) => {
        if (e.type === "error") errors.push(`${e.message} ${e.detail ?? ""}`);
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await waitUntil(() => errors.some((m) => /which MCP tool a call is for/.test(m)));
      expect(specs).toHaveLength(0);
    });

    it("refuses to start on a runtime that can only catch a violation late", async () => {
      // The posture IS its denylist. A runtime that notices a `worktree` call
      // only once it has started notices it after the worktree exists, so
      // running there would be a posture that isn't holding — and silence
      // about that is worse than a refusal that names the fix.
      caps.preToolGuard = false;
      const chat = await globalChat();
      const errors: string[] = [];
      bus.subscribe((e) => {
        if (e.type === "error") errors.push(`${e.message} ${e.detail ?? ""}`);
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await waitUntil(() => errors.some((m) => /cannot run on Codex/.test(m)));
      expect(specs).toHaveLength(0);
    });

    it("names the installed runtimes that CAN hold the posture, not a hard-coded Claude", async () => {
      // #422: Dispatch must work with no Claude at all, so "switch to Claude"
      // is advice the human may have no way to take.
      caps.preToolGuard = false;
      const goose: Harness = {
        kind: "goose",
        capabilities: {
          ...(caps as unknown as Harness["capabilities"]),
          preToolGuard: true,
          guardsMcpToolNames: true,
        },
        runtime: () => ({ kind: "goose", source: "installed", available: true }),
        listModels: async () => [],
        readLimits: async () => null,
        generateText: async () => "title",
        createSession: () => session,
      };
      (broker as unknown as { harnesses: HarnessRegistry }).harnesses.register(goose, GOOSE_PROVIDER);
      const chat = await globalChat();
      const errors: string[] = [];
      bus.subscribe((e) => {
        if (e.type === "error") errors.push(`${e.message} ${e.detail ?? ""}`);
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await waitUntil(() => errors.some((m) => /cannot run on Codex/.test(m)));
      const message = errors.find((m) => /cannot run on Codex/.test(m))!;
      expect(message).toMatch(new RegExp(`runtime that can \\([^)]*${GOOSE_PROVIDER.label}`));
      expect(message).not.toMatch(/\(Claude\)/);
    });

    it("carries the project index and the posture overlay, and nothing bigger", async () => {
      await store.saveProject({
        id: "alpha",
        name: "Alpha",
        repoPath: "C:/repos/alpha",
        worktreeRoot: "C:/repos/alpha-trees",
        subApps: [],
        createdAt: 1,
      });
      const chat = await globalChat();
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await broker.waitFor(chat.id, "idle");
      const appended = specs[0]!.systemPromptAppends.join("\n\n");
      expect(appended).toContain("## Projects on this install");
      expect(appended).toContain("- Alpha `alpha` — C:/repos/alpha");
      // The pseudo-project must not offer itself as somewhere to spawn into.
      expect(appended).not.toContain(GLOBAL_PROJECT_ID);
      // And the posture explains itself in the transcript's own terms.
      expect(appended).toContain("You are the GLOBAL chat");
    });
  });

  describe("what the direct Claude loop did, on the seam (#427)", () => {
    const chatFor = (id: string) =>
      store.saveChat({
        id,
        projectId: "project-1",
        title: id,
        modeId: "plan",
        effort: "low",
        harness: "codex",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });

    it("puts the runtime's own wording on the permission card", async () => {
      session = new FakeHarnessSession(true);
      const chat = await chatFor("perm-words");
      broker.create(chat);
      const cards: Array<Record<string, unknown>> = [];
      bus.subscribe((e) => {
        if (e.type === "permission-request") cards.push(e.request as unknown as Record<string, unknown>);
      });
      await broker.sendMessage(chat.id, "read it");
      session.emit(
        { type: "init", sessionId: "t1" },
        {
          type: "permission-request",
          requestId: "req-1",
          // Not a read-only tool: plan mode would wave one of those through.
          toolName: "Bash",
          input: { command: "rm -rf /x" },
          title: "Claude wants to run rm -rf /x",
          displayName: "Run command",
          description: "Deletes /x",
          reason: "outside the project",
        },
      );
      await waitUntil(() => cards.length > 0);
      // A card rebuilt from the tool name alone read "Allow Bash?".
      expect(cards[0]).toMatchObject({
        title: "Claude wants to run rm -rf /x",
        displayName: "Run command",
        description: "Deletes /x",
      });
    });

    it("aborts the session's signal on Stop, so Dispatch's own waits end with it", async () => {
      const chat = await chatFor("stop-aborts");
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");
      expect(specs[0]!.abortSignal?.aborted).toBe(false);
      await broker.stop(chat.id);
      // What a blocked `wait_for_chat` listens to. Only the direct loop used to
      // abort it; a harness stop left the call running against a dead session.
      expect(specs[0]!.abortSignal?.aborted).toBe(true);
    });

    it("queues a compaction as a TURN, starting a session that is not live yet", async () => {
      caps.controlTurns = true;
      session = new FakeHarnessSession(true);
      session.compactEndsTurn = true;
      const chat = await chatFor("compact-turn");
      broker.create(chat);

      const idle = broker.waitFor(chat.id, "idle");
      await broker.compact(chat.id, "keep the API notes");
      await idle;

      // Handed to the runtime as its own call — not as "/compact" text, and not
      // dropped because nothing had started yet.
      expect(session.compactions).toEqual(["keep the API notes"]);
      expect(session.sent).toEqual([]);
      // …and booked as the turn it is.
      expect((await store.readMessages(chat.id)).map((r) => r.kind)).toContain("result");
    });

    it("leaves a runtime without control turns compacting on the side", async () => {
      const chat = await chatFor("compact-side");
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");

      await broker.compact(chat.id);
      await waitUntil(() => session.compactions.length > 0);
      // Codex's compaction is a control call with no turn of its own; queueing
      // it as one would leave the chat running forever.
      expect(broker.getStatus(chat.id)).toBe("idle");
    });

    it("clears in place where the runtime can, instead of retiring it", async () => {
      caps.controlTurns = true;
      session = new FakeHarnessSession(true);
      let clears = 0;
      session.clear = async () => {
        clears++;
        session.emit({ type: "turn-end", ok: true, subtype: "success" });
      };
      const chat = await chatFor("clear-in-place");
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      session.emit(
        { type: "init", sessionId: "t1" },
        { type: "turn-end", ok: true, subtype: "success" },
      );
      await broker.waitFor(chat.id, "idle");

      const idle = broker.waitFor(chat.id, "idle");
      broker.clearContext(chat.id);
      await idle;
      expect(clears).toBe(1);
      // One session the whole way: a retire would have built a second.
      expect(specs).toHaveLength(1);
      expect((await store.getChat(chat.id))?.sessionId).toBe("t1");
    });

    it("answers the meter's detail from the runtime's own breakdown", async () => {
      const chat = await chatFor("context-usage");
      session.contextUsage = async () => ({
        totalTokens: 300,
        maxTokens: 1_000,
        percentage: 30,
        categories: [{ name: "System tools", tokens: 120 }],
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");

      const usage = await broker.getContextUsage(chat.id);
      expect(usage).toMatchObject({ totalTokens: 300, maxTokens: 1_000 });
      expect(usage?.categories).toEqual([{ name: "System tools", tokens: 120 }]);
    });

    it("answers a runtime with no breakdown with a COMPLETE shape: empty categories, a real percentage", async () => {
      // goose/codex report only the two totals. This branch used to cast the
      // partial object `as ContextUsage`, so `context_usage` crashed on
      // `usage.categories.filter` as the first call of every goose run.
      const chat = await chatFor("context-totals-only");
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");

      const usage = await broker.getContextUsage(chat.id);
      expect(usage?.categories).toEqual([]);
      expect(Number.isFinite(usage?.percentage)).toBe(true);
      expect(usage?.maxTokens).toBeGreaterThan(0);
    });

    it("pushes a per-message effort into the live runtime, not only the next one", async () => {
      const chat = await chatFor("effort-live");
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");

      await broker.sendMessage(chat.id, "think harder", { effort: "high" });
      await broker.waitFor(chat.id, "idle");
      expect(session.efforts).toContain("high");
    });

    it("hands a moved compaction window to a live runtime rather than respawning blind", async () => {
      const chat = await chatFor("window-hint");
      const moves: Array<[number | undefined, number | undefined]> = [];
      session.setContextTokenLimit = async (limit, window) => {
        moves.push([limit, window]);
      };
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");

      await store.updateSettings((s) => ({
        ...s,
        autoCompact: { enabled: true, ...s.autoCompact, window: 400_000 },
      }));
      await broker.sendMessage(chat.id, "again");
      await broker.waitFor(chat.id, "idle");

      // The window moves a window-triggered runtime's trigger as surely as the
      // limit does; the adapter is asked, and accepting it spares the respawn.
      expect(moves).toEqual([[undefined, 400_000]]);
      expect(specs).toHaveLength(1);
    });

    it("never respawns a runtime that ignores the window hint over that hint", async () => {
      // Codex: `nativeContextLimit`, no `setContextTokenLimit`, and no use for
      // a compaction window. Editing that Settings field must not retire it.
      const chat = await chatFor("window-hint-ignored");
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await broker.waitFor(chat.id, "idle");

      await store.updateSettings((s) => ({
        ...s,
        autoCompact: { enabled: true, ...s.autoCompact, window: 400_000 },
      }));
      await broker.sendMessage(chat.id, "again");
      await broker.waitFor(chat.id, "idle");

      expect(specs).toHaveLength(1);
    });
  });

  it("persists neutral Codex events and keeps the native thread id", async () => {
    const chat = await store.saveChat({
      id: "chat-1",
      projectId: "project-1",
      title: "Codex",
      modeId: "plan",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "say hello");
    await broker.waitFor(chat.id, "idle");

    expect(session.sent[0]).toMatchObject({ text: "say hello", effort: "low" });
    expect((await store.getChat(chat.id))?.sessionId).toBe("codex-thread-1");
    expect((await store.readMessages(chat.id)).map((row) => row.kind)).toEqual([
      "user",
      "system",
      "assistant",
      "result",
    ]);
  });

  it("does not let a late tool result revive a turn that already failed", async () => {
    session = new FakeHarnessSession(true);
    const chat = await store.saveChat({
      id: "chat-late-result",
      projectId: "project-1",
      title: "Late result",
      modeId: "plan",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "run a tool");
    session.emit(
      { type: "init", sessionId: "thread-late", model: "gpt-test" },
      { type: "tool-use", toolUseId: "tool-1", name: "browser", input: {} },
      { type: "turn-end", ok: false, subtype: "interrupted", result: "interrupted" },
    );
    await broker.waitFor(chat.id, "failed");

    session.emit({ type: "tool-result", toolUseId: "tool-1", ok: false, content: "cancelled" });
    // Poll for the row rather than sleeping a fixed 20ms. The handler awaits an
    // image-persist and a store append before the row exists, and on a loaded CI
    // runner that window expired first — the assertion below then read a
    // transcript missing `tool_result` and reddened main on a commit whose own
    // PR had gone green.
    await waitUntil(async () =>
      (await store.readMessages(chat.id)).some((row) => row.kind === "tool_result"),
    );
    // A revive would be the status write immediately AFTER that row, so let one
    // more turn of the loop run before asserting it never came.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(broker.getStatus(chat.id)).toBe("failed");
    expect((await store.getChat(chat.id))?.status).toBe("failed");
  });

  it("automatically resumes a turn interrupted by a late guard catch", async () => {
    session = new FakeHarnessSession(true);
    const chat = await store.saveChat({
      id: "chat-guard-restart",
      projectId: "project-1",
      title: "Guard restart",
      modeId: "auto",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "ship it");
    session.emit(
      { type: "init", sessionId: "thread-guard", model: "gpt-test" },
      {
        type: "guard-blocked",
        toolName: "Bash",
        input: { command: "git push origin main" },
        reason: "use create_pr",
        continuation: "restart-turn",
      },
      { type: "turn-end", ok: false, subtype: "interrupted", result: "interrupted" },
    );

    await waitUntil(() => session.sent.length === 2);
    expect(broker.getStatus(chat.id)).toBe("running");
    expect(session.sent[1]?.text).toContain("Continue the task now");
    expect(session.sent[1]?.text).toContain("use create_pr");

    session.emit({ type: "turn-end", ok: true, subtype: "success", result: "done" });
    await broker.waitFor(chat.id, "idle");
    const rows = await store.readMessages(chat.id);
    expect(rows.find((row) => row.kind === "result" && row.subtype === "guard-recovered")).toMatchObject({
      isError: false,
    });
  });

  it("does not resume a guard-marked turn after the user explicitly interrupts", async () => {
    session = new FakeHarnessSession(true);
    const chat = await store.saveChat({
      id: "chat-user-interrupt-after-guard",
      projectId: "project-1",
      title: "User interrupt after guard",
      modeId: "auto",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "ship it");
    await waitUntil(() => session.sent.length === 1);
    session.emit({ type: "init", sessionId: "thread-user-stop", model: "gpt-test" });
    await expect.poll(async () => (await store.readMessages(chat.id)).map((r) => r.kind)).toContain("system");
    session.emit({
      type: "guard-blocked",
      toolName: "Bash",
      input: { command: "git push origin main" },
      reason: "use create_pr",
      continuation: "restart-turn",
    });

    expect(await broker.interrupt(chat.id)).toBe(true);
    session.emit({ type: "turn-end", ok: false, subtype: "interrupted", result: "interrupted" });

    // Idle, not failed: the user stopped it, so there is no error to clear.
    await broker.waitFor(chat.id, "idle");
    expect(session.sent).toHaveLength(1);
    const rows = await store.readMessages(chat.id);
    expect(rows.some((row) => row.kind === "result" && row.subtype === "guard-recovered")).toBe(false);
    expect(rows.find((row) => row.kind === "result" && row.subtype === "interrupted")).toMatchObject({
      isError: false,
    });
  });

  describe("work no message asked for", () => {
    // Claude opens a turn itself when a background subagent reports back. Pausing
    // Bayou Boys on 2026-12-31 left four of its six chats running because of it.
    const SUB = { parentToolUseId: "agent-1", subagentType: "general-purpose" };
    const subagentCall: HarnessEvent = { type: "tool-use", toolUseId: "sub-tool", name: "Read", input: { file_path: "a.txt" }, ...SUB };
    const stopped: HarnessEvent = { type: "task-notification", taskId: "t1", toolUseId: "agent-1", status: "stopped" };
    const mainSays = (id: string): HarnessEvent => ({ type: "assistant", id, text: "The subagent is done." });
    const cutTurn: HarnessEvent = { type: "turn-end", ok: false, subtype: "error_during_execution" };

    /** A chat whose own turn has ended, on a runtime that is still up. */
    async function settled(): Promise<string> {
      session = new FakeHarnessSession(true);
      const chat = await store.saveChat({ id: "self", projectId: "p1", title: "Self", modeId: "auto", effort: "low", harness: "codex", worktrees: [], prs: [], createdAt: 1 });
      broker.create(chat);
      await broker.sendMessage(chat.id, "go");
      await waitUntil(() => session.sent.length === 1);
      session.emit({ type: "init", sessionId: "s1", model: "m" }, mainSays("a1"), { type: "turn-end", ok: true, subtype: "success" });
      await broker.waitFor(chat.id, "idle");
      return chat.id;
    }

    it("a pause stops a turn the runtime opened itself, and so does Stop", async () => {
      const id = await settled();
      session.emit(mainSays("a2"));
      await broker.waitFor(id, "running");
      expect(await broker.interrupt(id)).toBe(true);
      session.emit(cutTurn);
      await broker.waitFor(id, "idle");

      session.emit(mainSays("a3"));
      await broker.waitFor(id, "running");
      await broker.pauseProject("p1");
      expect(session.interrupts).toBe(2);
      session.emit(cutTurn);
      await broker.waitFor(id, "queued");
    });

    it("a turn the runtime opens DURING a pause is cut off, and owed the resume note", async () => {
      const id = await settled();
      const saves: string[][] = [];
      broker.onPauseChanged(async () => void saves.push(broker.projectPauseStates.p1!.interrupted));
      const { interrupted } = await broker.pauseProject("p1");
      expect(interrupted).toEqual([]);

      session.emit(mainSays("a2"));
      await waitUntil(() => session.interrupts === 1);
      session.emit(cutTurn);
      await broker.waitFor(id, "queued");
      expect(saves).toEqual([[id]]);
      expect(interrupted, "a Resume already walking this list must see the newcomer").toEqual([id]);
    });

    it("a pause stops background subagents, and their late results do not revive the chat", async () => {
      const id = await settled();
      session.emit(subagentCall);
      await broker.waitFor(id, "running");
      await broker.pauseProject("p1");
      expect(session.interrupts).toBe(1);

      session.emit(stopped);
      await broker.waitFor(id, "queued");
      session.emit({ type: "tool-result", toolUseId: "sub-tool", ok: false, content: "interrupted", ...SUB });
      await waitUntil(async () => (await store.readMessages(id)).some((r) => r.kind === "tool_result"));
      expect(broker.getStatus(id)).toBe("queued");
    });

    it("a subagent that was quiet when the pause landed is stopped at its next step", async () => {
      const id = await settled();
      await broker.pauseProject("p1");
      expect(session.interrupts).toBe(0);
      session.emit(subagentCall);
      await waitUntil(() => session.interrupts === 1);
      session.emit(stopped);
      await broker.waitFor(id, "queued");
      expect(broker.projectPauseStates.p1!.interrupted).toEqual([id]);
    });

    it("a subagent stopping its own background shell does not settle the chat", async () => {
      const id = await settled();
      session.emit(subagentCall);
      await broker.waitFor(id, "running");
      session.emit({ ...stopped, taskId: "shell-1", toolUseId: "sub-shell" });
      await waitUntil(async () => (await store.readMessages(id)).some((r) => r.kind === "task_status"));
      expect(broker.getStatus(id)).toBe("running");
    });

    it("Stop on a chat with only subagents running settles it, and leaves the next turn unmarked", async () => {
      const id = await settled();
      session.emit(subagentCall);
      await broker.waitFor(id, "running");
      expect(await broker.interrupt(id)).toBe(true);
      session.emit(stopped);
      await broker.waitFor(id, "idle");

      // A real failure must read as one, not as the Stop before it.
      await broker.sendMessage(id, "again");
      session.emit(cutTurn);
      await broker.waitFor(id, "failed");
    });
  });

  it("settles a user Stop as a stopped turn, not a failure, whatever the provider calls it", async () => {
    session = new FakeHarnessSession(true);
    const chat = await store.saveChat({
      id: "chat-user-stop",
      projectId: "project-1",
      title: "User stop",
      modeId: "auto",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "long job");
    await waitUntil(() => session.sent.length === 1);
    session.emit({ type: "init", sessionId: "thread-stop", model: "gpt-test" });
    await expect.poll(async () => (await store.readMessages(chat.id)).map((r) => r.kind)).toContain("system");

    expect(await broker.interrupt(chat.id)).toBe(true);
    // What the Claude harness actually reports for a Stop: a failed turn with
    // no message at all, which is what used to read "Turn ended with an error".
    session.emit({ type: "turn-end", ok: false, subtype: "error_during_execution" });

    await broker.waitFor(chat.id, "idle");
    const rows = await store.readMessages(chat.id);
    expect(rows.find((row) => row.kind === "result")).toMatchObject({
      subtype: "interrupted",
      isError: false,
    });
  });

  it("does not carry a no-op Stop from a settled turn into later guard recovery", async () => {
    session = new FakeHarnessSession(true);
    const chat = await store.saveChat({
      id: "chat-stale-user-interrupt",
      projectId: "project-1",
      title: "Stale user interrupt",
      modeId: "auto",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "first turn");
    await waitUntil(() => session.sent.length === 1);
    session.emit(
      { type: "init", sessionId: "thread-stale-stop", model: "gpt-test" },
      { type: "turn-end", ok: true, subtype: "success", result: "done" },
    );
    await broker.waitFor(chat.id, "idle");

    expect(await broker.interrupt(chat.id)).toBe(false);
    await broker.sendMessage(chat.id, "second turn");
    await waitUntil(() => session.sent.length === 2);
    session.emit(
      {
        type: "guard-blocked",
        toolName: "Bash",
        input: { command: "git push origin main" },
        reason: "use create_pr",
        continuation: "restart-turn",
      },
      { type: "turn-end", ok: false, subtype: "interrupted", result: "interrupted" },
    );

    await waitUntil(() => session.sent.length === 3);
    expect(session.sent[2]?.text).toContain("Continue the task now");
    session.emit({ type: "turn-end", ok: true, subtype: "success", result: "done" });
    await broker.waitFor(chat.id, "idle");
  });

  it("keeps a native pre-tool guard denial in the current turn", async () => {
    session = new FakeHarnessSession(true);
    const chat = await store.saveChat({
      id: "chat-guard-in-place",
      projectId: "project-1",
      title: "Guard in place",
      modeId: "auto",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "ship it");
    session.emit(
      { type: "init", sessionId: "thread-native-guard", model: "gpt-test" },
      {
        type: "guard-blocked",
        toolName: "Bash",
        input: { command: "git push origin main" },
        reason: "use create_pr",
        continuation: "in-place",
      },
      { type: "turn-end", ok: true, subtype: "success", result: "continued" },
    );

    await broker.waitFor(chat.id, "idle");
    expect(session.sent).toHaveLength(1);
    expect((await store.readMessages(chat.id)).map((row) => row.kind)).toContain("notice");
  });

  it("records a background-shell refusal in the transcript without toasting it", async () => {
    session = new FakeHarnessSession(true);
    const chat = await store.saveChat({
      id: "chat-guard-quiet",
      projectId: "project-1",
      title: "Guard quiet",
      modeId: "auto",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    const toasts: string[] = [];
    bus.on("notice", (e) => void toasts.push(e.text));
    broker.create(chat);
    await broker.sendMessage(chat.id, "start the server");
    const blocked = { type: "guard-blocked", toolName: "Bash", input: {}, continuation: "in-place" } as const;
    session.emit(
      { type: "init", sessionId: "thread-quiet-guard", model: "gpt-test" },
      { ...blocked, reason: backgroundShellRefusal() },
      { ...blocked, reason: "use create_pr" },
      { type: "turn-end", ok: true, subtype: "success", result: "continued" },
    );

    await broker.waitFor(chat.id, "idle");
    const rows = (await store.readMessages(chat.id)).flatMap((r) => (r.kind === "notice" ? [r.text] : []));
    expect(rows).toEqual([`Blocked: ${backgroundShellRefusal()}`, "Blocked: use create_pr"]);
    expect(toasts).toEqual(["Blocked: use create_pr"]);
  });

  it("forces a disposed provider out when its event iterator never closes", async () => {
    const first = new FakeHarnessSession(false, false);
    const second = new FakeHarnessSession();
    session = first;
    const chat = await store.saveChat({
      id: "chat-stuck-dispose",
      projectId: "project-1",
      title: "Stuck dispose",
      modeId: "plan",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "first");
    await broker.waitFor(chat.id, "idle");

    session = second;
    await broker.stop(chat.id);
    await broker.sendMessage(chat.id, "second");
    await broker.waitFor(chat.id, "idle");

    expect(first.sent.map((input) => input.text)).toEqual(["first"]);
    expect(second.sent.map((input) => input.text)).toEqual(["second"]);
  });

  it("does not carry a timed-out fork's stopping flag into the replacement provider", async () => {
    const first = new FakeHarnessSession(false, false);
    const second = new FakeHarnessSession(true);
    session = first;
    const chat = await store.saveChat({
      id: "chat-stuck-fork",
      projectId: "project-1",
      title: "Stuck fork",
      modeId: "plan",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "first");
    await broker.waitFor(chat.id, "idle");

    session = second;
    await broker.fork(chat.id, "turn-1");
    await broker.sendMessage(chat.id, "replacement");
    second.fail(new Error("replacement provider failed"));
    await broker.waitFor(chat.id, "error");

    expect(broker.getStatus(chat.id)).toBe("error");
  });

  it("stamps the producing provider on each row, so a later switch can't relabel it", async () => {
    const chat = await store.saveChat({
      id: "chat-stamp",
      projectId: "project-1",
      title: "Codex",
      modeId: "plan",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.sendMessage(chat.id, "say hello");
    await broker.waitFor(chat.id, "idle");

    const before = await store.readMessages(chat.id);
    expect(before.length).toBeGreaterThan(0);
    expect(before.map((row) => row.harness)).toEqual(before.map(() => "codex"));

    // The whole point: switching the chat to Claude must not rewrite who wrote
    // the turns Codex already produced.
    await broker.setHarness(chat.id, "claude");
    const after = await store.readMessages(chat.id);
    expect(after.map((row) => row.harness)).toEqual(before.map(() => "codex"));
  });

  it("resolves chat-relative image refs before sending them to Codex", async () => {
    const chat = await store.saveChat({
      id: "chat-image",
      projectId: "project-1",
      title: "Codex image",
      modeId: "plan",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    const path = await store.writeChatAsset(chat.id, "shot.png", Buffer.from("image"));

    broker.create(chat, null, join(dir, "repo"));
    await broker.sendMessage(chat.id, "inspect this", {
      images: [
        { id: "image-1", path, mimeType: "image/png" },
        { id: "image-2", path: "docs/repo-relative.png", mimeType: "image/png" },
        { id: "image-3", path: "assets/..", mimeType: "image/png" },
      ],
    });
    await broker.waitFor(chat.id, "idle");

    expect(session.sent[0]?.images).toEqual([
      {
        id: "image-1",
        path: join(store.chatAssetsDir(chat.id), "shot.png"),
        mimeType: "image/png",
      },
      { id: "image-2", path: "docs/repo-relative.png", mimeType: "image/png" },
      { id: "image-3", path: "assets/..", mimeType: "image/png" },
    ]);
  });

  it("hands uploaded files to the agent by path, and keeps them out of the image list", async () => {
    const chat = await store.saveChat({
      id: "chat-file",
      projectId: "project-1",
      title: "Codex file",
      modeId: "plan",
      effort: "low",
      harness: "codex",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    const shot = await store.writeChatAsset(chat.id, "shot.png", Buffer.from("image"));
    const doc = await store.writeChatAsset(chat.id, "abc12345-report.pdf", Buffer.from("%PDF-1.7"));

    broker.create(chat, null, join(dir, "repo"));
    await broker.sendMessage(chat.id, "summarise this", {
      images: [
        { id: "image-1", path: shot, mimeType: "image/png" },
        { id: "file-1", path: doc, mimeType: "application/pdf", alt: "report.pdf" },
      ],
    });
    await broker.waitFor(chat.id, "idle");

    // A PDF can't be an image block; the model must be told where it is instead.
    expect(session.sent[0]?.images?.map((i) => i.id)).toEqual(["image-1"]);
    const text = session.sent[0]?.text ?? "";
    expect(text.startsWith("summarise this")).toBe(true);
    expect(text).toContain(
      `- report.pdf (8 B, application/pdf): ${join(store.chatAssetsDir(chat.id), "abc12345-report.pdf")}`,
    );

    // The transcript row still carries BOTH, so the human sees what they sent
    // and retention treats the file as theirs.
    const row = (await store.readMessages(chat.id)).find((r) => r.kind === "user");
    expect(row && "images" in row ? row.images?.map((i) => i.id) : []).toEqual(["image-1", "file-1"]);
  });

  /**
   * #424: every guard reaches a provider on the neutral seam.
   *
   * Before it, a Codex or goose chat got the mode policy and a hand-copied
   * workflow guard that ignored exemptions — and nothing else. Each case here
   * drives the guard the FAKE PROVIDER was actually handed in its spec, which
   * is the one function a real adapter calls.
   */
  describe("every guard, on the harness path", () => {
    type Live = {
      workflow?: ReturnType<typeof resolveWorkflow>;
      trunk?: string;
      branch?: string | null;
      inWorktree?: boolean;
    };

    async function started(id = "guarded") {
      const chat = await store.saveChat({
        id,
        projectId: "p1",
        title: "Guarded",
        harness: "codex",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "hello");
      await broker.waitFor(chat.id, "idle");
      const live = (broker as unknown as { sessions: Map<string, Live> }).sessions.get(id)!;
      return { chat, live, guard: specs[0]!.toolGuard! };
    }

    /** Wire the services a guard is gated on, the way `index.ts` would. */
    function provide(services: Record<string, unknown>) {
      Object.assign(broker as unknown as Record<string, unknown>, services);
    }

    function notices(): string[] {
      const seen: string[] = [];
      bus.subscribe((e) => {
        if (e.type === "notice") seen.push(e.text);
      });
      return seen;
    }

    /** A `review` project the chat is sitting on the trunk of. */
    function onTrunk(live: Live) {
      live.workflow = resolveWorkflow({ workflow: { profile: "review" } });
      live.trunk = "main";
      live.branch = "main";
      live.inWorktree = false;
    }

    /** Answer the exemption card the broker raises, the way the human would. */
    async function grant(chatId: string, lifetime: "once" | "session") {
      const reqP = new Promise<string>((resolve) => {
        const off = bus.subscribe((e: WsServerEvent) => {
          if (e.type === "permission-request" && e.request.chatId === chatId) {
            off();
            resolve(e.request.id);
          }
        });
      });
      const verdictP = broker.requestExemption(chatId, {
        scope: "push-to-trunk",
        command: "git push origin main",
        reason: "create_pr is down",
      });
      const reqId = await reqP;
      const answer = EXEMPTION_ANSWERS[lifetime]!;
      broker.answerQuestion(reqId, { answers: [{ questionIndex: 0, optionId: answer, answer }] });
      return verdictP;
    }

    it("honours an exemption granted MID-CHAT — and spends a one-shot exactly once", async () => {
      // The headline bug: the harness guard never read `session.exemptions`,
      // so the human approved the card and the agent stayed stuck.
      const { chat, live, guard } = await started();
      onTrunk(live);
      const push = { command: "git push origin main" };

      expect(await guard("Bash", push, {})).toMatch(/request_exemption/);
      expect(await grant(chat.id, "once")).toMatchObject({ granted: true });

      expect(await guard("Bash", push, {})).toBeNull();
      expect(broker.listExemptions(chat.id)).toEqual([]);
      expect(await guard("Bash", push, {})).toMatch(/workflow profile/);
    });

    it("never spends a grant on a call another guard refused", async () => {
      // As parallel Claude hooks, the background-shell guard could refuse a
      // call while the workflow guard burned the one-shot on it anyway.
      const { chat, live, guard } = await started();
      provide({ terminals: {} });
      onTrunk(live);
      expect(await grant(chat.id, "once")).toMatchObject({ granted: true });

      expect(
        await guard("Bash", { command: "git push origin main", run_in_background: true }, {}),
      ).toMatch(/run_in_background/);
      expect(broker.listExemptions(chat.id)).toHaveLength(1);
    });

    it("reads the branch from the call's cwd, and falls back to the session's without one", async () => {
      const { live, guard } = await started();
      onTrunk(live);
      // goose reports no cwd: the chat's own branch (`main`) stands.
      expect(await guard("Bash", { command: "git commit -m x" }, {})).toMatch(/workflow profile/);
      // A cwd outside any repo is no evidence either way — same fallback.
      expect(await guard("Bash", { command: "git commit -m x" }, { cwd: dir })).toMatch(
        /workflow profile/,
      );
    });

    it("refuses a background shell, where there is a tracked terminal to send it to", async () => {
      const { guard } = await started();
      const bg = { command: "npm run dev", run_in_background: true };
      expect(await guard("Bash", bg, {})).toBeNull();
      provide({ terminals: {} });
      expect(await guard("Bash", bg, {})).toMatch(/mcp__dispatch-workspace__terminal/);
    });

    it("refuses a shell-cut worktree, including through Dispatch's own terminal tool", async () => {
      const { guard } = await started();
      provide({ worktrees: {} });
      const cut = { command: "git worktree add -b feat/x ../wt/x" };
      expect(await guard("Bash", cut, {})).toMatch(/mcp__dispatch-workspace__worktree/);
      expect(await guard("mcp__dispatch-workspace__terminal", cut, {})).toMatch(/worktree/);
      expect(await guard("Bash", { command: "git worktree list" }, {})).toBeNull();
    });

    it("refuses `gh issue create` where the watcher would take it, and only there", async () => {
      let watching = true;
      // Provided after the start: these stubs answer only what the guard asks,
      // and session setup asks the real services a good deal more.
      const { guard } = await started();
      provide({
        issues: { sourceFor: async () => ({ source: { repo: "Acme/API" } }) },
        projectConfig: { getConfig: () => ({ issues: { enabled: watching } }) },
      });
      expect(await guard("Bash", { command: 'gh issue create -t "x"' }, {})).toMatch(/issue_create/);
      expect(await guard("Bash", { command: 'gh issue create -R upstream/lib -t "x"' }, {})).toBeNull();
      watching = false;
      expect(await guard("Bash", { command: 'gh issue create -t "x"' }, {})).toBeNull();
    });

    it("holds a subagent to the worktree it started in, and lets the main loop roam", async () => {
      const base = await mkdtemp(join(tmpdir(), "cm-harness-wt-"));
      const home = join(base, "home");
      const other = join(base, "other");
      for (const wt of [home, other]) {
        await mkdir(wt, { recursive: true });
        await writeFile(join(wt, ".git"), `gitdir: ${join(base, ".bare", "worktrees", "x")}`);
      }
      try {
        const { guard } = await started();
        const sub = { parentToolUseId: "task-1", agentId: "child-thread" };
        expect(
          await guard("Edit", { file_path: join(home, "a.ts") }, { ...sub, cwd: home }),
        ).toBeNull();
        const refusal = await guard("Edit", { file_path: join(other, "b.ts") }, { ...sub, cwd: other });
        expect(refusal).toContain(home);
        expect(refusal).toContain(other);
        // The main loop moving between worktrees is its job.
        expect(await guard("Edit", { file_path: join(other, "c.ts") }, { cwd: other })).toBeNull();
        // No cwd from the runtime: not tracked, rather than tracked wrongly.
        expect(await guard("Edit", { file_path: join(other, "d.ts") }, { ...sub })).toBeNull();
      } finally {
        await removeTemp(base);
      }
    });

    it("leaves refusal notices to the adapter's guard-blocked, but still publishes warnings", async () => {
      // The adapter turns every refusal into a persisted "Blocked: …" row; a
      // guard-specific notice as well would show the human each one twice.
      const { live, guard } = await started();
      provide({ terminals: {} });
      const seen = notices();
      await guard("Bash", { command: "npm run dev", run_in_background: true }, {});
      expect(seen).toEqual([]);

      live.workflow = resolveWorkflow({ workflow: { profile: "review", guard: "warn" } });
      live.trunk = "main";
      live.branch = "main";
      expect(await guard("Bash", { command: "git push origin main" }, {})).toBeNull();
      expect(seen.some((t) => t.startsWith("Workflow warning:"))).toBe(true);
    });

    it("answers a self-gated tool's permission prompt itself — one card, not two", async () => {
      const { chat } = await started();
      const cards: string[] = [];
      bus.subscribe((e) => {
        if (e.type === "permission-request") cards.push(e.request.toolName);
      });
      session.emit({
        type: "permission-request",
        requestId: "perm-1",
        toolName: "mcp__dispatch-confirm__ask_user",
        input: { questions: [] },
      });
      await waitUntil(() => session.resolutions.length > 0);
      expect(session.resolutions).toEqual([["perm-1", { decision: "allow" }]]);
      expect(cards).toEqual([]);
      expect(broker.getSession(chat.id)?.status).not.toBe("awaiting-input");
    });
  });

  describe("switching login accounts", () => {
    async function withAccounts() {
      await store.saveSettings({
        theme: "dark",
        subscriptions: [
          { id: "codex1", name: "Codex one", provider: "codex" },
          { id: "codex2", name: "Codex two", provider: "codex", configDir: join(dir, "codex2") },
          { id: "claude2", name: "Claude two", provider: "claude", configDir: join(dir, "claude2") },
        ],
      });
    }

    async function pinned(subscriptionId: string | undefined, sessionId?: string) {
      const chat = await store.saveChat({
        id: `acct-${subscriptionId ?? "none"}`,
        projectId: "project-1",
        title: "Accounts",
        modeId: "plan",
        effort: "low",
        harness: "codex",
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(sessionId ? { sessionId } : {}),
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      return chat;
    }

    it("runs a chat under its account's config dir, and the default account with no overlay", async () => {
      await withAccounts();
      const second = await pinned("codex2");
      await broker.sendMessage(second.id, "hi");
      await broker.waitFor(second.id, "idle");
      expect(specs[0]!.account).toMatchObject({
        subscriptionId: "codex2",
        env: { CODEX_HOME: join(dir, "codex2") },
      });

      session = new FakeHarnessSession();
      const first = await pinned("codex1");
      await broker.sendMessage(first.id, "hi");
      await broker.waitFor(first.id, "idle");
      // Empty, so a default-account spawn is exactly what it was before accounts.
      expect(specs[1]!.account).toMatchObject({ subscriptionId: "codex1", env: {} });
    });

    it("keeps the native session when the provider carries it across", async () => {
      await withAccounts();
      transferResult = Promise.resolve(true);
      const chat = await pinned("codex1", "thread-1");
      await broker.setSubscription(chat.id, "codex2");

      expect(transfers[0]![0]).toBe("thread-1");
      expect(transfers[0]![2]).toMatchObject({ configDir: join(dir, "codex2") });
      const saved = await store.getChat(chat.id);
      expect(saved).toMatchObject({ subscriptionId: "codex2", sessionId: "thread-1" });
      expect(saved?.harnessHandoff).toBeUndefined();

      // And the next turn actually RESUMES it, on the new account — keeping the
      // id on the record is worthless if the session is rebuilt without it.
      await broker.sendMessage(chat.id, "continue");
      await broker.waitFor(chat.id, "idle");
      expect(specs.at(-1)).toMatchObject({
        resumeSessionId: "thread-1",
        account: { subscriptionId: "codex2" },
      });
    });

    it("falls back to a transcript handoff when it can't", async () => {
      await withAccounts();
      const chat = await pinned("codex1", "thread-1");
      await broker.setSubscription(chat.id, "codex2");

      const saved = await store.getChat(chat.id);
      // The old id is only resumable from the old account's directory.
      expect(saved?.sessionId).toBeUndefined();
      expect(saved).toMatchObject({
        subscriptionId: "codex2",
        harnessHandoff: {
          from: "codex",
          to: "codex",
          fromSubscription: "codex1",
          toSubscription: "codex2",
        },
      });
    });

    it("moves provider when the account belongs to another one", async () => {
      await withAccounts();
      const chat = await pinned("codex1", "thread-1");
      await broker.setSubscription(chat.id, "claude2");

      const saved = await store.getChat(chat.id);
      expect(saved).toMatchObject({
        harness: "claude",
        subscriptionId: "claude2",
        harnessHandoff: { from: "codex", to: "claude" },
      });
      expect(transfers).toHaveLength(0);
    });
  });

  describe("compaction", () => {
    const codexChat = (id: string, model?: string) =>
      store.saveChat({
        id,
        projectId: "project-1",
        title: "Codex",
        modeId: "plan",
        effort: "low",
        harness: "codex",
        ...(model ? { model } : {}),
        worktrees: [],
        prs: [],
        createdAt: 1,
      });

    it("hands an explicit focus to the adapter and records it in the notice", async () => {
      const chat = await codexChat("compact-focus");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      await broker.compact(chat.id, "  the PR\n number ");
      // Trimmed, but the line break survives: the adapter decides what needs
      // to be one line. The notice row, which is one line, flattens it.
      expect(session.compactions).toEqual(["the PR\n number"]);
      const notice = (await store.readMessages(chat.id)).find((r) => r.kind === "notice");
      expect(notice?.text).toBe("Compacting context — keep: the PR number");
    });

    it("falls back to the app-wide standing focus when none is given", async () => {
      await store.saveSettings({
        ...(await store.getSettings()),
        autoCompact: { enabled: true, instructions: "decisions made so far" },
      });
      const chat = await codexChat("compact-default");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      await broker.compact(chat.id);
      expect(session.compactions).toEqual(["decisions made so far"]);
    });

    it("pins a per-model threshold on the Codex thread and matches it across an id suffix", async () => {
      await store.saveSettings({
        ...(await store.getSettings()),
        harness: { defaultHarness: "claude", defaults: {}, contextLimits: { perChatTokens: 180_000 } },
        autoCompact: { enabled: true, perModel: { "gpt-test[1m]": 90_000 } },
      });
      const chat = await codexChat("compact-per-model", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      // The per-model row wins over the global per-chat limit.
      expect(specs[0]!.contextTokenLimit).toBe(90_000);
    });

    it("leaves the threshold at the model's max when no row is set, keeping the global limit", async () => {
      await store.saveSettings({
        ...(await store.getSettings()),
        harness: { defaultHarness: "claude", defaults: {}, contextLimits: { perChatTokens: 180_000 } },
        autoCompact: { enabled: true, perModel: { "some-other-model": 90_000 } },
      });
      const chat = await codexChat("compact-unset", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      expect(specs[0]!.contextTokenLimit).toBe(180_000);
    });

    it("compacts at turn end once the context passes the model's threshold, with the standing focus", async () => {
      await store.saveSettings({
        ...(await store.getSettings()),
        autoCompact: {
          enabled: true,
          perModel: { "gpt-test": 40 },
          instructions: "keep the plan",
        },
      });
      const chat = await codexChat("compact-threshold", "gpt-test");
      broker.create(chat);
      // The fake reports 42 context tokens on every turn — past a threshold of 40.
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      expect(session.compactions).toEqual(["keep the plan"]);
    });

    it("does not re-compact when the compaction's own turn leaves the reading unchanged", async () => {
      await store.saveSettings({
        ...(await store.getSettings()),
        autoCompact: { enabled: true, perModel: { "gpt-test": 40 } },
      });
      session.compactEndsTurn = true;
      const chat = await codexChat("compact-noop", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await waitUntil(async () =>
        (await store.readMessages(chat.id)).filter((r) => r.kind === "result").length >= 2,
      );
      // Give a looping broker room to fire again before asserting it didn't.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(session.compactions).toHaveLength(1);
    });

    it("does not compact at turn end while under the threshold", async () => {
      await store.saveSettings({
        ...(await store.getSettings()),
        autoCompact: { enabled: true, perModel: { "gpt-test": 1_000 } },
      });
      const chat = await codexChat("compact-under", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      expect(session.compactions).toEqual([]);
    });

    async function thresholds(perModel: Record<string, number>) {
      await store.saveSettings({
        ...(await store.getSettings()),
        autoCompact: { enabled: true, perModel },
      });
    }

    it("resumes the thread with the new limit when a model switch moves it", async () => {
      // Neither shipped runtime can move the limit live, so before this the old
      // model's threshold kept firing after a switch.
      await thresholds({ "gpt-test": 400, "gpt-other": 600 });
      const chat = await codexChat("limit-switch", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      expect(specs[0]!.contextTokenLimit).toBe(400);

      await broker.setModel(chat.id, "gpt-other");
      session = new FakeHarnessSession();
      await broker.sendMessage(chat.id, "again");
      await waitUntil(() => specs.length === 2);
      expect(specs[1]).toMatchObject({ contextTokenLimit: 600, resumeSessionId: "codex-thread-1" });
    });

    it("hands a moved limit to an adapter that can take it live, without a respawn", async () => {
      await thresholds({ "gpt-test": 400 });
      const applied: (number | undefined)[] = [];
      (session as HarnessSession).setContextTokenLimit = async (limit) => {
        applied.push(limit);
      };
      const chat = await codexChat("limit-live", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");

      await thresholds({ "gpt-test": 500 });
      await broker.sendMessage(chat.id, "again");
      await waitUntil(async () =>
        (await store.readMessages(chat.id)).filter((r) => r.kind === "result").length === 2,
      );
      expect(applied).toEqual([500]);
      expect(specs).toHaveLength(1);
    });

    it("only moves the meter for a runtime that never reads the limit", async () => {
      // goose: nothing native to re-arm, and a restart can cost it its session
      // (it resumes only where the agent advertises `loadSession`). The
      // turn-end check reads Settings live, so the new limit already applies.
      (caps as { nativeContextLimit?: boolean }).nativeContextLimit = false;
      await thresholds({ "gpt-test": 400 });
      const published: (number | undefined)[] = [];
      bus.on("chat-context", (e) => published.push(e.contextWindow));
      const chat = await codexChat("limit-goose", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");

      await thresholds({ "gpt-test": 500 });
      await broker.sendMessage(chat.id, "again");
      await waitUntil(async () =>
        (await store.readMessages(chat.id)).filter((r) => r.kind === "result").length === 2,
      );
      expect(specs).toHaveLength(1);
      const result = (await store.readMessages(chat.id)).findLast((r) => r.kind === "result");
      expect(result).toMatchObject({ contextWindow: 500 });
    });

    it("keeps the thread when nothing moved the limit", async () => {
      await thresholds({ "gpt-test": 400 });
      const chat = await codexChat("limit-same", "gpt-test");
      broker.create(chat);
      for (const text of ["one", "two"]) {
        await broker.sendMessage(chat.id, text);
        await broker.waitFor(chat.id, "idle");
      }
      expect(specs).toHaveLength(1);
    });

    it("divides the meter by the limit, not the window the runtime reports", async () => {
      await thresholds({ "gpt-test": 400 });
      const published: (number | undefined)[] = [];
      bus.on("chat-context", (e) => published.push(e.contextWindow));
      const chat = await codexChat("limit-meter", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      // The fake reports a 1,000-token window.
      expect(published.at(-1)).toBe(400);
      const result = (await store.readMessages(chat.id)).findLast((r) => r.kind === "result");
      expect(result).toMatchObject({ contextWindow: 400 });
      // The spec still carries the real window — goose sizes its context from it.
      expect(specs[0]!.contextWindow).not.toBe(400);
    });

    it("fills a compaction's before-size from the last reading when the runtime gives none", async () => {
      const chat = await codexChat("compact-row", "gpt-test");
      broker.create(chat);
      await broker.sendMessage(chat.id, "hi");
      await broker.waitFor(chat.id, "idle");
      session.emit({ type: "compacted" });
      await waitUntil(async () =>
        (await store.readMessages(chat.id)).some((r) => r.kind === "system" && r.subtype === "compact"),
      );
      const row = (await store.readMessages(chat.id)).find(
        (r) => r.kind === "system" && r.subtype === "compact",
      );
      expect(row).toMatchObject({ text: "Context compacted at 42 tokens", data: { preTokens: 42 } });
    });
  });

  it("switches providers without reusing an incompatible native session", async () => {
    const chat = await store.saveChat({
      id: "chat-2",
      projectId: "project-1",
      title: "Switch me",
      modeId: "auto",
      effort: "medium",
      harness: "codex",
      sessionId: "codex-thread-old",
      worktrees: [],
      prs: [],
      createdAt: 1,
    });
    broker.create(chat);
    await broker.setHarness(chat.id, "claude");

    const saved = await store.getChat(chat.id);
    expect(saved).toMatchObject({
      harness: "claude",
      harnessHandoff: { from: "codex", to: "claude" },
      status: "idle",
    });
    expect(saved?.sessionId).toBeUndefined();
  });

  describe("an answer to a card whose tool call the agent already gave up on", () => {
    const REVIEW = "mcp__dispatch-confirm__request_human_review";
    const ASK = "mcp__dispatch-confirm__ask_user";
    const review = {
      title: "Jellyfish drift",
      summary: "Jellyfish tip sideways with the current.",
      screenshots: [],
      prUrl: "https://github.com/o/r/pull/1",
    };

    async function codexChat(id: string) {
      session = new FakeHarnessSession(true);
      const chat = await store.saveChat({
        id,
        projectId: "project-1",
        title: "Codex review",
        modeId: "auto",
        effort: "low",
        harness: "codex",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "build it and ask me to review");
      session.emit({ type: "init", sessionId: `thread-${id}`, model: "gpt-test" });
      // Same race as the takeover suite's liveChat (#582): don't let the
      // fire-and-forget init row outlive the test into afterEach's rm.
      await waitUntil(async () =>
        (await store.readMessages(id)).some((r) => r.kind === "system" && r.subtype === "init"),
      );
      return chat.id;
    }

    function nextCard(): Promise<string> {
      return new Promise((resolve) => {
        const off = bus.on("permission-request", (e) => {
          off();
          resolve(e.request.id);
        });
      });
    }

    async function briefs(chatId: string) {
      return (await store.readMessages(chatId)).flatMap((row) =>
        row.kind === "user" ? (row.parts ?? []).filter((p) => p.kind === "brief") : [],
      );
    }

    it("delivers the verdict as a message, and leaves the chat's other cards open", async () => {
      const chatId = await codexChat("chat-late-review");
      session.emit({ type: "tool-use", toolUseId: "review-1", name: REVIEW, input: review });
      const reviewCard = nextCard();
      const verdict = broker.requestHumanReview(chatId, review);
      const reviewId = await reviewCard;
      // An unrelated question the delivery must NOT dismiss on the human's behalf.
      const askCard = nextCard();
      void broker.askUser(chatId, [
        { header: "Other", question: "Keep the old sliders?", options: [{ label: "Yes" }, { label: "No" }] },
      ]);
      const askId = await askCard;

      // Codex drops the call at its deadline and reports the call failed. The
      // bridge hears nothing, so the card is still up.
      session.emit({
        type: "tool-result",
        toolUseId: "review-1",
        ok: false,
        content: "timed out awaiting tools/call after 300s",
      });
      await waitUntil(async () =>
        (await store.readMessages(chatId)).some((row) => row.kind === "tool_result"),
      );

      expect(
        broker.answerQuestion(reviewId, {
          answer: "Keep iterating",
          notes: "they are bundled together too tightly",
        }),
      ).toBe(true);
      await expect(verdict).resolves.toMatchObject({ status: "reviewed", verdict: "iterate" });

      await waitUntil(async () => (await briefs(chatId)).length > 0);
      const [late] = await briefs(chatId);
      expect(late).toMatchObject({ label: "Late review verdict" });
      expect(late!.text).toContain("KEEP ITERATING");
      expect(late!.text).toContain("they are bundled together too tightly");
      // …and it reached the agent, not just the transcript.
      expect(session.sent.some((input) => input.text.includes("KEEP ITERATING"))).toBe(true);
      // The other card is still answerable.
      expect(broker.answerQuestion(askId, { answer: "Yes" })).toBe(true);
    });

    it("delivers the verdict as a message when the turn ended with the call still running", async () => {
      const chatId = await codexChat("chat-orphaned-review");
      session.emit({ type: "tool-use", toolUseId: "review-3", name: REVIEW, input: review });
      const reviewCard = nextCard();
      const verdict = broker.requestHumanReview(chatId, review);
      const reviewId = await reviewCard;

      // Codex's exec cell backgrounded the call; the model gave up waiting on
      // the cell and ended its turn. The call itself is still in flight, so no
      // failed result ever arrives.
      session.emit({
        type: "turn-end",
        ok: true,
        subtype: "success",
        result: "The review card is open.",
      });
      await waitUntil(async () =>
        (await store.readMessages(chatId)).some((row) => row.kind === "result"),
      );

      expect(broker.answerQuestion(reviewId, { answer: "Approve", notes: "plain but fine" })).toBe(true);
      await expect(verdict).resolves.toMatchObject({ status: "reviewed", verdict: "approve" });
      // The bridge's answer completes Codex's item — successfully, into a dead turn.
      session.emit({ type: "tool-result", toolUseId: "review-3", ok: true, content: "approved" });

      await waitUntil(async () => (await briefs(chatId)).length > 0);
      const [late] = await briefs(chatId);
      expect(late).toMatchObject({ label: "Late review verdict" });
      expect(late!.text).toContain("APPROVED");
      expect(late!.text).toContain("plain but fine");
      expect(session.sent.some((input) => input.text.includes("APPROVED"))).toBe(true);
    });

    it("sends nothing extra when the call was still waiting for the answer", async () => {
      const chatId = await codexChat("chat-live-review");
      session.emit({ type: "tool-use", toolUseId: "review-2", name: REVIEW, input: review });
      const reviewCard = nextCard();
      const verdict = broker.requestHumanReview(chatId, review);
      broker.answerQuestion(await reviewCard, { answer: "Approve" });
      await expect(verdict).resolves.toMatchObject({ status: "reviewed", verdict: "approve" });
      session.emit({ type: "tool-result", toolUseId: "review-2", ok: true, content: "approved" });
      await waitUntil(async () =>
        (await store.readMessages(chatId)).some((row) => row.kind === "tool_result"),
      );

      expect(await briefs(chatId)).toEqual([]);
    });

    it("does not blame a live card for a call that failed without ever opening one", async () => {
      const chatId = await codexChat("chat-parallel-fail");
      // Two calls in one message: A is valid and puts its card up; B fails its
      // schema before any card exists.
      session.emit(
        { type: "tool-use", toolUseId: "ask-a", name: ASK, input: {} },
        { type: "tool-use", toolUseId: "ask-b", name: ASK, input: {} },
      );
      await waitUntil(async () =>
        (await store.readMessages(chatId)).filter((row) => row.kind === "tool_use").length === 2,
      );
      const card = nextCard();
      const answer = broker.askUser(chatId, [
        { header: "Scope", question: "Which species first?", options: [{ label: "Jellyfish" }, { label: "Skate" }] },
      ]);
      const cardId = await card;
      session.emit({ type: "tool-result", toolUseId: "ask-b", ok: false, content: "invalid arguments" });
      await waitUntil(async () =>
        (await store.readMessages(chatId)).some((row) => row.kind === "tool_result"),
      );

      broker.answerQuestion(cardId, { answer: "Skate" });
      await expect(answer).resolves.toMatchObject({ status: "answered" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      // A's live call got the answer; a second copy calling it "late" would be false.
      expect(await briefs(chatId)).toEqual([]);
    });

    it("delivers a late ask_user answer the same way", async () => {
      const chatId = await codexChat("chat-late-ask");
      session.emit({ type: "tool-use", toolUseId: "ask-1", name: ASK, input: {} });
      const card = nextCard();
      const answer = broker.askUser(chatId, [
        { header: "Scope", question: "Which species first?", options: [{ label: "Jellyfish" }, { label: "Skate" }] },
      ]);
      const cardId = await card;
      session.emit({ type: "tool-result", toolUseId: "ask-1", ok: false, content: "timed out" });
      await waitUntil(async () =>
        (await store.readMessages(chatId)).some((row) => row.kind === "tool_result"),
      );

      broker.answerQuestion(cardId, { answer: "Skate" });
      await expect(answer).resolves.toEqual({
        status: "answered",
        answers: { "Which species first?": "Skate" },
      });
      await waitUntil(async () => (await briefs(chatId)).length > 0);
      const [late] = await briefs(chatId);
      expect(late).toMatchObject({ label: "Late answer" });
      expect(late!.text).toContain("Which species first?");
      expect(late!.text).toContain("Skate");
    });
  });

  /**
   * `request_browser_takeover`'s card. The client's "the agent is asking you"
   * prominence lives exactly as long as the card is pending — raised by
   * `permission-request`, dropped by `permission-resolved` — so every way a
   * card can end has to publish `permission-resolved` AND release the call.
   * #579's review found the opposite on a stopped turn: viewers left paused
   * because the call they were waiting on never returned.
   */
  describe("a browser takeover card", () => {
    const takeover = { reason: "Log in to staging, then hand back.", server: "playwright" as const };

    async function liveChat(id: string) {
      session = new FakeHarnessSession(true);
      const chat = await store.saveChat({
        id,
        projectId: "project-1",
        title: "Takeover",
        modeId: "auto",
        effort: "low",
        harness: "codex",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "log in and check the dashboard");
      session.emit({ type: "init", sessionId: `thread-${id}`, model: "gpt-test" });
      // The init row carries the whole sent context and is appended
      // fire-and-forget. A test that settles its card quickly ended with it
      // still in flight, and afterEach's rm lost the race (ENOTEMPTY, #582).
      await waitUntil(async () =>
        (await store.readMessages(id)).some((r) => r.kind === "system" && r.subtype === "init"),
      );
      return chat.id;
    }

    /** The card's request id once it is up, plus every resolution published for it. */
    function watchCard() {
      const resolved: Extract<WsServerEvent, { type: "permission-resolved" }>[] = [];
      bus.on("permission-resolved", (e) => void resolved.push(e));
      const raised = new Promise<Extract<WsServerEvent, { type: "permission-request" }>>((resolve) => {
        const off = bus.on("permission-request", (e) => {
          off();
          resolve(e);
        });
      });
      return { raised, resolved };
    }

    it("puts the payload on a question card the attention queue can name", async () => {
      const chatId = await liveChat("chat-takeover-card");
      const { raised } = watchCard();
      void broker.requestBrowserTakeover(chatId, takeover);
      const evt = await raised;
      expect(evt.request.toolName).toBe("AskUserQuestion");
      expect(evt.request.input).toMatchObject({ takeover });
      expect(broker.pendingPermissionSnapshot().some((r) => r.id === evt.request.id)).toBe(true);
    });

    it("resolves done with the human's note", async () => {
      const chatId = await liveChat("chat-takeover-done");
      const { raised, resolved } = watchCard();
      const result = broker.requestBrowserTakeover(chatId, takeover);
      const { request } = await raised;
      expect(broker.answerQuestion(request.id, { answer: "Done — hand back", notes: "used the test account" })).toBe(true);
      await expect(result).resolves.toEqual({ status: "resolved", outcome: "done", note: "used the test account" });
      expect(resolved.map((e) => e.requestId)).toEqual([request.id]);
    });

    it("resolves can't, and the persisted row reads that way after a reload", async () => {
      const chatId = await liveChat("chat-takeover-cant");
      const { raised } = watchCard();
      const result = broker.requestBrowserTakeover(chatId, takeover);
      const { request } = await raised;
      broker.answerQuestion(request.id, { answer: "I can't do this", notes: "no 2FA device" });
      await expect(result).resolves.toEqual({ status: "resolved", outcome: "cant", note: "no 2FA device" });
      await waitUntil(async () =>
        (await store.readMessages(chatId)).some((r) => r.kind === "permission" && r.requestId === request.id),
      );
      const row = (await store.readMessages(chatId)).find(
        (r) => r.kind === "permission" && r.requestId === request.id,
      );
      expect(row).toMatchObject({ decision: "allow", input: { takeover } });
      expect(row && "message" in row ? row.message : "").toContain("I can't do this");
    });

    it("a stopped turn withdraws the card, releases the call and clears the prompt", async () => {
      const chatId = await liveChat("chat-takeover-stop");
      const { raised, resolved } = watchCard();
      const result = broker.requestBrowserTakeover(chatId, takeover);
      const { request } = await raised;
      // A turn is open (the agent is blocked inside it), so Stop interrupts it.
      await waitUntil(() => session.sent.length === 1);
      expect(await broker.interrupt(chatId)).toBe(true);
      await expect(result).resolves.toEqual({ status: "dismissed", message: "Interrupted." });
      expect(resolved).toEqual([
        expect.objectContaining({ type: "permission-resolved", chatId, requestId: request.id, decision: "deny" }),
      ]);
      expect(broker.pendingPermissionSnapshot()).toEqual([]);
    });

    it("an ended session withdraws it the same way", async () => {
      const chatId = await liveChat("chat-takeover-end");
      const { raised, resolved } = watchCard();
      const result = broker.requestBrowserTakeover(chatId, takeover);
      const { request } = await raised;
      await broker.stop(chatId);
      await expect(result).resolves.toMatchObject({ status: "dismissed" });
      expect(resolved.map((e) => e.requestId)).toEqual([request.id]);
    });

    it("deleting the chat withdraws it before the chat-deleted broadcast", async () => {
      const chatId = await liveChat("chat-takeover-delete");
      const { raised } = watchCard();
      const order: string[] = [];
      bus.subscribe((e) => {
        if (e.type === "permission-resolved" || e.type === "chat-deleted") order.push(e.type);
      });
      const result = broker.requestBrowserTakeover(chatId, takeover);
      await raised;
      const { deleteChat } = await import("./chat-deletion.js");
      await deleteChat(
        {
          store,
          bus,
          broker,
          attention: { clearChat: () => [] },
          chatProcesses: { release: async (ids: string[], stop: (id: string) => Promise<void>) => {
            for (const id of ids) await stop(id);
            return { freed: [], orphans: [] };
          } },
          checkpoints: { forget: async () => {} },
          terminals: {},
        } as unknown as Parameters<typeof deleteChat>[0],
        chatId,
      );
      await expect(result).resolves.toMatchObject({ status: "dismissed" });
      expect(order).toEqual(["permission-resolved", "chat-deleted"]);
    });
  });

  describe("model switch on a provider that cannot do it live", () => {
    /** goose-shaped: everything works except changing the model in place. */
    function noLiveSwitchHarness(): Harness {
      return {
        kind: "goose",
        capabilities: {
          toolPermissions: true,
          questions: false,
          subagents: false,
          skills: true,
          compaction: false,
          fork: false,
          usageLimits: false,
          liveModelSwitch: false,
          livePermissionSwitch: true,
          efforts: [],
          preToolGuard: true,
          guardsMcpToolNames: true,
          managerTransport: "http",
        },
        runtime: () => ({ kind: "goose", source: "installed", available: true }),
        listModels: async () => [],
        readLimits: async () => null,
        generateText: async () => "title",
        createSession: (spec: HarnessSessionSpec) => {
          specs.push(spec);
          return session;
        },
      };
    }

    it("restarts the agent, so the next turn runs on the model that was picked", async () => {
      // The bug, measured on the wire: goose reads GOOSE_MODEL when the process
      // spawns and cannot change it afterwards, so `setModel` only recorded the
      // choice — while `chat.model` was persisted and the picker showed the new
      // name. Every request after the switch still went out as the OLD model.
      broker = new SessionBroker({
        store,
        bus: (bus = new EventBus()),
        harnesses: new HarnessRegistry({ providers: [{ harness: noLiveSwitchHarness(), descriptor: GOOSE_PROVIDER }] }),
        authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
        deps: { stopTimeoutMs: 5 },
      });
      const chat = await store.saveChat({
        id: "chat-model-switch",
        projectId: "project-1",
        title: "Switch",
        modeId: "plan",
        effort: "low",
        harness: "goose",
        model: "qwen3-coder:30b",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "one");
      await broker.waitFor(chat.id, "idle");
      expect(specs).toHaveLength(1);
      expect(specs[0]!.model).toBe("qwen3-coder:30b");

      await broker.setModel(chat.id, "llama3.1:8b");
      await broker.sendMessage(chat.id, "two");
      await broker.waitFor(chat.id, "idle");

      // A SECOND spawn, carrying the new model — not a reused process still
      // holding the old GOOSE_MODEL.
      expect(specs).toHaveLength(2);
      expect(specs[1]!.model).toBe("llama3.1:8b");
    });

    it("leaves the NEXT genuine session-end still able to announce itself", async () => {
      // `switching` is consumed only by `onDone`, and that is what makes a stop
      // settle quietly — no `done` attention item, no push. Retiring a session
      // never reaches `onDone` (the stream loop calls it only while
      // `harnessSession === live`, and retiring clears that first), so setting
      // the flag here would leave it `true` on a session that outlives the
      // turn and silently swallow the next real session-end notification.
      broker = new SessionBroker({
        store,
        bus: (bus = new EventBus()),
        harnesses: new HarnessRegistry({ providers: [{ harness: noLiveSwitchHarness(), descriptor: GOOSE_PROVIDER }] }),
        authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
        deps: { stopTimeoutMs: 5 },
      });
      const chat = await store.saveChat({
        id: "chat-switch-then-stop",
        projectId: "project-1",
        title: "Switch then stop",
        modeId: "plan",
        effort: "low",
        harness: "goose",
        model: "qwen3-coder:30b",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "one");
      await broker.waitFor(chat.id, "idle");
      await broker.setModel(chat.id, "llama3.1:8b");

      await broker.sendMessage(chat.id, "two");
      await broker.waitFor(chat.id, "idle");

      // Watch ONLY for the "Session ended" item the quiet branch skips.
      const ended: string[] = [];
      bus.subscribe((e) => {
        if (e.type === "attention-add" && e.item.kind === "done") ended.push(e.item.chatId);
      });
      await broker.stop(chat.id);

      // With the flag leaked, `onDone` takes the quiet branch and this is empty.
      expect(ended).toEqual([chat.id]);
    });

    it("does not restart a provider that CAN switch in place", async () => {
      // Codex advertises liveModelSwitch, so tearing its thread down would
      // throw away context for no reason.
      const chat = await store.saveChat({
        id: "chat-live-switch",
        projectId: "project-1",
        title: "Live",
        modeId: "plan",
        effort: "low",
        harness: "codex",
        model: "gpt-test",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      await broker.sendMessage(chat.id, "one");
      await broker.waitFor(chat.id, "idle");
      await broker.setModel(chat.id, "gpt-other");
      await broker.sendMessage(chat.id, "two");
      await broker.waitFor(chat.id, "idle");
      expect(specs).toHaveLength(1);
    });
  });

  describe("a registered provider whose CLI is missing", () => {
    /** A harness that answers `contextWindow` but whose runtime is missing. */
    function unavailableLocalHarness(probed: () => void): Harness {
      return {
        kind: "goose",
        capabilities: {
          toolPermissions: true,
          questions: false,
          subagents: false,
          skills: true,
          compaction: false,
          fork: false,
          usageLimits: false,
          liveModelSwitch: false,
          livePermissionSwitch: true,
          efforts: [],
          preToolGuard: true,
          guardsMcpToolNames: true,
          managerTransport: "http",
        },
        // The CLI is NOT installed.
        runtime: () => ({ kind: "goose", source: "missing", available: false }),
        listModels: async () => [],
        readLimits: async () => null,
        generateText: async () => "title",
        // Ollama does not care that the goose CLI is absent, so this would
        // happily answer for a session that can never start.
        contextWindow: async () => {
          probed();
          return 32_768;
        },
        createSession: (spec: HarnessSessionSpec) => {
          specs.push(spec);
          return session;
        },
      };
    }

    it("refuses the turn — never runs it on Claude, and never probes the absent runtime (#426)", async () => {
      // This chat used to run on Claude. Before that, the goose probe was asked
      // for a context window for the Claude session it fell back to.
      let probes = 0;
      const claude: Harness = {
        kind: "claude",
        capabilities: {
          toolPermissions: true,
          questions: true,
          subagents: true,
          skills: true,
          compaction: true,
          fork: true,
          usageLimits: true,
          liveModelSwitch: true,
          livePermissionSwitch: true,
          efforts: ["low", "medium", "high"],
          preToolGuard: true,
          guardsMcpToolNames: true,
          managerTransport: "in-process",
        },
        runtime: () => ({ kind: "claude", source: "installed", available: true }),
        listModels: async () => [],
        readLimits: async () => null,
        generateText: async () => "title",
        createSession: (spec: HarnessSessionSpec) => {
          specs.push(spec);
          return session;
        },
      };
      broker = new SessionBroker({
        store,
        bus: (bus = new EventBus()),
        harnesses: new HarnessRegistry({
          providers: [
            { harness: claude, descriptor: CLAUDE_PROVIDER },
            { harness: unavailableLocalHarness(() => (probes += 1)), descriptor: GOOSE_PROVIDER },
          ],
        }),
        authored: new AuthoredConfigService({ globalRoot: join(dir, "global") }),
        deps: { stopTimeoutMs: 5 },
      });

      const chat = await store.saveChat({
        id: "fellback",
        projectId: "p1",
        title: "t",
        modeId: "plan",
        effort: "low",
        harness: "goose",
        worktrees: [],
        prs: [],
        createdAt: 1,
      });
      broker.create(chat);
      await expect(broker.sendMessage(chat.id, "go")).rejects.toMatchObject({
        code: "provider-unavailable",
        unavailable: { provider: "goose", reason: "not-installed" },
      });

      expect(specs).toHaveLength(0);
      expect((await store.getChat(chat.id))!.harness).toBe("goose");
      expect(probes).toBe(0);
    });
  });
});
