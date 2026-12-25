/**
 * A `SessionBroker` over a real store and a runtime the TEST scripts, one
 * neutral event at a time. For pinning what the broker does with an event from
 * the outside (rows, bus events, the chat record), so a test keeps meaning the
 * same thing when the code behind it moves to another module.
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chat, ChatMessage, PermissionRequest, Project, WsServerEvent } from "@dispatch/shared";
import { CODEX_PROVIDER } from "@dispatch/plugin-codex/descriptor";
import { EventBus } from "../../bus.js";
import { HarnessRegistry } from "../../harness/index.js";
import type { Harness, HarnessEvent, HarnessInput, HarnessSession, HarnessSessionSpec } from "../../harness/types.js";
import { Store } from "../../store/index.js";
import { SessionBroker } from "../session-broker.js";
import type { SessionBrokerOptions } from "./options.js";
import { removeTemp } from "../../temp.testkit.js";

/** A runtime that says only what `emit` tells it to. */
export class ScriptedSession implements HarnessSession {
  private queue: HarnessEvent[] = [];
  private wake?: () => void;
  private ended = false;
  private death?: Error;
  readonly sent: HarnessInput[] = [];
  contextUsage?: HarnessSession["contextUsage"];
  updateMcpServers?: HarnessSession["updateMcpServers"];

  get events(): AsyncIterable<HarnessEvent> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<HarnessEvent>> => {
          while (!this.queue.length && !this.ended) {
            await new Promise<void>((resolve) => (this.wake = resolve));
          }
          const value = this.queue.shift();
          if (!value && this.death) throw this.death;
          return value ? { value, done: false } : { value: undefined as never, done: true };
        },
      }),
    };
  }
  emit(...events: HarnessEvent[]): void {
    this.queue.push(...events);
    this.wake?.();
    this.wake = undefined;
  }
  /** The runtime dies: with an error once everything emitted has been read, or without a word. */
  die(err?: Error): void {
    this.death = err;
    void this.dispose();
  }
  send(input: HarnessInput): void {
    this.sent.push(input);
  }
  pending(): number {
    return 0;
  }
  async interrupt(): Promise<void> {}
  async setPermissionMode(): Promise<void> {}
  async setModel(): Promise<void> {}
  async setEffort(): Promise<void> {}
  async compact(): Promise<void> {}
  resolvePermission(): void {}
  resolveQuestion(): void {}
  async contextWindow(): Promise<number | undefined> {
    return undefined;
  }
  async dispose(): Promise<void> {
    this.ended = true;
    this.wake?.();
  }
}

export interface ScriptedBroker {
  broker: SessionBroker;
  store: Store;
  bus: EventBus;
  events: WsServerEvent[];
  /** The project checkout, and a second directory a chat can use as its worktree. */
  repo: string;
  worktree: string;
  /** The runtime of the newest session. */
  runtime(): ScriptedSession;
  specs: HarnessSessionSpec[];
  /** Save a chat, register it and send a first message, so its runtime is live and mid-turn. */
  start(chat?: Partial<Chat>, worktreeCwd?: string): Promise<Chat>;
  /** Emit events, then end the turn, and wait for the chat to settle. */
  finish(chatId: string, ...events: HarnessEvent[]): Promise<void>;
  rows(chatId: string): Promise<ChatMessage[]>;
  /** The oldest card waiting on a human, once there is one. */
  card(): Promise<PermissionRequest>;
  dispose(): Promise<void>;
}

export async function scriptedBroker(
  over: Partial<SessionBrokerOptions> & { capabilities?: Partial<Harness["capabilities"]> } = {},
): Promise<ScriptedBroker> {
  const { capabilities, ...options } = over;
  const dir = await mkdtemp(join(tmpdir(), "cm-scripted-"));
  const repo = join(dir, "repo");
  const worktree = join(dir, "wt");
  await mkdir(repo);
  await mkdir(worktree);
  const store = new Store(join(dir, "data"));
  await store.init();
  await store.saveProject({
    id: "p1", name: "P", repoPath: repo, worktreeRoot: join(dir, "wts"), defaultBranch: "main", subApps: [], createdAt: 1,
  } as Project);
  const bus = new EventBus();
  const events: WsServerEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const sessions: ScriptedSession[] = [];
  const specs: HarnessSessionSpec[] = [];
  const harness: Harness = {
    kind: "codex",
    capabilities: {
      toolPermissions: false, questions: true, subagents: false, skills: true, compaction: true, fork: true,
      usageLimits: true, liveModelSwitch: true, nativeContextLimit: true, livePermissionSwitch: true,
      efforts: ["low", "medium", "high"], preToolGuard: true, guardsMcpToolNames: true, managerTransport: "http",
      ...capabilities,
    } as Harness["capabilities"],
    runtime: () => ({ kind: "codex", source: "installed", available: true }),
    listModels: async () => [],
    readLimits: async () => null,
    generateText: async () => "title",
    createSession: (spec: HarnessSessionSpec) => {
      specs.push(spec);
      const session = new ScriptedSession();
      sessions.push(session);
      return session;
    },
  };
  let ids = 0;
  let clock = 1000;
  const broker = new SessionBroker({
    store,
    bus,
    harnesses: new HarnessRegistry({ providers: [{ harness, descriptor: CODEX_PROVIDER }] }),
    idleSweepMs: 0,
    deps: { stopTimeoutMs: 5, genId: () => `id-${++ids}`, now: () => ++clock },
    ...options,
  });
  const runtime = (): ScriptedSession => {
    const live = sessions.at(-1);
    if (!live) throw new Error("no session has been started");
    return live;
  };
  return {
    broker, store, bus, events, repo, worktree, runtime, specs,
    async start(chat = {}, worktreeCwd) {
      const saved = await store.saveChat({
        id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", harness: "codex",
        worktrees: [], prs: [], createdAt: 1, ...chat,
      } as Chat);
      broker.create(saved, undefined, worktreeCwd);
      const before = sessions.length;
      await broker.sendMessage(saved.id, "go");
      for (let i = 0; i < 400 && (sessions.length === before || !runtime().sent.length); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      runtime();
      return saved;
    },
    async finish(chatId, ...more) {
      const idle = broker.waitFor(chatId, "idle", 10_000);
      runtime().emit(...more, ...(more.some((e) => e.type === "turn-end") ? [] : [{ type: "turn-end", ok: true, subtype: "success" } as const]));
      await idle;
    },
    rows: (chatId) => store.readMessages(chatId),
    async card() {
      for (let i = 0; i < 400; i++) {
        const [request] = broker.pendingPermissionSnapshot();
        if (request) return request;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("no card was raised");
    },
    async dispose() {
      await broker.dispose().catch(() => undefined);
      store.close();
      await removeTemp(dir);
    },
  };
}
