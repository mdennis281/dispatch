/**
 * Characterization of `Store`: every public method, run against a data folder in
 * temp, with all it does to the outside world written down in order.
 *
 * A recording holds, for each call: the locks it asked for and held, the file
 * operations and SQL in order, the other public methods it went through, what it
 * returned or threw (and whether it threw or rejected), what it logged, and every
 * file, folder and row that is different afterwards.
 *
 * The tests here pin only the OUTLINE: which locks a method takes and what it
 * writes inside them, in order. To show that a refactor changed nothing at all,
 * write the full recording before and after, in the same checkout, and compare
 * the two files:
 *
 *     STORE_CAPTURE=before.txt npx vitest run src/store/store-recording.test.ts
 *
 * The full one also runs every call on an empty install and on damaged data, with
 * an id that is not one, and once for each operation it makes, with that
 * operation failing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdtemp, writeFile } from "node:fs/promises";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GLOBAL_PROJECT_ID, type Chat } from "@dispatch/shared";
import { captureLogs, resetLoggingForTest } from "../log.js";
import { removeTemp } from "../temp.testkit.js";
import { StateDb } from "./db.js";
import { KeyedMutex } from "./fsq.js";
import { Store, type AppSettings } from "./index.js";
import { filesIdle, note, recordLocksAndSql, resetTape, rowsChanged, startTogether, tape, type Fault } from "./store-recording.testkit.js";
import {
  agent, audit, chat, checkpoint, claim, delivery, lease, mode, pr, project, row, runner, schedule, subscription, T0,
  terminal, wake, watch, World, WORLDS, worktree, type WorldName,
} from "./store-recording.world.testkit.js";

vi.mock("node:fs/promises", async (original) => {
  const { recordedFile } = await import("./store-recording.testkit.js");
  const real = await original<typeof import("node:fs/promises")>();
  const now = () => Date.now() / 1000;
  const wrapped = Object.fromEntries(
    (["readFile", "writeFile", "appendFile", "copyFile", "rename", "rm", "mkdir", "readdir", "stat", "open"] as const)
      .map((op) => [op, recordedFile(op, real[op] as never, (p) => real.utimes(p, now(), now()))]),
  );
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});
vi.mock("node:fs", async (original) => {
  const { recordedSync } = await import("./store-recording.testkit.js");
  const real = await original<typeof import("node:fs")>();
  const wrapped = {
    existsSync: recordedSync("existsSync", real.existsSync as never),
    createReadStream: recordedSync("createReadStream", real.createReadStream as never),
  };
  return { ...real, ...wrapped, default: { ...real, ...wrapped } };
});

/* ------------------------------------------------------------------ calls */

/** Every public name on the store. `stateDb` is a getter and is called like the rest. */
type Method = keyof Store;
type ArgsOf<K extends Method> = Store[K] extends (...args: infer A) => unknown ? A : [];

interface Call {
  method: Method;
  args: unknown[];
}
/** Something that happens to the folder, or to a value a call returned, between two calls. */
interface Outside {
  what: string;
  run: (world: { root: string; returned: unknown[] }) => void | Promise<void>;
}
type Step = Call | Outside | { together: Call[] };

function call<K extends Method>(method: K, ...args: ArgsOf<K>): Call {
  return { method, args };
}
/** The same, for arguments the types refuse: a caller can still send them. */
function wrong(method: Method, ...args: unknown[]): Call {
  return { method, args };
}
const together = (...calls: Call[]): Step => ({ together: calls });
const outside = (what: string, run: Outside["run"]): Step => ({ what, run });

/** `<root>/…` in an argument is a real path when the call is made. */
const UPLOAD = "<root>/upload.bin";

const withTheme = (theme: AppSettings["theme"]) => (s: AppSettings) => ({ ...s, theme });
const allow = (tool: string) => (s: AppSettings) => ({ ...s, autoAllowTools: [...(s.autoAllowTools ?? []), tool] });

