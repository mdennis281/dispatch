/**
 * manager-mcp — INTEGRATION tests.
 *
 * The sibling `manager-mcp.test.ts` proves each tool's contract against narrow
 * FAKES (a scripted broker / an in-memory memory / a stub terminal runner). This
 * file wires the tools to the REAL backing services exactly as
 * `SessionBroker.buildOptions` does, so the end-to-end path an agent actually
 * exercises is proven WITHOUT an LLM:
 *
 *   - `wait`          — its `setTimeout` is torn down on both abort AND normal
 *                       completion (no leaked timer → a stalled poll can't strand).
 *   - `wait_for_chat` — resolves off a REAL `SessionBroker`'s live `chat-status`
 *                       stream when a (fake-SDK) session goes idle; unknown chatId
 *                       is an informative error through the real `broker.has`.
 *   - `terminal`      — two sequential commands to the same name share cwd via a
 *                       REAL `TerminalService`; `killChat` tears the shell down.
 *   - memory tools    — `remember`→`recall`→`forget` round-trip a REAL
 *                       `MemoryService` on disk AND the broker's start-of-session
 *                       injection (`buildOptions` → `buildInjection`) reflects the
 *                       tool's write, then clears after `forget`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { win32 as pathWin32 } from "node:path";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Chat, WsServerEvent } from "@dispatch/shared";
import { EventBus } from "../../bus.js";
import { Store } from "../../store/index.js";
import { SessionBroker } from "../session-broker.js";
import type { QueryFn } from "@dispatch/plugin-claude/harness";
import { stderrEnd, TerminalService, type ShellProcess, type SpawnShell } from "../terminal.js";
import { unwrapCommandWrite } from "../terminal.testkit.js";
import { MemoryService } from "../memory.js";
import { GitHubService, type ExecResult } from "../github.js";
import {
  createManagerTools,
  type ManagerMcpBroker,
  type ManagerMcpGitHub,
} from "./manager-mcp.js";
import { claudeOnlyRegistry } from "../../harness/registry.testkit.js";
import { removeTemp } from "../../temp.testkit.js";

/* ------------------------------------------------------------------ fixtures */

function resultText(res: CallToolResult): string {
  const first = res.content[0];
  return first && first.type === "text" ? first.text : "";
}

/** A never-registered broker for the tool tests that don't exercise the broker. */
const nullBroker: ManagerMcpBroker = {
  has: () => false,
  getStatus: () => undefined,
  getContextUsage: async () => null,
  compact: () => {},
  markPrWatched: () => {},
  acquireSlot: async () => {},
  noteWaitingOn: () => {},
  askUser: async () => ({ status: "declined" }),
  requestHumanReview: async () => ({ status: "dismissed" }),
};

function chatFor(id: string, projectId = "p1"): Chat {
  return {
    id,
    projectId,
    harness: "claude",
    title: "Untitled",
    modeId: "auto",
    effort: "medium",
    worktrees: [],
    prs: [],
    createdAt: 1,
  };
}

/* -------------------------------------------------- wait: timer hygiene */

describe("manager-mcp integration — wait timer hygiene (fake timers)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("arms exactly one timer and clears it synchronously on abort", async () => {
    const bus = new EventBus();
    const ac = new AbortController();
    const { wait } = createManagerTools({
      chatId: "c1",
      bus,
      broker: nullBroker,
      signal: ac.signal,
    });

    // A 100s wait would outlive any test if the timer leaked.
    const p = wait.handler({ seconds: 100, terminal: undefined, reason: "CI" }, {});
    expect(vi.getTimerCount()).toBe(1); // the sleep timer is armed

    ac.abort();
    // AbortController dispatches synchronously → finish() runs its cleanups now.
    expect(vi.getTimerCount()).toBe(0); // torn down, no leaked timer

    const res = await p;
    expect(resultText(res)).toContain("cancelled");
  });

  it("clears its timer on normal completion", async () => {
    const bus = new EventBus();
    const { wait } = createManagerTools({ chatId: "c1", bus, broker: nullBroker });

    const p = wait.handler({ seconds: 2, terminal: undefined, reason: undefined }, {});
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(2000);
    const res = await p;
    expect(resultText(res)).toContain("Waited 2s");
    expect(vi.getTimerCount()).toBe(0); // no dangling timer after it resolves
  });
});

