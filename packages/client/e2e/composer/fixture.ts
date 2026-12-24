/**
 * The world the composer characterisation runs in: one project, a handful of
 * chats, two providers, a few accounts. Plain data, no behaviour.
 *
 * Built here rather than borrowed from `src/lib/mock.ts`: that fixture exists to
 * make a screenshot look like a busy week, so people change it whenever a new
 * screen needs a row. A recording of the composer must not move when they do.
 *
 * Chat timestamps are relative (the sidebar prints "3h ago"); transcript rows
 * are fixed, because a transcript prints clock times.
 */
import type {
  AgentConfig,
  AttentionItem,
  Chat,
  ChatMessage,
  ModeConfig,
  ModelOption,
  Persona,
  PermissionRequest,
  Project,
  SlashCommandCatalog,
  SubscriptionStatus,
} from "@dispatch/shared";

const now = Date.now();
const hoursAgo = (h: number) => now - h * 3_600_000 - 1_800_000;
/** 2026-01-05 12:00 UTC — every transcript row is offset from here. */
const ROW_TS = Date.UTC(2026, 0, 5, 12, 0, 0);

export const PROJECT_ID = "proj";
export const REPO = "C:/work/composer-fixture";
export const WORKTREE = "C:/work/worktrees/alpha";

/** Pinned mode, effort and model; has a worktree. The chat most steps run in. */
export const ALPHA = "chat_alpha";
/** Nothing pinned, no worktree: every control shows what it inherits. */
export const BRAVO = "chat_bravo";
/** A turn is running. */
export const CHARLIE = "chat_charlie";
/** Runs as a custom agent. */
export const DELTA = "chat_delta";
/** Has an open question. */
export const ECHO = "chat_echo";
/** Has another open question, so a tap can cross from one chat to the next. */
export const FOXTROT = "chat_foxtrot";

export const TITLE: Record<string, string> = {
  [ALPHA]: "Alpha pinned",
  [BRAVO]: "Bravo unpinned",
  [CHARLIE]: "Charlie running",
  [DELTA]: "Delta agent",
  [ECHO]: "Echo question",
  [FOXTROT]: "Foxtrot question",
};

export const PROJECTS: Project[] = [
  {
    id: PROJECT_ID,
    name: "Composer fixture",
    repoPath: REPO,
    worktreeRoot: "C:/work/worktrees",
    defaultBranch: "main",
    createdAt: hoursAgo(400),
    subApps: [],
  } as unknown as Project,
];

export const MODES: ModeConfig[] = [
  { id: "plan", name: "Plan", permissionMode: "plan", scope: "global" },
  { id: "auto", name: "Auto", permissionMode: "acceptEdits", scope: "global" },
  { id: "edit", name: "Edit", permissionMode: "default", scope: "global" },
  { id: "careful", name: "Careful reviewer", permissionMode: "plan", scope: "global" },
] as ModeConfig[];

export const AGENTS: AgentConfig[] = [
  { id: "build", name: "Builder", instructions: "Build.", permissionMode: "default", scope: "global" },
  {
    id: "elsewhere",
    name: "Other project only",
    instructions: "Never listed here.",
    permissionMode: "default",
    scope: "project",
    projectId: "some-other-project",
  },
] as AgentConfig[];

const chat = (id: string, hours: number, more: Partial<Chat>): Chat =>
  ({
    id,
    projectId: PROJECT_ID,
    title: TITLE[id],
    sessionId: `sess_${id}`,
    harness: "claude",
    worktrees: [],
    prs: [],
    status: "idle",
    createdAt: hoursAgo(hours + 1),
    updatedAt: hoursAgo(hours),
    ...more,
  }) as Chat;

