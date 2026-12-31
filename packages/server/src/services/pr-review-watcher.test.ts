import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Chat,
  MessagePart,
  PRRef,
  Project,
  ResolvedReviewAgent,
  WsServerEvent,
} from "@dispatch/shared";
import { DEFAULT_REVIEW_ROUNDS, composeMessageText } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { PrReviewWatcher, type PrReviewGitHub } from "./pr-review-watcher.js";
import type { PrPollSnapshot } from "./github.js";
import { PrRegistry, PR_POLL_HOT_MS } from "./pr-registry.js";
import { removeTemp } from "../temp.testkit.js";

let root: string;
let bus: EventBus;
let store: Store;
let events: WsServerEvent[];

/**
 * The per-signal script a test writes, assembled into the ONE snapshot the
 * watcher now polls.
 *
 * Deliberately still expressed per signal — "a review landed", "a check went
 * red" — because that is what each test is about, and because the signals do
 * still arrive independently from GitHub; they just arrive in one response now.
 * A script fn that THROWS stands for a read that failed, which must sink the
 * whole poll: with one query there is no such thing as half an answer.
 */
interface FakePrScript {
  prMergeState?: () => Promise<{ state: "open" | "closed" | "merged" } | null>;
  prChecks?: () => Promise<Array<{ name: string; status: string; conclusion?: string | null }>>;
  reviewThreads?: () => Promise<
    Array<{ id: string; isResolved: boolean; isOutdated?: boolean; path?: string; author?: string }>
  >;
  prReviewState?: () => Promise<{
    requested: string[];
    reported: Array<{ author: string; state: string }>;
  } | null>;
  /** Fields of the assembled snapshot a test cares about directly (head sha, draft). */
  patch?: Partial<PrPollSnapshot>;
}

function fakeGitHub(over: FakePrScript = {}): PrReviewGitHub {
  return {
    pollPrState: async (repo, number) => {
      const merge = await (over.prMergeState ?? (async () => ({ state: "open" as const })))();
      if (!merge) return null;
      const checks = await (over.prChecks ?? (async () => []))();
      const threads = await (over.reviewThreads ?? (async () => []))();
      const review = await (over.prReviewState ??
        (async () => ({ requested: [], reported: [] })))();
      return {
        repo,
        number,
        url: `https://github.com/${repo}/pull/${number}`,
        title: "",
        branch: "feat/x",
        baseBranch: "main",
        state: merge.state,
        merged: merge.state === "merged",
        isDraft: false,
        labels: [],
        mergeable: null,
        reviewDecision: null,
        reviewers: [],
        threads: threads as PrPollSnapshot["threads"],
        checks: checks as PrPollSnapshot["checks"],
        requested: review?.requested ?? [],
        reported: review?.reported ?? [],
        everReported: review?.reported ?? [],
        ...over.patch,
      };
    },
  };
}

async function makeChat(id: string, prs: PRRef[]): Promise<Chat> {
  return store.saveChat({
    id,
    projectId: "p1",
    title: id,
    modeId: "default",
    effort: "medium",
    worktrees: [],
    prs,
    createdAt: 1,
  } as Chat);
}

const REF: PRRef = {
  number: 42,
  url: "https://github.com/octo/repo/pull/42",
  branch: "feat/x",
  repo: "octo/repo",
  state: "open",
};

const reviewItems = (): Array<Extract<WsServerEvent, { type: "attention-add" }>["item"]> =>
  events
    .filter((e): e is Extract<WsServerEvent, { type: "attention-add" }> => e.type === "attention-add")
    .map((e) => e.item)
    .filter((i) => i.kind === "review");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cm-prwatch-"));
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  store = new Store(join(root, "data"));
  await store.init?.();
});

afterEach(async () => {
  store.close();
  await removeTemp(root);
});

describe("PrReviewWatcher — noticing", () => {
  it("raises a `review` attention item when a review lands", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prReviewState: async () => ({
          requested: [],
          reported: [{ author: "copilot", state: "CHANGES_REQUESTED" }],
        }),
      }),
    });

    const raised = await watcher.sweep();
    expect(raised.map((r) => r.chatId)).toEqual(["c1"]);
    const items = reviewItems();
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({ chatId: "c1", kind: "review", prNumber: 42, url: REF.url });
    expect(items[0].summary).toMatch(/copilot changes requested/);
  });

  it("raises one when a new unresolved review thread appears", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        reviewThreads: async () => [
          { id: "T_1", isResolved: false, path: "src/app.ts", author: "copilot" },
        ],
      }),
    });

    await watcher.sweep();
    expect(reviewItems()[0].summary).toMatch(/review comment from copilot on src\/app\.ts/);
  });

  it("raises one when a check fails", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prChecks: async () => [{ name: "build", status: "completed", conclusion: "failure" }],
      }),
    });

    await watcher.sweep();
    expect(reviewItems()[0].summary).toMatch(/check "build" failure/);
  });

  it("says nothing when nothing new happened", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({ store, bus, github: fakeGitHub() });
    expect(await watcher.sweep()).toEqual([]);
    expect(reviewItems()).toEqual([]);
  });

  it("ignores resolved and outdated threads, and passing checks", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prChecks: async () => [{ name: "build", status: "completed", conclusion: "success" }],
        reviewThreads: async () => [
          { id: "T_done", isResolved: true },
          { id: "T_old", isResolved: false, isOutdated: true },
        ],
      }),
    });
    expect(await watcher.sweep()).toEqual([]);
  });

  it("stays silent when a `gh` read fails — a false badge is worse than none", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prMergeState: async () => null,
        reviewThreads: async () => {
          throw new Error("gh exploded");
        },
      }),
    });
    expect(await watcher.sweep()).toEqual([]);
    expect(reviewItems()).toEqual([]);
  });

  it("skips PRs already recorded as merged/closed, and settles ones that just landed", async () => {
    await makeChat("c1", [{ ...REF, state: "merged" }]);
    let polled = 0;
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prMergeState: async () => {
          polled += 1;
          return { state: "open" as const };
        },
      }),
    });
    await watcher.sweep();
    // A chat with a year of landed PRs must not cost a `gh` call per PR per sweep.
    expect(polled).toBe(0);

    await makeChat("c2", [REF]);
    const settling = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ prMergeState: async () => ({ state: "merged" as const }) }),
    });
    await settling.sweep();
    expect((await store.getChat("c2"))?.prs[0].state).toBe("merged");
  });

  // The sweep settles PRs on chats that finished weeks ago, a batch at a time.
  // Stamping `updatedAt` there put every one of them back at the top of the
  // sidebar's Idle queue; the `attention-add` is how a landed PR gets reported.
  it("settling a PR does not bump the chat's updatedAt", async () => {
    const long_ago = Date.now() - 30 * 24 * 60 * 60 * 1000;
    await store.saveChat({
      ...(await makeChat("c3", [REF])),
      updatedAt: long_ago,
    });
    const settling = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ prMergeState: async () => ({ state: "merged" as const }) }),
    });
    await settling.sweep();

    const chat = await store.getChat("c3");
    expect(chat?.prs[0].state).toBe("merged");
    expect(chat?.prs[0].settledAt).toEqual(expect.any(Number));
    expect(chat?.updatedAt).toBe(long_ago);
  });
});