/* -------------------------------------------------- wait_for_chat: real broker */

/** A fake SDK `query` whose single turn BLOCKS on `gate` before it finishes, so a
 *  session can be observed in `running` and then released to `idle`. */
function gatedFakeQuery(gate: Promise<void>): QueryFn {
  return ({ prompt }) => {
    async function* gen(): AsyncGenerator<unknown, void> {
      yield {
        type: "system",
        subtype: "init",
        session_id: "sess-int",
        model: "claude-test",
        tools: [],
        mcp_servers: [],
        permissionMode: "default",
      };
      for await (const _um of prompt as AsyncIterable<unknown>) {
        void _um;
        await gate;
        yield {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          num_turns: 1,
          duration_ms: 1,
          total_cost_usd: 0,
          result: "ok",
        };
      }
    }
    const g = gen() as unknown as Record<string, unknown>;
    g.interrupt = async () => {};
    g.setPermissionMode = async () => {};
    g.setModel = async () => {};
    g.setMaxThinkingTokens = async () => {};
    return g as unknown as ReturnType<QueryFn>;
  };
}

describe("manager-mcp integration — wait_for_chat over a real SessionBroker", () => {
  let dir: string;
  let store: Store;
  let bus: EventBus;
  let broker: SessionBroker | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cm-mcp-int-wfc-"));
    store = new Store(dir);
    await store.init();
    bus = new EventBus();
    broker = undefined;
  });
  afterEach(async () => {
    await broker?.dispose().catch(() => {});
    store.close();
    await removeTemp(dir);
  });

  it("resolves when the target chat transitions to idle on the live bus", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let idc = 0;
    let clock = 1000;
    broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(gatedFakeQuery(gate)),
      store,
      bus,
      deps: { genId: () => `id-${++idc}`, now: () => ++clock },
    });
    await store.saveChat(chatFor("target"));
    broker.create(chatFor("target"));

    // Drive the target into `running` and hold it there behind the gate.
    const runningP = broker.waitFor("target", "running");
    await broker.sendMessage("target", "go");
    await runningP;
    expect(broker.getStatus("target")).toBe("running");

    // A DIFFERENT chat waits on the target through the real broker + bus.
    const { waitForChat } = createManagerTools({ chatId: "waiter", bus, broker });
    const toolP = waitForChat.handler({ chatId: "target", timeoutSeconds: 5 }, {});

    // Release the target: result → onTurnEnd → chat-status "idle" fans out.
    release();
    const res = await toolP;

    expect(resultText(res)).toContain('Chat target reached state "idle"');
    expect(resultText(res)).toContain('"timedOut":false');
  });

  it("returns an informative error for an unknown chatId through broker.has", async () => {
    let idc = 0;
    let clock = 1000;
    broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(gatedFakeQuery(Promise.resolve())),
      store,
      bus,
      deps: { genId: () => `id-${++idc}`, now: () => ++clock },
    });
    const { waitForChat } = createManagerTools({ chatId: "waiter", bus, broker });
    const res = await waitForChat.handler({ chatId: "ghost", timeoutSeconds: 1 }, {});
    expect(res.isError).toBe(true);
    expect(resultText(res)).toContain('Unknown chatId "ghost"');
  });
});

/* -------------------------------------------------- terminal: real TerminalService */

/**
 * A minimal scripted PowerShell stand-in (mirrors terminal.test.ts's FakeShell):
 *   - `cd X` updates the persisted cwd
 *   - `printout TEXT` emits TEXT on stdout
 *   - a line containing the sentinel marker echoes `<marker>|0|True|<cwd>`
 */