export const CHATS: Chat[] = [
  chat(ALPHA, 1, { modeId: "edit", effort: "high", model: "sonnet", worktrees: [WORKTREE] }),
  chat(BRAVO, 2, {}),
  chat(CHARLIE, 3, { modeId: "auto", effort: "medium", model: "opus[1m]", status: "running" }),
  chat(DELTA, 4, { modeId: "plan", effort: "low", agentId: "build" }),
  chat(ECHO, 5, { modeId: "edit", effort: "high", model: "sonnet", status: "awaiting-input" }),
  chat(FOXTROT, 6, { modeId: "edit", effort: "high", model: "sonnet", status: "awaiting-input" }),
];

export const MODELS: Record<string, ModelOption[]> = {
  claude: [
    { value: "default", label: "Default", hint: "recommended", resolvedModel: "claude-opus[1m]" },
    { value: "opus[1m]", label: "Opus", hint: "deepest", description: "For the hard ones" },
    { value: "sonnet", label: "Sonnet", hint: "balanced", description: "For most things" },
    { value: "haiku", label: "Haiku", hint: "fast" },
  ],
  codex: [
    { value: "gpt-large", label: "GPT Large", hint: "deepest" },
    { value: "gpt-small", label: "GPT Small", hint: "fast" },
  ],
};

const capabilities = (efforts: string[]) => ({
  efforts,
  toolPermissions: true,
  questions: true,
  subagents: true,
  skills: true,
  compaction: true,
  fork: true,
  usageLimits: true,
  liveModelSwitch: true,
  livePermissionSwitch: true,
});

const descriptor = (id: string, label: string) => ({
  id,
  label,
  shortLabel: label,
  fallbackModels: MODELS[id] ?? [],
  efforts: ["low", "medium", "high"],
  subagents: true,
  skillsDir: ".agents",
  account: { configDirEnv: "X", defaultConfigDir: ".x", loginFile: "login", loginCommand: `${id} login` },
});

const claude = {
  kind: "claude",
  descriptor: descriptor("claude", "Claude Code"),
  runtime: { version: "9.9.9", source: "installed", available: true },
  login: { checked: true, loggedIn: true },
  capabilities: capabilities(["low", "medium", "high", "xhigh", "max"]),
};
const codex = {
  kind: "codex",
  descriptor: descriptor("codex", "Codex"),
  runtime: { version: "1.2.3", source: "installed", available: true },
  login: { checked: true, loggedIn: true },
  capabilities: capabilities(["low", "medium", "high"]),
};
const goose = {
  kind: "goose",
  descriptor: descriptor("goose", "Goose"),
  runtime: { source: "missing", available: false },
  capabilities: capabilities(["low", "medium", "high"]),
};

export const HARNESSES = [claude, codex, goose];
/** The same machine with Claude's provider plugin switched off. */
export const HARNESSES_WITHOUT_CLAUDE = [codex, goose];

const account = (
  id: string,
  name: string,
  provider: string,
  more: Partial<SubscriptionStatus>,
): SubscriptionStatus =>
  ({
    id,
    name,
    provider,
    resolvedConfigDir: `C:/Users/me/.${id}`,
    dirExists: true,
    loggedIn: true,
    isDefault: false,
    atDefaultDir: false,
    login: { checked: true, loggedIn: true },
    ...more,
  }) as SubscriptionStatus;

export const ACCOUNTS: SubscriptionStatus[] = [
  account("personal", "Personal", "claude", { isDefault: true, atDefaultDir: true }),
  account("work", "Work", "claude", {}),
  account("expired", "Expired", "claude", { loggedIn: false }),
  account("codex-default", "Codex", "codex", { isDefault: true, atDefaultDir: true, implicit: true }),
];

export const SETTINGS = { defaultSendMode: "steer" };

export const PERSONAS: Persona[] = [
  { id: "product-owner", name: "Product owner", scope: "global", instructions: "Own the product." },
  { id: "sceptic", name: "Sceptic", scope: "project", instructions: "Doubt it." },
];