describe("PrReviewWatcher — dedup", () => {
  it("reports each thread, review and failing check EXACTLY once", async () => {
    // A badge that re-fires forever is worse than none: it trains the human to
    // ignore the badge, which is the very thing being fixed.
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prChecks: async () => [{ name: "build", status: "completed", conclusion: "failure" }],
        reviewThreads: async () => [{ id: "T_1", isResolved: false, author: "copilot" }],
        prReviewState: async () => ({
          requested: [],
          reported: [{ author: "copilot", state: "COMMENTED" }],
        }),
      }),
    });

    expect((await watcher.sweep()).length).toBe(1);
    expect((await watcher.sweep()).length).toBe(0);
    expect((await watcher.sweep()).length).toBe(0);
    expect(reviewItems().length).toBe(1);
  });

  it("fires again for the NEXT round — the failure this exists to catch", async () => {
    // "Fixed the comments, then went silent on the next round" is the exact
    // shape of the bug: round two must reach the human.
    await makeChat("c1", [REF]);
    let threads: Array<{ id: string; isResolved: boolean; author?: string }> = [
      { id: "T_1", isResolved: false, author: "copilot" },
    ];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ reviewThreads: async () => threads }),
    });

    expect((await watcher.sweep()).length).toBe(1);
    threads = [...threads, { id: "T_2", isResolved: false, author: "copilot" }];
    const second = await watcher.sweep();
    expect(second.length).toBe(1);
    expect(second[0].reasons.length).toBe(1);
    // Distinct ids, so the queue's dedup-by-id can't swallow the second round.
    const ids = reviewItems().map((i) => i.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("re-fires a check that flips from passing to failing", async () => {
    await makeChat("c1", [REF]);
    let conclusion = "success";
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prChecks: async () => [{ name: "build", status: "completed", conclusion }],
      }),
    });

    expect(await watcher.sweep()).toEqual([]);
    conclusion = "failure";
    expect((await watcher.sweep()).length).toBe(1);
    // …but not a second time for the same red build.
    expect(await watcher.sweep()).toEqual([]);
  });

  it("treats an unsubmitted (PENDING) review as no activity", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prReviewState: async () => ({ requested: [], reported: [{ author: "r", state: "PENDING" }] }),
      }),
    });
    expect(await watcher.sweep()).toEqual([]);
  });

  it("keeps dedup state per chat, so two chats each get told once", async () => {
    await makeChat("c1", [REF]);
    await makeChat("c2", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        reviewThreads: async () => [{ id: "T_1", isResolved: false }],
      }),
    });
    expect((await watcher.sweep()).map((r) => r.chatId).sort()).toEqual(["c1", "c2"]);
    expect(await watcher.sweep()).toEqual([]);
  });
});

describe("PrReviewWatcher — CI passed", () => {
  type Check = { name: string; status: string; conclusion?: string | null };
  const PENDING: Check[] = [
    { name: "build", status: "in_progress", conclusion: null },
    { name: "test", status: "completed", conclusion: "success" },
  ];
  const GREEN: Check[] = [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "test", status: "completed", conclusion: "skipped" },
  ];

  async function scripted(initial: Check[], sha = "abc") {
    await makeChat("owner", [REF]);
    const state = { checks: initial, sha };
    const sent: Array<{ text: string; parts?: MessagePart[] }> = [];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: {
        pollPrState: (repo, n) =>
          fakeGitHub({
            prChecks: async () => state.checks,
            patch: { headRefOid: state.sha },
          }).pollPrState(repo, n),
      },
      resume: async (_chatId, text, parts) => {
        sent.push({ text, parts });
      },
    });
    return { watcher, state, sent };
  }

  it("fires once when pending CI goes green, and wakes the owner to land it", async () => {
    const { watcher, state, sent } = await scripted(PENDING);
    expect(await watcher.sweep()).toEqual([]);
    state.checks = GREEN;

    const raised = await watcher.sweep();
    expect(raised).toHaveLength(1);
    expect(raised[0]!.reasons).toEqual(["CI passed (2 checks)"]);
    expect(reviewItems()[0]!.reviewKinds).toEqual(["passed"]);
    // Its own brief, not the "work this review round" one — there is nothing to address.
    expect(sent[0]!.parts?.[0]).toMatchObject({ kind: "brief", label: "PR #42 — CI passed" });
    expect(sent[0]!.text).toMatch(/watch_pr/);
    expect(sent[0]!.text).not.toMatch(/Work this review round/);

    expect(await watcher.sweep()).toEqual([]);
  });

  it("fires after a failure is fixed, including a re-run on the same sha", async () => {
    const { watcher, state } = await scripted(PENDING);
    await watcher.sweep();
    state.checks = [{ name: "build", status: "completed", conclusion: "failure" }];
    expect((await watcher.sweep())[0]!.reasons).toEqual(['check "build" failure']);
    state.checks = GREEN;
    expect((await watcher.sweep())[0]!.reasons).toEqual(["CI passed (2 checks)"]);
  });

  it("fires for a new head sha even if the pending window was never observed", async () => {
    const { watcher, state } = await scripted(PENDING);
    await watcher.sweep();
    state.checks = GREEN;
    expect(await watcher.sweep()).toHaveLength(1);
    state.sha = "def";
    expect(await watcher.sweep()).toHaveLength(1);
  });

  it("stays quiet on the first sighting of an already-green PR (server restart)", async () => {
    const { watcher, sent } = await scripted(GREEN);
    expect(await watcher.sweep()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("is not armed into firing: green at create_pr time is not news", async () => {
    const { watcher } = await scripted(GREEN);
    await watcher.arm("owner", REF);
    expect(await watcher.sweep()).toEqual([]);
  });

  it("never treats a PR with no checks as passing", async () => {
    const { watcher, state } = await scripted(PENDING);
    await watcher.sweep();
    state.checks = [];
    expect(await watcher.sweep()).toEqual([]);
  });

  it("uses the review-round prompt when the pass arrives bundled with a comment", async () => {
    await makeChat("owner", [REF]);
    let checks: Check[] = PENDING;
    let threads: Array<{ id: string; isResolved: boolean }> = [];
    const prompts: string[] = [];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ prChecks: async () => checks, reviewThreads: async () => threads }),
      resume: async (_c, text) => {
        prompts.push(text);
      },
    });
    await watcher.sweep();
    checks = GREEN;
    threads = [{ id: "T_1", isResolved: false }];
    await watcher.sweep();
    expect(prompts[0]).toMatch(/Work this review round/);
    expect(prompts[0]).toMatch(/CI passed/);
  });
});