/** One call each, on a fresh copy of the folder. The first for a method is the one pinned below. */
const CALLS: Call[] = [
  call("stateDb"), call("isFreshInstall"), call("close"), call("init"),
  // Paths.
  call("projectMemoryDir", "p1"), call("projectConfigDir", "p1"), call("projectMemoryStatsFile", "p1"),
  call("chatTranscriptPath", "c1"), call("chatAssetsDir", "c1"), call("chatArtifactsDir", "c1"),
  call("chatArtifactBlobsDir", "c1"), call("settingsFilePath"), call("globalConfigDir"), call("authFile"),
  call("reviewerFile"), call("authSessionsFile"), call("integrationTokensFile"), call("pauseFile"),
  call("authRecoveryLockFile"), call("globalProjectDir"),
  // Projects.
  call("listProjects"),
  call("getProject", "p1"), call("getProject", "nope"), call("getProject", "bad"), call("getProject", GLOBAL_PROJECT_ID),
  call("projectOrNull", "p1"), call("projectOrNull", "nope"), call("projectOrNull", "bad"),
  call("saveProject", project("p9")), call("saveProject", { ...project("p1"), name: "Renamed" }),
  wrong("saveProject", { id: "p1", name: 7 }), call("saveProject", project(GLOBAL_PROJECT_ID)),
  call("deleteProject", "p1"), call("deleteProject", "nope"), call("deleteProject", GLOBAL_PROJECT_ID),
  // Agents and modes.
  call("listAgents"), call("getAgent", "a1"), call("getAgent", "nope"), call("getAgent", "bad"),
  call("saveAgent", agent("a9")), call("saveAgent", { ...agent("a1"), name: "Renamed" }), wrong("saveAgent", { id: "a1" }),
  call("deleteAgent", "a1"), call("deleteAgent", "nope"),
  call("listModes"), call("getMode", "o1"), call("getMode", "nope"), call("getMode", "bad"),
  call("saveMode", mode("o9")), call("saveMode", { ...mode("o1"), name: "Renamed" }), wrong("saveMode", { id: "o1" }),
  call("deleteMode", "o1"), call("deleteMode", "nope"),
  // Chats.
  call("listChats"), call("listChats", "p1"), call("listChats", "nope"), call("listChats", GLOBAL_PROJECT_ID),
  call("listReadableChats"),
  call("getChat", "c1"), call("getChat", "c3"), call("getChat", "nope"), call("getChat", "bad"), call("getChat", "no-record"),
  call("chatOrNull", "c1"), call("chatOrNull", "nope"), call("chatOrNull", "bad"),
  call("saveChat", chat("c9")), call("saveChat", chat("c1", "p2", { title: "Moved" })), wrong("saveChat", { id: "c1" }),
  call("patchChat", "c1", { title: "Patched" }), call("patchChat", "c1", { id: "other", projectId: "p2" }),
  call("patchChat", "nope", { title: "x" }), call("patchChat", "bad", { title: "x" }), wrong("patchChat", "c1", { title: 7 }),
  call("patchChatExt", "c1", { a: null, d: [1] }), call("patchChatExt", "c1", { a: null, b: null }),
  call("patchChatExt", "c2", { x: "y" }), call("patchChatExt", "nope", { x: 1 }), call("patchChatExt", "bad", { x: 1 }),
  call("deleteChat", "c1"), call("deleteChat", "nope"), call("deleteChat", "bad"),
  // Transcripts.
  call("appendMessage", row("m6")), call("appendMessage", row("x1", "new-chat")), wrong("appendMessage", { id: "m6", chatId: "c1" }),
  call("readMessages", "c1"), call("readMessages", "nope"), call("readMessages", "c2"),
  call("readMessages", "c1", { limit: 2 }), call("readMessages", "c1", { limit: 0 }), call("readMessages", "c1", { limit: 99 }),
  call("readMessages", "c1", { limit: -1 }), call("readMessages", "c2", { limit: 2 }),
  call("readMessages", "c1", { afterId: "m2" }), call("readMessages", "c1", { beforeId: "m4" }),
  call("readMessages", "c1", { afterId: "m1", beforeId: "m5", limit: 2 }), call("readMessages", "c1", { afterId: "nope", limit: 1 }),
  call("readMessages", "c2", { afterId: "n1" }), call("readMessages", "c1", { beforeId: "m1" }),
  call("readMessageLines", "c1"), call("readMessageLines", "c2"), call("readMessageLines", "nope"),
  call("scanMessages", "c1", (r) => note(`visited ${String(r.id)}`)), call("scanMessages", "c2", (r) => note(`visited ${String(r.id)}`)),
  call("scanMessages", "nope", () => note("visited")),
  call("scanMessages", "c1", () => { throw new Error("the visitor failed"); }),
  call("readMessagesByIds", "c1", ["m4", "m1"]), call("readMessagesByIds", "c1", []), call("readMessagesByIds", "c1", ["nope"]),
  call("readMessagesByIds", "c2", ["n1", "n2"]), call("readMessagesByIds", "nope", ["m1"]),
  // Assets.
  call("writeChatAsset", "c1", "new.png", Buffer.from("new")), call("writeChatAsset", "c1", "../../evil.png", Buffer.from("evil")),
  call("writeChatAsset", "c1", "..", Buffer.from("x")), call("writeChatAsset", "c1", "", Buffer.from("x")),
  call("writeChatAsset", "new-chat", "a.png", Buffer.from("a")),
  call("readChatAsset", "c1", "pic.png"), call("readChatAsset", "c1", "../assets/pic.png"), call("readChatAsset", "c1", "nope.png"),
  call("readChatAsset", "c1", "."), call("readChatAsset", "c1", "sub"),
  call("copyChatAsset", "c1", "copy.bin", UPLOAD), call("copyChatAsset", "c1", "..", UPLOAD),
  call("copyChatAsset", "c1", "copy.bin", "<root>/missing.bin"),
  call("statChatAsset", "c1", "pic.png"), call("statChatAsset", "c1", "nope.png"), call("statChatAsset", "c1", "sub"), call("statChatAsset", "c1", ""),
  call("openChatAsset", "c1", "pic.png"), call("openChatAsset", "c1", "pic.png", { start: 2, end: 4 }),
  call("openChatAsset", "c1", "nope.png"), call("openChatAsset", "c1", ".."),
  call("listChatAssets", "c1"), call("listChatAssets", "c2"), call("listChatAssets", "nope"),
  call("expireChatAssets", "c1", ["pic.png", "../clip.mp4", "gone.png", ".."], T0 + 7), call("expireChatAssets", "c1", ["pic.png"]),
  call("expireChatAssets", "c1", []), call("expireChatAssets", "c1", ["old.png"], T0 + 7), call("expireChatAssets", "c1", ["sub"]),
  call("expireChatAssets", "c2", ["pic.png"]), call("expireChatAssets", "nope", ["pic.png"]),
  call("chatAssetExpiredAt", "c1", "old.png"), call("chatAssetExpiredAt", "c1", "x/old.png"), call("chatAssetExpiredAt", "c1", "pic.png"),
  call("chatAssetExpiredAt", "c2", "old.png"),
  // Runners.
  call("listRunners"), call("getRunner", "r1"), call("getRunner", "nope"), call("getRunner", "bad"),
  call("saveRunner", runner("r9")), call("saveRunner", runner("r1", { status: "stopped" })), wrong("saveRunner", { id: "r1" }),
  call("appendRunnerLog", "r1", { ts: T0 + 9, stream: "stderr", line: "four" }),
  call("appendRunnerLog", "r1", { ts: T0 + 9, stream: "stderr", line: "four" }, 2),
  wrong("appendRunnerLog", "r1", { ts: T0, stream: "weird", line: "x" }),
  call("listRunnerLogs", "r1"), call("listRunnerLogs", "nope"), call("listRunnerLogs", "bad"),
  call("deleteRunner", "r1"), call("deleteRunner", "nope"),
  // Webhooks.
  call("listWebhookSubscriptions"), call("getWebhookSubscription", "w1"), call("getWebhookSubscription", "nope"), call("getWebhookSubscription", "bad"),
  call("saveWebhookSubscription", subscription("w9")), call("saveWebhookSubscription", subscription("w1", { active: false })),
  wrong("saveWebhookSubscription", { id: "w1" }),
  call("deleteWebhookSubscription", "w1"), call("deleteWebhookSubscription", "nope"),
  call("saveWebhookDelivery", delivery("d9", { chatId: "c1", nextAttemptAt: T0 + 5 })),
  call("saveWebhookDelivery", delivery("d2", { status: "dead", attempts: 6, lastStatus: 503, lastError: "gone", updatedAt: T0 + 9 })),
  call("saveWebhookDelivery", delivery("d9", { status: "delivered" }), 1), call("saveWebhookDelivery", delivery("d9"), 0),
  wrong("saveWebhookDelivery", { id: "d9" }),
  call("getWebhookDelivery", "d1"), call("getWebhookDelivery", "d3"), call("getWebhookDelivery", "nope"), call("getWebhookDelivery", "bad"),
  call("listWebhookDeliveries", "w1"), call("listWebhookDeliveries", "w1", 2), call("listWebhookDeliveries", "nope"), call("listWebhookDeliveries", "bad"),
  call("listPendingWebhookDeliveries"), call("sweepWebhookDeliveries", T0 + 2), call("sweepWebhookDeliveries", T0 + 99),
  // MCP port leases.
  call("listMcpPortLeases"),
  call("updateMcpPortLeases", (leases) => ({ leases: [...leases, lease("new", 5003)], result: leases.length })),
  call("updateMcpPortLeases", async () => ({ leases: [], result: "emptied" })),
  call("updateMcpPortLeases", () => { throw new Error("no port left"); }),
  wrong("updateMcpPortLeases", () => ({ leases: [{ server: "x" }], result: 0 })),
  // Worktrees.
  call("listWorktreeRecords"), call("getWorktreeRecord", "/wt/a"), call("getWorktreeRecord", "nope"), call("getWorktreeRecord", "bad"),
  call("saveWorktreeRecord", worktree("/wt/new")), call("saveWorktreeRecord", worktree("/wt/a", { label: "Mine" })), wrong("saveWorktreeRecord", { path: "/wt/a" }),
  call("deleteWorktreeRecord", "/wt/a"), call("deleteWorktreeRecord", "nope"),
  call("syncWorktreeRecords", "p1", [{ path: "/wt/a", branch: "feat/other" }, { path: "/wt/b", branch: "feat/a" }, { path: "/wt/new", branch: "x" }], { now: T0 + 1 }),
  call("syncWorktreeRecords", "p1", [{ path: "/wt/a", branch: "feat/a" }, { path: "/wt/gone", branch: "feat/a" }], { now: T0 + 5 * 60_000 }),
  call("syncWorktreeRecords", "p1", [{ path: "/wt/a", branch: "feat/a" }, { path: "/wt/gone", branch: "feat/a" }], { now: T0 + 5 * 60_000 + 1 }),
  call("syncWorktreeRecords", "p1", [{ path: "/WT/A", branch: "feat/a" }], { key: (p) => p.toLowerCase() }),
  call("syncWorktreeRecords", "p2", []),
  call("upsertWorktreeRecord", "/wt/new", { projectId: "p1", branch: "x", origin: "ui" }, { label: "New" }),
  call("upsertWorktreeRecord", "/wt/a", { projectId: "p2", branch: "x", origin: "external" }), call("upsertWorktreeRecord", "/wt/a", { projectId: "p2", branch: "x", origin: "external" }, { chatId: "c2" }),
  call("upsertWorktreeRecord", "bad", { projectId: "p1", branch: "x", origin: "ui" }), wrong("upsertWorktreeRecord", "/wt/a", {}, { branch: 7 }),
  // Terminals.
  call("listTerminalRecords"),
  call("saveTerminalRecord", terminal("t9")), call("saveTerminalRecord", terminal("t1", { logId: "log-other", lines: 4 })), wrong("saveTerminalRecord", { id: "t1" }),
  call("deleteTerminalRecord", "t1"), call("deleteTerminalRecord", "nope"), call("deleteTerminalRecord", "bad"),
  call("appendTerminalLines", "log-t1", [{ ts: T0 + 9, stream: "stdout", chunk: "a" }, { ts: T0 + 9, stream: "stderr", chunk: "b" }]),
  call("appendTerminalLines", "log-t1", []), wrong("appendTerminalLines", "log-t1", [{ ts: T0 + 9, stream: "stdout", chunk: "a" }, { ts: "x" }]),
  call("readTerminalLines", "log-t1"), call("readTerminalLines", "nope"), call("readTerminalLines", "bad"),
  call("readTerminalLines", "log-t1", { tail: 2 }), call("readTerminalLines", "log-t1", { tail: 0 }), call("readTerminalLines", "log-t1", { since: T0 + 2 }),
  call("readTerminalLines", "log-t1", { stream: "stdout", tail: 1 }), call("readTerminalLines", "log-t1", { q: "àé" }),
  call("readTerminalLines", "log-t1", { q: "BUIL", tail: 2, since: T0 + 1 }),
  call("pruneTerminalLog", "log-t1", T0 + 2), call("pruneTerminalLog", "log-t1", T0 + 99), call("pruneTerminalLog", "nope", T0),
  call("deleteTerminalLog", "log-t1"), call("deleteTerminalLog", "nope"),
  // PRs.
  call("listPrRecords"), call("getPrRecord", "o/r#1"), call("getPrRecord", "nope"), call("getPrRecord", "bad"),
  call("upsertPrRecord", "o/r#9", pr(9), { title: "Nine" }), call("upsertPrRecord", "o/r#1", pr(1), { state: "merged" }),
  call("upsertPrRecord", "o/r#1", pr(1, { title: "Ignored" })), call("upsertPrRecord", "bad", pr(8)), wrong("upsertPrRecord", "o/r#1", pr(1), { number: "x" }),
  call("deletePrRecord", "o/r#1"), call("deletePrRecord", "nope"),
  // Issues.
  call("listIssueClaims"), call("listIssueClaims", "p1"), call("listIssueClaims", "nope"),
  call("getIssueClaim", "github:o/r#1"), call("getIssueClaim", "nope"), call("getIssueClaim", "bad"),
  call("claimIssues", [claim(1), claim(3), claim(3), claim(4)]), call("claimIssues", []), wrong("claimIssues", [claim(5), { key: "x" }]),
  call("updateIssueClaim", "github:o/r#1", { state: "done", note: "n" }), call("updateIssueClaim", "nope", { state: "done" }),
  call("updateIssueClaim", "bad", { state: "done" }), wrong("updateIssueClaim", "github:o/r#1", { state: "weird" }),
  call("deleteIssueClaim", "github:o/r#1"), call("deleteIssueClaim", "nope"),
  call("getIssueWatch", "p1"), call("getIssueWatch", "nope"), call("getIssueWatch", "bad"),
  call("saveIssueWatch", watch("p9")), call("saveIssueWatch", watch("p1", { lastError: "x" })), wrong("saveIssueWatch", { projectId: "p1" }),
  call("deleteIssueWatch", "p1"), call("deleteIssueWatch", "nope"),
  // Schedules.
  call("listScheduleStates", "p1"), call("listScheduleStates", "nope"),
  call("getScheduleState", "p1", "nightly"), call("getScheduleState", "p1", "nope"), call("getScheduleState", "p1", "bad"),
  call("saveScheduleState", schedule("p1", "new")), call("saveScheduleState", schedule("p1", "nightly", { lastError: "x" })), wrong("saveScheduleState", { projectId: "p1" }),
  call("deleteScheduleState", "p1", "nightly"), call("deleteScheduleState", "p1", "nope"),
  // Chat wakes.
  call("listChatWakes"), call("listChatWakes", "c1"), call("listChatWakes", "nope"),
  call("saveChatWake", wake("k9", "c1")), call("saveChatWake", wake("k1", "c1", { attempts: 1 })), wrong("saveChatWake", { id: "k1" }),
  call("deleteChatWake", "k1"), call("deleteChatWake", "nope"), call("deleteChatWakes", "c1"), call("deleteChatWakes", "nope"),
  // Approval audit.
  call("appendApprovalAudit", audit("q9", { projectId: "p1", command: "ls", cwd: "/", machine: "m", by: "x" })),
  call("appendApprovalAudit", audit("q8")), call("appendApprovalAudit", audit("q1", { title: "Second write" })),
  call("listApprovalAudit"), call("listApprovalAudit", { pluginId: "remote" }), call("listApprovalAudit", { pluginId: "remote", chatId: "c2" }),
  call("listApprovalAudit", { limit: 1 }), call("listApprovalAudit", { limit: 0 }), call("listApprovalAudit", { limit: 5000 }),
  // Checkpoints.
  call("getCheckpoints", "c1"), call("getCheckpoints", "nope"), call("getCheckpoint", "c1", "m1"), call("getCheckpoint", "c1", "nope"), call("getCheckpoint", "c1", "bad"),
  call("saveCheckpoint", checkpoint("c1", "m9")), call("saveCheckpoint", checkpoint("c1", "m1", { ref: "refs/cp/other" })), wrong("saveCheckpoint", { chatId: "c1" }),
  call("deleteCheckpoint", "c1", "m1"), call("deleteCheckpoint", "c1", "nope"),
  call("deleteCheckpoints", "c1"), call("deleteCheckpoints", "nope"),
  call("listCheckpointWorktrees"), call("getCheckpointsIn", "c1", "/wt/a"), call("getCheckpointsIn", "c1", "nope"),
  call("deleteCheckpointsIn", "c1", "/wt/a"), call("deleteCheckpointsIn", "c1", "nope"),
  // Settings and the reviewer's account.
  call("getSettings"), call("settingsOrNull"),
  call("saveSettings", { theme: "dim" }), wrong("saveSettings", { theme: "pink" }),
  call("updateSettings", withTheme("dim")), call("updateSettings", () => null), call("updateSettings", () => { throw new Error("no"); }),
  wrong("updateSettings", () => ({ theme: "pink" })),
  call("getReviewer"), call("saveReviewer", { login: "other", token: "t2", addedAt: T0 }), wrong("saveReviewer", { login: "" }),
  call("clearReviewer"),
];

