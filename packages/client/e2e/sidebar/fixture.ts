/**
 * The world the sidebar characterisation runs in: four projects, one of them holding
 * a chat in every state the list can draw. Plain data, no behaviour.
 *
 * Apart from the composer's fixture because that one is chosen to say little in the
 * sidebar, and apart from `src/lib/mock.ts` because that one changes whenever a new
 * screen needs a row. A recording must not move when either does.
 *
 * Every time is absolute, and the page's clock is stopped at {@link NOW} (./rig.ts), so
 * "3h" in a recording is a fact about the code and not about when it ran.
 */
import type {
  AttentionItem,
  BranchInfo,
  Chat,
  ChatMessage,
  GitStatus,
  Project,
  ProjectActivity,
  ProjectMemory,
  ProjectPulse,
  PrRosterRow,
  RunnerRow,
  SchedulerSnapshot,
} from "@dispatch/shared";

/** 2026-01-05 12:00 UTC. What the page thinks the time is until a step moves it on. */
export const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export const PROJECT_ID = "proj";
export const OTHER_ID = "other";
export const EMPTY_ID = "empty";
/** Dispatch's own id for the chat that belongs to no repo (shared/src/global-chat.ts). */
export const GLOBAL_ID = "__global__";
export const REPO = "C:/work/sidebar-fixture";
export const WORKTREE = "C:/work/worktrees/alpha";
const GH = "acme/app";

/* ------------------------------------------------------------------- chats */

/** One of everything folded under it: two rounds of review, one reviewer too old to
 *  name its PR, and a spawned chat with a reviewer of its own. All of it at rest. */
export const ALPHA = "chat_alpha";
export const ALPHA_FIRST_ROUND = "chat_alpha_r1";
export const ALPHA_SECOND_ROUND = "chat_alpha_r2";
export const ALPHA_OLD_REVIEW = "chat_alpha_r0";
export const ALPHA_HELPER = "chat_alpha_helper";
export const ALPHA_HELPER_REVIEW = "chat_alpha_helper_r1";
/** At rest itself, with work going on two levels down and two idle children beside it. */
export const BRAVO = "chat_bravo";
export const BRAVO_WORKER = "chat_bravo_worker";
export const BRAVO_WORKER_REVIEW = "chat_bravo_worker_r1";
export const BRAVO_FINISHED = "chat_bravo_finished";
export const BRAVO_UNSTARTED = "chat_bravo_unstarted";
export const CHARLIE = "chat_charlie";
export const DELTA = "chat_delta";
export const ECHO = "chat_echo";
export const FOXTROT = "chat_foxtrot";
export const GOLF = "chat_golf";
export const HOTEL = "chat_hotel";
export const INDIA = "chat_india";
/** At rest itself, with a question open in a chat folded under it. */
export const JULIET = "chat_juliet";
export const JULIET_ASKER = "chat_juliet_asker";
export const JULIET_QUIET = "chat_juliet_quiet";
export const KILO = "chat_kilo";
export const LIMA = "chat_lima";
export const MIKE = "chat_mike";
export const NOVEMBER = "chat_november";
export const OSCAR = "chat_oscar";
/** Held back by the load cap until somebody asks for them. */
export const PAPA = "chat_papa";
export const PAPA_HELPER = "chat_papa_helper";
export const QUEBEC = "chat_quebec";

export const TITLE: Record<string, string> = {
  [ALPHA]: "Alpha parent",
  [ALPHA_FIRST_ROUND]: "review: #101 first round",
  [ALPHA_SECOND_ROUND]: "review: #101 second round",
  [ALPHA_OLD_REVIEW]: "review: before PRs were named",
  [ALPHA_HELPER]: "**fix**: Alpha helper",
  [ALPHA_HELPER_REVIEW]: "review: #102",
  [BRAVO]: "Bravo busy below",
  [BRAVO_WORKER]: "Bravo worker",
  [BRAVO_WORKER_REVIEW]: "review: #103",
  [BRAVO_FINISHED]: "Bravo finished helper",
  [BRAVO_UNSTARTED]: "Bravo unstarted helper",
  [CHARLIE]: "Charlie running",
  [DELTA]: "Delta landed",
  [ECHO]: "Echo question",
  [FOXTROT]: "Foxtrot failed",
  [GOLF]: "**docs**: Golf nightly",
  [HOTEL]: "Hotel writes a skill",
  [INDIA]: "India unstarted",
  [JULIET]: "Juliet asked below",
  [JULIET_ASKER]: "Juliet asker",
  [JULIET_QUIET]: "Juliet quiet",
  [KILO]: "Kilo with a title that is far too long to fit in a column this narrow",
  [LIMA]: "Lima unknown purpose",
  [MIKE]: "Mike elsewhere",
  [NOVEMBER]: "November elsewhere",
  [OSCAR]: "Oscar everywhere",
  [PAPA]: "Papa from last month",
  [PAPA_HELPER]: "Papa helper",
  [QUEBEC]: "Quebec from last month",
};