describe("PrReviewWatcher — auto-resume", () => {
  it("asks for a re-review only where the project reviews its PRs", async () => {
    await makeChat("c1", [REF]);
    const promptOn = async (profile: "pr" | "review"): Promise<string> => {
      await store.saveProject({
        id: "p1", name: "P", repoPath: root, worktreeRoot: root, subApps: [], createdAt: 1,
        workflow: { profile },
      } as Project);
      let prompt = "";
      await new PrReviewWatcher({
        store,
        bus,
        github: fakeGitHub({
          prChecks: async () => [{ name: "build", status: "completed", conclusion: "failure" }],
        }),
        resume: async (_c, text) => void (prompt = text),
      }).sweep();
      return prompt;
    };
    expect(await promptOn("review")).toContain("request_review");
    const unreviewed = await promptOn("pr");
    expect(unreviewed).toContain("push your fixes");
    expect(unreviewed).not.toContain("request_review");
  });

  it("wakes ONLY the chat whose own `prs` carries the PR", async () => {
    // Chosen deliberately over blanket auto-resume: `Chat.prs` is the ownership
    // record, and waking unrelated chats about someone else's review round is
    // how an autonomy feature becomes a nuisance.
    await makeChat("owner", [REF]);
    await makeChat("bystander", []);
    const woken: string[] = [];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        reviewThreads: async () => [{ id: "T_1", isResolved: false, author: "copilot" }],
      }),
      resume: async (chatId) => {
        woken.push(chatId);
      },
    });

    await watcher.sweep();
    expect(woken).toEqual(["owner"]);
    // The bystander got neither a badge nor a nudge.
    expect(reviewItems().map((i) => i.chatId)).toEqual(["owner"]);
  });

  it("tells the woken chat what happened and how to work the round", async () => {
    await makeChat("owner", [REF]);
    const prompts: string[] = [];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        prChecks: async () => [{ name: "build", status: "completed", conclusion: "failure" }],
      }),
      resume: async (_chatId, text) => {
        prompts.push(text);
      },
    });

    await watcher.sweep();
    expect(prompts[0]).toMatch(/PR #42/);
    expect(prompts[0]).toMatch(/check "build" failure/);
    expect(prompts[0]).toMatch(/watch_pr/);
  });

  it("sends the nudge as a Dispatch brief, not as words the human typed", async () => {
    // It used to arrive as a bare user message, so the transcript showed the
    // human dictating the watcher's standing instructions to themselves. The
    // `brief` part is what makes the row render as "Dispatch → Claude".
    await makeChat("owner", [REF]);
    const sent: Array<{ text: string; parts?: MessagePart[] }> = [];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        reviewThreads: async () => [{ id: "T_1", isResolved: false, author: "copilot" }],
      }),
      resume: async (_chatId, text, parts) => {
        sent.push({ text, parts });
      },
    });

    await watcher.sweep();
    expect(sent[0]!.parts).toEqual([
      { kind: "brief", label: "PR #42 — new review activity", text: sent[0]!.text },
    ]);
    // The model must still receive exactly the prompt it always did: a lone
    // brief composes to its own text, so widening the seam changed the row, not
    // what was asked of the agent.
    expect(composeMessageText(sent[0]!.parts!)).toBe(sent[0]!.text);
  });

  it("badges but does NOT nudge a chat that's already mid-turn", async () => {
    // It's already working — very possibly inside watch_pr. Queuing a message
    // behind that helps nobody.
    await makeChat("owner", [REF]);
    const woken: string[] = [];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        reviewThreads: async () => [{ id: "T_1", isResolved: false }],
      }),
      resume: async (chatId) => {
        woken.push(chatId);
      },
      isBusy: () => true,
    });

    await watcher.sweep();
    expect(woken).toEqual([]);
    expect(reviewItems().length).toBe(1);
  });

  it("leaves the badge standing when the resume itself fails", async () => {
    await makeChat("owner", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({
        reviewThreads: async () => [{ id: "T_1", isResolved: false }],
      }),
      resume: async () => {
        throw new Error("no session");
      },
    });

    await watcher.sweep();
    expect(reviewItems().length).toBe(1);
    expect(
      events.some((e) => e.type === "notice" && /Could not resume this chat/.test(e.text)),
    ).toBe(true);
  });

  it("does nothing at all when no resume seam is wired", async () => {
    await makeChat("owner", [REF]);
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ reviewThreads: async () => [{ id: "T_1", isResolved: false }] }),
    });
    await expect(watcher.sweep()).resolves.toHaveLength(1);
  });
});