class FakeShell extends EventEmitter implements ShellProcess {
  cwd: string;
  killed = false;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin: { write: (c: string) => void };

  constructor(cwd: string) {
    super();
    this.cwd = cwd;
    this.stdin = { write: (c) => this.handle(c) };
  }

  private handle(chunk: string): void {
    for (const raw of unwrapCommandWrite(chunk).split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (!line.trim()) continue;
      const cd = line.match(/^cd\s+(.+)$/);
      if (cd) {
        this.cwd = pathWin32.resolve(this.cwd, cd[1]!.trim());
        continue;
      }
      const out = line.match(/^printout\s+(.+)$/);
      if (out) {
        this.stdout.emit("data", Buffer.from(out[1]! + "\n"));
        continue;
      }
      const marker = line.match(/CMTERM[A-Za-z0-9_-]+/);
      if (marker) {
        this.stderr.emit("data", Buffer.from(`${stderrEnd(marker[0])}\n`));
        this.stdout.emit("data", Buffer.from(`${marker[0]}|0|True|${this.cwd}\n`));
      }
    }
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.emit("exit", 0);
  }
}

describe("manager-mcp integration — terminal over a real TerminalService", () => {
  let bus: EventBus;
  let events: WsServerEvent[];
  beforeEach(() => {
    bus = new EventBus();
    events = [];
    bus.subscribe((e) => events.push(e));
  });

  it("persists cwd across two calls to the same name, then killChat tears it down", async () => {
    const shells: FakeShell[] = [];
    let n = 0;
    const spawn: SpawnShell = (cwd) => {
      const s = new FakeShell(cwd);
      shells.push(s);
      return s;
    };
    const svc = new TerminalService({
      bus,
      deps: { spawn, genId: () => `t${++n}`, now: () => 1000 },
    });

    // Bind the runner exactly as SessionBroker does (chat + default cwd baked in).
    const { terminal } = createManagerTools({
      chatId: "c1",
      bus,
      broker: nullBroker,
      terminals: {
        run: (a) => svc.run({ chatId: "c1", cwd: "C:\\start", ...a }),
        tail: (a) => svc.tail("c1", a.name, a.lines),
        list: (a) => svc.catalog({ scope: a.scope ?? "chat", chatId: "c1", q: a.q }),
      },
    });

    const r1 = await terminal.handler(
      { name: "build", command: "cd C:\\Windows", timeoutMs: undefined, background: undefined, notifyOnExit: undefined },
      {},
    );
    expect(r1.isError).toBeFalsy();
    expect(resultText(r1)).toContain("cwd=C:\\Windows");

    // Second command to the SAME name reuses the one shell — cwd persisted.
    const r2 = await terminal.handler(
      { name: "build", command: "printout here", timeoutMs: undefined, background: undefined, notifyOnExit: undefined },
      {},
    );
    expect(resultText(r2)).toContain("cwd=C:\\Windows");
    expect(resultText(r2)).toContain("here");
    expect(shells.length).toBe(1);

    // Teardown (chat delete / dispose) kills the shell, forgets it, and fans out
    // a terminal-closed event so open UIs drop the read-only mirror.
    svc.killChat("c1");
    expect(shells[0]!.killed).toBe(true);
    expect(svc.listChat("c1").length).toBe(0);
    expect(
      events.some((e) => e.type === "terminal-closed" && e.chatId === "c1"),
    ).toBe(true);
  });

  it("leads the first result with a backend's notice and lists forwarded ports (#414)", async () => {
    const svc = new TerminalService({
      bus,
      deps: { spawn: (cwd) => new FakeShell(cwd), genId: () => "t1", now: () => 1000 },
    });
    let ran = 0;
    const { terminal, terminalOutput } = createManagerTools({
      chatId: "c1",
      bus,
      broker: nullBroker,
      terminals: {
        // What the broker's binding hands back for a chat on a backend.
        run: async (a) => ({
          ...(await svc.run({ chatId: "c1", cwd: "C:\\start", ...a })),
          ...(ran++ === 0 ? { notice: "This chat's managed terminals run on Box, NOT on the Dispatch host." } : {}),
          ports: [{ remotePort: 5173, url: "http://127.0.0.1:41000", remoteUrl: "http://localhost:5173", label: "vite", backend: "box" }],
        }),
        tail: async (a) => ({
          ...(await svc.tail("c1", a.name, a.lines)),
          ports: [{ remotePort: 5173, url: "http://127.0.0.1:41000" }],
        }),
        list: (a) => svc.catalog({ scope: a.scope ?? "chat", chatId: "c1", q: a.q }),
      },
    });
    const first = resultText(
      await terminal.handler({ name: "b", command: "printout hi", timeoutMs: undefined, background: undefined, notifyOnExit: undefined }, {}),
    );
    expect(first.startsWith("This chat's managed terminals run on Box")).toBe(true);
    expect(first).toContain('"there" is for a browser running on that machine');
    expect(first).toContain("  :5173 (vite, on box) → here: http://127.0.0.1:41000 · there: http://localhost:5173");
    const second = resultText(
      await terminal.handler({ name: "b", command: "printout again", timeoutMs: undefined, background: undefined, notifyOnExit: undefined }, {}),
    );
    expect(second.startsWith("[b]")).toBe(true);
    const tail = resultText(await terminalOutput.handler({ name: "b", lines: undefined, grep: undefined, since: undefined, stream: undefined, scope: undefined }, {}));
    // A forward with no remoteUrl (published by a server that predates E23) names only the local URL.
    expect(tail).toMatch(/ {2}:5173 → here: http:\/\/127\.0\.0\.1:41000$/m);
    svc.dispose();
  });

  it("offers `location` only with a real choice, refuses a bad one, and says where each run happened", async () => {
    const { TerminalBackendRegistry } = await import("../terminal-backends.js");
    const allowed: { app?: string[] } = {};
    const registry = new TerminalBackendRegistry({
      bus,
      chat: async () => ({ projectId: "p1" }),
      projectDefault: () => undefined,
      allowedLocations: () => allowed,
    });
    const remote: FakeShell[] = [];
    let ids = 0;
    registry.register(
      {
        id: "box",
        label: "Test box",
        shell: "powershell",
        spawn: async () => {
          const s = new FakeShell("/srv");
          remote.push(s);
          return s;
        },
      },
      "plug",
    );
    const svc = new TerminalService({
      bus,
      backends: registry,
      deps: { spawn: (cwd) => new FakeShell(cwd), genId: () => `t${++ids}`, now: () => 1000 },
    });
    // Mirrors SessionBroker.buildOptions' binding: the config decides the
    // schema, and every pick is checked against the live registry and config.
    const tools = async () => {
      const choices = await registry.locations({ chatId: "c1", projectId: "p1" });
      return createManagerTools({
        chatId: "c1",
        bus,
        broker: nullBroker,
        terminals: {
          ...(choices.offered ? { locations: choices.allowed } : {}),
          run: async (a) => {
            if (a.location) {
              const ok = await registry.checkLocation({ chatId: "c1", projectId: "p1" }, a.location);
              if (!ok.ok) return { output: "", exitCode: null, cwd: "", error: ok.error };
            }
            return svc.run({ chatId: "c1", projectId: "p1", cwd: "C:\\start", ...a });
          },
          tail: async (a) => svc.tail("c1", a.name, a.lines),
          list: (a) => svc.catalog({ scope: a.scope ?? "chat", chatId: "c1", q: a.q }),
        },
      });
    };

    // Default: no list, no parameter — the tool is what it always was.
    expect(Object.keys((await tools()).terminal.inputSchema)).not.toContain("location");

    allowed.app = ["local", "box"];
    const { terminal } = await tools();
    expect(Object.keys(terminal.inputSchema)).toContain("location");
    const call = (a: Record<string, unknown>) =>
      terminal.handler({ timeoutMs: undefined, background: undefined, ...a } as never, {});

    const refused = await call({ name: "x", command: "printout no", location: "mars" });
    expect(refused.isError).toBe(true);
    expect(resultText(refused)).toMatch(/"mars" is not an allowed terminal location.*Allowed: `local`, `box`/);

    const built = resultText(await call({ name: "build", command: "printout remote", location: "box" }));
    expect(built).toMatch(/^\[build\] on Test box \(`box`\) cwd=\/srv exit=0\nremote/m);
    expect(remote).toHaveLength(1);
    const quick = resultText(await call({ name: "quick", command: "printout here" }));
    expect(quick).toMatch(/^\[quick\] on this machine \(`local`\) cwd=C:\\start exit=0/);

    const moved = await call({ name: "build", command: "printout again", location: "local" });
    expect(moved.isError).toBe(true);
    expect(resultText(moved)).toMatch(/already runs on Test box.*fixed for its life/);

    // E29: a session built while `box` is down still offers it, and a pick is
    // judged when it is made — refused while down, run once it is back.
    registry.setStatus("box", { state: "offline", detail: "asleep" });
    const built2 = await tools();
    expect(Object.keys(built2.terminal.inputSchema)).toContain("location");
    expect(String((built2.terminal.inputSchema as Record<string, { description?: string }>).location?.description))
      .toContain("`box` (Test box)");
    const call2 = (a: Record<string, unknown>) =>
      built2.terminal.handler({ timeoutMs: undefined, background: undefined, ...a } as never, {});
    const asleep = await call2({ name: "later", command: "printout zzz", location: "box" });
    expect(asleep.isError).toBe(true);
    expect(resultText(asleep)).toMatch(/"box" is allowed but not available right now — Test box is offline \(asleep\)/);
    registry.setStatus("box", { state: "online" });
    const woke = resultText(await call2({ name: "later", command: "printout awake", location: "box" }));
    expect(woke).toMatch(/^\[later\] on Test box \(`box`\) cwd=\/srv exit=0\nawake/m);
    svc.dispose();
  });
});