export const COMMANDS: SlashCommandCatalog = {
  builtinsKnown: true,
  commands: [
    { name: "compact", description: "Summarise the context", argumentHint: "<focus>", source: "builtin", aliases: [] },
    { name: "review", description: "Review a pull request", source: "project", aliases: [] },
    { name: "release", description: "Cut a release", source: "global", aliases: ["ship"] },
    { name: "investigate-logs", description: "Read the server log", source: "shipped", aliases: [] },
  ],
};

const row = (chatId: string, n: number, more: Record<string, unknown>): ChatMessage =>
  ({ id: `${chatId}_${n}`, chatId, ts: ROW_TS + n * 60_000, turn: 1, ...more }) as unknown as ChatMessage;

const questionId = (chatId: string) => `perm_${chatId}`;

const question = (chatId: string) => ({
  questions: [
    {
      header: "Choice",
      question: `Which way should ${TITLE[chatId]} go?`,
      options: [{ label: "Left" }, { label: "Right" }],
    },
  ],
});

/**
 * Two rows each, the assistant's stamped with an effort. Delta's differs from
 * its pin on purpose: that is what draws the "running at" disclosure.
 */
export const MESSAGES: Record<string, ChatMessage[]> = Object.fromEntries(
  CHATS.map((c) => [
    c.id,
    [
      row(c.id, 1, { kind: "user", text: `First message to ${c.title}.`, origin: "human" }),
      row(c.id, 2, {
        kind: "assistant",
        text: `A reply in ${c.title}.`,
        effort: c.id === DELTA ? "high" : c.effort,
      }),
      ...(c.id === ECHO || c.id === FOXTROT
        ? [
            row(c.id, 3, {
              kind: "permission",
              requestId: questionId(c.id),
              toolName: "AskUserQuestion",
              displayName: "Question",
              decision: "pending",
              input: question(c.id),
            }),
          ]
        : []),
    ],
  ]),
);

export const PERMISSIONS: PermissionRequest[] = [ECHO, FOXTROT].map((chatId) => ({
  id: questionId(chatId),
  chatId,
  toolName: "AskUserQuestion",
  displayName: "Question",
  input: question(chatId),
  createdAt: ROW_TS,
}));

/** `n` past the first makes a LATER question on the same chat. */
export const askItem = (chatId: string, n = 1): AttentionItem =>
  ({
    id: `ask_${chatId}_${n}`,
    chatId,
    kind: "question",
    summary: `Question ${n} in ${TITLE[chatId]}`,
    projectId: PROJECT_ID,
    permissionRequestId: questionId(chatId),
    createdAt: hoursAgo(2) + n,
  }) as AttentionItem;

export const ATTENTION: AttentionItem[] = [askItem(ECHO), askItem(FOXTROT)];

const entry = (name: string, kind: "file" | "directory") => ({
  name,
  path: `${WORKTREE}/${name}`,
  kind,
  size: kind === "file" ? 1200 : null,
  // Never this year: the picker drops the year from a date in the current one, so a
  // recording made with it would stop matching in January.
  modifiedAt: Date.UTC(2020, 0, 5, 12),
  createdAt: Date.UTC(2020, 0, 5, 12),
  accessedAt: null,
  ext: kind === "file" ? name.slice(name.lastIndexOf(".") + 1) : "",
  hidden: false,
});

/** What the file picker lists: a WINDOWS server, so inserted paths need converting. */
export const FS_ROOTS = {
  platform: "win32",
  roots: [{ path: "C:/", label: "C:", kind: "drive" }],
  home: "C:/Users/me",
};
export const fsListing = (path: string) => ({
  path,
  parent: path.slice(0, path.lastIndexOf("/")) || null,
  entries: [entry("src", "directory"), entry("notes.md", "file"), entry("todo.txt", "file")],
  truncated: false,
  total: 3,
  repoRoot: null,
});

/** 24×16 solid-colour PNG, so a thumbnail paints something without a fixture file. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAIAAACDRijCAAAAGklEQVR4nGNwa7pDFcQwatCoQaMGjRpEGQIAp7R2H4ku1boAAAAASUVORK5CYII=",
  "base64",
);