describe("PrReviewWatcher — arm", () => {
  // Review caught that `arm()` only called `stateFor`, which creates an EMPTY
  // state — so it was a no-op, and the first sweep after `create_pr` still
  // reported every pre-existing check, thread and review as brand-new activity.
  // Copilot reviews fast: on a busy repo the PR you just opened could badge you
  // for a comment that landed before the ref was even recorded.

  const NOISY = {
    prChecks: async () => [{ name: "build", status: "completed", conclusion: "failure" }],
    reviewThreads: async () => [
      { id: "T_1", isResolved: false, path: "src/app.ts", author: "copilot" },
    ],
    prReviewState: async () => ({
      requested: [],
      reported: [{ author: "copilot", state: "CHANGES_REQUESTED" }],
    }),
  };

  it("seeds the dedup state so the first sweep reports nothing pre-existing", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({ store, bus, github: fakeGitHub(NOISY) });

    await watcher.arm("c1", REF);
    await expect(watcher.sweep()).resolves.toEqual([]);
    expect(reviewItems()).toEqual([]);
  });

  it("still reports what happens AFTER arming", async () => {
    await makeChat("c1", [REF]);
    let threads = [{ id: "T_1", isResolved: false, path: "src/app.ts", author: "copilot" }];
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ ...NOISY, reviewThreads: async () => threads }),
    });

    await watcher.arm("c1", REF);
    // A SECOND thread lands after arming — the whole point is that this counts.
    threads = [
      ...threads,
      { id: "T_2", isResolved: false, path: "src/store.ts", author: "copilot" },
    ];

    const raised = await watcher.sweep();
    expect(raised).toHaveLength(1);
    expect(raised[0]!.reasons.join(" ")).toMatch(/src\/store\.ts/);
    // ...and the pre-existing one is not re-reported alongside it.
    expect(raised[0]!.reasons.join(" ")).not.toMatch(/src\/app\.ts/);
  });

  it("is best-effort — unreadable reads leave the old behaviour, not a throw", async () => {
    await makeChat("c1", [REF]);
    const boom = async () => {
      throw new Error("boom");
    };
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ prChecks: boom, reviewThreads: boom, prReviewState: boom }),
    });

    await expect(watcher.arm("c1", REF)).resolves.toBeUndefined();
  });

  it("does nothing when the ref carries no repo", async () => {
    await makeChat("c1", [REF]);
    const watcher = new PrReviewWatcher({ store, bus, github: fakeGitHub(NOISY) });
    await expect(watcher.arm("c1", { ...REF, repo: undefined })).resolves.toBeUndefined();
  });
});

/* ------------------------------------------------------ feeding the PR catalog */

