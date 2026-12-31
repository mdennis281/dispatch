/**
 * The server the recordings run against: two projects, a handful of rows of each
 * kind, and one answer per request. Every row the shared schemas describe is
 * checked by them, so a recording is of data the real server could send.
 */
import {
  ArtifactSummarySchema,
  AttentionItemSchema,
  ChatMessageSchema,
  ChatSchema,
  PermissionRequestSchema,
  PrRecordSchema,
  PRInfoSchema,
  ProjectConfigSchema,
  ProjectMemorySchema,
  ProjectSchema,
  RunnerInstanceSchema,
  SchedulerSnapshotSchema,
  TerminalInfoSchema,
  UpdateStatusSchema,
  UsageSnapshotSchema,
  WorkflowRunSchema,
  WorktreeInfoSchema,
  AgentConfigSchema,
  ModeConfigSchema,
  type ChatMessage,
} from "@dispatch/shared";

/** The clock when a scenario starts. */
export const connectedAt = 1_000_000;

/* -------------------------------------------------------- rows with a name */

const names = new WeakMap<object, string>();

/** A row the recording shows by name: `<chat c1>` and not its twenty fields. */
function named<T extends object>(name: string, row: T): T {
  names.set(row, `<${name}>`);
  return row;
}
/** A browser storage with nothing in it that keeps nothing. */
export const storage = (name: string) => named(name, { getItem: () => null, setItem: () => {}, removeItem: () => {} });
const row = <T extends object>(name: string, schema: { parse: (v: unknown) => T }, value: object): T =>
  named(name, schema.parse(value));

/** One line for any argument. A copied or changed row is written out, which is how a changed one shows. */
export function show(value: unknown): string {
  if (typeof value === "function") return "a function";
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "undefined";
  const name = names.get(value);
  if (name) return name;
  if (Array.isArray(value)) {
    if (value.length <= 8) return `[${value.map(show).join(", ")}]`;
    return `[${show(value[0])}, ${value.length - 2} more, ${show(value.at(-1))}]`;
  }
  return `{${Object.entries(value).map(([k, v]) => `${k}: ${show(v)}`).join(", ")}}`;
}

/* --------------------------------------------------------------- the rows */

const project = (id: string) =>
  row(`project ${id}`, ProjectSchema, { id, name: id, repoPath: `/repos/${id}`, worktreeRoot: `/trees/${id}`, createdAt: 1 });
export const p1 = project("p1");
export const p2 = project("p2");

const chat = (id: string, projectId: string, updatedAt: number, more: object = {}) =>
  row(`chat ${id}`, ChatSchema, { id, projectId, title: `Chat ${id}`, createdAt: 1, updatedAt, ...more });
/** The newest, so the one a first connect opens. */
export const c1 = chat("c1", "p1", 900);
export const c2 = chat("c2", "p1", 800);
/** In the project that is not open. */
export const c3 = chat("c3", "p2", 700);
export const c1Renamed = named("chat c1, renamed", { ...c1, title: "Renamed" });

const said = (chatId: string, id: string, more: object = {}): ChatMessage =>
  row(`${id} of ${chatId}`, ChatMessageSchema, { id, chatId, ts: 950, kind: "assistant", text: id, ...more });
export const live = said("c1", "a live reply");
export const liveInBackground = said("c2", "a live reply");
export const mine = said("c1", "my own message", { kind: "user", text: "hi", clientId: "client-1" });
export const mineFromElsewhere = said("c1", "my message from the phone", { kind: "user", text: "hi" });
/** Three pages. Only the oldest has fewer rows than were asked for, which is how the client knows it is the last. */
export const longChat = chat("long", "p1", 600);
const longPage = (from: number, length: number) => Array.from({ length }, (_, i) => said("long", `row ${from + i}`));
const LONG = { newest: longPage(190, 150), "row 190": longPage(40, 150), "row 40": longPage(0, 40) };

const request = (id: string, chatId: string, more: object) =>
  row(`card ${id}`, PermissionRequestSchema, { id, chatId, toolName: "Bash", input: { command: "ls" }, createdAt: 940, ...more });
export const card = request("ask-1", "c1", {});
export const takeover = request("take-1", "c1", {
  toolName: "AskUserQuestion",
  input: { takeover: { reason: "log in", server: "playwright" } },
});

const waitingOn = (id: string, chatId: string, kind: string) =>
  row(`item ${id}`, AttentionItemSchema, { id, chatId, kind, summary: id, createdAt: 930 });
export const asks = waitingOn("asks", "c1", "permission");
export const alsoAsks = waitingOn("also-asks", "c1", "question");
export const finished = waitingOn("finished", "c2", "done");
export const alsoFinished = waitingOn("also-finished", "c1", "done");

