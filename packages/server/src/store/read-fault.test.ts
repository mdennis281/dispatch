/**
 * The lenient reads: a fault answers `null` AND leaves a record, while a record
 * that simply is not there leaves none. Against real files, because the thing
 * under test is what a damaged file on disk turns into.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureLogs, resetLoggingForTest, type LogCapture } from "../log.js";
import { Store } from "./index.js";
import { READ_FAULT_EVERY_MS, readFault } from "./read-fault.js";
import { removeTemp } from "../temp.testkit.js";

let dir: string;
let store: Store;
let logs: LogCapture;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-fault-"));
  store = new Store(dir);
  await store.init();
  resetLoggingForTest();
  logs = captureLogs();
});
afterEach(async () => {
  vi.useRealTimers();
  logs.restore();
  resetLoggingForTest();
  store.close();
  await removeTemp(dir);
});

const faults = () => logs.records.filter((r) => r.scope === "store" && r.msg.endsWith("read failed"));

async function writeChat(id: string, text: string): Promise<void> {
  await mkdir(join(dir, "chats", id), { recursive: true });
  await writeFile(join(dir, "chats", id, "chat.json"), text);
}

describe("lenient store reads", () => {
  it("answers null for a record that does not exist, and records nothing", async () => {
    expect(await store.chatOrNull("nope")).toBeNull();
    expect(await store.projectOrNull("nope")).toBeNull();
    expect((await store.settingsOrNull())?.theme).toBe("dark");
    expect(faults()).toEqual([]);
  });

  it("answers null for a corrupt chat and names it, while the strict read still throws", async () => {
    await writeChat("c1", 'Private words, not JSON');
    await expect(store.getChat("c1")).rejects.toThrow();
    expect(await store.chatOrNull("c1")).toBeNull();
    expect(faults()).toHaveLength(1);
    expect(faults()[0]).toMatchObject({
      level: "warn",
      msg: "chat read failed",
      chatId: "c1",
      err: { name: "SyntaxError" },
    });
    // V8 quotes the file's text in the message; none of a chat may reach the log.
    expect(JSON.stringify(faults())).not.toContain("Private");
  });

  it("names the project and the settings file the same way", async () => {
    await writeFile(join(dir, "projects", "p1.json"), JSON.stringify({ id: 7 }));
    await writeFile(join(dir, "config.json"), "{");
    expect(await store.projectOrNull("p1")).toBeNull();
    expect(await store.settingsOrNull()).toBeNull();
    expect(faults().map((r) => [r.msg, r.projectId])).toEqual([
      ["project read failed", "p1"],
      ["settings read failed", undefined],
    ]);
  });

  it("writes one line per record per window, however often it is polled", async () => {
    await writeChat("c1", "x");
    await writeChat("c2", "x");
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 5; i++) await store.chatOrNull("c1");
    await store.chatOrNull("c2");
    expect(faults().map((r) => r.chatId)).toEqual(["c1", "c2"]);

    vi.setSystemTime(Date.now() + READ_FAULT_EVERY_MS + 1);
    await store.chatOrNull("c1");
    expect(faults()).toHaveLength(3);
    expect(faults()[2]).toMatchObject({ chatId: "c1", suppressed: 4 });
  });

  it("does not call a caller's bad id a store fault", async () => {
    expect(await store.chatOrNull("../../etc")).toBeNull();
    expect(faults().map((r) => r.level)).toEqual(["debug"]);
  });

  it("answers an empty list for a list read, naming what could not be listed", async () => {
    await writeChat("c1", "x");
    expect(await store.listChats().catch(readFault("chat list", {}, []))).toEqual([]);
    expect(faults()).toMatchObject([{ level: "warn", msg: "chat list read failed" }]);
  });
});