describe("PrReviewWatcher — the PR catalog", () => {
  /** Clock-injected so the catalog's cadence can be stepped rather than waited. */
  function withRegistry(over: FakePrScript = {}, opts: { discover?: PRRef[] } = {}) {
    let now = 1_000_000;
    const registry = new PrRegistry({ store, bus, now: () => now });
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub(over),
      registry,
      now: () => now,
      discover: opts.discover
        ? async () => opts.discover!.map((ref) => ({ projectId: "p1", ref }))
        : undefined,
    });
    return { registry, watcher, advance: (ms: number) => (now += ms) };
  }

  it("records every poll it makes, so the catalog is a by-product of watching", async () => {
    await makeChat("c1", [REF]);
    const { registry, watcher } = withRegistry({
      prChecks: async () => [{ name: "build", status: "completed", conclusion: "failure" }],
    });

    await watcher.sweep();

    const rows = await registry.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: "octo/repo#42", chatId: "c1", projectId: "p1" });
    expect(rows[0]!.checks[0]).toMatchObject({ name: "build", conclusion: "failure" });
  });

  it("puts a brand-new PR in the catalog AND polls it on the same sweep", async () => {
    // Waiting a cadence it has no state to justify would leave a just-opened PR
    // missing from the list for as long as the backoff said.
    await makeChat("c1", [REF]);
    const { registry, watcher } = withRegistry();

    await watcher.sweep();

    expect((await registry.list())[0]!.lastPolledAt).toBeGreaterThan(0);
  });

  it("does not wake for a green the owner already saw through watch_pr", async () => {
    // watch_pr's polls keep the row un-due, so the sweep never polls it itself.
    // Once the row falls due the sweep must not mistake that old green for news:
    // the owner may have left the PR open on purpose, and this wake says "land it".
    await makeChat("c1", [REF]);
    let checks = [{ name: "build", status: "in_progress", conclusion: null as string | null }];
    const woken: string[] = [];
    let now = 1_000_000;
    const registry = new PrRegistry({ store, bus, now: () => now });
    const github = fakeGitHub({ prChecks: async () => checks, patch: { headRefOid: "abc" } });
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github,
      registry,
      now: () => now,
      resume: async (chatId) => {
        woken.push(chatId);
      },
    });

    await watcher.arm("c1", REF);
    checks = [{ name: "build", status: "completed", conclusion: "success" }];
    // What watch_pr's poll does: record the snapshot, leaving the row un-due.
    await registry.record((await github.pollPrState("octo/repo", 42))!, { chatId: "c1" });
    expect(await watcher.sweep()).toEqual([]);

    now += PR_POLL_HOT_MS;
    expect(await watcher.sweep()).toEqual([]);
    expect(woken).toEqual([]);
  });

  describe("across a server restart", () => {
    // Every install restarted the server, and every restart re-announced each
    // open PR's old reviews ("New activity on your PR #430: dispatch-review
    // commented") — waking week-old chats and reshuffling the sidebar. A fresh
    // watcher over the SAME store stands in for the restarted process.
    let threads: Array<{ id: string; isResolved: boolean; author?: string }>;
    const review = {
      prReviewState: async () => ({
        requested: [],
        reported: [{ author: "dispatch-review", state: "COMMENTED" }],
      }),
      reviewThreads: async () => threads,
      prChecks: async () => [{ name: "build", status: "completed", conclusion: "failure" }],
      patch: {
        reviewers: [{ login: "dispatch-review", kind: "bot" as const, state: "commented" as const }],
      },
    };

    function boot(now: { t: number }, woken: string[]) {
      const registry = new PrRegistry({ store, bus, now: () => now.t });
      return new PrReviewWatcher({
        store,
        bus,
        github: fakeGitHub(review),
        registry,
        now: () => now.t,
        resume: async (chatId) => {
          woken.push(chatId);
        },
      });
    }

    beforeEach(() => {
      threads = [{ id: "T1", isResolved: false, author: "dispatch-review" }];
    });

    for (const dueAtBoot of [false, true]) {
      it(`does not re-announce what the last process already told (row ${dueAtBoot ? "due" : "parked"} at boot)`, async () => {
        await makeChat("c1", [REF]);
        const now = { t: 1_000_000 };
        const first: string[] = [];
        expect(await boot(now, first).sweep()).toHaveLength(1);
        expect(first).toEqual(["c1"]);

        if (dueAtBoot) now.t += PR_POLL_HOT_MS;
        const woken: string[] = [];
        const restarted = boot(now, woken);
        expect(await restarted.sweep()).toEqual([]);
        now.t += PR_POLL_HOT_MS;
        expect(await restarted.sweep()).toEqual([]);
        expect(woken).toEqual([]);
      });
    }

    it("still reports what arrived WHILE the server was down", async () => {
      await makeChat("c1", [REF]);
      const now = { t: 1_000_000 };
      await boot(now, []).sweep();

      threads = [...threads, { id: "T2", isResolved: false, author: "dispatch-review" }];
      now.t += PR_POLL_HOT_MS;
      const woken: string[] = [];
      const got = await boot(now, woken).sweep();
      expect(got).toHaveLength(1);
      expect(got[0]!.reasons).toEqual(["review comment from dispatch-review"]);
      expect(woken).toEqual(["c1"]);
    });
  });

  it("honours the catalog's cadence — a parked PR is not re-polled every sweep", async () => {
    await makeChat("c1", [REF]);
    let polls = 0;
    const { watcher, advance } = withRegistry({
      prMergeState: async () => {
        polls += 1;
        return { state: "open" as const };
      },
    });

    await watcher.sweep();
    expect(polls).toBe(1);
    // Immediately again: nothing is due, so nothing is asked of GitHub.
    await watcher.sweep();
    expect(polls).toBe(1);
    // Once its turn comes round, it is polled again.
    advance(PR_POLL_HOT_MS);
    await watcher.sweep();
    expect(polls).toBe(2);
  });

  it("asks the catalog what's due exactly ONCE per sweep", async () => {
    // Both passes (owned PRs, then discovered ones) run off the same read. A
    // second `due()` here would re-read the entire roster file mid-sweep, which
    // is quadratic in the one dimension this feature grows in.
    await makeChat("c1", [REF]);
    let now = 1_000_000;
    const registry = new PrRegistry({ store, bus, now: () => now });
    let dueCalls = 0;
    const counting = {
      record: registry.record.bind(registry),
      track: registry.track.bind(registry),
      noteError: registry.noteError.bind(registry),
      snapshot: registry.snapshot.bind(registry),
      requestReviewAgent: registry.requestReviewAgent.bind(registry),
      claimReviewAgent: registry.claimReviewAgent.bind(registry),
      noteReviewChat: registry.noteReviewChat.bind(registry),
      notePolicy: registry.notePolicy.bind(registry),
      due: (t?: number) => {
        dueCalls += 1;
        return registry.due(t);
      },
    };
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub(),
      registry: counting,
      now: () => now,
      discover: async () => [{ projectId: "p1", ref: { ...REF, number: 99 } }],
    });

    await watcher.sweep();

    expect(dueCalls).toBe(1);
  });

  it("discovers open PRs no chat owns, and shows them unattributed", async () => {
    // Retiring the project-wide overlay must not lose sight of a human's PR or
    // a bot's — they are listed exactly as an `external` worktree is.
    const foreign: PRRef = { ...REF, number: 99, title: "somebody else's" };
    const { registry, watcher } = withRegistry({}, { discover: [foreign] });

    await watcher.sweep();

    const rows = await registry.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ number: 99, projectId: "p1" });
    expect(rows[0]!.chatId).toBeUndefined();
  });

  it("raises NO attention for a discovered PR — nobody owns it to wake", async () => {
    const foreign: PRRef = { ...REF, number: 99 };
    const { watcher } = withRegistry(
      { reviewThreads: async () => [{ id: "T_1", isResolved: false, author: "someone" }] },
      { discover: [foreign] },
    );

    expect(await watcher.sweep()).toEqual([]);
    expect(reviewItems()).toEqual([]);
  });

  it("does not let discovery orphan a PR a chat owns", async () => {
    await makeChat("c1", [REF]);
    // The same PR turns up in the project-wide sweep, which knows no chat.
    const { registry, watcher } = withRegistry({}, { discover: [REF] });

    await watcher.sweep();

    const rows = await registry.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.chatId).toBe("c1");
  });

  it("marks a row stale when the poll fails, rather than silently keeping old state", async () => {
    await makeChat("c1", [REF]);
    const { registry, watcher, advance } = withRegistry();
    await watcher.sweep();

    // Now GitHub goes dark.
    const dark = new PrReviewWatcher({
      store,
      bus,
      github: fakeGitHub({ prMergeState: async () => null }),
      registry,
    });
    advance(PR_POLL_HOT_MS);
    await dark.sweep();

    expect((await registry.list())[0]!.pollError).toContain("could not be read");
  });
});