const file = (path: string, text: string | undefined): Step =>
  outside(text === undefined ? `${path} is removed` : `${path} is written`, ({ root }) => {
    const full = join(root, path);
    if (text === undefined) return removeTemp(full);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
    utimesSync(full, T0 / 1000, T0 / 1000);
  });
/** Change a chat an earlier call returned; nothing to change when that call was made to fail. */
const edit = (which: string, nth: number, change: (c: Chat) => void): Step =>
  outside(`${which} is edited`, ({ returned }) => { if (returned[nth]) change(returned[nth] as Chat); });
const legacyRow = file(`config/projects/${GLOBAL_PROJECT_ID}.json`, JSON.stringify(project(GLOBAL_PROJECT_ID)));
/** An install from before the reserved id: no marker. The second one never had a global chat either. */
const notReserved = file("data/global/.reserved", undefined);
const noGlobalChat: Step[] = [notReserved, file("data/chats/c3", undefined)];

/** Several calls on one store: what it remembers between them, and two writers at once. */
const STORIES: Record<string, { world?: WorldName; boot?: true; steps: Step[] }> = {
  "a chat is read from disk once": { steps: [call("getChat", "c1"), call("getChat", "c1"), call("listChats", "p1"), call("chatOrNull", "c1")] },
  "a chat edited on disk keeps its cached record, and loses it with its folder": {
    steps: [
      call("getChat", "c1"),
      file("data/chats/c1/chat.json", JSON.stringify(chat("c1", "p1", { title: "Edited outside" }))),
      call("getChat", "c1"), call("patchChat", "c1", { modeId: "o2" }),
      file("data/chats/c1", undefined), call("getChat", "c1"), call("listChats"), call("getChat", "c1"),
    ],
  },
  "a caller that edits what it was given": {
    steps: [
      call("getChat", "c1"),
      edit("the chat it got", 0, (c) => { c.ext!.edited = true; }),
      call("getChat", "c1"), call("saveChat", chat("c9", "p1", { ext: { a: 1 } })),
      edit("the chat it saved", 2, (c) => { c.ext!.edited = true; }),
      call("getChat", "c9"), call("patchChat", "c9", { title: "Patched" }),
      edit("the chat it patched", 4, (c) => { c.title = "edited"; }),
      call("getChat", "c9"),
    ],
  },
  "a chat that is not there is looked for again": {
    steps: [call("getChat", "c9"), file("data/chats/c9/chat.json", JSON.stringify(chat("c9"))), call("getChat", "c9"), call("listChats")],
  },
  "a deleted chat is gone, cache and all": { steps: [call("getChat", "c1"), call("deleteChat", "c1"), call("getChat", "c1"), call("getCheckpoints", "c1"), call("listChats")] },
  "writing a transcript makes its chat the latest": { steps: [call("appendMessage", row("m6")), call("getChat", "c1"), call("readMessages", "c1", { limit: 1 })] },
  "a corrupt chat is reported once in ten minutes": { world: "not JSON", steps: [call("chatOrNull", "bad"), call("chatOrNull", "bad"), call("listReadableChats"), call("listChats")] },
  "a corrupt chat is replaced by a save": { world: "not JSON", steps: [call("saveChat", chat("bad")), call("getChat", "bad"), call("listChats", "p1")] },
  "corrupt settings are replaced by a save": { world: "wrong shape", steps: [call("updateSettings", withTheme("dim")), call("saveSettings", { theme: "dim" }), call("getSettings"), call("settingsOrNull")] },
  "two patches of one chat": { steps: [together(call("patchChat", "c1", { title: "First" }), call("patchChat", "c1", { modeId: "o2" })), call("getChat", "c1")] },
  "a patch and an ext patch of one chat": { steps: [together(call("patchChat", "c1", { title: "First" }), call("patchChatExt", "c1", { z: 1 }), call("patchChatExt", "c1", { a: null })), call("getChat", "c1")] },
  "a save and a patch of one chat": { steps: [together(call("saveChat", chat("c1", "p1", { title: "Saved" })), call("patchChat", "c1", { modeId: "o2" })), call("getChat", "c1")] },
  "a patch while the chat is deleted": { steps: [together(call("deleteChat", "c1"), call("patchChat", "c1", { title: "Late" })), call("getChat", "c1"), call("listChats")] },
  "patches of two chats": { steps: [together(call("patchChat", "c1", { title: "One" }), call("patchChat", "c2", { title: "Two" })), call("listChats")] },
  "two rows appended to one transcript": { steps: [together(call("appendMessage", row("m6")), call("appendMessage", row("m7"))), call("readMessageLines", "c1")] },
  "two changes to the settings": { steps: [together(call("updateSettings", allow("Bash")), call("updateSettings", allow("Edit"))), call("getSettings")] },
  "a save and a change to the settings": { steps: [together(call("saveSettings", { theme: "dim" }), call("updateSettings", allow("Edit"))), call("getSettings")] },
  "a change to the settings that throws, then another": { steps: [together(call("updateSettings", () => { throw new Error("no"); }), call("updateSettings", withTheme("dim"))), call("getSettings")] },
  "two sessions leasing a port": {
    steps: [
      together(
        ...["one", "two"].map((name) =>
          call("updateMcpPortLeases", async (leases) => {
            const port = 5001 + leases.length;
            await new Promise((r) => setImmediate(r));
            return { leases: [...leases, lease(name, port)], result: port };
          })),
      ),
      call("listMcpPortLeases"),
    ],
  },
  "a lease that throws does not hold the lock": { steps: [together(call("updateMcpPortLeases", async () => { throw new Error("no"); }), call("updateMcpPortLeases", () => ({ leases: [], result: 1 })))] },
  "two sweeps expiring assets of one chat": { steps: [together(call("expireChatAssets", "c1", ["pic.png"], T0 + 1), call("expireChatAssets", "c1", ["pic.png", "clip.mp4"], T0 + 2)), call("chatAssetExpiredAt", "c1", "pic.png"), call("chatAssetExpiredAt", "c1", "clip.mp4"), call("listChatAssets", "c1")] },
  "an asset written while it expires": { steps: [together(call("expireChatAssets", "c1", ["pic.png"], T0 + 1), call("writeChatAsset", "c1", "pic.png", Buffer.from("again"))), call("readChatAsset", "c1", "pic.png")] },
  "an asset written and copied at once": { steps: [together(call("writeChatAsset", "c1", "a.bin", Buffer.from("written")), call("copyChatAsset", "c1", "a.bin", UPLOAD)), call("readChatAsset", "c1", "a.bin")] },
  "one id saved and deleted at once, in each folder": {
    steps: [
      together(call("saveProject", project("p1")), call("deleteProject", "p1")),
      together(call("deleteAgent", "a1"), call("saveAgent", agent("a1"))),
      together(call("saveMode", mode("o1")), call("deleteMode", "o1")),
      together(call("clearReviewer"), call("saveReviewer", { login: "x", token: "y", addedAt: T0 })),
      call("listProjects"), call("listAgents"), call("listModes"), call("getReviewer"),
    ],
  },
  "issues claimed by two polls": { steps: [together(call("claimIssues", [claim(3), claim(4)]), call("claimIssues", [claim(4), claim(5)])), call("listIssueClaims")] },
  "used after it was closed": { steps: [call("listRunners"), call("close"), call("close"), call("saveRunner", runner("r9")), call("listRunners"), call("close")] },

  // Boot. `boot` runs only as it is: `init` above and the first upgrade below cover a failure in each operation.
  "a new install, booted twice": { boot: true, world: "empty", steps: [call("init"), call("isFreshInstall"), call("listProjects"), call("init"), call("isFreshInstall")] },
  "an upgrade: rows that name no provider": {
    steps: [
      ...noGlobalChat, call("init"), call("isFreshInstall"), call("getChat", "c1"), call("getSettings"),
      call("updateSettings", () => ({ theme: "dark" })), call("init"), call("getSettings"),
    ],
  },
  "an upgrade whose settings name no provider": { boot: true, steps: [...noGlobalChat, file("config/config.json", '{"theme":"dim","harness":{"x":1},"later":true}'), call("init"), call("getSettings")] },
  "an upgrade with no settings file": { boot: true, steps: [...noGlobalChat, file("config/config.json", undefined), call("init"), call("getSettings")] },
  "an upgrade with a chat that is not JSON": { boot: true, world: "not JSON", steps: [...noGlobalChat, file("config/config.json", "{}"), call("init"), call("init")] },
  "an upgrade with a chat of the wrong shape": { boot: true, world: "wrong shape", steps: [...noGlobalChat, file("config/config.json", "{}"), call("init"), call("init")] },
  "a boot and a settings change at once": { boot: true, steps: [...noGlobalChat, file("config/config.json", '{"theme":"dim"}'), together(call("init"), call("updateSettings", withTheme("light"))), call("getSettings")] },
  "chats already under the reserved id": { boot: true, steps: [notReserved, call("init")] },
  "more chats under the reserved id than are listed": { boot: true, steps: [notReserved, ...["g1", "g2", "g3", "g4", "g5", "g6"].map((id) => file(`data/chats/${id}/chat.json`, JSON.stringify(chat(id, GLOBAL_PROJECT_ID)))), file(`config/projects/${GLOBAL_PROJECT_ID}/memory/a.md`, "a memory"), call("init")] },
  "a project under the reserved id": { boot: true, steps: [notReserved, legacyRow, call("init"), call("listProjects")] },
  "a project under the reserved id, once it is reserved": { boot: true, steps: [legacyRow, call("init")] },
  "chats under the reserved id, once it is reserved": { boot: true, steps: [call("init"), call("listChats", GLOBAL_PROJECT_ID)] },
  "files from before the database": { boot: true, steps: [file("data/runners.json", "[]"), call("init")] },
};