export const runner = row("runner r1", RunnerInstanceSchema, { id: "r1", worktreePath: "/trees/p1/a", subAppId: "web", status: "running" });
export const terminal = row("terminal t1", TerminalInfoSchema, { id: "t1", chatId: "c1", name: "build", cwd: "/repos/p1", status: "live", createdAt: 1 });
export const prRecord = row("PR record 7", PrRecordSchema, { key: "o/r#7", repo: "o/r", number: 7, url: "u", firstSeenAt: 1, lastChangedAt: 2 });
export const worktree = row("worktree a", WorktreeInfoSchema, { path: "/trees/p1/a", branch: "a", projectId: "p1" });
export const worktreeElsewhere = row("worktree b of p2", WorktreeInfoSchema, { path: "/trees/p2/b", branch: "b", projectId: "p2" });
export const pr = row("PR 7", PRInfoSchema, { number: 7, url: "u", title: "t", state: "open", branch: "a", baseBranch: "main", isDraft: false });
export const run = row("run 5", WorkflowRunSchema, { id: 5, name: "CI", status: "completed" });
// Same number as PR 7, in another repo.
export const prElsewhere = row("PR 7 of p2", PRInfoSchema, { ...pr, url: "u2" });
export const runElsewhere = row("run 6 of p2", WorkflowRunSchema, { ...run, id: 6 });
export const memory = row("memory m1", ProjectMemorySchema, { projectId: "p1", name: "m1", description: "d", type: "project", body: "b", file: "m1.md" });
export const artifact = row("artifact x1", ArtifactSummarySchema, {
  id: "x1", chatId: "c1", title: "Page", type: "html", createdAt: 1, updatedAt: 2, versions: [{ n: 2, createdAt: 2, size: 9 }],
});
export const usage = row("usage", UsageSnapshotSchema, { fiveHour: null, sevenDay: null, fetchedAt: 1 });
export const schedule = row("schedule", SchedulerSnapshotSchema, { paused: null, cap: 4, lent: 0, running: [], queued: [] });
export const release = row("update status", UpdateStatusSchema, {
  supported: true, installed: null, latest: null, available: false, checkedAt: null, channel: "stable",
});
export const config = row("config of p1", ProjectConfigSchema, {
  sourceDir: "/repos/p1/.dispatch", name: "p1", memoryDir: "m", agentsDir: "a", modesDir: "o", skillsDir: "s", instructionsDir: "i",
});
const agent = row("agent", AgentConfigSchema, { id: "agent", name: "Agent", instructions: "", permissionMode: "default" });
const mode = row("mode", ModeConfigSchema, { id: "mode", name: "Mode", permissionMode: "default" });

/** Shapes with no schema in `@dispatch/shared`. Only their identity matters to the module under test. */
const harness = named("harness", { kind: "claude" });
const account = named("account", { id: "main", provider: "claude" });
const model = named("model", { id: "opus" });
const settings = named("settings", { theme: "dark", harness: { defaultHarness: "claude" } });
export const settingsHidingDone = named("settings that hide finished chats", {
  ...settings,
  attentionQueue: { kinds: { done: false }, reviewKinds: {} },
});
export const settingsWithoutProvider = named("settings without a provider", { theme: "dark" });

/* ------------------------------------------------------------- the answers */

type Answer = (...args: never[]) => unknown;
const answers: Record<string, Answer> = {
  "projects.list": () => [p1, p2],
  "agents.list": () => [agent],
  "modes.list": () => [mode],
  "chats.list": () => [c1, c2, c3],
  "attention.list": () => [finished],
  "runners.list": () => [runner],
  "terminals.list": () => [terminal],
  "prs.listed": () => [prRecord],
  "chats.totals": () => ({ totals: { p1: 12 }, limit: 10 }),
  "harnesses.list": () => [harness],
  "subscriptions.list": () => [account],
  "settings.get": () => settings,
  "models.list": () => [model],
  "update.get": () => release,
  "restartResume.get": () => null,
  "scheduler.get": () => schedule,
  "terminals.backends": () => ({ backends: [], ports: [] }),
  "worktrees.list": () => [worktree],
  "github.prs": () => [pr],
  "github.runs": () => [run],
  "memory.list": () => [memory],
  "chats.messages": (chatId: string, opts: { beforeId?: string }) =>
    chatId === "long" ? LONG[(opts.beforeId ?? "newest") as keyof typeof LONG] : [said(chatId, "first"), said(chatId, "second")],
  "chats.checkpoints": (chatId: string) => [{ messageId: `checkpoint-of-${chatId}` }],
  "chats.exemptions": () => [],
  "chats.wakes": () => [],
  "chats.messagesFull": (chatId: string, ids: string[]) => ids.map((id) => said(chatId, id, { text: `${id} in full` })),
  "attention.pendingPermissions": () => [card],
  "sshKeys.list": () => ({ keys: [] }),
  "worktrees.diff": () => ({ additions: 3, deletions: 1, files: [{ path: "a.ts", additions: 3, deletions: 1 }] }),
};

export function answerTo(name: string, args: unknown[], instead: Record<string, Answer>): unknown {
  const answer = instead[name] ?? answers[name];
  if (!answer) throw new Error(`no answer for ${name}: add one to fixtures.testkit.ts`);
  return answer(...(args as never[]));
}