export const chat = (id: string, hours: number, more: Partial<Chat> = {}): Chat =>
  ({
    id,
    projectId: PROJECT_ID,
    title: TITLE[id] ?? id,
    sessionId: `sess_${id}`,
    harness: "claude",
    worktrees: [],
    prs: [],
    status: "idle",
    createdAt: NOW - (hours + 1) * HOUR,
    updatedAt: NOW - hours * HOUR,
    ...more,
  }) as Chat;

const pr = (number: number, more = {}) => ({
  number,
  repo: GH,
  url: `https://github.com/${GH}/pull/${number}`,
  branch: `pr-${number}`,
  state: "open" as const,
  ...more,
});
const spawnedBy = (parent: string): Partial<Chat> => ({
  parentChatId: parent,
  purpose: { kind: "spawned", label: `Spawned by chat ${parent}` },
});
export const reviewerOf = (number: number): Partial<Chat> => ({
  reviewOf: `${GH}#${number}`,
  purpose: { kind: "pr:review", label: `Reviewing PR #${number} in ${GH}` },
});
/** Created and never used: what files a chat under "New". */
const UNSTARTED: Partial<Chat> = { sessionId: undefined };

export const CHATS: Chat[] = [
  chat(ALPHA, 1, { prs: [pr(101)] }),
  chat(ALPHA_FIRST_ROUND, 3, reviewerOf(101)),
  chat(ALPHA_SECOND_ROUND, 2, reviewerOf(101)),
  chat(ALPHA_OLD_REVIEW, 30, { parentChatId: ALPHA, purpose: { kind: "pr:review", label: "Reviewing a pull request" } }),
  chat(ALPHA_HELPER, 4, { ...spawnedBy(ALPHA), prs: [pr(102)] }),
  chat(ALPHA_HELPER_REVIEW, 5, reviewerOf(102)),

  chat(BRAVO, 6),
  chat(BRAVO_WORKER, 7, { ...spawnedBy(BRAVO), status: "running", prs: [pr(103)] }),
  chat(BRAVO_WORKER_REVIEW, 8, { ...reviewerOf(103), status: "waiting" }),
  chat(BRAVO_FINISHED, 9, { ...spawnedBy(BRAVO), status: "done" }),
  chat(BRAVO_UNSTARTED, 10, { ...spawnedBy(BRAVO), ...UNSTARTED }),

  chat(CHARLIE, 11, { status: "running" }),
  chat(DELTA, 12, { prs: [pr(90, { state: "merged", settledAt: NOW - 12 * HOUR })], lastUserMessageAt: NOW - 13 * HOUR }),
  chat(ECHO, 13, { status: "awaiting-input" }),
  chat(FOXTROT, 14, { status: "failed" }),
  chat(GOLF, 15, { purpose: { kind: "schedule:run", label: "Nightly docs" } }),
  chat(HOTEL, 16, { status: "queued", purpose: { kind: "config:skills", label: "Writing a skill" } }),
  chat(INDIA, 17, UNSTARTED),
  chat(JULIET, 18),
  chat(JULIET_ASKER, 19, { ...spawnedBy(JULIET), status: "awaiting-input" }),
  chat(JULIET_QUIET, 20, spawnedBy(JULIET)),
  chat(KILO, 50),
  chat(LIMA, 24 * 9, { status: "done", purpose: { kind: "something:else", label: "Something else" } }),

  chat(MIKE, 21, { projectId: OTHER_ID }),
  chat(NOVEMBER, 22, { projectId: OTHER_ID, status: "running" }),
  chat(OSCAR, 23, { projectId: GLOBAL_ID }),
];