/* -------------------------------------------------- watch_pr: real GitHubService */

/** Wire the manager github surface to a real GitHubService, cwd-bound (mirrors
 *  SessionBroker.makeGithubBinding). One poll, one call. */
function realBinding(github: GitHubService, cwd: string): ManagerMcpGitHub {
  const repoFor = async (override?: string): Promise<string> =>
    override ?? github.resolveRepo(cwd);
  return {
    pollPrState: async (n, repo) => {
      const snap = await github.pollPrState(await repoFor(repo), n, { cwd });
      if (!snap) return null;
      return {
        number: snap.number,
        state: snap.state,
        merged: snap.merged,
        mergedAt: snap.mergedAt,
        checks: snap.checks,
        threads: snap.threads,
        review: { requested: snap.requested, reported: snap.reported },
      };
    },
  };
}

/** A GraphQL poll response body, with only the fields a test cares about set. */
function pollBody(pr: Record<string, unknown>): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          title: "",
          url: "",
          headRefName: "feat/x",
          baseRefName: "main",
          isDraft: false,
          labels: { nodes: [] },
          reviewRequests: { nodes: [] },
          reviews: { nodes: [] },
          latestReviews: { nodes: [] },
          reviewThreads: { nodes: [] },
          comments: { totalCount: 0 },
          // A non-empty rollup, so the poll never falls back to `gh pr checks`
          // and the call count in these tests stays the one call under test.
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "build",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
          ...pr,
        },
      },
    },
  });
}