describe("PrReviewWatcher — Dispatch's own reviewer", () => {
  const POLICY: ResolvedReviewAgent = {
    enabled: true,
    identity: "self",
    effort: "high",
    maxRounds: 2,
    rounds: DEFAULT_REVIEW_ROUNDS,
    post: true,
  };

  /** A watcher wired to a real registry, with the spawn recorded rather than run. */
  async function withReviewer(
    over: {
      github?: PrReviewGitHub;
      policy?: ResolvedReviewAgent | null;
      spawn?: () => Promise<{ chatId: string } | null>;
    } = {},
  ) {
    const spawned: Array<{ number: number; round: number }> = [];
    // One injected clock for both, because the registry's adaptive cadence is
    // what decides whether a PR is polled at all: two sweeps in the same
    // millisecond only ever look at it once, which would make a "does it spawn
    // twice" test pass for the wrong reason.
    const clock = { t: 1_000_000 };
    const now = () => clock.t;
    const registry = new PrRegistry({ store, bus, now });
    const watcher = new PrReviewWatcher({
      store,
      bus,
      now,
      github: over.github ?? fakeGitHub({ patch: { headRefOid: "sha-1" } }),
      registry,
      reviewAgent: {
        policyFor: async () => {
          const policy = over.policy === undefined ? POLICY : over.policy;
          return policy ? { policy } : null;
        },
        spawn: async ({ number, round }) => {
          spawned.push({ number, round });
          return over.spawn ? over.spawn() : { chatId: `review-${round}` };
        },
      },
    });
    return { registry, watcher, spawned, clock, tick: () => (clock.t += 20 * 60_000) };
  }

  it("spawns a reviewer when one has been asked for, and links the chat to the row", async () => {
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned } = await withReviewer();
    // The row has to exist before it can be asked — same rule as `noteWatched`.
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");

    await watcher.sweep();

    expect(spawned).toEqual([{ number: 42, round: 1 }]);
    const row = await store.getPrRecord("octo/repo#42");
    expect(row?.reviewAgent).toMatchObject({
      rounds: 1,
      reviewedSha: "sha-1",
      chatId: "review-1",
    });
    // The request is spent, not left standing — otherwise the next sweep reads
    // it as a fresh ask.
    expect(row?.reviewAgent?.requestedAt).toBeUndefined();
  });

  it("does not spawn a second reviewer while the first is still working", async () => {
    // The claim is written BEFORE the chat exists precisely for this: a review
    // takes minutes and the sweep comes round every 90 seconds.
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned, tick } = await withReviewer();
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");

    await watcher.sweep();
    tick();
    await watcher.sweep();
    tick();
    await watcher.sweep();

    expect(spawned.length).toBe(1);
  });

  it("re-arms on a push, because a review is only spent on the code it read", async () => {
    await makeChat("c1", [REF]);
    let head = "sha-1";
    const { registry, watcher, spawned, tick } = await withReviewer({
      github: {
        pollPrState: async (repo, number) => ({
          ...(await fakeGitHub().pollPrState(repo, number))!,
          headRefOid: head,
        }),
      },
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");
    await watcher.sweep();

    // A new head, and the author asks again after pushing the fix.
    head = "sha-2";
    tick();
    await watcher.sweep(); // records the new sha
    await registry.requestReviewAgent("octo/repo", 42, "c1");
    tick();
    await watcher.sweep();

    expect(spawned).toEqual([
      { number: 42, round: 1 },
      { number: 42, round: 2 },
    ]);
  });

  describe("nudgeReview — spawning on the request, not the next sweep", () => {
    it("spawns without a sweep, reading the head the author just pushed", async () => {
      // The order a fix round arrives in: push, then request_review at once.
      // The row still holds the head round 1 reviewed, so a claim made from it
      // would refuse as already reviewed. Only a fresh poll sees the new head.
      await makeChat("c1", [REF]);
      let head = "sha-1";
      const { registry, watcher, spawned } = await withReviewer({
        github: {
          pollPrState: async (repo, number) => ({
            ...(await fakeGitHub().pollPrState(repo, number))!,
            headRefOid: head,
          }),
        },
      });
      await registry.track(REF, { chatId: "c1", projectId: "p1" });
      await registry.requestReviewAgent("octo/repo", 42, "c1");
      await watcher.nudgeReview("octo/repo", 42, { chatId: "c1", projectId: "p1" });
      expect(spawned).toEqual([{ number: 42, round: 1 }]);
      await registry.notePostedReview("octo/repo", 42, { chatId: "review-1" });

      head = "sha-2";
      await registry.requestReviewAgent("octo/repo", 42, "c1");
      await watcher.nudgeReview("octo/repo", 42, { chatId: "c1", projectId: "p1" });

      expect(spawned).toEqual([
        { number: 42, round: 1 },
        { number: 42, round: 2 },
      ]);
    });

    it("a sweep poll that started before a push cannot roll the head back under a nudge", async () => {
      // `record` overwrites the head unconditionally. Unlocked, the order was:
      // the sweep's poll starts at sha-1, the author pushes sha-2 and the nudge
      // claims a round there, then the sweep's poll lands, puts the head back
      // to sha-1, and the login still in that old queue re-arms it. Result: a
      // second reviewer, on old code, while the real round runs.
      await makeChat("c1", [REF]);
      let head = "sha-1";
      let slow = true;
      let release!: () => void;
      let started!: () => void;
      const slowStarted = new Promise<void>((r) => (started = r));
      const reviewed: Array<string | undefined> = [];
      const queued = fakeGitHub({
        prReviewState: async () => ({ requested: ["dispatch-reviewer"], reported: [] }),
      });
      const { registry, watcher } = await withReviewer({
        policy: { ...POLICY, identity: "dedicated", login: "dispatch-reviewer" },
        github: {
          pollPrState: async (repo, number) => {
            // The head GitHub had when the poll STARTED, whenever it returns.
            const atStart = head;
            if (slow) {
              slow = false;
              started();
              await new Promise<void>((r) => (release = r));
            }
            return { ...(await queued.pollPrState(repo, number))!, headRefOid: atStart };
          },
        },
        spawn: async () => {
          reviewed.push((await store.getPrRecord("octo/repo#42"))?.reviewAgent?.reviewedSha);
          return { chatId: `review-${reviewed.length}` };
        },
      });
      await registry.track(REF, { chatId: "c1", projectId: "p1" });

      const sweep = watcher.sweep();
      await slowStarted;
      head = "sha-2";
      const nudge = watcher.nudgeReview("octo/repo", 42, { chatId: "c1", projectId: "p1" });
      await new Promise((r) => setTimeout(r, 20));
      release();
      await Promise.all([sweep, nudge]);

      // Rounds follow the code forward, never back to a head already superseded.
      expect(reviewed).toEqual(["sha-1", "sha-2"]);
    });

    it("drain waits for a nudge in flight, and one that lands after dispose spawns nothing", async () => {
      // `container` disposes then drains. A nudge the drain did not wait for
      // would spawn a reviewer chat against services being torn down.
      await makeChat("c1", [REF]);
      let release!: () => void;
      let started!: () => void;
      const pollStarted = new Promise<void>((r) => (started = r));
      const { registry, watcher, spawned } = await withReviewer({
        github: {
          pollPrState: async (repo, number) => {
            started();
            await new Promise<void>((r) => (release = r));
            return fakeGitHub({ patch: { headRefOid: "sha-1" } }).pollPrState(repo, number);
          },
        },
      });
      await registry.track(REF, { chatId: "c1", projectId: "p1" });
      await registry.requestReviewAgent("octo/repo", 42, "c1");

      void watcher.nudgeReview("octo/repo", 42, { chatId: "c1", projectId: "p1" });
      await pollStarted;
      watcher.dispose();
      let drained = false;
      const draining = watcher.drain().then(() => (drained = true));
      await new Promise((r) => setTimeout(r, 20));
      expect(drained).toBe(false);

      release();
      await draining;
      expect(spawned).toEqual([]);
    });

    it("does not poll GitHub for a project with no reviewer enabled", async () => {
      await makeChat("c1", [REF]);
      let polls = 0;
      const { registry, watcher, spawned } = await withReviewer({
        policy: { ...POLICY, enabled: false },
        github: {
          pollPrState: async (repo, number) => {
            polls++;
            return fakeGitHub().pollPrState(repo, number);
          },
        },
      });
      await registry.track(REF, { chatId: "c1", projectId: "p1" });
      await watcher.nudgeReview("octo/repo", 42, { chatId: "c1", projectId: "p1" });

      expect(polls).toBe(0);
      expect(spawned).toEqual([]);
    });
  });

  it("stops at maxRounds even while requests keep arriving", async () => {
    // The head-sha dedup only bounds this while the author stops pushing; a run
    // that never converges is the failure worth capping.
    await makeChat("c1", [REF]);
    let head = "sha-0";
    const { registry, watcher, spawned, tick } = await withReviewer({
      github: {
        pollPrState: async (repo, number) => ({
          ...(await fakeGitHub().pollPrState(repo, number))!,
          headRefOid: head,
        }),
      },
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });

    for (let i = 1; i <= 5; i++) {
      head = `sha-${i}`;
      tick();
      await watcher.sweep();
      await registry.requestReviewAgent("octo/repo", 42, "c1");
      tick();
      await watcher.sweep();
    }

    expect(spawned.length).toBe(POLICY.maxRounds);
  });

  it("sizes the cap to the diff under a dynamic policy, and raises it as the PR grows", async () => {
    // The failure this exists for: one fixed cap has to serve a typo fix and a
    // 4,000-line refactor. Tuned for the refactor it spends four reviews on the
    // typo; tuned for the typo the refactor strands mid-round-three.
    await makeChat("c1", [REF]);
    let head = "sha-0";
    let additions = 120;
    const { registry, watcher, spawned, tick } = await withReviewer({
      policy: {
        ...POLICY,
        rounds: { mode: "dynamic", base: 1, linesPerRound: 500, max: 4 },
      },
      github: {
        pollPrState: async (repo, number) => ({
          ...(await fakeGitHub().pollPrState(repo, number))!,
          headRefOid: head,
          additions,
          deletions: 0,
        }),
      },
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });

    // A 120-line diff is one round, whatever the static cap says.
    head = "sha-1";
    tick();
    await watcher.sweep();
    await registry.requestReviewAgent("octo/repo", 42, "c1");
    tick();
    await watcher.sweep();
    expect(spawned.length).toBe(1);
    expect((await store.getPrRecord("octo/repo#42"))?.reviewAgent?.maxRounds).toBe(1);

    // Spent: a push and a fresh request buy nothing while it stays small.
    head = "sha-2";
    tick();
    await watcher.sweep();
    await registry.requestReviewAgent("octo/repo", 42, "c1");
    tick();
    await watcher.sweep();
    expect(spawned.length).toBe(1);

    // Now the branch grows past two more brackets. The cap is recomputed every
    // sweep, so the extra rounds are earned there and then — no config edit, no
    // `extraRounds` grant.
    additions = 1200;
    head = "sha-3";
    tick();
    await watcher.sweep();
    expect((await store.getPrRecord("octo/repo#42"))?.reviewAgent?.maxRounds).toBe(3);
    await registry.requestReviewAgent("octo/repo", 42, "c1");
    tick();
    await watcher.sweep();
    expect(spawned).toEqual([
      { number: 42, round: 1 },
      { number: 42, round: 2 },
    ]);
  });

  it("falls back to the policy's `base` when the poll could not read the diff size", async () => {
    // Absent counts are not evidence of a small diff OR a big one. `base` is
    // the honest floor, and the next poll that knows raises it within a sweep.
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned } = await withReviewer({
      policy: {
        ...POLICY,
        rounds: { mode: "dynamic", base: 2, linesPerRound: 500, max: 8 },
      },
      github: {
        pollPrState: async (repo, number) => ({
          ...(await fakeGitHub().pollPrState(repo, number))!,
          headRefOid: "sha-1",
          additions: undefined,
          deletions: undefined,
        }),
      },
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");
    await watcher.sweep();

    expect(spawned.length).toBe(1);
    expect((await store.getPrRecord("octo/repo#42"))?.reviewAgent?.maxRounds).toBe(2);
  });

  it("spawns for a PR whose POLL isn't due — `watch_pr` must not starve the reviewer", async () => {
    // The bug this exists for, in full: every `watch_pr` poll lands in the
    // catalog, which re-arms `nextPollAt` to 30s out, and `watch_pr` polls every
    // 20s. So an author looping on it — which is exactly what the workflow tells
    // it to do the moment `create_pr` returns — held its own PR permanently
    // un-due, the sweep returned at the cadence gate every 90s pass, and no
    // reviewer was ever launched. The chat then waited on a review its own
    // waiting had suppressed. Seen on the-salesman#138: 13 minutes in
    // `watch_pr`, the reviewer in the queue throughout, merged unreviewed.
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned, clock } = await withReviewer();
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");

    // Stand in for that `watch_pr` poll: a snapshot recorded moments before the
    // sweep, which leaves the row fresh and therefore not due.
    const snap = (await fakeGitHub({ patch: { headRefOid: "sha-1" } }).pollPrState(
      "octo/repo",
      42,
    ))!;
    await registry.record(snap, { chatId: "c1" });
    expect(await registry.due(clock.t)).toEqual([]);

    await watcher.sweep();

    expect(spawned).toEqual([{ number: 42, round: 1 }]);
  });

  it("skips a draft, whose reviewers `create_pr` requested anyway", async () => {
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned } = await withReviewer({
      github: fakeGitHub({ patch: { headRefOid: "sha-1", isDraft: true } }),
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");

    await watcher.sweep();
    expect(spawned).toEqual([]);
  });

  it("triggers off GitHub's own queue when a reviewer login is configured", async () => {
    // The machine-account mode: nothing records a local request, the login just
    // appears in `requested` between one sweep and the next.
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned } = await withReviewer({
      policy: { ...POLICY, identity: "dedicated", login: "dispatch-reviewer" },
      github: fakeGitHub({
        patch: { headRefOid: "sha-1" },
        prReviewState: async () => ({ requested: ["dispatch-reviewer"], reported: [] }),
      }),
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });

    await watcher.sweep();
    expect(spawned).toEqual([{ number: 42, round: 1 }]);
  });

  it("ignores a queue that holds someone else", async () => {
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned } = await withReviewer({
      policy: { ...POLICY, identity: "dedicated", login: "dispatch-reviewer" },
      github: fakeGitHub({
        patch: { headRefOid: "sha-1" },
        prReviewState: async () => ({ requested: ["copilot"], reported: [] }),
      }),
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });

    await watcher.sweep();
    expect(spawned).toEqual([]);
  });

  it("spawns nothing when the project has not turned the reviewer on", async () => {
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned } = await withReviewer({
      policy: { ...POLICY, enabled: false },
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");

    await watcher.sweep();
    expect(spawned).toEqual([]);
  });

  it("keeps sweeping when the spawn fails, and leaves the round spent", async () => {
    // A failed spawn must not sink the sweep — it still has attention items to
    // raise and other PRs to poll. The spent round is the deliberate cost of
    // claiming before the chat exists; the alternative is unbounded spawning.
    await makeChat("c1", [REF]);
    const { registry, watcher, spawned } = await withReviewer({
      spawn: async () => {
        throw new Error("launcher exploded");
      },
    });
    await registry.track(REF, { chatId: "c1", projectId: "p1" });
    await registry.requestReviewAgent("octo/repo", 42, "c1");

    await expect(watcher.sweep()).resolves.toBeDefined();
    expect(spawned.length).toBe(1);
    const row = await store.getPrRecord("octo/repo#42");
    expect(row?.reviewAgent?.rounds).toBe(1);
    expect(row?.reviewAgent?.chatId).toBeUndefined();
  });
});