/* -------------------------------------------------------------- recording */

/** Plain functions of the two roots: nobody swaps one to change what another method does. */
const isPath = (m: string): boolean => /(Dir|File|Path)$/.test(m);

let base: string;
const worlds = new Map<WorldName, World>();

/** Any value as text: undefined kept, buffers and streams read, errors with all they carry. */
function show(value: unknown): string {
  const plain = (v: unknown): unknown => {
    if (typeof v === "string") return tape.portable(v);
    if (v === undefined) return "[undefined]";
    if (typeof v === "function") return "[function]";
    if (Buffer.isBuffer(v)) return `[buffer ${v.toString("utf8")}]`;
    if (v instanceof StateDb) return "[the database]";
    if (v instanceof Error) {
      return { error: v.constructor.name, name: v.name, message: plain(v.message), ...(plain({ ...v }) as object), ...(v.cause ? { cause: plain(v.cause) } : {}) };
    }
    if (Array.isArray(v)) return v.map(plain);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
    return v;
  };
  return JSON.stringify(plain(value));
}

async function contents(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return `[stream ${Buffer.concat(chunks).toString("utf8")}]`;
}

/** Run `steps` on a world as it was made. Returns the tape and the operations that could have failed. */
async function record(on: WorldName, steps: Step[], fault?: Fault): Promise<{ lines: string[]; ops: string[] }> {
  const world = worlds.get(on)!;
  const { root } = world;
  tape.portable = (s) => {
    const slashed = s.replaceAll("\\", "/").replaceAll("//", "/");
    const at = root.replaceAll("\\", "/");
    return (slashed.includes(at) ? slashed.replaceAll(at, "<root>") : s).replace(/\.\d+\.[0-9a-f]{12}\.tmp/g, ".<tmp>");
  };
  vi.setSystemTime(T0 + 60_000);
  resetLoggingForTest({});
  const logs = captureLogs();

  const store = on === "empty" ? new Store(root) : new Store(join(root, "data"), join(root, "config"));
  resetTape(Reflect.get(store, "mutex") as KeyedMutex, fault);
  // The store's calls to its own public methods. Tests replace `store.getChat` and expect
  // `chatOrNull` and the lists to notice, so which of these happen is part of the behaviour.
  const own = new Map(METHODS.map((name) => [name, Reflect.get(store, name) as unknown]));
  for (const [name, method] of own) {
    if (isPath(name) || typeof method !== "function") continue;
    Object.defineProperty(store, name, {
      value: (...args: unknown[]) => {
        note(`through ${name}(${args.map(show).join(", ")})`);
        return (method as (...a: unknown[]) => unknown).apply(store, args);
      },
    });
  }

  const returned: unknown[] = [];
  const perform = async ({ method, args }: Call): Promise<void> => {
    const real = args.map((a) => (typeof a === "string" ? a.replace("<root>", root) : a));
    note(`> ${method}(${args.map(show).join(", ")})`);
    const slot = returned.push(undefined) - 1;
    try {
      const it = own.get(method);
      const result: unknown = typeof it === "function" ? (it as (...a: unknown[]) => unknown).apply(store, real) : it;
      const how = result instanceof Promise ? "resolves" : "returns";
      try {
        returned[slot] = await result;
        note(`= ${method} ${how} ${returned[slot] instanceof Readable ? await contents(returned[slot]) : show(returned[slot])}`);
      } catch (err) {
        note(`= ${method} rejects ${show(err)}`);
      }
    } catch (err) {
      note(`= ${method} throws ${show(err)}`);
    }
  };

  /** For the test's own work on the folder. */
  const offTheRecord = async <T>(work: () => T | Promise<T>): Promise<T> => {
    tape.on = false;
    try {
      return await work();
    } finally {
      tape.on = true;
    }
  };
  let before = world.untouched;
  const changes = async (): Promise<void> => {
    const after = await offTheRecord(() => world.dump(rowsChanged(store.stateDb)));
    for (const [k, v] of after) if (before.get(k) !== v) note(`${before.has(k) ? "~" : "+"} ${tape.portable(k)} ${tape.portable(v)}`);
    for (const k of before.keys()) if (!after.has(k)) note(`- ${tape.portable(k)}`);
    before = after;
  };

  tape.on = true;
  try {
    for (const step of steps) {
      if ("what" in step) {
        note(`(${step.what})`);
        before = await offTheRecord(async () => {
          await step.run({ root, returned });
          return world.dump(rowsChanged(store.stateDb));
        });
      } else {
        if ("together" in step) await startTogether(step.together.map((c) => () => perform(c)));
        else await perform(step);
        await filesIdle();
        await changes();
        for (const { pid: _pid, err, ...r } of logs.records.splice(0)) {
          // Not the stack: it names the file and line the code was at.
          note(`log ${show(err ? { ...r, err: { ...err, stack: undefined } } : r)}`);
        }
      }
      vi.setSystemTime(Date.now() + 1000);
    }
    return { lines: tape.lines, ops: tape.ops };
  } finally {
    tape.on = false;
    logs.restore();
    store.close();
    await world.restore();
  }
}

