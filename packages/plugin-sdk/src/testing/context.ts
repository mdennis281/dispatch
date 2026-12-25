/**
 * What {@link createTestContext} hands back: the fake `ctx`, and everything the
 * plugin did to it.
 */
import type {
  AttentionItem,
  Harness,
  PluginApprovalRequest,
  PluginApprovalResult,
  PluginReservedPort,
  PluginRunnerProcess,
  PluginCapability,
  PluginLiveChat,
  PluginModule,
  PluginShutdownReason,
  PluginSshKey,
  PluginMemoryInput,
  ProviderDescriptor,
  TerminalAfterRunInfo,
  TerminalBackend,
  TerminalBackendHandle,
  TerminalPortForward,
  TerminalBackendStatusInput,
  TerminalBackendUpdate,
  TerminalProcessSpawnInfo,
  TerminalRunInFlight,
  TerminalRunInfo,
  TerminalSpawnInfo,
  WsServerEvent,
  PluginToolCall,
  PluginToolCallResult,
  PluginToolInputSchema,
  PluginExportFactory,
} from "@dispatch/shared";
import type { PluginContext } from "../index.js";
import type { TestMcpProcess } from "./terminals.js";

export interface TestRouteCall {
  params?: Record<string, string>;
  query?: Record<string, string | string[]>;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface TestRouteResult {
  status: number;
  headers: Record<string, string>;
  /** What the handler returned or `reply.send`-ed. */
  body: unknown;
}

export interface TestLogLine {
  level: "info" | "warn" | "error";
  message: string;
  err?: unknown;
}

export interface TestContext {
  /** Hand this to `activate`. */
  ctx: PluginContext;
  /** Fire a wire event into every `ctx.bus.on` / `subscribe` listener. */
  publish(evt: WsServerEvent): void;
  /** Everything the plugin `ctx.emit`-ed, in order. */
  emitted: Array<{ payload: unknown; chatId?: string }>;
  /** The kv table. Mutate it to simulate state from an earlier run. */
  kv: Map<string, unknown>;
  /** The global secret store as the plugin sees it — what `ctx.secrets.set/delete` wrote. Mutate it to simulate the owner saving one. */
  secrets: Map<string, string>;
  settings: {
    /**
     * Replace the settings and fire every `onChange` listener — the owner
     * saving from the Settings pane (or the other instance writing). Not
     * schema-checked: it simulates what is stored, not a write the plugin made.
     */
    set(next: Record<string, unknown>): void;
    get(): Record<string, unknown>;
  };
  routes: {
    /** Invoke a registered handler as the host's wildcard would. Throws when nothing matches. */
    call(method: string, path: string, init?: TestRouteCall): Promise<TestRouteResult>;
    /** `"GET /hello"`-style list of what was registered. */
    list(): string[];
  };
  log: TestLogLine[];
  /** `chats.send` calls, in order. */
  sent: Array<{ chatId: string; text: string; delivery?: "queue" | "interrupt"; sender?: string }>;
  /** `chats.ask` calls, in order. */
  asked: Array<{ chatId: string; question: string; timeoutSeconds?: number; sender?: string }>;
  /** `chats.reply` calls. */
  replied: Array<{ askId: string; answer: string }>;
  /** `attention.answer` calls. */
  answered: Array<{ itemId: string; answer: unknown }>;
  /**
   * Every `approvals.request` that the host would have put on a card, in
   * order, with how it ended once it has (`result` is absent while it waits).
   * A request the host would refuse (no title, an over-long field, a bad
   * timeout) rejects, as there, and is not recorded.
   */
  approvals: Array<{ chatId: string; request: PluginApprovalRequest; result?: PluginApprovalResult }>;
  /**
   * `ctx.tools`, from the agent's side. `register` checks a definition as the
   * host does (name, the 64-character agent-facing name, description) and
   * throws on the same mistakes.
   */
  tools: {
    /** Registered tool names, sorted. */
    list(): string[];
    /** One registered definition, as the agent's runtime would be handed it. */
    get(name: string): { name: string; qualifiedName: string; description: string; inputSchema: PluginToolInputSchema } | undefined;
    /**
     * Call a tool as an agent would. A string result comes back as one text
     * block and a throw as `isError: true` with its message, as on the host.
     * `call` defaults to chat "test-chat" and a signal that never aborts.
     */
    call(
      name: string,
      args?: Record<string, unknown>,
      call?: Partial<PluginToolCall>,
    ): Promise<PluginToolCallResult>;
  };
  /** The attention items `attention.list` reports. Push to simulate a pending question. */
  attention: AttentionItem[];
  /** `memory.remember` results, keyed by project then name. */
  memory: Map<string, Map<string, PluginMemoryInput>>;
  /** Processes `ctx.processes` believes exist. Start/stop flip `status`. */
  processes: Map<string, { id: string; status: string; ports?: number[]; url?: string }>;
  /**
   * What `ctx.runner` reports. Push to simulate this machine: `runnerProcesses`
   * is `list()`, `reservedPorts` is `reservedPorts()`. Starts with Dispatch's
   * own ports, as a real host's deny-list always does.
   */
  runnerProcesses: PluginRunnerProcess[];
  reservedPorts: PluginReservedPort[];
  /** OAuth: what `ctx.oauth.token(name)` returns. Set to simulate a connected provider. */
  oauthTokens: Map<string, string>;
  /** Every `ctx.providers.register` call, in order. */
  providers: Array<{ harness: Harness; descriptor: ProviderDescriptor }>;
  /** Backends `ctx.terminals.registerBackend` received, by id. */
  terminalBackends: Map<string, TerminalBackend>;
  /** Ports currently published through `ctx.terminals.publishPort` (withdrawn ones removed). */
  terminalPorts: TerminalPortForward[];
  /** The latest `ctx.terminals.setStatus` per backend id. Cleared by `unregisterBackend`. */
  terminalStatus: Map<string, TerminalBackendStatusInput>;
  /**
   * `ctx.ssh`, from the owner's side: the granted keys, and the Settings
   * actions that change them (each fires the plugin's `onChange`).
   */
  ssh: {
    keys: PluginSshKey[];
    grant(key: PluginSshKey): void;
    revoke(keyId: string): void;
    /** Every `agent()` call, in order, with the key it was narrowed to. */
    agentCalls: Array<{ key?: string }>;
  };
  /**
   * Every `ctx.terminals.updateBackend` per backend id, merged in call order.
   * The backend object in `terminalBackends` is left as registered — the host
   * never writes to it either.
   */
  terminalUpdates: Map<string, TerminalBackendUpdate>;
  /**
   * Play the HOST's side of a terminal backend — the calls core makes — so a
   * plugin's test can drive spawn and the lifecycle hooks without a server.
   * `spawn` fills `name`/`cwd`/`signal` with defaults; pass your own signal
   * to test that the backend gives up when it is aborted.
   */
  terminals: {
    spawn(
      backendId: string,
      info: Partial<TerminalSpawnInfo> & { chatId: string },
    ): Promise<TerminalBackendHandle>;
    chatIdle(chatId: string, projectId?: string): Promise<void>;
    /**
     * Rejects when a backend's `onChatDeleted` does — which on the host means
     * "recorded and retried later". Call it twice to check it is idempotent.
     */
    chatDeleted(chatId: string, projectId?: string): Promise<void>;
    /**
     * Call a backend's `beforeRun` as core would before writing `command`,
     * and report what core would do: `ran: false` with `refusal` when the
     * hook refused or threw (core never writes the command then). Fills
     * `terminal` ("main"), `cwd` ("/repo"), `background`, `signal` and a fresh
     * `runId` — pass your own to pair this call with an `afterRun`. No
     * `beforeRun` at all is `ran: true` — the command just runs.
     */
    beforeRun(
      backendId: string,
      info: Partial<TerminalRunInfo> & { chatId: string; command: string },
    ): Promise<{ ran: boolean; refusal?: string; notices: string[] }>;
    /**
     * Start a process through a backend's `spawnProcess`, as core's MCP relay
     * does, and talk to it the way the relay will: newline-delimited JSON-RPC.
     * Defaults: `purpose` "mcp", `name` "test", `cwd` "/repo", a fresh signal.
     * Use it to check your handle keeps the reconnect contract — whole lines,
     * `stalled` / `resumed` around a re-attach to the SAME process (no second
     * `initialize` needed), and `exit` once it is gone (docs/plugins.md,
     * "Hosting processes").
     */
    spawnProcess(
      backendId: string,
      info: Partial<TerminalProcessSpawnInfo> & { chatId: string },
    ): Promise<TestMcpProcess>;
    /**
     * Call a backend's `afterRun` as core would once it stops waiting on a
     * command. Defaults: `exitCode` 0, `outcome` "finished", `durationMs` 0.
     * Rejects when the hook throws — which core turns into a notice.
     */
    afterRun(
      backendId: string,
      info: Partial<TerminalAfterRunInfo> & { chatId: string; command: string },
    ): Promise<{ notices: string[] }>;
    /**
     * Put a run in flight, as a chat's shell taking a command anywhere would —
     * on one of your backends, another plugin's, or `local`. It shows in
     * `ctx.terminals.runs()` and fires `onRun` "started". Fills `runId`,
     * `terminal` ("main"), `backend` ("local"), `cwd` ("/repo"), `command`,
     * `background` and `startedAt`. The host's visibility rule applies: the
     * plugin sees `command` only for a backend it registered. Returns the run
     * as core holds it.
     */
    startRun(run: Partial<TerminalRunInFlight> & { chatId: string }): TerminalRunInFlight;
    /** End a run started with `startRun`: gone from `runs()`, `onRun` "ended". False when it wasn't in flight. */
    endRun(runId: string): boolean;
  };
  /**
   * Play the HOST's side of the cleanup lifecycle (docs/plugins.md → "Cleanup
   * lifecycle") against your module, with the host's budgets.
   *
   * `shutdown` calls `onShutdown` then `deactivate`, exactly as the host does
   * for `reason`, and reports whether the hook beat its budget — the thing to
   * assert on, because an overrun on the host is a plugin quietly skipped.
   * `reconcile` calls `reconcile` with the chats you say still exist.
   */
  lifecycle: {
    shutdown(
      mod: PluginModule,
      reason: PluginShutdownReason,
      opts?: { budgetMs?: number },
    ): Promise<{ overran: boolean; error?: unknown; elapsedMs: number }>;
    reconcile(
      mod: PluginModule,
      chats: PluginLiveChat[],
      opts?: { budgetMs?: number },
    ): Promise<{ overran: boolean; error?: unknown; elapsedMs: number }>;
  };
  /** How many listeners the bus currently holds — zero after a clean deactivate. */
  listenerCount(): number;
  /** What `ctx.provides.serve` was handed, by `name@major`. */
  served: ReadonlyMap<string, PluginExportFactory>;
  /**
   * Call this plugin's export `name@major` the way plugin `callerId` gets it:
   * from the factory it served, through the membrane, with a `PluginCaller`
   * built like the host's (`capabilities` default to none). The same object
   * per caller until that link closes. The first call SEALS the exports, as
   * the host does when `activate` resolves: `serve` throws from then on.
   * Throws when nothing serves it.
   */
  callAs<T = unknown>(
    callerId: string,
    name: string,
    major: number,
    caller?: { name?: string; version?: string; capabilities?: readonly PluginCapability[] },
  ): T;
  /**
   * Close every link `id` is in, the way the host does once a plugin is down:
   * the API's methods throw `PluginRevokedError`, everything else that
   * crossed goes inert, a call in flight rejects, `caller.signal` aborts. For
   * a dependency, `get` then returns undefined and `state` reads `disabled`;
   * for a caller of `callAs`, it is that consumer going away.
   */
  revoke(id: string): void;
  /**
   * Play dependency `id` going down while this plugin stays up: its `onLost`
   * listeners run (awaited), `get` stops handing it out, then {@link revoke}.
   * Rejects with the first error a listener threw — the host would log it
   * and carry on, which is easy to miss.
   */
  lose(id: string): Promise<void>;
}