/* ---------------------------------------------------- a gh that never answers */

describe("PrReviewWatcher — one sweep at a time", () => {
  /** A watcher whose timer is ticked by hand and whose polls hang until released. */
  async function hung() {
    await makeChat("c1", [REF]);
    let polls = 0;
    const waiting: Array<() => void> = [];
    let tick!: () => void;
    const answer = fakeGitHub({ prReviewState: async () => ({ requested: [], reported: [{ author: "ann", state: "COMMENTED" }] }) });
    const watcher = new PrReviewWatcher({
      store,
      bus,
      github: {
        pollPrState: async (repo, number) => {
          polls += 1;
          await new Promise<void>((r) => waiting.push(r));
          return answer.pollPrState(repo, number);
        },
      },
      setTimer: (fn) => (tick = fn),
      clearTimer: () => {},
    });
    watcher.start();
    return { watcher, tick: () => tick(), polls: () => polls, release: () => waiting.splice(0).forEach((r) => r()) };
  }

  it("does not stack a new sweep on every tick behind one that is stuck", async () => {
    const h = await hung();
    h.tick();
    await vi.waitFor(() => expect(h.polls()).toBe(1));
    const list = vi.spyOn(store, "listChats");
    for (let i = 0; i < 5; i++) h.tick();
    // A caller asking for a sweep meanwhile gets the running one's answer.
    const joined = h.watcher.sweep();
    expect(list).not.toHaveBeenCalled();
    h.release();
    expect(await joined).toHaveLength(1);
    expect(h.polls()).toBe(1);

    h.tick(); // and the next tick is a real sweep again
    await vi.waitFor(() => expect(h.polls()).toBe(2));
    h.release();
    await h.watcher.drain();
  });

  it("raises nothing from an answer that arrives after shutdown began", async () => {
    const h = await hung();
    const sweep = h.watcher.sweep();
    await vi.waitFor(() => expect(h.polls()).toBe(1));
    h.watcher.dispose();
    h.release();
    expect(await sweep).toEqual([]);
    expect(reviewItems()).toEqual([]);
  });
});