let unwrap: () => void;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  base = await mkdtemp(join(tmpdir(), "cm-store-recording-"));
  for (const [i, name] of WORLDS.entries()) worlds.set(name, new World(join(base, `w${i}`), name));
  unwrap = recordLocksAndSql(KeyedMutex.prototype, StateDb.prototype);
});

afterAll(async () => {
  unwrap();
  vi.useRealTimers();
  resetLoggingForTest();
  await removeTemp(base);
});

/* ---------------------------------------------------------------- outline */

/**
 * Locks, writes and calls to itself, in order. One line of the table below.
 *
 * Reads only where a lock or a transaction is held: one that moves out from under
 * it lets two writers start from the same record, and the second erases the first.
 */
function outline(lines: string[]): string {
  const out: string[] = [];
  const booting = lines[0]!.startsWith("> init");
  let held = 0;
  for (const line of lines) {
    if (/^(lock.*|tx) \{$/.test(line)) held++;
    else if (/^\} (lock|commit|rollback)/.test(line)) held--;
    const op = /^(\w+)\((.*)\)$/.exec(line);
    const sql = /^run (INSERT INTO|DELETE FROM|UPDATE) (\w+)/.exec(line);
    const select = /^(?:get|all) SELECT .* FROM (\w+)/.exec(line);
    const [path, to] = (op?.[2] ?? "").replaceAll("<root>/", "").replace(".<tmp>", "").split(", ");
    let said: string | undefined;
    if (line === "tx {" || /^lock.* \{$/.test(line)) said = line;
    else if (line.startsWith("} lock")) said = "}";
    else if (line.startsWith("} ")) said = line;
    // Anything opens it when it is first needed; only a boot does so on purpose.
    else if (line === "open database") said = booting ? line : undefined;
    else if (line.startsWith("close database")) said = line;
    else if (line.startsWith("through ")) said = `this.${/^through (\w+)/.exec(line)![1]}`;
    else if (sql) said = `${sql[1]!.split(" ")[0]} ${sql[2]}`;
    else if (op?.[1] === "copyFile") said = `copyFile ${path} to ${to}`;
    // A replaced file is written beside itself and renamed over: one write, at the rename.
    else if (op?.[1] === "rename") said = `replace ${path}`;
    else if (op && ["mkdir", "rm", "appendFile", "writeFile"].includes(op[1]!) && !line.includes(".<tmp>")) said = `${op[1]} ${path}`;
    else if (held && select) said = `read ${select[1]}`;
    else if (held && op && ["readFile", "readdir", "stat", "existsSync"].includes(op[1]!)) said = `read ${path}`;
    if (said && out.at(-1) !== said) out.push(said);
  }
  return out.join(" ");
}

/** Methods that take no lock, write nothing, and call no other public method. */
const READ_ONLY = [
  "stateDb", "projectMemoryDir", "projectConfigDir", "projectMemoryStatsFile", "chatTranscriptPath",
  "chatAssetsDir", "chatArtifactsDir", "chatArtifactBlobsDir", "settingsFilePath", "globalConfigDir",
  "authFile", "reviewerFile", "authSessionsFile", "integrationTokensFile", "pauseFile", "authRecoveryLockFile",
  "isFreshInstall", "globalProjectDir", "getProject", "getAgent", "getMode", "getChat", "readMessages",
  "readMessageLines", "scanMessages", "readMessagesByIds", "readChatAsset", "statChatAsset", "openChatAsset",
  "listChatAssets", "chatAssetExpiredAt", "listRunners", "getRunner", "listRunnerLogs",
  "listWebhookSubscriptions", "getWebhookSubscription", "getWebhookDelivery", "listWebhookDeliveries",
  "listPendingWebhookDeliveries", "listMcpPortLeases", "listWorktreeRecords", "getWorktreeRecord",
  "listTerminalRecords", "readTerminalLines", "listPrRecords", "getPrRecord", "listIssueClaims",
  "getIssueClaim", "getIssueWatch", "listScheduleStates", "getScheduleState", "listChatWakes", "listApprovalAudit",
  "getCheckpoints", "getCheckpoint", "listCheckpointWorktrees", "getCheckpointsIn", "getSettings",
  "getReviewer",
] as const satisfies readonly Method[];

/**
 * Which locks every other method takes, what it reads and writes while it holds
 * them, and what it writes outside, in order. A new public method does not compile until it is here or in the
 * list above, and it needs a call in CALLS.
 *
 * A changed line is a changed promise: a folder made before the row that names
 * it, a write that must not leave its lock or lose the other writer's change.
 */
const OUTLINE: Record<Exclude<Method, (typeof READ_ONLY)[number]>, string> = {
  close: "close database (not open)",
  init:
    "mkdir data mkdir config mkdir config/projects mkdir config/agents mkdir config/modes mkdir data/chats mkdir data/global mkdir data/chats/c1 replace data/chats/c1/chat.json mkdir data/chats/c3 replace data/chats/c3/chat.json writeFile data/.legacy-harness-chats writeFile config/.legacy-harness-settings open database",
  listProjects: "this.getProject",
  projectOrNull: "this.getProject",
  saveProject: "lock project:p9 { mkdir config/projects replace config/projects/p9.json }",
  deleteProject: "lock project:p1 { rm config/projects/p1.json }",
  listAgents: "this.getAgent",
  saveAgent: "lock agent:a9 { mkdir config/agents replace config/agents/a9.json }",
  deleteAgent: "lock agent:a1 { rm config/agents/a1.json }",
  listModes: "this.getMode",
  saveMode: "lock mode:o9 { mkdir config/modes replace config/modes/o9.json }",
  deleteMode: "lock mode:o1 { rm config/modes/o1.json }",
  listChats: "this.getChat",
  listReadableChats:
    "this.chatOrNull this.getChat this.chatOrNull this.getChat this.chatOrNull this.getChat this.chatOrNull this.getChat",
  chatOrNull: "this.getChat",
  saveChat: "mkdir data/chats/c9 lock chat:c9 { mkdir data/chats/c9 replace data/chats/c9/chat.json }",
  patchChat: "lock chat:c1 { read data/chats/c1/chat.json mkdir data/chats/c1 replace data/chats/c1/chat.json }",
  patchChatExt: "lock chat:c1 { read data/chats/c1/chat.json mkdir data/chats/c1 replace data/chats/c1/chat.json }",
  deleteChat: "lock chat:c1 { rm data/chats/c1 } this.deleteCheckpoints DELETE checkpoint",
  appendMessage: "mkdir data/chats/c1 lock messages:c1 { mkdir data/chats/c1 appendFile data/chats/c1/messages.jsonl }",
  writeChatAsset: "mkdir data/chats/c1/assets lock asset:c1:new.png { writeFile data/chats/c1/assets/new.png }",
  copyChatAsset:
    "mkdir data/chats/c1/assets lock asset:c1:copy.bin { copyFile upload.bin to data/chats/c1/assets/copy.bin }",
  expireChatAssets:
    "lock assets-expired:c1 { read data/chats/c1 read data/chats/c1/assets-expired.json lock asset:c1:pic.png { rm data/chats/c1/assets/pic.png } lock asset:c1:clip.mp4 { rm data/chats/c1/assets/clip.mp4 } lock asset:c1:gone.png { rm data/chats/c1/assets/gone.png } mkdir data/chats/c1 replace data/chats/c1/assets-expired.json }",
  saveRunner: "INSERT runner",
  appendRunnerLog: "tx { INSERT runner_line DELETE runner_line } commit",
  deleteRunner: "tx { DELETE runner_line DELETE runner } commit",
  saveWebhookSubscription: "INSERT webhook_subscription",
  deleteWebhookSubscription: "tx { DELETE webhook_delivery DELETE webhook_subscription } commit",
  saveWebhookDelivery: "tx { INSERT webhook_delivery DELETE webhook_delivery } commit",
  sweepWebhookDeliveries: "DELETE webhook_delivery",
  updateMcpPortLeases:
    "lock mcp-ports { this.listMcpPortLeases read mcp_port_lease tx { DELETE mcp_port_lease INSERT mcp_port_lease } commit }",
  saveWorktreeRecord: "INSERT worktree",
  deleteWorktreeRecord: "DELETE worktree",
  syncWorktreeRecords: "tx { INSERT worktree DELETE worktree } commit",
  upsertWorktreeRecord: "tx { read worktree INSERT worktree } commit",
  saveTerminalRecord: "INSERT terminal",
  deleteTerminalRecord: "tx { read terminal DELETE terminal DELETE terminal_line } commit",
  appendTerminalLines: "tx { INSERT terminal_line } commit",
  pruneTerminalLog: "tx { DELETE terminal_line read terminal_line } commit",
  deleteTerminalLog: "DELETE terminal_line",
  upsertPrRecord: "tx { read pr INSERT pr } commit",
  deletePrRecord: "DELETE pr",
  claimIssues: "tx { read issue INSERT issue read issue INSERT issue } commit",
  updateIssueClaim: "tx { read issue UPDATE issue } commit",
  deleteIssueClaim: "DELETE issue",
  saveIssueWatch: "INSERT issue_watch",
  deleteIssueWatch: "DELETE issue_watch",
  saveScheduleState: "INSERT schedule_state",
  deleteScheduleState: "DELETE schedule_state",
  saveChatWake: "INSERT chat_wake",
  deleteChatWake: "DELETE chat_wake",
  deleteChatWakes: "DELETE chat_wake",
  appendApprovalAudit: "INSERT approval_audit",
  saveCheckpoint: "INSERT checkpoint",
  deleteCheckpoint: "DELETE checkpoint",
  deleteCheckpoints: "DELETE checkpoint",
  deleteCheckpointsIn: "DELETE checkpoint",
  settingsOrNull: "this.getSettings",
  saveSettings: "lock settings { mkdir config replace config/config.json }",
  updateSettings: "lock settings { read config/config.json mkdir config replace config/config.json }",
  saveReviewer: "lock reviewer { mkdir config replace config/reviewer.json }",
  clearReviewer: "lock reviewer { rm config/reviewer.json }",
};

const METHODS = [...READ_ONLY, ...Object.keys(OUTLINE)] as Method[];

const capturePath = process.env.STORE_CAPTURE;

describe("what the store does", () => {
  const firstCalls = new Map(CALLS.toReversed().map((c) => [c.method, c]));

  it("has a call here for every public method", () => {
    expect(METHODS.filter((m) => !firstCalls.has(m))).toEqual([]);
  });

  it.each(METHODS)("%s", async (method) => {
    const { lines } = await record("healthy", [firstCalls.get(method)!]);
    expect(lines.filter((l) => /^= \w+ (throws|rejects) /.test(l))).toEqual([]);
    expect(outline(lines)).toBe((OUTLINE as Partial<Record<Method, string>>)[method] ?? "");
  });
});

/** Give a call an id that cannot name a folder, wherever its first argument has one. */
function withBadId({ method, args }: Call): Call | undefined {
  const [first, ...rest] = args;
  const evil = "../evil";
  if (typeof first === "string") return { method, args: [evil, ...rest] };
  if (!first || typeof first !== "object" || Array.isArray(first)) return undefined;
  return { method, args: [{ ...first, ...("id" in first ? { id: evil } : {}), ...("chatId" in first ? { chatId: evil } : {}) }, ...rest] };
}

describe.runIf(capturePath)("the full recording", () => {
  it("is written", { timeout: 60 * 60_000 }, async () => {
    const out: string[] = [];
    const section = async (title: string, world: WorldName, steps: Step[], fault?: Fault): Promise<string[]> => {
      const { lines, ops } = await record(world, steps, fault);
      out.push(`=== ${title} [${world}]`, ...lines, "");
      return ops;
    };
    /** Once as it is, then once for each operation it makes, with that one failing. */
    const withFaults = async (title: string, world: WorldName, steps: Step[]): Promise<void> => {
      const ops = await section(title, world, steps);
      for (const [nth, op] of ops.entries()) {
        for (const code of op === "SQL" ? ["EIO" as const] : ["EIO" as const, "ENOENT" as const]) await section(`${title}, operation ${nth} fails`, world, steps, { nth, code });
      }
    };
    for (const c of CALLS) {
      const title = `${c.method}(${c.args.map(show).join(", ")})`;
      await withFaults(title, "healthy", [c]);
      for (const world of WORLDS.slice(1)) await section(title, world, [c]);
      const bad = withBadId(c);
      if (bad) await section(`${c.method}, not an id`, "healthy", [bad]);
    }
    for (const [title, { world = "healthy", boot, steps }] of Object.entries(STORIES)) {
      await (boot ? section : withFaults)(title, world, steps);
    }
    await writeFile(capturePath!, `${out.join("\n")}\n`);
  });
});