describe("manager-mcp integration — watch_pr over a real GitHubService", () => {
  it("reuses GitHubService's gh invocation and resolves an already-merged PR", async () => {
    const bus = new EventBus();
    const calls: { file: string; args: readonly string[]; cwd?: string }[] = [];
    const exec = async (
      file: string,
      args: readonly string[] = [],
      options?: { cwd?: string },
    ): Promise<ExecResult> => {
      calls.push({ file, args, cwd: options?.cwd });
      // The repo resolve, then the poll itself.
      if (args[0] === "repo") return { stdout: "octo/repo", exitCode: 0 };
      return {
        stdout: pollBody({
          number: 79,
          state: "MERGED",
          merged: true,
          mergedAt: "2026-07-05T21:51:59Z",
        }),
        exitCode: 0,
      };
    };
    const github = new GitHubService({ bus, exec });

    // Bind exactly as SessionBroker.buildOptions does — cwd baked in so the repo
    // resolves from it; the agent supplies only the number.
    const { watchPr } = createManagerTools({
      chatId: "c1",
      bus,
      broker: nullBroker,
      github: realBinding(github, "C:\\repo"),
    });

    const res = await watchPr.handler({ number: 79, repo: undefined, timeoutSeconds: 1800 }, {});

    expect(res.isError).toBeFalsy();
    expect(resultText(res)).toContain('reached terminal state "merged"');
    expect(resultText(res)).toContain('"merged":true');
    expect(resultText(res)).toContain('"done":true');
    expect(resultText(res)).toContain('"mergedAt":"2026-07-05T21:51:59Z"');
    // The whole poll is ONE `gh api graphql`, in the bound cwd — this is the
    // five-subprocess-per-poll cost that motivated the shared poll body. The
    // only other call is the repo resolve, which GraphQL requires because it
    // cannot auto-detect a repository the way `gh pr view` could.
    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
      ["repo", "view"],
      ["api", "graphql"],
    ]);
    expect(calls[1]!.file).toBe("gh");
    expect(calls[1]!.args).toContain("owner=octo");
    expect(calls[1]!.args).toContain("repo=repo");
    expect(calls[1]!.args).toContain("number=79");
    expect(calls[1]!.cwd).toBe("C:\\repo");
  });

  it("scopes to an explicit owner/name override", async () => {
    const bus = new EventBus();
    const calls: { args: readonly string[] }[] = [];
    const exec = async (_file: string, args: readonly string[] = []): Promise<ExecResult> => {
      calls.push({ args });
      return {
        stdout: pollBody({ number: 12, state: "CLOSED", merged: false }),
        exitCode: 0,
      };
    };
    const github = new GitHubService({ bus, exec });
    const { watchPr } = createManagerTools({
      chatId: "c1",
      bus,
      broker: nullBroker,
      github: realBinding(github, "C:\\repo"),
    });

    const res = await watchPr.handler(
      { number: 12, repo: "octo/demo", timeoutSeconds: 1800 },
      {},
    );

    expect(resultText(res)).toContain('reached terminal state "closed"');
    expect(resultText(res)).toContain('"done":true');
    // The override skips the repo resolve entirely and goes straight to the
    // poll, scoped to the owner/name the agent named.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain("owner=octo");
    expect(calls[0]!.args).toContain("repo=demo");
  });
});