/** What the server answers when a project is asked for past the cap, on top of the above. */
export const OLDER: Chat[] = [
  chat(PAPA, 24 * 30),
  chat(PAPA_HELPER, 24 * 31, spawnedBy(PAPA)),
  chat(QUEBEC, 24 * 32),
];

/** Two rows each; the reply is how the rig knows whose transcript is on screen. */
export const messages = (chatId: string): ChatMessage[] =>
  [
    { kind: "user", text: `First message to ${chatId}.`, origin: "human" },
    { kind: "assistant", text: `A reply in ${chatId}.` },
  ].map((m, n) => ({ id: `${chatId}_${n}`, chatId, ts: NOW - HOUR + n * MINUTE, turn: 1, ...m })) as unknown as ChatMessage[];

/* ---------------------------------------------------------------- projects */

export const PROJECTS: Project[] = [
  {
    id: PROJECT_ID,
    name: "Sidebar fixture",
    repoPath: REPO,
    worktreeRoot: "C:/work/worktrees",
    defaultBranch: "main",
    createdAt: NOW - 400 * HOUR,
    subApps: [
      { id: "game", name: "Game client", path: "." },
      { id: "metrics-server", name: "Metrics", path: "." },
      { id: "studio-director", name: "Studio", path: "." },
      { id: "docs", name: "Docs site", path: "." },
    ],
  },
  {
    id: OTHER_ID,
    name: "Other repo",
    repoPath: "C:/work/other-repo",
    worktreeRoot: "C:/work/worktrees",
    defaultBranch: "main",
    createdAt: NOW - 300 * HOUR,
    subApps: [],
  },
  {
    id: EMPTY_ID,
    name: "Empty repo",
    repoPath: "C:/work/empty-repo",
    worktreeRoot: "C:/work/worktrees",
    defaultBranch: "main",
    createdAt: NOW - 200 * HOUR,
    subApps: [],
  },
  {
    id: GLOBAL_ID,
    name: "Global",
    repoPath: "C:/work/global",
    worktreeRoot: "C:/work/global",
    defaultBranch: "main",
    createdAt: NOW - 500 * HOUR,
    subApps: [],
  },
] as unknown as Project[];

export const BRANCHES: Record<string, BranchInfo[]> = {
  [PROJECT_ID]: [
    { name: "main", isCurrent: true, worktreePath: REPO, lastCommitAt: NOW - 2 * HOUR },
    { name: "feature/alpha", worktreePath: WORKTREE, lastCommitAt: NOW - 5 * HOUR },
    { name: "fix/bare", lastCommitAt: NOW - 70 * HOUR },
  ],
};

const run = (id: string, subAppId: string, more: Partial<RunnerRow>): RunnerRow =>
  ({
    id,
    projectId: PROJECT_ID,
    subAppId,
    branch: "main",
    worktreePath: REPO,
    startedAt: NOW - 3 * HOUR,
    ...more,
  }) as RunnerRow;

/** "Docs site" has never been run. */
export const RUNNERS: RunnerRow[] = [
  run("run_game", "game", { status: "running", port: 4321, url: "http://localhost:4321" }),
  run("run_metrics", "metrics-server", { status: "crashed", exitCode: 1 }),
  run("run_studio", "studio-director", { status: "crashed", exitCode: null, exitSignal: "SIGKILL" }),
];
export const runner = run;

/* ----------------------------------------------------- what the rows report */

