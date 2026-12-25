import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "@dispatch/shared";
import { Store } from "../store/index.js";
import { TranscriptClaims } from "./worktree-claims.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-claims-"));
  store = new Store(dir);
  await store.init();
});
afterEach(async () => {
  store.close();
  await removeTemp(dir);
});

let seq = 0;
const use = (
  name: string,
  input: Record<string, unknown>,
  ts: number,
  toolUseId = `t${++seq}`,
): ChatMessage =>
  ({ kind: "tool_use", id: `m${++seq}`, chatId: "c1", ts, toolUseId, name, input }) as ChatMessage;
const bash = (command: string, ts: number): ChatMessage => use("Bash", { command }, ts);

/** A new instance is a new boot: nothing in memory, only what state.db kept. */
const boot = (): TranscriptClaims => new TranscriptClaims(store, () => 0);

describe("TranscriptClaims", () => {
  it("reads branches, entered paths and names, keeping the earliest ts of each", async () => {
    await store.appendMessage(bash("git worktree add -b feat/x ../x", 20));
    await store.appendMessage(bash("pnpm worktree feat/x", 10));
    await store.appendMessage(use("EnterWorktree", { name: "spike" }, 30, "enter"));
    await store.appendMessage({
      kind: "tool_result",
      id: "r1",
      chatId: "c1",
      ts: 31,
      toolUseId: "enter",
      ok: true,
      content: "Created worktree at C:/r/.claude/worktrees/spike on branch worktree-spike.",
    } as ChatMessage);
    expect(await boot().load("c1")).toEqual([
      { kind: "branch", value: "feat/x", ts: 10 },
      { kind: "name", value: "spike", ts: 30 },
      { kind: "path", value: "C:/r/.claude/worktrees/spike", ts: 31 },
    ]);
  });

  it("does not open an unchanged transcript on the next boot", async () => {
    await store.appendMessage(bash("pnpm worktree feat/x", 10));
    const first = await boot().load("c1");
    const scan = vi.spyOn(store, "scanMessages");
    const next = boot();
    expect(await next.load("c1")).toEqual(first);
    expect(scan).not.toHaveBeenCalled();
    expect([next.read, next.reused]).toEqual([0, 1]);
  });

  it("remembers a transcript that claims nothing, which is nearly all of them", async () => {
    await store.appendMessage(bash("ls", 10));
    expect(await boot().load("c1")).toEqual([]);
    const next = boot();
    expect(await next.load("c1")).toEqual([]);
    expect(next.read).toBe(0);
  });

  it("reads again once the transcript grew", async () => {
    await store.appendMessage(bash("ls", 10));
    await boot().load("c1");
    await store.appendMessage(bash("pnpm worktree feat/late", 20));
    expect(await boot().load("c1")).toEqual([{ kind: "branch", value: "feat/late", ts: 20 }]);
  });

  it("reads again when the content changed but the size did not", async () => {
    await store.appendMessage(bash("pnpm worktree feat/aaa", 10));
    const file = store.chatTranscriptPath("c1");
    await boot().load("c1");
    const before = await stat(file);
    const row = { ...bash("pnpm worktree feat/bbb", 10), id: "m", toolUseId: "t" };
    const text = JSON.stringify(row);
    // Padded to the old length: JSON ignores trailing spaces.
    await writeFile(file, `${text.padEnd(before.size - 1)}\n`);
    await utimes(file, before.atime, new Date(before.mtimeMs + 5_000));
    expect((await stat(file)).size).toBe(before.size);
    expect((await boot().load("c1"))[0]!.value).toBe("feat/bbb");
  });

  it("stamps the file as it was BEFORE the read, so a row landing mid-read is not lost", async () => {
    await store.appendMessage(bash("ls", 10));
    const real = store.scanMessages.bind(store);
    vi.spyOn(store, "scanMessages").mockImplementationOnce(async (id, visit) => {
      await real(id, visit);
      const late = JSON.stringify(bash("pnpm worktree feat/mid", 20));
      await appendFile(store.chatTranscriptPath(id), `${late}\n`);
    });
    expect(await boot().load("c1")).toEqual([]);
    expect(await boot().load("c1")).toEqual([{ kind: "branch", value: "feat/mid", ts: 20 }]);
  });

  it("treats a damaged or older-parser row as a miss, not an answer", async () => {
    await store.appendMessage(bash("pnpm worktree feat/x", 10));
    const want = await boot().load("c1");
    store.stateDb.prepare("UPDATE transcript_claims SET claims = '{nope'").run();
    expect(await boot().load("c1")).toEqual(want);
    store.stateDb.prepare("UPDATE transcript_claims SET claims = '[]', version = 0").run();
    expect(await boot().load("c1")).toEqual(want);
  });

  it("answers nothing for a chat with no transcript, and forgets deleted chats", async () => {
    expect(await boot().load("never-spoke")).toEqual([]);
    await store.appendMessage(bash("ls", 10));
    await boot().load("c1");
    expect(boot().prune(["c1"])).toBe(0);
    expect(boot().prune(["other"])).toBe(1);
  });
});