/* -------------------------------------------------- memory: real MemoryService */

/** A capturing fake `query` that records each turn's Options for injection asserts. */
function capturingFakeQuery(): { fn: QueryFn; options: Record<string, unknown>[] } {
  const options: Record<string, unknown>[] = [];
  const fn: QueryFn = ({ prompt, options: o }) => {
    options.push(o as unknown as Record<string, unknown>);
    async function* gen(): AsyncGenerator<unknown, void> {
      yield {
        type: "system",
        subtype: "init",
        session_id: "sess-mem",
        model: "claude-test",
        tools: [],
        mcp_servers: [],
        permissionMode: "default",
      };
      for await (const _um of prompt as AsyncIterable<unknown>) {
        void _um;
        yield {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          num_turns: 1,
          duration_ms: 1,
          total_cost_usd: 0,
          result: "ok",
        };
      }
    }
    const g = gen() as unknown as Record<string, unknown>;
    g.interrupt = async () => {};
    g.setPermissionMode = async () => {};
    g.setModel = async () => {};
    g.setMaxThinkingTokens = async () => {};
    return g as unknown as ReturnType<QueryFn>;
  };
  return { fn, options };
}

describe("manager-mcp integration — memory tools over a real MemoryService", () => {
  let dir: string;
  let store: Store;
  let bus: EventBus;
  let events: WsServerEvent[];
  let memory: MemoryService;
  let broker: SessionBroker | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cm-mcp-int-mem-"));
    store = new Store(dir);
    await store.init();
    bus = new EventBus();
    events = [];
    bus.subscribe((e) => events.push(e));
    let clock = 1000;
    memory = new MemoryService({ store, bus, now: () => ++clock });
    broker = undefined;
  });
  afterEach(async () => {
    await broker?.dispose().catch(() => {});
    store.close();
    await removeTemp(dir);
  });

  it("remember→recall→forget round-trips on disk AND drives the broker start-injection", async () => {
    const { fn, options } = capturingFakeQuery();
    let idc = 0;
    let clock = 1000;
    broker = new SessionBroker({
      harnesses: claudeOnlyRegistry(fn),
      store,
      bus,
      memory,
      deps: { genId: () => `id-${++idc}`, now: () => ++clock },
    });

    // Bind the memory runner to project "p1", exactly as buildOptions does.
    const { remember, recall, forget } = createManagerTools({
      chatId: "c1",
      bus,
      broker,
      memory: {
        remember: (input) => memory.write("p1", input),
        recall: (query) => memory.recall("p1", query),
        forget: (name) => memory.delete("p1", name),
      },
    });

    // (1) remember → a real file + a memory-update event.
    const rem = await remember.handler(
      {
        name: "mcp-smoke",
        description: "deterministic integration marker",
        type: "project",
        body: "BODY-DETAIL that must not leak into the bounded injection",
      },
      {},
    );
    expect(rem.isError).toBeFalsy();
    expect(resultText(rem)).toContain("mcp-smoke");
    expect(
      events.some((e) => e.type === "memory-update" && e.memory.name === "mcp-smoke"),
    ).toBe(true);
    expect((await memory.list("p1")).map((m) => m.name)).toEqual(["mcp-smoke"]);

    // (2) recall (query) returns the FULL body; recall (no query) lists the index.
    const hit = await recall.handler({ query: "smoke", type: undefined }, {});
    expect(resultText(hit)).toContain("BODY-DETAIL");
    const idx = await recall.handler({ query: undefined, type: undefined }, {});
    expect(resultText(idx)).toContain("[mcp-smoke](mcp-smoke.md)");

    // (3) the broker's start-of-session injection reflects the tool's write —
    //     this is the exact buildInjection buildOptions appends to systemPrompt.
    await store.saveChat(chatFor("c1", "p1"));
    broker.create(chatFor("c1", "p1"));
    const idleP = broker.waitFor("c1", "idle");
    await broker.sendMessage("c1", "hi");
    await idleP;

    const opts = options[0] as { systemPrompt?: { append?: string } };
    expect(opts.systemPrompt?.append).toBeDefined();
    const append = opts.systemPrompt!.append!;
    expect(append).toContain("Project memory");
    expect(append).toContain("mcp-smoke");
    expect(append).toContain("deterministic integration marker");
    // Bounded — the body is never injected wholesale.
    expect(append).not.toContain("BODY-DETAIL");

    // (4) forget removes it (event + on disk) and the injection goes empty.
    const gone = await forget.handler({ name: "mcp-smoke" }, {});
    expect(gone.isError).toBeFalsy();
    expect(resultText(gone)).toContain("Forgot");
    expect(
      events.some((e) => e.type === "memory-deleted" && e.name === "mcp-smoke"),
    ).toBe(true);
    expect(await memory.list("p1")).toHaveLength(0);
    expect(await memory.buildInjection("p1")).toBeNull();
  });
});