const record = (number: number, chatId: string, reviewAgent: Partial<PrRosterRow["reviewAgent"]>): PrRosterRow =>
  ({
    key: `${GH}#${number}`,
    repo: GH,
    number,
    url: `https://github.com/${GH}/pull/${number}`,
    title: `Pull request ${number}`,
    branch: `pr-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    labels: [],
    hold: false,
    mergeable: null,
    reviewDecision: null,
    reviewers: [],
    threads: [],
    checks: [],
    chatId,
    lastChangedAt: NOW - 2 * HOUR,
    reviewAgent: { rounds: 1, ...reviewAgent },
  }) as unknown as PrRosterRow;
export const prRecord = record;

export const PRS: PrRosterRow[] = [
  record(101, ALPHA, {
    rounds: 2,
    chatId: ALPHA_SECOND_ROUND,
    postedAt: NOW - 2 * HOUR,
    findings: 0,
    postedEvent: "COMMENT",
    pastRounds: [{ chatId: ALPHA_FIRST_ROUND, postedAt: NOW - 3 * HOUR, findings: 3, postedEvent: "REQUEST_CHANGES" }],
  } as Partial<PrRosterRow["reviewAgent"]>),
  record(102, ALPHA_HELPER, {
    chatId: ALPHA_HELPER_REVIEW,
    postedAt: NOW - 5 * HOUR,
    findings: 1,
    postedEvent: "COMMENT",
  }),
  record(103, BRAVO_WORKER, { chatId: BRAVO_WORKER_REVIEW }),
];

/** Milliseconds of agent time. A chat that never ran is absent. */
export const RUNTIME: Record<string, number> = {
  [ALPHA]: 754_000,
  [ALPHA_FIRST_ROUND]: 95_000,
  [ALPHA_HELPER]: 3_720_000,
  [BRAVO_WORKER]: 600_000,
  [BRAVO_WORKER_REVIEW]: 61_000,
  [CHARLIE]: 42_000,
  [KILO]: 7_200_000,
};

/** A chat holding nothing is absent. Alpha can be reaped in one click; Charlie is mid-turn. */
export const PROCESSES: Record<string, { session: number; shells: number }> = {
  [ALPHA]: { session: 3, shells: 1 },
  [ALPHA_HELPER]: { session: 2, shells: 0 },
  [CHARLIE]: { session: 1, shells: 0 },
  [GOLF]: { session: 0, shells: 1 },
};

export const SCHEDULER: SchedulerSnapshot = {
  paused: null,
  projectPauses: {},
  chatPauses: {},
  cap: 4,
  lent: 0,
  running: [],
  queued: [],
};

export const askItem = (chatId: string, kind: "question" | "permission" = "question"): AttentionItem => ({
  id: `ask_${chatId}`,
  chatId,
  kind,
  summary: `${TITLE[chatId]} asks`,
  projectId: PROJECT_ID,
  createdAt: NOW - HOUR,
});
export const ATTENTION: AttentionItem[] = [
  askItem(ECHO),
  askItem(JULIET_ASKER, "permission"),
  // Not something to answer, so it must not light the dot on its row.
  { ...askItem(DELTA), id: "done_delta", kind: "done" },
];

const changed = (path: string) => ({ path, status: "modified" as const, staged: false });
export const GIT_STATUS: GitStatus = {
  repoPath: REPO,
  branch: "main",
  detached: false,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: [changed("a.ts"), changed("b.ts")],
  untracked: [changed("c.ts")],
  conflicted: [],
} as GitStatus;

export const MEMORIES: ProjectMemory[] = ["first-fact", "second-fact"].map((name) => ({
  projectId: PROJECT_ID,
  name,
  description: name,
  type: "project",
  body: name,
  file: `${name}.md`,
}));

export const OWNER = { enabled: false, configured: false, firstRunDismissed: true, user: null };
/** Signed in, and may only look. */
export const VIEWER = {
  enabled: true,
  configured: true,
  firstRunDismissed: true,
  user: { id: "viewer", username: "viewer", displayName: "Viewer", role: "viewer" },
};

/** What a project's Home page reads. Small: the suites here record the sidebar beside it, not the page. */
export const pulse = (projectId: string): ProjectPulse => {
  const area = { path: "src", rest: false, additions: 40, deletions: 8, commits: 1, lastTs: NOW - 2 * HOUR, meanTs: NOW - 2 * HOUR };
  return {
    projectId,
    ref: "main",
    commits: [{ sha: "a1b2c3d", ts: NOW - 2 * HOUR, subject: "feat: something landed", author: "Sam", additions: 40, deletions: 8, files: 3 }],
    prs: [],
    areas: { "24h": [area], "7d": [area], "30d": [area] },
    computedAt: NOW,
  };
};
export const ACTIVITY: ProjectActivity = {
  from: NOW - 7 * 24 * HOUR,
  to: NOW,
  series: {
    buckets: [NOW - 2 * HOUR],
    bucket: "hour",
    series: [{ key: ALPHA, label: ALPHA, values: [3], total: 3 }],
    total: 3,
    truncated: 0,
  },
};
